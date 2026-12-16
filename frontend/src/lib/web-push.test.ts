import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient } from '@/api/client'
import {
  disableWebPush,
  enableWebPush,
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
})
