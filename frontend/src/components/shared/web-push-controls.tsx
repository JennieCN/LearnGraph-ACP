import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { Bell, BellOff, BellRing, LoaderCircle, Send, Smartphone } from 'lucide-react'
import { toast } from '@/lib/notifications'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  disableWebPush,
  enableWebPush,
  loadWebPushClientState,
  triggerTestWebPush,
  type WebPushClientState,
} from '@/lib/web-push'
import { SectionHeading, Surface } from '@/components/shared/page-elements'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'

interface WebPushStoreSnapshot {
  state: WebPushClientState | null
  loading: boolean
  busy: boolean
  testing: boolean
}

let storeSnapshot: WebPushStoreSnapshot = {
  state: null,
  loading: true,
  busy: false,
  testing: false,
}
let refreshInFlight: Promise<void> | null = null
const storeListeners = new Set<() => void>()

function emitStoreChange() {
  for (const listener of storeListeners) {
    listener()
  }
}

function updateStore(updater: (current: WebPushStoreSnapshot) => WebPushStoreSnapshot) {
  storeSnapshot = updater(storeSnapshot)
  emitStoreChange()
}

function subscribeWebPushStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

function getWebPushStoreSnapshot(): WebPushStoreSnapshot {
  return storeSnapshot
}

async function refreshWebPushStore(options: { silent?: boolean } = {}): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  const silent = Boolean(options.silent)
  if (!silent && !storeSnapshot.state) {
    updateStore((current) => (current.loading ? current : { ...current, loading: true }))
  }
  const pending: Promise<void> = (async () => {
    try {
      const nextState = await loadWebPushClientState()
      updateStore((current) => ({ ...current, state: nextState, loading: false }))
    } finally {
      if (storeSnapshot.loading) {
        updateStore((current) => ({ ...current, loading: false }))
      }
    }
  })().finally(() => {
    if (refreshInFlight === pending) {
      refreshInFlight = null
    }
  })
  refreshInFlight = pending
  return pending
}

/** Reset shared Web Push UI store (for unit tests only). */
export function __resetWebPushStoreForTests() {
  refreshInFlight = null
  storeSnapshot = {
    state: null,
    loading: true,
    busy: false,
    testing: false,
  }
  storeListeners.clear()
}

export function useWebPushState() {
  const snapshot = useSyncExternalStore(
    subscribeWebPushStore,
    getWebPushStoreSnapshot,
    getWebPushStoreSnapshot,
  )

  const refresh = useCallback((options?: { silent?: boolean }) => {
    return refreshWebPushStore(options)
  }, [])

  useEffect(() => {
    void refresh({ silent: Boolean(storeSnapshot.state) })
  }, [refresh])

  const toggle = useCallback(async (nextEnabled: boolean) => {
    if (storeSnapshot.busy) return
    updateStore((current) => ({ ...current, busy: true }))
    try {
      if (nextEnabled) {
        const currentState = storeSnapshot.state
        const { subscription, response } = await enableWebPush({
          config: currentState
            ? {
                enabled: currentState.serverEnabled,
                public_key: currentState.publicKey,
                subscribed_count: currentState.subscribedCount,
              }
            : undefined,
        })
        updateStore((current) => ({
          ...current,
          state: current.state
            ? {
                ...current.state,
                permission: 'granted',
                subscribed: true,
                endpoint: subscription.endpoint,
                subscribedCount: response.subscribed_count,
              }
            : current.state,
        }))
        toast.success(
          translateUi(
            '已开启后台完成推送通知',
            'Background completion notifications enabled',
          ),
        )
      } else {
        const response = await disableWebPush()
        updateStore((current) => ({
          ...current,
          state: current.state
            ? {
                ...current.state,
                subscribed: false,
                endpoint: response.subscribed_count === 0 ? null : current.state.endpoint,
                subscribedCount: response.subscribed_count,
              }
            : current.state,
        }))
        toast.message(
          translateUi(
            '已关闭当前设备的推送通知',
            'Push notifications disabled for this device',
          ),
        )
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : translateUi('更新推送通知失败', 'Failed to update push notifications'),
      )
    } finally {
      updateStore((current) => ({ ...current, busy: false }))
      void refresh({ silent: true })
    }
  }, [refresh])

  const sendTest = useCallback(async () => {
    if (storeSnapshot.testing) return
    updateStore((current) => ({ ...current, testing: true }))
    try {
      const result = await triggerTestWebPush()
      const errorDetail = result.errors?.filter((item) => Boolean(item && item.trim())).join('；')
      if (result.sent > 0) {
        toast.success(
          translateUi(
            `测试通知已发送（送达 ${result.sent} 台设备）`,
            `Test notification sent (${result.sent} device(s))`,
          ),
        )
      } else {
        toast.warning(
          errorDetail
            ? translateUi(
                `测试通知未能送达：${errorDetail}`,
                `Test notification was not delivered: ${errorDetail}`,
              )
            : translateUi(
                '测试通知未能送达，请确认已开启通知权限',
                'Test notification was not delivered. Please check notification permissions.',
              ),
        )
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : translateUi('发送测试通知失败', 'Failed to send test notification'),
      )
    } finally {
      updateStore((current) => ({ ...current, testing: false }))
    }
  }, [])

  return {
    state: snapshot.state,
    loading: snapshot.loading,
    busy: snapshot.busy,
    testing: snapshot.testing,
    refresh,
    toggle,
    sendTest,
  }
}

