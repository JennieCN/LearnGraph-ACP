import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import {
  Folder,
  LoaderCircle,
  MessageSquareText,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  SquarePen,
  Trash2,
} from "lucide-react";
import {
  createProject as createProjectRecord,
  deleteSession as deleteSessionRecord,
  getSessionDeleteImpact,
  listProjects,
  updateSession,
} from "@/api";
import type { SessionScope } from "@/api/session-browser";
import { CreateProjectDialog } from "@/components/layout/create-project-dialog";
import {
  nestSidebarSessions,
  toSidebarSession,
  type SidebarSession,
} from "@/components/layout/session-sidebar-model";
import { useSessionNavigator } from "@/components/layout/use-session-navigator";
import { useContextMenu } from "@/components/shared/context-menu";
import { DeleteImpactDialog } from "@/components/shared/delete-impact-dialog";
import { MobileSwipeRow } from "@/components/shared/mobile-swipe-row";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/features/auth/auth-context-value";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { openMobileMoreSheet, useMobilePullToRefresh } from "@/lib/mobile-shell";
import { haptic } from "@/lib/native-bridge";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  getSessionActivitySnapshot,
  markSessionViewed,
  subscribeSessionActivity,
} from "@/lib/session-activity";
import {
  removeSessionsFromCaches,
  sessionScopeId,
  updateSessionCaches,
} from "@/lib/session-queries";
import { defaultUserAvatar } from "@/lib/user-avatar";
import { cn } from "@/lib/utils";
import type { DeleteImpact } from "@/types/workflow";
import "./mobile-conversations-tab.css";

const WorkspaceSearchDialog = lazy(() =>
  import("@/components/layout/workspace-search-dialog").then((module) => ({
    default: module.WorkspaceSearchDialog,
  })),
);

