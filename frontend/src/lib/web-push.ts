import {
  getPushConfig,
  sendPushTest,
  subscribePush,
  unsubscribePush,
  type PushConfig,
  type PushSubscribeResponse,
  type PushTestResponse,
  type PushUnsubscribeResponse,
} from '@/api/push'
import { registerWebShellCache } from '@/lib/web-shell-cache'

export type WebPushPermission = NotificationPermission | 'unsupported'

export interface WebPushClientState {
  supported: boolean
  iosNeedsHomeScreen: boolean
  permission: WebPushPermission
  subscribed: boolean
  endpoint: string | null
  serverEnabled: boolean
  publicKey: string | null
  subscribedCount: number
}

/**
 * Convert a URL-safe Base64 VAPID public key to the Uint8Array expected by
 * PushManager.subscribe({ applicationServerKey }).
 */
export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const trimmed = base64String.trim()
  const padding = '='.repeat((4 - (trimmed.length % 4)) % 4)
  const standard = (trimmed + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(standard)
  const buffer = new ArrayBuffer(raw.length)
  const output = new Uint8Array(buffer)
  for (let index = 0; index < raw.length; index += 1) {
    output[index] = raw.charCodeAt(index)
  }
  return output
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let index = 0; index < bytes.byteLength; index += 1) {
    binary += String.fromCharCode(bytes[index])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/iPhone|iPad|iPod/i.test(ua)) return true
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  try {
    return Boolean(window.matchMedia?.('(display-mode: standalone)').matches)
  } catch {
    return false
  }
}

/**
 * iOS 16.4+ only exposes Web Push inside Home Screen standalone PWAs.
 */
export function needsIosHomeScreenForPush(): boolean {
  return isIosDevice() && !isStandalonePwa()
}

export function isWebPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  return (
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  )
}

export function getNotificationPermission(): WebPushPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported'
  return Notification.permission
}

function defaultDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web Browser'
  const ua = navigator.userAgent || ''
  if (/iPhone/i.test(ua)) return isStandalonePwa() ? 'iPhone PWA' : 'iPhone Safari'
  if (/iPad/i.test(ua) || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1)) {
    return isStandalonePwa() ? 'iPad PWA' : 'iPad Safari'
  }
  if (/Android/i.test(ua)) return 'Android Browser'
  if (/Macintosh/i.test(ua)) return 'macOS Browser'
  if (/Windows/i.test(ua)) return 'Windows Browser'
  return 'Web Browser'
}

const SERVICE_WORKER_READY_TIMEOUT_MS = 8_000

function areUint8ArraysEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function extractApplicationServerKeyBytes(subscription: PushSubscription): Uint8Array | null {
  const raw: unknown = subscription.options?.applicationServerKey
  if (!raw) return null
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  return null
}

