import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Gauge, LoaderCircle, RefreshCw } from 'lucide-react'
import { apiClient } from '@/api/client'
import { getProviderBalance } from '@/api/providers'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { workspaceQueryKey } from '@/lib/query-keys'
import type { Provider, ProviderBalance } from '@/types/providers'
import { providerSupportsBalance } from '@/types/providers'
import { Button } from '@/components/ui/button'

export function shouldShowProviderQuotaCard(
  provider: Pick<Provider, 'id' | 'provider_type' | 'base_url' | 'capabilities'> | undefined,
): boolean {
  if (!provider) return false
  if (provider.provider_type === 'antigravity_acp') return true
  if (provider.capabilities?.supports_account_balance === true) return true
  return providerSupportsBalance(provider)
}

function formatResetShort(iso: string | null): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const diffMs = date.getTime() - Date.now()
  if (diffMs <= 0) return translateUi('即将重置', 'Resetting soon')
  const mins = Math.round(diffMs / 60_000)
  if (mins < 60) return translateUi(`${mins}m 后重置`, `Resets in ${mins}m`)
  const hours = Math.floor(mins / 60)
  if (hours < 48) return translateUi(`${hours}h 后重置`, `Resets in ${hours}h`)
  const days = Math.round(hours / 24)
  return translateUi(`${days}d 后重置`, `Resets in ${days}d`)
}

export function ProviderQuotaCard({
  workspaceId,
  provider,
  open,
}: {
  workspaceId: string
  provider: Provider | undefined
  open: boolean
}) {
  useUiLocale()
  const queryClient = useQueryClient()
  const [refreshing, setRefreshing] = useState(false)
  const supported = shouldShowProviderQuotaCard(provider)
  const providerId = provider?.id ?? ''
  const queryKey = workspaceQueryKey(workspaceId, 'provider-balance-quick', providerId)

  const balanceQuery = useQuery({
    queryKey,
    queryFn: () => getProviderBalance(providerId),
    enabled: Boolean(open && supported && providerId),
    staleTime: 60_000,
    retry: false,
  })

  if (!supported || !provider) return null

  const handleRefresh = async () => {
    if (refreshing || !providerId) return
    setRefreshing(true)
    try {
      const next = await apiClient.get<ProviderBalance>(
        `/providers/${encodeURIComponent(providerId)}/balance?refresh=true`,
      )
      queryClient.setQueryData(queryKey, next)
    } catch {
      await balanceQuery.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  const data = balanceQuery.data
  const windows = data?.usage_windows ?? []
  const balances = data?.balance_infos ?? []
  const title =
    provider.provider_type === 'antigravity_acp'
      ? translateUi('Neon 额度窗口', 'Neon Quota')
      : translateUi('账户额度', 'Account Quota')

  return (
    <div
      className="px-2.5 py-2 text-xs"
      data-testid="provider-quota-card"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <Gauge className="size-3.5 text-muted-foreground" />
          <span>{title}</span>
        </span>
        <Button
          aria-label={translateUi('刷新额度', 'Refresh quota')}
          className="h-6 w-6 p-0"
          disabled={refreshing || balanceQuery.isFetching}
          onClick={() => void handleRefresh()}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          {refreshing || balanceQuery.isFetching ? (
            <LoaderCircle className="size-3 animate-spin" />
          ) : (
            <RefreshCw className="size-3" />
          )}
        </Button>
      </div>

      {balanceQuery.isPending ? (
        <div className="flex items-center gap-1.5 py-1 text-[11px] text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin" />
          <span>{translateUi('读取额度中…', 'Loading quota…')}</span>
        </div>
      ) : balanceQuery.isError ? (
        <p className="py-0.5 text-[11px] text-muted-foreground">
          {translateUi('暂时无法获取额度，点右上角重试', 'Unable to load quota. Tap refresh to retry.')}
        </p>
      ) : windows.length > 0 ? (
        <div className="space-y-2">
          {windows.map((win) => {
            const used = Math.max(0, Math.min(100, win.used_percent))
            const remaining = Math.max(0, Math.min(100, Math.round(100 - used)))
            const resetHint = formatResetShort(win.resets_at)
            const toneClass =
              remaining <= 10
                ? 'bg-destructive'
                : remaining <= 25
                  ? 'bg-amber-500'
                  : 'bg-primary'
            return (
              <div className="space-y-1" key={win.label}>
                <div className="flex items-baseline justify-between gap-2 text-[11px]">
                  <span className="truncate font-medium text-foreground">{win.label}</span>
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {translateUi(`剩余 ${remaining}%`, `${remaining}% left`)}
                    {resetHint ? ` · ${resetHint}` : ''}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full transition-all ${toneClass}`}
                    style={{ width: `${remaining}%` }}
                  />
                </div>
              </div>
            )
          })}
        </div>
      ) : balances.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          {balances.map((info) => (
            <span
              className="rounded-md border bg-muted/40 px-2 py-0.5 font-mono tabular-nums text-foreground"
              key={info.currency}
            >
              {info.currency} {info.total_balance}
            </span>
          ))}
        </div>
      ) : data?.notice ? (
        <p className="text-[11px] text-muted-foreground">{data.notice}</p>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          {translateUi('暂无额度窗口数据', 'No quota data available')}
        </p>
      )}
    </div>
  )
}