function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const diffMs = Date.now() - timestamp;
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return translateUi("刚刚", "Now");
  if (diffMin < 60) return translateUi("{v0}分钟前", "{v0}m", { v0: String(diffMin) });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return translateUi("{v0}小时前", "{v0}h", { v0: String(diffHour) });
  const date = new Date(timestamp);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return translateUi("{v0}天前", "{v0}d", { v0: String(diffDay) });
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function MobileConversationsTab() {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { username, avatarUrl } = useAuth();
  const defaultAvatar = defaultUserAvatar(username);
  const contextMenu = useContextMenu();

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{
    session: SidebarSession;
    title: string;
  } | null>(null);
  const [renaming, setRenaming] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<SidebarSession | null>(null);
  const [deleteImpact, setDeleteImpact] = useState<DeleteImpact>();
  const [deleteImpactLoading, setDeleteImpactLoading] = useState(false);
  const [deleteImpactError, setDeleteImpactError] = useState<string>();
  const [deleteConfirming, setDeleteConfirming] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const listContentRef = useRef<HTMLDivElement>(null);

  const sessionActivity = useSyncExternalStore(
    subscribeSessionActivity,
    getSessionActivitySnapshot,
    getSessionActivitySnapshot,
  );

  const projectsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "projects", "mobile-list"),
    queryFn: () => listProjects(false, "recent_activity"),
    staleTime: 30_000,
    enabled: Boolean(workspaceId),
  });

  const projects = projectsQuery.data ?? [];
  const projectMap = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );

  const activeScope = useMemo<SessionScope>(
    () => ({
      roots_only: true,
      pinned_first: true,
      limit: 30,
      ...(selectedProjectId ? { project_id: selectedProjectId } : {}),
    }),
    [selectedProjectId],
  );

  const scopeKey = sessionScopeId(activeScope);
  const navigator = useSessionNavigator(workspaceId);

  useEffect(() => {
    if (!workspaceId) return;
    navigator.activate(activeScope);
    void navigator.load(activeScope, "next");
  }, [activeScope, navigator, workspaceId]);

  const scopeState = navigator.scopes.get(scopeKey);

  const sessions = useMemo(() => {
    const rawItems = scopeState?.data?.pages.flatMap((page) => page.items) ?? [];
    const activeItems = rawItems
      .filter((item) => item.status !== "archived")
      .map((item) => toSidebarSession(item));
    return nestSidebarSessions(activeItems, sessionActivity);
  }, [scopeState?.data, sessionActivity]);

  const pinnedSessions = useMemo(
    () => sessions.filter((session) => session.pinned),
    [sessions],
  );
  const recentSessions = useMemo(
    () => sessions.filter((session) => !session.pinned),
    [sessions],
  );

  const handleRefresh = useCallback(async () => {
    await Promise.allSettled([
      navigator.refetch(),
      projectsQuery.refetch(),
      queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "sessions"),
      }),
    ]);
  }, [navigator, projectsQuery, queryClient, workspaceId]);

  const pullState = useMobilePullToRefresh({
    containerRef: scrollContainerRef,
    contentRef: listContentRef,
    enabled: Boolean(workspaceId),
    onRefresh: handleRefresh,
  });

  const openChat = useCallback(
    (sessionId: string) => {
      haptic(1);
      markSessionViewed(sessionId);
      navigate(`/w/${workspaceId}/chat/${encodeURIComponent(sessionId)}`);
    },
    [navigate, workspaceId],
  );

  const openNewChat = useCallback(() => {
    haptic(1);
    const suffix = selectedProjectId
      ? `?project=${encodeURIComponent(selectedProjectId)}`
      : "";
    navigate(`/w/${workspaceId}/chat/new${suffix}`);
  }, [navigate, selectedProjectId, workspaceId]);

  const togglePin = useCallback(
    async (session: SidebarSession) => {
      try {
        const updated = await updateSession(session.id, { pinned: !session.pinned });
        updateSessionCaches(queryClient, workspaceId, updated);
        toast.success(
          updated.pinned
            ? translateUi("已置顶会话", "Conversation pinned")
            : translateUi("已取消置顶", "Conversation unpinned"),
        );
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : translateUi("操作失败", "Action failed"),
        );
      }
    },
    [queryClient, workspaceId],
  );

  const requestDelete = useCallback(async (session: SidebarSession) => {
    setDeleteTarget(session);
    setDeleteImpact(undefined);
    setDeleteImpactError(undefined);
    setDeleteImpactLoading(true);
    try {
      const impact = await getSessionDeleteImpact(session.id);
      setDeleteImpact(impact);
    } catch (error) {
      setDeleteImpactError(
        error instanceof Error
          ? error.message
          : translateUi("无法加载删除影响", "Failed to load delete impact"),
      );
    } finally {
      setDeleteImpactLoading(false);
    }
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleteConfirming(true);
    try {
      const confirmation = deleteImpact?.confirmation_text ?? deleteTarget.id;
      await deleteSessionRecord(deleteTarget.id, confirmation);
      removeSessionsFromCaches(queryClient, workspaceId, [deleteTarget.id]);
      window.dispatchEvent(
        new CustomEvent("learngraph:sessions-deleted", {
          detail: { workspaceId, sessionIds: [deleteTarget.id], projectIds: [] },
        }),
      );
      toast.success(translateUi("已删除会话", "Conversation deleted"));
      setDeleteTarget(null);
      setDeleteImpact(undefined);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : translateUi("删除失败", "Delete failed"),
      );
    } finally {
      setDeleteConfirming(false);
    }
  }, [deleteImpact?.confirmation_text, deleteTarget, queryClient, workspaceId]);

  const submitRename = useCallback(async () => {
    if (!renameTarget) return;
    const nextTitle = renameTarget.title.trim();
    if (!nextTitle || nextTitle === renameTarget.session.title) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    try {
      const updated = await updateSession(renameTarget.session.id, { title: nextTitle });
      updateSessionCaches(queryClient, workspaceId, updated);
      toast.success(translateUi("已重命名会话", "Conversation renamed"));
      setRenameTarget(null);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : translateUi("重命名失败", "Rename failed"),
      );
    } finally {
      setRenaming(false);
    }
  }, [queryClient, renameTarget, workspaceId]);

  const renderSessionRow = (session: SidebarSession) => {
    const project = session.project_id ? projectMap.get(session.project_id) : undefined;
    const activity = sessionActivity.get(session.id);
    const isRunning = Boolean(activity?.running);
    const hasUnread = Boolean(activity?.unreadCompleted || activity?.unreadError);
    const relativeTime = formatRelativeTime(session.updated_at);

    const swipeActions = [
      {
        key: "pin",
        label: session.pinned
          ? translateUi("取消置顶", "Unpin")
          : translateUi("置顶", "Pin"),
        icon: session.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />,
        tone: "primary" as const,
        onClick: () => void togglePin(session),
      },
      {
        key: "delete",
        label: translateUi("删除", "Delete"),
        icon: <Trash2 className="size-4" />,
        tone: "danger" as const,
        onClick: () => void requestDelete(session),
      },
    ];

    const menuBind = contextMenu.bind({
      kind: "session",
      id: session.id,
      title: session.title,
      actions: () => [
        {
          id: "pin",
          label: session.pinned
            ? translateUi("取消置顶", "Unpin")
            : translateUi("置顶", "Pin"),
          icon: session.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />,
          run: () => void togglePin(session),
        },
        {
          id: "rename",
          label: translateUi("重命名", "Rename"),
          icon: <Pencil className="size-4" />,
          run: () => setRenameTarget({ session, title: session.title }),
        },
        {
          id: "delete",
          label: translateUi("删除", "Delete"),
          icon: <Trash2 className="size-4" />,
          destructive: true,
          run: () => void requestDelete(session),
        },
      ],
    });

    return (
      <MobileSwipeRow actions={swipeActions} key={session.id}>
        <button
          className="mobile-chats-tab__row"
          data-session-id={session.id}
          onClick={() => openChat(session.id)}
          type="button"
          {...menuBind}
        >
          <span
            aria-hidden="true"
            className={cn(
              "mobile-chats-tab__row-avatar",
              session.pinned && "mobile-chats-tab__row-avatar--pinned",
            )}
          >
            {isRunning ? (
              <LoaderCircle className="size-4.5 animate-spin" />
            ) : session.pinned ? (
              <Pin className="size-4" />
            ) : (
              <MessageSquareText className="size-4.5" />
            )}
            {hasUnread ? <span className="mobile-chats-tab__row-dot" /> : null}
          </span>
          <span className="mobile-chats-tab__row-main">
            <span className="mobile-chats-tab__row-top">
              <span className="mobile-chats-tab__row-title">{session.title}</span>
              {relativeTime ? (
                <span className="mobile-chats-tab__row-time">{relativeTime}</span>
              ) : null}
            </span>
            <span className="mobile-chats-tab__row-sub">
              {project ? (
                <>
                  <Folder aria-hidden="true" className="size-3 shrink-0" />
                  <span className="truncate">{project.title}</span>
                </>
              ) : isRunning ? (
                <span>{translateUi("正在生成回答…", "Generating response…")}</span>
              ) : (
                <span>{translateUi("未分组对话", "General conversation")}</span>
              )}
            </span>
          </span>
        </button>
      </MobileSwipeRow>
    );
  };

  const isLoadingInitial = Boolean(scopeState?.isPending && sessions.length === 0);

  return (
    <section
      aria-label={translateUi("对话列表", "Conversations")}
      className="mobile-chats-tab"
    >
      <header className="mobile-chats-tab__header" data-ios-lock-touch="true">
        <h1 className="mobile-chats-tab__title">{translateUi("对话", "Chats")}</h1>
        <div className="mobile-chats-tab__header-actions">
          <button
            aria-label={translateUi("搜索文件、会话和消息", "Search files, chats, and messages")}
            className="mobile-chats-tab__icon-btn"
            onClick={() => {
              haptic(1);
              setSearchOpen(true);
            }}
            type="button"
          >
            <Search aria-hidden="true" className="size-5" />
          </button>
          <button
            aria-label={translateUi("新建对话", "New chat")}
            className="mobile-chats-tab__icon-btn"
            onClick={openNewChat}
            type="button"
          >
            <SquarePen aria-hidden="true" className="size-5" />
          </button>
          <button
            aria-label={translateUi("账号与更多", "Account and more")}
            className="mobile-chats-tab__avatar-btn"
            onClick={() => {
              haptic(1);
              openMobileMoreSheet();
            }}
            type="button"
          >
            <Avatar className="size-8">
              {avatarUrl ? (
                <AvatarImage
                  alt={translateUi("{v0}的头像", "{v0}'s avatar", {
                    v0: String(username),
                  })}
                  src={avatarUrl}
                />
              ) : null}
              <AvatarFallback
                className="sidebar-user-avatar text-xs font-semibold"
                data-avatar-tone={defaultAvatar.tone}
              >
                {defaultAvatar.initial}
              </AvatarFallback>
            </Avatar>
          </button>
        </div>
      </header>

      <div
        className="mobile-chats-tab__scroll"
        data-mobile-primary-scroll="chats"
        ref={scrollContainerRef}
      >
        {pullState.phase !== "idle" ? (
          <div
            aria-live="polite"
            className="mobile-chats-tab__pull-indicator"
            role="status"
          >
            <RefreshCw
              aria-hidden="true"
              className={cn(
                "size-3.5",
                pullState.phase === "refreshing" && "animate-spin",
              )}
            />
            <span>
              {pullState.phase === "refreshing"
                ? translateUi("正在同步会话…", "Syncing conversations…")
                : pullState.phase === "ready"
                  ? translateUi("松手刷新", "Release to refresh")
                  : translateUi("下拉刷新", "Pull to refresh")}
            </span>
          </div>
        ) : null}

        <div className="mobile-chats-tab__content" ref={listContentRef}>
          {/* Project filter chips */}
          <div
            aria-label={translateUi("项目筛选", "Project filters")}
            className="mobile-chats-tab__projects"
            role="tablist"
          >
            <button
              aria-selected={selectedProjectId === null}
              className={cn(
                "mobile-chats-tab__chip",
                selectedProjectId === null && "is-active",
              )}
              onClick={() => setSelectedProjectId(null)}
              role="tab"
              type="button"
            >
              {translateUi("全部", "All")}
            </button>
            {projects.map((project) => (
              <button
                aria-selected={selectedProjectId === project.id}
                className={cn(
                  "mobile-chats-tab__chip",
                  selectedProjectId === project.id && "is-active",
                )}
                key={project.id}
                onClick={() => setSelectedProjectId(project.id)}
                role="tab"
                type="button"
              >
                <Folder aria-hidden="true" className="size-3.5" />
                <span>{project.title}</span>
              </button>
            ))}
            <button
              aria-label={translateUi("新建项目", "New project")}
              className="mobile-chats-tab__chip mobile-chats-tab__chip--add"
              onClick={() => setCreateProjectOpen(true)}
              type="button"
            >
              <Plus aria-hidden="true" className="size-3.5" />
              <span>{translateUi("新建项目", "New project")}</span>
            </button>
          </div>

          {isLoadingInitial ? (
            <div className="space-y-3 px-4 py-3" role="status">
              <div className="h-14 animate-pulse rounded-xl bg-muted/60" />
              <div className="h-14 animate-pulse rounded-xl bg-muted/50" />
              <div className="h-14 animate-pulse rounded-xl bg-muted/40" />
            </div>
          ) : sessions.length === 0 ? (
            <div className="mobile-chats-tab__empty">
              <MessageSquareText aria-hidden="true" className="size-10 opacity-35" />
              <p className="text-sm font-medium text-foreground">
                {selectedProjectId
                  ? translateUi("该项目下还没有对话", "No conversations in this project yet")
                  : translateUi("还没有历史对话", "No conversations yet")}
              </p>
              <p className="text-xs text-muted-foreground">
                {translateUi("点击下方按钮发起一次新对话", "Tap below to start a new conversation")}
              </p>
              <Button className="mt-1" onClick={openNewChat} size="sm">
                <SquarePen className="size-4" />
                {translateUi("新建对话", "New chat")}
              </Button>
            </div>
          ) : (
            <>
              {pinnedSessions.length > 0 ? (
                <div className="mobile-chats-tab__section">
                  <p className="mobile-chats-tab__section-title">
                    {translateUi("置顶对话", "Pinned")}
                  </p>
                  <div className="mobile-chats-tab__list">
                    {pinnedSessions.map(renderSessionRow)}
                  </div>
                </div>
              ) : null}

              {recentSessions.length > 0 ? (
                <div className="mobile-chats-tab__section">
                  <p className="mobile-chats-tab__section-title">
                    {translateUi("最近对话", "Recent")}
                  </p>
                  <div className="mobile-chats-tab__list">
                    {recentSessions.map(renderSessionRow)}
                  </div>
                </div>
              ) : null}

              {scopeState?.hasNextPage ? (
                <div className="mobile-chats-tab__load-more">
                  <Button
                    disabled={scopeState.isFetchingNextPage}
                    onClick={() => void navigator.load(activeScope, "next")}
                    size="sm"
                    variant="ghost"
                  >
                    {scopeState.isFetchingNextPage ? (
                      <>
                        <LoaderCircle className="size-3.5 animate-spin" />
                        {translateUi("加载中…", "Loading…")}
                      </>
                    ) : (
                      translateUi("加载更多对话", "Load more conversations")
                    )}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      {searchOpen ? (
        <Suspense fallback={null}>
          <WorkspaceSearchDialog
            onOpenChange={setSearchOpen}
            open
            workspaceId={workspaceId}
          />
        </Suspense>
      ) : null}

      {createProjectOpen ? (
        <CreateProjectDialog
          onClose={() => setCreateProjectOpen(false)}
          onCreate={async (title, localPath) => {
            const created = await createProjectRecord({
              title,
              ...(localPath ? { local_path: localPath } : {}),
            });
            await queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, "projects"),
            });
            return created.id;
          }}
          onCreated={(projectId) => {
            setSelectedProjectId(projectId);
          }}
        />
      ) : null}

      <Dialog
        onOpenChange={(next) => {
          if (!next && !renaming) setRenameTarget(null);
        }}
        open={renameTarget !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{translateUi("重命名会话", "Rename conversation")}</DialogTitle>
            <DialogDescription>
              {translateUi("输入新的会话标题。", "Enter a new title for this conversation.")}
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitRename();
            }}
          >
            <Label htmlFor="mobile-chat-rename-input">
              {translateUi("会话标题", "Conversation title")}
            </Label>
            <Input
              disabled={renaming}
              id="mobile-chat-rename-input"
              onChange={(event) => {
                const value = event.currentTarget.value;
                setRenameTarget((current) =>
                  current ? { ...current, title: value } : null,
                );
              }}
              required
              value={renameTarget?.title ?? ""}
            />
            <DialogFooter>
              <Button
                disabled={renaming}
                onClick={() => setRenameTarget(null)}
                type="button"
                variant="outline"
              >
                {translateUi("取消", "Cancel")}
              </Button>
              <Button
                disabled={
                  renaming ||
                  !renameTarget?.title.trim() ||
                  renameTarget.title.trim() === renameTarget.session.title
                }
                type="submit"
              >
                {renaming ? translateUi("保存中…", "Saving…") : translateUi("保存", "Save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DeleteImpactDialog
        confirmLabel={translateUi("删除会话", "Delete conversation")}
        error={deleteImpactError}
        impact={deleteImpact}
        isConfirming={deleteConfirming}
        isLoading={deleteImpactLoading}
        objectLabel={deleteTarget?.title ?? translateUi("会话", "Conversation")}
        onConfirm={() => void confirmDelete()}
        onOpenChange={(next) => {
          if (!next && !deleteConfirming) {
            setDeleteTarget(null);
            setDeleteImpact(undefined);
            setDeleteImpactError(undefined);
          }
        }}
        open={Boolean(deleteTarget)}
        title={
          deleteTarget
            ? translateUi("永久删除会话「{v0}」？", "Permanently delete conversation “{v0}”?", {
                v0: String(deleteTarget.title),
              })
            : undefined
        }
      />
    </section>
  );
}