export function WebPushSettingsCard({ compact = false }: { compact?: boolean }) {
  useUiLocale()
  const { state, loading, busy, testing, toggle, sendTest } = useWebPushState()

  const iosNeedsHomeScreen = Boolean(state?.iosNeedsHomeScreen)
  const supported = Boolean(state?.supported)
  const serverEnabled = Boolean(state?.serverEnabled)
  const subscribed = Boolean(state?.subscribed)
  const permissionDenied = state?.permission === 'denied'

  const switchDisabled =
    loading || busy || iosNeedsHomeScreen || !supported || !serverEnabled || permissionDenied

  const statusBadge = loading
    ? translateUi('检测中…', 'Checking…')
    : iosNeedsHomeScreen
      ? translateUi('需添加到主屏幕', 'Add to Home Screen')
      : !supported
        ? translateUi('暂不支持', 'Unsupported')
        : !serverEnabled
          ? translateUi('服务端未开启', 'Server disabled')
          : permissionDenied
            ? translateUi('权限已拒绝', 'Permission denied')
            : subscribed
              ? translateUi('已开启', 'Enabled')
              : translateUi('未开启', 'Off')

  return (
    <Surface className={compact ? 'p-4' : 'p-5'}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <SectionHeading
            description={translateUi(
              '后台对话生成完成后自动推送到当前设备锁屏通知栏。',
              'Automatically receive lock-screen push notifications when background conversation replies finish.',
            )}
            title={translateUi('后台完成推送通知', 'Background completion push notifications')}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          <Badge variant={subscribed ? 'default' : 'secondary'}>{statusBadge}</Badge>
          <Switch
            aria-label={translateUi('后台完成推送通知', 'Background completion push notifications')}
            checked={subscribed}
            disabled={switchDisabled}
            onCheckedChange={(checked) => void toggle(checked)}
          />
        </div>
      </div>

      {iosNeedsHomeScreen ? (
        <div
          className="mt-3 flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/5 px-3.5 py-2.5 text-xs leading-5 text-amber-800 dark:text-amber-300"
          role="note"
        >
          <Smartphone className="mt-0.5 size-4 shrink-0" />
          <p>
            {translateUi(
              '请先通过 Safari「添加到主屏幕」后从桌面打开，即可开启 iPhone 锁屏通知',
              'Add LearnGraph to your Home Screen from Safari and reopen it there to enable iPhone lock-screen notifications.',
            )}
          </p>
        </div>
      ) : permissionDenied ? (
        <p className="mt-3 text-xs leading-5 text-muted-foreground">
          {translateUi(
            '当前设备已阻止通知权限。请在系统「设置 → 通知」或浏览器站点权限中重新允许通知后刷新本页。',
            'Notifications are currently blocked on this device. Re-enable them in System Settings or browser permissions and reload.',
          )}
        </p>
      ) : !loading && !serverEnabled ? (
        <p className="mt-3 text-xs leading-5 text-muted-foreground">
          {translateUi(
            '当前后端实例尚未配置 Web Push 密钥（VAPID），配置完成后即可一键订阅。',
            'This server instance does not have Web Push (VAPID) configured yet.',
          )}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {subscribed && state?.subscribedCount
            ? translateUi(
                `当前账号已订阅 ${state.subscribedCount} 台设备`,
                `${state.subscribedCount} device(s) subscribed on this account`,
              )
            : translateUi(
                '支持 iOS 16.4+ 主屏幕 PWA 及桌面现代浏览器',
                'Works on iOS 16.4+ Home Screen PWAs and modern desktop browsers',
              )}
        </span>
        <div className="flex items-center gap-2">
          <Button
            disabled={!subscribed || testing || busy}
            onClick={() => void sendTest()}
            size="sm"
            type="button"
            variant="outline"
          >
            {testing ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : (
              <Send className="size-3.5" />
            )}
            {translateUi('发送测试通知', 'Send test notification')}
          </Button>
        </div>
      </div>
    </Surface>
  )
}

export function WebPushDrawerAction({ onOpenSettings }: { onOpenSettings?: () => void }) {
  useUiLocale()
  const { state, loading, busy, testing, toggle, sendTest } = useWebPushState()

  if (loading || !state) return null

  const iosNeedsHomeScreen = state.iosNeedsHomeScreen
  const subscribed = state.subscribed
  const canToggle = !busy && !iosNeedsHomeScreen && state.supported && state.serverEnabled && state.permission !== 'denied'

  return (
    <div className="mt-2 rounded-xl border bg-background/70 px-3 py-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          className="flex min-w-0 flex-1 items-center gap-2 text-left font-medium text-foreground"
          onClick={onOpenSettings}
          type="button"
        >
          {subscribed ? (
            <BellRing className="size-4 shrink-0 text-primary" />
          ) : state.permission === 'denied' ? (
            <BellOff className="size-4 shrink-0 text-muted-foreground" />
          ) : (
            <Bell className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">
            {translateUi('后台完成推送通知', 'Completion push alerts')}
          </span>
        </button>
        <Switch
          aria-label={translateUi('后台完成推送通知', 'Completion push alerts')}
          checked={subscribed}
          disabled={!canToggle}
          onCheckedChange={(checked) => void toggle(checked)}
        />
      </div>
      {iosNeedsHomeScreen ? (
        <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground">
          {translateUi(
            '请先通过 Safari「添加到主屏幕」后从桌面打开，即可开启 iPhone 锁屏通知',
            'Add to Home Screen in Safari to enable iPhone lock-screen notifications.',
          )}
        </p>
      ) : subscribed ? (
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">
            {translateUi('锁屏推送已开启', 'Lock-screen alerts active')}
          </span>
          <Button
            className="h-6 px-2 text-[11px]"
            disabled={testing || busy}
            onClick={() => void sendTest()}
            size="xs"
            type="button"
            variant="outline"
          >
            {testing ? <LoaderCircle className="size-3 animate-spin" /> : <Send className="size-3" />}
            {translateUi('发送测试通知', 'Test')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
