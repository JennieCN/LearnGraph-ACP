import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetWebShellCacheForTests,
  registerWebShellCache,
  updateWebShellCache,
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
    expect(register).toHaveBeenCalledWith(
      '/learngraph-sw.js?v=2026-12-16-ios-pwa-v8',
      { scope: '/', updateViaCache: 'none' },
    )
    expect(update).toHaveBeenCalledTimes(2)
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

  it('reloads once on controllerchange only when an older controller was active and guards against reload loops', async () => {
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
    sw.controller = { scriptURL: 'https://example.com/learngraph-sw.js?v=2026-12-16-ios-pwa-v8' }
    sw.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledTimes(1)

    // Subsequent boot with the same scriptURL stored in sessionStorage must not reload again.
    __resetWebShellCacheForTests()
    await registerWebShellCache()
    sw.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('does not reload on initial controller takeover when no previous controller existed', async () => {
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
    sw.controller = { scriptURL: 'https://example.com/learngraph-sw.js?v=2026-12-16-ios-pwa-v8' }
    sw.dispatchEvent(new Event('controllerchange'))
    expect(reload).not.toHaveBeenCalled()
  })
})
