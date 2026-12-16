import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import {
  BookOpenText,
  Brain,
  CalendarDays,
  Cat,
  ChevronRight,
  Compass,
  Gauge,
  Home,
  LogOut,
  MessagesSquare,
  Package,
  RefreshCw,
  Search,
  Settings,
} from "lucide-react";
import { apiClient } from "@/api/client";
import { getProviderBalance, listProviders } from "@/api/providers";
import { listSettings } from "@/api/settings";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import { WebPushDrawerAction } from "@/components/shared/web-push-controls";
import { useAuth } from "@/features/auth/auth-context-value";
import { useCanLogOut } from "@/lib/deployment-profile";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { haptic } from "@/lib/native-bridge";
import { workspaceQueryKey } from "@/lib/query-keys";
import { defaultUserAvatar } from "@/lib/user-avatar";
import { cn } from "@/lib/utils";
import { isLivingAgentExperimentEnabled } from "@/lib/workspace-settings";
import type { ProviderBalance } from "@/types/providers";
import "./mobile-more-sheet.css";

export interface MobileMoreSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  onOpenSearch: () => void;
}

export function MobileMoreSheet({
  open,
  onOpenChange,
  workspaceId,
  onOpenSearch,
}: MobileMoreSheetProps) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { logout, username, avatarUrl, workspaceName } = useAuth();
  const showLogout = useCanLogOut();
  const defaultAvatar = defaultUserAvatar(username);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const settingsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "settings"),
    queryFn: listSettings,
    staleTime: 30_000,
    enabled: open && Boolean(workspaceId),
  });
  const showCompanion =
    !settingsQuery.isError && isLivingAgentExperimentEnabled(settingsQuery.data);

  const providersQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "providers"),
    queryFn: ({ signal }) => listProviders({ signal }),
    staleTime: 60_000,
    retry: false,
    enabled: open && Boolean(workspaceId),
  });

  const quotaProvider =
    providersQuery.data?.find(
      (provider) => provider.enabled && provider.provider_type === "antigravity_acp",
    ) ??
    providersQuery.data?.find(
      (provider) => provider.provider_type === "antigravity_acp",
    ) ??
    providersQuery.data?.find(
      (provider) => provider.enabled && provider.provider_type === "codex_chatgpt",
    );

  const quotaQueryKey = workspaceQueryKey(
    workspaceId,
    "mobile-more-quota",
    quotaProvider?.id ?? "",
  );
  const quotaQuery = useQuery({
    queryKey: quotaQueryKey,
    queryFn: () => getProviderBalance(quotaProvider!.id),
    staleTime: 60_000,
    retry: false,
    enabled: open && Boolean(quotaProvider?.id),
  });

  const refreshQuota = useMutation({
    mutationFn: async () => {
      if (!quotaProvider) return null;
      setRefreshError(null);
      const url = `/providers/${encodeURIComponent(quotaProvider.id)}/balance?refresh=true`;
      return apiClient.get<ProviderBalance>(url);
    },
    onSuccess: (data) => {
      if (data) {
        queryClient.setQueryData(quotaQueryKey, data);
      }
    },
    onError: (err: Error) => {
      setRefreshError(err.message);
    },
  });

  const base = `/w/${workspaceId}`;

  const go = (path: string) => {
    haptic(1);
    onOpenChange(false);
    navigate(`${base}/${path}`);
  };

  const navItems = [
    {
      id: "artifacts",
      label: translateUi("产物", "Artifacts"),
      icon: Package,
      path: "artifacts",
    },
    {
      id: "channels",
      label: translateUi("渠道", "Channels"),
      icon: MessagesSquare,
      path: "channels",
    },
    {
      id: "memory",
      label: translateUi("记忆", "Memory"),
      icon: Brain,
      path: "memory",
    },
    {
      id: "reflections",
      label: translateUi("复盘", "Reflections"),
      icon: BookOpenText,
      path: "reflections",
    },
    {
      id: "schedules",
      label: translateUi("日程", "Schedules"),
      icon: CalendarDays,
      path: "schedules",
    },
    {
      id: "capabilities",
      label: translateUi("能力图谱", "Capabilities"),
      icon: Compass,
      path: "capabilities",
    },
    ...(showCompanion
      ? [
          {
            id: "companion",
            label: translateUi("TA 的一生", "Companion"),
            icon: Cat,
            path: "companion",
          },
        ]
      : []),
    {
      id: "home",
      label: translateUi("工作台概览", "Workspace overview"),
      icon: Home,
      path: "home",
    },
  ];

  const quotaData = quotaQuery.data;
  const usageWindows = quotaData?.usage_windows ?? [];

  return (
    <MobileBottomSheet
      ariaLabel={translateUi("账号与更多功能", "Account and more")}
      bodyClassName="mobile-more-sheet__body"
      initialSnapIndex={0}
      onOpenChange={onOpenChange}
      open={open}
      snapPoints={[0.78, 0.94]}
      title={translateUi("更多", "More")}
    >
      {/* Account header */}
      <div className="mobile-more-sheet__account-card">
        <Avatar className="size-11 shrink-0">
          {avatarUrl ? (
            <AvatarImage
              alt={translateUi("{v0}的头像", "{v0}'s avatar", { v0: String(username) })}
              src={avatarUrl}
            />
          ) : null}
          <AvatarFallback
            className="sidebar-user-avatar text-sm font-semibold"
            data-avatar-tone={defaultAvatar.tone}
          >
            {defaultAvatar.initial}
          </AvatarFallback>
        </Avatar>
        <div className="mobile-more-sheet__account-meta">
          <p className="mobile-more-sheet__account-name">{username}</p>
          <p className="mobile-more-sheet__account-ws">{workspaceName}</p>
        </div>
      </div>

      {/* Real-time Neon / ACP subscription quota */}
      {quotaProvider ? (
        <section
          aria-label={translateUi("实时额度", "Live quota")}
          className="mobile-more-sheet__quota-card"
        >
          <div className="mobile-more-sheet__quota-head">
            <span className="mobile-more-sheet__quota-title">
              <Gauge aria-hidden="true" className="size-4 text-primary" />
              <span>
                {quotaData?.vendor_label ||
                  quotaProvider.display_name ||
                  translateUi("实时额度", "Live quota")}
              </span>
            </span>
            <button
              aria-label={translateUi("刷新额度", "Refresh quota")}
              className="mobile-more-sheet__quota-refresh"
              disabled={refreshQuota.isPending || quotaQuery.isFetching}
              onClick={() => refreshQuota.mutate()}
              type="button"
            >
              <RefreshCw
                aria-hidden="true"
                className={cn(
                  "size-3.5",
                  (refreshQuota.isPending || quotaQuery.isFetching) && "animate-spin",
                )}
              />
            </button>
          </div>
          {quotaQuery.isPending ? (
            <p className="text-xs text-muted-foreground">
              {translateUi("正在读取实时额度…", "Loading live quota…")}
            </p>
          ) : refreshError || quotaQuery.isError ? (
            <p className="text-xs text-muted-foreground">
              {refreshError ||
                (quotaQuery.error instanceof Error
                  ? quotaQuery.error.message
                  : translateUi("暂时无法获取额度", "Quota unavailable right now"))}
            </p>
          ) : usageWindows.length > 0 ? (
            <div className="mobile-more-sheet__quota-windows">
              {usageWindows.map((win) => (
                <div className="mobile-more-sheet__quota-row" key={win.label}>
                  <div className="mobile-more-sheet__quota-row-top">
                    <span className="truncate font-medium text-foreground">
                      {win.label}
                    </span>
                    <span className="font-mono font-semibold text-foreground">
                      {translateUi("已用", "Used")} {win.used_percent.toFixed(0)}%
                    </span>
                  </div>
                  <div className="mobile-more-sheet__quota-bar">
                    <div
                      className={cn(
                        "mobile-more-sheet__quota-fill",
                        win.used_percent >= 90 && "mobile-more-sheet__quota-fill--warn",
                      )}
                      style={{
                        width: `${Math.min(100, Math.max(0, win.used_percent))}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : quotaData ? (
            <p className="text-xs text-muted-foreground">
              {quotaData.is_available
                ? translateUi("额度状态正常", "Quota available")
                : translateUi("配额已耗尽", "Quota exhausted")}
            </p>
          ) : null}
        </section>
      ) : null}

      {/* Global workspace search */}
      <button
        className="mobile-more-sheet__search-btn"
        onClick={() => {
          haptic(1);
          onOpenChange(false);
          onOpenSearch();
        }}
        type="button"
      >
        <Search aria-hidden="true" className="size-4 shrink-0" />
        <span>{translateUi("搜索文件、会话和消息", "Search files, chats, and messages")}</span>
      </button>

      {/* Web push notification control */}
      <WebPushDrawerAction
        onOpenSettings={() => {
          onOpenChange(false);
          navigate(`${base}/settings/general`);
        }}
      />

      {/* Secondary workspace entries */}
      <p className="mobile-more-sheet__section-label">
        {translateUi("工作区功能", "Workspace")}
      </p>
      <div className="mobile-more-sheet__list" role="list">
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <button
              className="mobile-more-sheet__item"
              data-more-entry={item.id}
              key={item.id}
              onClick={() => go(item.path)}
              role="listitem"
              type="button"
            >
              <span aria-hidden="true" className="mobile-more-sheet__item-icon">
                <Icon className="size-4" />
              </span>
              <span className="mobile-more-sheet__item-label">{item.label}</span>
              <ChevronRight
                aria-hidden="true"
                className="mobile-more-sheet__item-chevron size-4"
              />
            </button>
          );
        })}
      </div>

      {/* Settings & account actions */}
      <div className="mobile-more-sheet__list" role="list">
        <button
          className="mobile-more-sheet__item"
          data-more-entry="settings"
          onClick={() => go("settings/general")}
          role="listitem"
          type="button"
        >
          <span aria-hidden="true" className="mobile-more-sheet__item-icon">
            <Settings className="size-4" />
          </span>
          <span className="mobile-more-sheet__item-label">
            {translateUi("设置", "Settings")}
          </span>
          <ChevronRight
            aria-hidden="true"
            className="mobile-more-sheet__item-chevron size-4"
          />
        </button>
        {showLogout ? (
          <button
            className="mobile-more-sheet__item mobile-more-sheet__item--danger"
            data-more-entry="logout"
            onClick={() => {
              haptic(1);
              onOpenChange(false);
              void logout();
            }}
            role="listitem"
            type="button"
          >
            <span aria-hidden="true" className="mobile-more-sheet__item-icon">
              <LogOut className="size-4" />
            </span>
            <span className="mobile-more-sheet__item-label">
              {translateUi("退出登录", "Log out")}
            </span>
          </button>
        ) : null}
      </div>
    </MobileBottomSheet>
  );
}
