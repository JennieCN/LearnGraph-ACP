import { useEffect, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import { RefreshCw, X } from 'lucide-react'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  applyPendingWebShellUpdate,
  dismissWebShellUpdate,
  getWebShellUpdateSnapshot,
  subscribeWebShellUpdate,
} from '@/lib/web-shell-cache'

/**
 * Non-disruptive bottom pill shown when a newer Service Worker shell is ready.
 * Never reloads mid-stream or mid-practice; the user applies it on tap.
 */
export function WebShellUpdateBanner() {
  useUiLocale()
  const snapshot = useSyncExternalStore(
    subscribeWebShellUpdate,
    getWebShellUpdateSnapshot,
    getWebShellUpdateSnapshot,
  )

  if (!snapshot.hasPendingUpdate) return null

  return (
    <div
      aria-live="polite"
      className="web-shell-update-banner"
      data-testid="web-shell-update-banner"
      role="status"
    >
      <button
        className="web-shell-update-banner__apply"
        onClick={applyPendingWebShellUpdate}
        type="button"
      >
        <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{translateUi('发现新版本，点此更新', 'New version ready — tap to update')}</span>
      </button>
      <button
        aria-label={translateUi('稍后更新', 'Dismiss update banner')}
        className="web-shell-update-banner__dismiss"
        onClick={dismissWebShellUpdate}
        type="button"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  )
}

/**
 * Listens for SPA navigation hints posted by the Service Worker when the user
 * taps a Web Push notification while a window client is already open.
 */
export function ServiceWorkerPushBridge() {
  const navigate = useNavigate()

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.addEventListener !== 'function') return
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null
      if (!data || data.type !== 'learngraph:push-navigate') return
      const url = typeof data.url === 'string' ? data.url.trim() : ''
      if (!url || !url.startsWith('/')) return
      navigate(url, { state: { fromPushNotification: true } })
      const ackPort = event.ports?.[0]
      if (ackPort && typeof ackPort.postMessage === 'function') {
        try {
          ackPort.postMessage({ ok: true })
        } catch {
          // Ignore closed MessageChannel port.
        }
      }
    }
    sw.addEventListener('message', onMessage)
    return () => {
      sw.removeEventListener('message', onMessage)
    }
  }, [navigate])

  return null
}