async function waitForServiceWorkerReady(
  timeoutMs: number = SERVICE_WORKER_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  const readyPromise = navigator.serviceWorker.ready
  if (!readyPromise || typeof readyPromise.then !== 'function') return null

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const result = await Promise.race<ServiceWorkerRegistration | null>([
      readyPromise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
    return result
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function resolveServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  const registered = await registerWebShellCache()
  if (registered?.active) return registered
  const ready = await waitForServiceWorkerReady()
  if (ready) return ready
  return registered?.active ? registered : null
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null
  const registration = await resolveServiceWorkerRegistration()
  if (!registration?.pushManager) return null
  try {
    return await registration.pushManager.getSubscription()
  } catch {
    return null
  }
}

function extractSubscriptionKeys(subscription: PushSubscription): { p256dh: string; auth: string } {
  const json = typeof subscription.toJSON === 'function' ? subscription.toJSON() : undefined
  let p256dh = json?.keys?.p256dh ?? ''
  let auth = json?.keys?.auth ?? ''
  if ((!p256dh || !auth) && typeof subscription.getKey === 'function') {
    const rawP256dh = subscription.getKey('p256dh')
    const rawAuth = subscription.getKey('auth')
    if (rawP256dh) p256dh = arrayBufferToBase64Url(rawP256dh)
    if (rawAuth) auth = arrayBufferToBase64Url(rawAuth)
  }
  if (!p256dh || !auth) {
    throw new Error('浏览器未返回完整的 Web Push 加密密钥，请重试。')
  }
  return { p256dh, auth }
}

export async function loadWebPushClientState(): Promise<WebPushClientState> {
  const iosNeedsHomeScreen = needsIosHomeScreenForPush()
  const supported = isWebPushSupported()
  const permission = getNotificationPermission()
  const subscription = supported ? await getCurrentPushSubscription() : null

  let config: PushConfig = { enabled: false, public_key: null, subscribed_count: 0 }
  try {
    config = await getPushConfig(
      subscription?.endpoint ? { endpoint: subscription.endpoint } : undefined,
    )
  } catch {
    // Keep safe defaults when offline or backend route is unavailable.
  }

  const subscribed =
    Boolean(subscription) &&
    (config.current_endpoint_subscribed ?? config.subscribed_count > 0)

  return {
    supported,
    iosNeedsHomeScreen,
    permission,
    subscribed,
    endpoint: subscription?.endpoint ?? null,
    serverEnabled: Boolean(config.enabled && config.public_key),
    publicKey: config.public_key ?? null,
    subscribedCount: config.subscribed_count ?? 0,
  }
}

/**
 * Enable Web Push notifications.
 * IMPORTANT: Call directly inside a user click/tap gesture so iOS Safari
 * permits `Notification.requestPermission()`.
 */
export async function enableWebPush(options: {
  deviceLabel?: string
  config?: PushConfig | null
} = {}): Promise<{ subscription: PushSubscription; response: PushSubscribeResponse }> {
  if (needsIosHomeScreenForPush()) {
    throw new Error('请先通过 Safari「添加到主屏幕」后从桌面打开，即可开启 iPhone 锁屏通知')
  }
  if (!isWebPushSupported()) {
    throw new Error('当前浏览器不支持 Web Push 推送通知。')
  }

  let permission = Notification.permission
  if (permission === 'default') {
    permission = await Notification.requestPermission()
  }
  if (permission !== 'granted') {
    throw new Error('通知权限未开启，请在系统或浏览器设置中允许 LearnGraph 发送通知。')
  }

  const config = options.config ?? (await getPushConfig())
  if (!config.enabled || !config.public_key) {
    throw new Error('服务端尚未启用 Web Push 推送服务。')
  }

  const registration = await resolveServiceWorkerRegistration()
  if (!registration?.pushManager) {
    throw new Error('Service Worker 尚未就绪，请刷新页面后重试。')
  }

  const expectedKeyBytes = urlBase64ToUint8Array(config.public_key)
  let subscription = await registration.pushManager.getSubscription()
  let createdNewSubscription = false

  if (subscription) {
    const existingKeyBytes = extractApplicationServerKeyBytes(subscription)
    if (existingKeyBytes && !areUint8ArraysEqual(existingKeyBytes, expectedKeyBytes)) {
      await subscription.unsubscribe().catch(() => undefined)
      subscription = null
    }
  }

  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKeyBytes,
    })
    createdNewSubscription = true
  }

  try {
    const keys = extractSubscriptionKeys(subscription)
    const response = await subscribePush({
      endpoint: subscription.endpoint,
      keys,
      device_label: options.deviceLabel ?? defaultDeviceLabel(),
      user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
    })

    return { subscription, response }
  } catch (error) {
    if (createdNewSubscription) {
      await subscription.unsubscribe().catch(() => undefined)
    }
    throw error
  }
}

export async function disableWebPush(): Promise<PushUnsubscribeResponse> {
  const subscription = await getCurrentPushSubscription()
  const endpoint = subscription?.endpoint
  let response: PushUnsubscribeResponse = { ok: true, subscribed_count: 0 }
  if (endpoint) {
    let shouldUnsubscribeBrowser = true
    try {
      response = await unsubscribePush({ endpoint })
      shouldUnsubscribeBrowser = response.subscribed_count === 0
    } catch {
      // Proceed with local unsubscribe even if server record is already gone.
    }
    if (shouldUnsubscribeBrowser) {
      try {
        await subscription.unsubscribe()
      } catch {
        // Ignore browser unsubscribe errors.
      }
    }
  }
  return response
}

export async function triggerTestWebPush(): Promise<PushTestResponse> {
  return sendPushTest()
}
