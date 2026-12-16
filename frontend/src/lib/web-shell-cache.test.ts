import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetWebShellCacheForTests,
  applyPendingWebShellUpdate,
  dismissWebShellUpdate,
  getWebShellUpdateSnapshot,
  registerWebShellCache,
  subscribeWebShellUpdate,
  updateWebShellCache,
  WEB_SHELL_CACHE_BUSTER,
  WEB_SHELL_VERSION,
} from './web-shell-cache'

describe('web-shell-cache', () => {
  const originalServiceWorker = navigator.serviceWorker
  const originalIsSecureContext = window.isSecureContext
  const originalLocation = window.location

  beforeEach(() => {
    __resetWebShellCacheForTests()
    sessionStorage.clear()
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: true,
    })
  })

  afterEach(() => {
    __resetWebShellCacheForTests()
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: originalServiceWorker,
    })
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: originalIsSecureContext,
    })
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    })
    vi.restoreAllMocks()
  })

  it('caches the registration promise and calls registration.update() on foreground updates', async () => {
    const update = vi.fn().mockResolvedValue(undefined)
    const registration = { update } as unknown as ServiceWorkerRegistration
    const register = vi.fn().mockResolvedValue(registration)
    const sw = Object.assign(new EventTarget(), {
      controller: null,
      register,
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    const first = await registerWebShellCache()
    const second = await updateWebShellCache()
    const third = await updateWebShellCache()

    expect(first).toBe(registration)
    expect(second).toBe(registration)
    expect(third).toBe(registration)
    expect(register).toHaveBeenCalledTimes(1)
    expect(WEB_SHELL_VERSION).toBe('v11')
    expect(WEB_SHELL_CACHE_BUSTER).toBe('2026-12-16-ios-pwa-v11')
    expect(register).toHaveBeenCalledWith(
      '/learngraph-sw.js',
      { scope: '/', updateViaCache: 'none' },
    )
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('deduplicates updatefound listeners across repeated updateWebShellCache calls', async () => {
    const addEventListener = vi.fn()
    const update = vi.fn().mockResolvedValue(undefined)
    const registration = {
      update,
      addEventListener,
    } as unknown as ServiceWorkerRegistration
    const register = vi.fn().mockResolvedValue(registration)
    const sw = Object.assign(new EventTarget(), {
      controller: null,
      register,
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    await registerWebShellCache()
    await updateWebShellCache()
    await updateWebShellCache()
    await updateWebShellCache()

    expect(addEventListener).toHaveBeenCalledTimes(1)
    expect(addEventListener).toHaveBeenCalledWith('updatefound', expect.any(Function))
  })

  it('clears the cached promise when registration fails so later attempts can retry', async () => {
    const update = vi.fn().mockResolvedValue(undefined)
    const registration = { update } as unknown as ServiceWorkerRegistration
    const register = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(registration)
    const sw = Object.assign(new EventTarget(), {
      controller: null,
      register,
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    expect(await registerWebShellCache()).toBeNull()
    expect(await updateWebShellCache()).toBe(registration)
    expect(register).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('publishes hasPendingUpdate on controllerchange without forcing reload until user confirms', async () => {
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, hostname: 'localhost', reload },
    })
    const registration = { update: vi.fn().mockResolvedValue(undefined) } as unknown as ServiceWorkerRegistration
    const sw = Object.assign(new EventTarget(), {
      controller: { scriptURL: 'https://example.com/learngraph-sw.js?v=old' },
      register: vi.fn().mockResolvedValue(registration),
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    const listener = vi.fn()
    const unsubscribe = subscribeWebShellUpdate(listener)

    await registerWebShellCache()
    sw.controller = { scriptURL: `https://example.com/learngraph-sw.js?v=${WEB_SHELL_CACHE_BUSTER}` }
    sw.dispatchEvent(new Event('controllerchange'))

    expect(reload).not.toHaveBeenCalled()
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    applyPendingWebShellUpdate()
    expect(reload).toHaveBeenCalledTimes(1)
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(false)

    // Subsequent boot with the same scriptURL stored in sessionStorage must not re-prompt.
    __resetWebShellCacheForTests()
    await registerWebShellCache()
    sw.dispatchEvent(new Event('controllerchange'))
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('allows dismissing a pending update banner without reloading', async () => {
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, hostname: 'localhost', reload },
    })
    const registration = { update: vi.fn().mockResolvedValue(undefined) } as unknown as ServiceWorkerRegistration
    const sw = Object.assign(new EventTarget(), {
      controller: { scriptURL: 'https://example.com/learngraph-sw.js?v=old' },
      register: vi.fn().mockResolvedValue(registration),
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    await registerWebShellCache()
    sw.controller = { scriptURL: 'https://example.com/learngraph-sw.js?v=next' }
    sw.dispatchEvent(new Event('controllerchange'))
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(true)

    dismissWebShellUpdate()
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not announce update on initial controller takeover when no previous controller existed', async () => {
    const reload = vi.fn()
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, hostname: 'localhost', reload },
    })
    const registration = { update: vi.fn().mockResolvedValue(undefined) } as unknown as ServiceWorkerRegistration
    const sw = Object.assign(new EventTarget(), {
      controller: null as { scriptURL: string } | null,
      register: vi.fn().mockResolvedValue(registration),
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: sw,
    })

    await registerWebShellCache()
    sw.controller = { scriptURL: `https://example.com/learngraph-sw.js?v=${WEB_SHELL_CACHE_BUSTER}` }
    sw.dispatchEvent(new Event('controllerchange'))
    expect(getWebShellUpdateSnapshot().hasPendingUpdate).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })
})
