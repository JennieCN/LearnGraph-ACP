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
    expect(WEB_SHELL_VERSION).toBe('v14')
    expect(WEB_SHELL_CACHE_BUSTER).toBe('2026-12-17-ios-pwa-v14')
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

  it('ships v14 service worker with 600ms navigate timeout fallback to cached shell and deferred heavy asset filtering', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const swSource = fs.readFileSync(
      path.resolve(__dirname, '../../public/learngraph-sw.js'),
      'utf8',
    )

    expect(swSource).toContain("const SHELL_CACHE = 'learngraph-shell-v14'")
    expect(swSource).toContain("const ASSET_CACHE = 'learngraph-assets-v14'")
    expect(swSource).toContain('const NAVIGATE_NETWORK_TIMEOUT_MS = 600')

    // Execute the SW in an isolated mock ServiceWorkerGlobalScope to verify
    // the 600ms weak-network timeout returns cached HTML immediately while
    // updating the shell cache once the slow network finishes.
    vi.useFakeTimers()
    try {
      const listeners = new Map<string, (event: unknown) => void>()
      const cacheData = new Map<string, Map<string, Response>>()
      const openCache = async (name: string) => {
        let store = cacheData.get(name)
        if (!store) {
          store = new Map<string, Response>()
          cacheData.set(name, store)
        }
        return {
          put: async (key: Request | string, value: Response) => {
            const k = typeof key === 'string' ? key : new URL(key.url).pathname
            store!.set(k, value)
          },
          match: async (key: Request | string) => {
            const k = typeof key === 'string' ? key : new URL(key.url).pathname
            return store!.get(k)?.clone()
          },
          keys: async () => [...store!.keys()].map((k) => ({ url: `https://example.test${k}` })),
          delete: async (key: { url: string }) => store!.delete(new URL(key.url).pathname),
        }
      }

      const shellCache = await openCache('learngraph-shell-v14')
      await shellCache.put('/', new Response('<html>cached-v14</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }))

      let resolveNetwork!: (res: Response) => void
      const slowFetch = vi.fn(() => new Promise<Response>((resolve) => { resolveNetwork = resolve }))

      const swSelf = {
        location: { origin: 'https://example.test' },
        addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
        skipWaiting: vi.fn().mockResolvedValue(undefined),
        clients: { claim: vi.fn().mockResolvedValue(undefined), matchAll: vi.fn().mockResolvedValue([]) },
        registration: { showNotification: vi.fn().mockResolvedValue(undefined) },
      }
      const swCaches = {
        open: openCache,
        keys: async () => [...cacheData.keys()],
        delete: async (name: string) => cacheData.delete(name),
      }

      const runner = new Function('self', 'caches', 'fetch', swSource)
      runner(swSelf, swCaches, slowFetch)

      const fetchHandler = listeners.get('fetch')
      expect(fetchHandler).toBeTypeOf('function')

      let responsePromise!: Promise<Response>
      const waitUntilPromises: Promise<unknown>[] = []
      const fakeRequest = {
        url: 'https://example.test/w/ws-1/chats',
        method: 'GET',
        mode: 'navigate',
        headers: new Headers({ accept: 'text/html' }),
      }
      fetchHandler!({
        request: fakeRequest,
        respondWith: (p: Promise<Response>) => { responsePromise = p },
        waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p) },
      })

      // Advance past the 600ms timeout while network is still pending.
      await vi.advanceTimersByTimeAsync(650)
      const res = await responsePromise
      expect(await res.text()).toBe('<html>cached-v14</html>')
      expect(waitUntilPromises.length).toBe(1)

      // Finish the slow network response and confirm background refresh updates cache.
      const freshResponse = new Response('<html>fresh-v14</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
      Object.defineProperty(freshResponse, 'type', { configurable: true, value: 'basic' })
      resolveNetwork(freshResponse)
      await waitUntilPromises[0]
      const updated = await shellCache.match('/w/ws-1/chats')
      expect(await updated?.text()).toBe('<html>fresh-v14</html>')
      const updatedRoot = await shellCache.match('/')
      expect(await updatedRoot?.text()).toBe('<html>fresh-v14</html>')
    } finally {
      vi.useRealTimers()
    }
  })
})
