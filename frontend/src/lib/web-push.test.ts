import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import {
  disableWebPush,
  enableWebPush,
  loadWebPushClientState,
  needsIosHomeScreenForPush,
  triggerTestWebPush,
  urlBase64ToUint8Array,
} from './web-push'
import { __resetWebShellCacheForTests } from './web-shell-cache'

describe('web-push', () => {
  const originalUserAgent = navigator.userAgent
  const originalServiceWorker = navigator.serviceWorker
  const originalNotification = globalThis.Notification
  const originalPushManager = (window as unknown as { PushManager?: unknown }).PushManager
  const originalIsSecureContext = window.isSecureContext

  beforeEach(() => {
    __resetWebShellCacheForTests()
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: true,
    })
    vi.restoreAllMocks()
  })

  afterEach(() => {
    __resetWebShellCacheForTests()
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent,
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: originalServiceWorker,
    })
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: originalIsSecureContext,
    })
    vi.stubGlobal('Notification', originalNotification)
    ;(window as unknown as { PushManager?: unknown }).PushManager = originalPushManager
    vi.restoreAllMocks()
  })

  it('converts URL-safe Base64 VAPID keys into Uint8Array bytes', () => {
    // "hello?" in URL-safe base64 without padding is "aGVsbG8_"
    const bytes = urlBase64ToUint8Array('aGVsbG8_')
    expect(Array.from(bytes)).toEqual([104, 101, 108, 108, 111, 63])
  })

  it('detects when iOS Safari requires Add to Home Screen before Web Push', () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    })
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: false,
    })
    vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: false,
    } as MediaQueryList)
    expect(needsIosHomeScreenForPush()).toBe(true)

    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: true,
    })
    expect(needsIosHomeScreenForPush()).toBe(false)
  })

  it('subscribes, unsubscribes, and triggers test push via the v1 push API contract', async () => {
    const mockUnsubscribe = vi.fn().mockResolvedValue(true)
    const mockSubscription = {
      endpoint: 'https://push.example.invalid/sub/1',
      toJSON: () => ({
        endpoint: 'https://push.example.invalid/sub/1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
      }),
      unsubscribe: mockUnsubscribe,
    } as unknown as PushSubscription

    const getSubscription = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(mockSubscription)
    const subscribe = vi.fn().mockResolvedValue(mockSubscription)
    const registration = {
      pushManager: { getSubscription, subscribe },
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        controller: null,
        register: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      }),
    })
    ;(window as unknown as { PushManager?: unknown }).PushManager = function PushManager() {}
    vi.stubGlobal('Notification', {
      permission: 'default',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    })
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    const getSpy = vi.spyOn(apiClient, 'get').mockResolvedValue({
      enabled: true,
      public_key: 'aGVsbG8_',
      subscribed_count: 0,
    })
    const postSpy = vi
      .spyOn(apiClient, 'post')
      .mockResolvedValueOnce({ ok: true, id: 'sub-1', subscribed_count: 1 })
      .mockResolvedValueOnce({ ok: true, sent: 1, failed: 0, removed: 0 })
    const deleteSpy = vi
      .spyOn(apiClient, 'delete')
      .mockResolvedValue({ ok: true, subscribed_count: 0 })

    const enabled = await enableWebPush({ deviceLabel: 'Test Device' })
    expect(enabled.response).toEqual({ ok: true, id: 'sub-1', subscribed_count: 1 })
    expect(getSpy).toHaveBeenCalledWith('/push/config', undefined)
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array('aGVsbG8_'),
    })
    expect(postSpy).toHaveBeenCalledWith(
      '/push/subscriptions',
      expect.objectContaining({
        endpoint: 'https://push.example.invalid/sub/1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-secret' },
        device_label: 'Test Device',
      }),
      undefined,
    )

    const testResult = await triggerTestWebPush()
    expect(testResult).toEqual({ ok: true, sent: 1, failed: 0, removed: 0 })
    expect(postSpy).toHaveBeenLastCalledWith('/push/test', {}, undefined)

    const disabled = await disableWebPush()
    expect(disabled).toEqual({ ok: true, subscribed_count: 0 })
    expect(deleteSpy).toHaveBeenCalledWith(
      '/push/subscriptions?endpoint=https%3A%2F%2Fpush.example.invalid%2Fsub%2F1',
      undefined,
    )
    expect(mockUnsubscribe).toHaveBeenCalledOnce()
  })

  it('waits for navigator.serviceWorker.ready when initial registration has no active worker', async () => {
    const mockSubscription = {
      endpoint: 'https://push.example.invalid/sub/ready',
      toJSON: () => ({
        endpoint: 'https://push.example.invalid/sub/ready',
        keys: { p256dh: 'p256dh-ready', auth: 'auth-ready' },
      }),
      unsubscribe: vi.fn().mockResolvedValue(true),
    } as unknown as PushSubscription

    const installingRegistration = {
      active: null,
      installing: { state: 'installing' },
      pushManager: {
        getSubscription: vi.fn().mockRejectedValue(new DOMException('no active worker', 'InvalidStateError')),
        subscribe: vi.fn().mockRejectedValue(new DOMException('no active worker', 'InvalidStateError')),
      },
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration

    const activeRegistration = {
      active: { state: 'activated' },
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(mockSubscription),
      },
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        controller: null,
        register: vi.fn().mockResolvedValue(installingRegistration),
        ready: Promise.resolve(activeRegistration),
      }),
    })
    ;(window as unknown as { PushManager?: unknown }).PushManager = function PushManager() {}
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    })
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    vi.spyOn(apiClient, 'get').mockResolvedValue({
      enabled: true,
      public_key: 'aGVsbG8_',
      subscribed_count: 0,
    })
    vi.spyOn(apiClient, 'post').mockResolvedValue({ ok: true, id: 'sub-ready', subscribed_count: 1 })

    const enabled = await enableWebPush()
    expect(enabled.subscription.endpoint).toBe('https://push.example.invalid/sub/ready')
    expect(activeRegistration.pushManager.subscribe).toHaveBeenCalledOnce()
    expect(installingRegistration.pushManager.subscribe).not.toHaveBeenCalled()
  })

  it('re-subscribes on VAPID key rotation and rolls back browser subscription if backend save fails', async () => {
    const oldKey = urlBase64ToUint8Array('b2xkS2V5')
    const newKey = urlBase64ToUint8Array('bmV3S2V5')
    const oldUnsubscribe = vi.fn().mockResolvedValue(true)
    const newUnsubscribe = vi.fn().mockResolvedValue(true)

    const oldSubscription = {
      endpoint: 'https://push.example.invalid/sub/old',
      options: { applicationServerKey: oldKey.buffer },
      toJSON: () => ({
        endpoint: 'https://push.example.invalid/sub/old',
        keys: { p256dh: 'old-p256dh', auth: 'old-auth' },
      }),
      unsubscribe: oldUnsubscribe,
    } as unknown as PushSubscription

    const newSubscription = {
      endpoint: 'https://push.example.invalid/sub/new',
      options: { applicationServerKey: newKey.buffer },
      toJSON: () => ({
        endpoint: 'https://push.example.invalid/sub/new',
        keys: { p256dh: 'new-p256dh', auth: 'new-auth' },
      }),
      unsubscribe: newUnsubscribe,
    } as unknown as PushSubscription

    const subscribe = vi.fn().mockResolvedValue(newSubscription)
    const registration = {
      active: { state: 'activated' },
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(oldSubscription),
        subscribe,
      },
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        controller: null,
        register: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      }),
    })
    ;(window as unknown as { PushManager?: unknown }).PushManager = function PushManager() {}
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    })
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    vi.spyOn(apiClient, 'post').mockRejectedValueOnce(new Error('backend 500'))

    await expect(
      enableWebPush({
        config: { enabled: true, public_key: 'bmV3S2V5', subscribed_count: 0 },
      }),
    ).rejects.toThrow('backend 500')

    expect(oldUnsubscribe).toHaveBeenCalledOnce()
    expect(subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: newKey,
    })
    expect(newUnsubscribe).toHaveBeenCalledOnce()
  })

  it('passes current endpoint to /push/config and respects current_endpoint_subscribed and shared disable', async () => {
    const mockUnsubscribe = vi.fn().mockResolvedValue(true)
    const subscription = {
      endpoint: 'https://push.example.invalid/sub/shared',
      toJSON: () => ({
        endpoint: 'https://push.example.invalid/sub/shared',
        keys: { p256dh: 'k', auth: 'a' },
      }),
      unsubscribe: mockUnsubscribe,
    } as unknown as PushSubscription

    const registration = {
      active: { state: 'activated' },
      pushManager: {
        getSubscription: vi.fn().mockResolvedValue(subscription),
        subscribe: vi.fn(),
      },
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        controller: null,
        register: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      }),
    })
    ;(window as unknown as { PushManager?: unknown }).PushManager = function PushManager() {}
    vi.stubGlobal('Notification', {
      permission: 'granted',
      requestPermission: vi.fn().mockResolvedValue('granted'),
    })
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
    })

    const getSpy = vi.spyOn(apiClient, 'get').mockResolvedValue({
      enabled: true,
      public_key: 'aGVsbG8_',
      subscribed_count: 2,
      current_endpoint_subscribed: false,
    })

    const clientState = await loadWebPushClientState()
    expect(getSpy).toHaveBeenCalledWith(
      '/push/config?endpoint=https%3A%2F%2Fpush.example.invalid%2Fsub%2Fshared',
      undefined,
    )
    expect(clientState.subscribed).toBe(false)

    // When backend still reports remaining subscriptions on other workspaces/devices,
    // keep browser subscription intact instead of killing other workspaces.
    vi.spyOn(apiClient, 'delete').mockResolvedValue({ ok: true, subscribed_count: 1 })
    const res = await disableWebPush()
    expect(res.subscribed_count).toBe(1)
    expect(mockUnsubscribe).not.toHaveBeenCalled()
  })
})
