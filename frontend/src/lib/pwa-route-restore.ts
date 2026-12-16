import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import type { QueryClient } from "@tanstack/react-query";

import { useAuth } from "@/features/auth/auth-context-value";
import {
  installMobileBackgroundRetention,
  isMobileOrPwaRetentionActive,
} from "@/lib/mobile-background-retention";

const ROUTE_STORAGE_PREFIX = "learngraph:pwa-last-route:v1:";
const SCROLL_STORAGE_KEY = "learngraph:pwa-scroll-positions:v1";

export const PWA_ROUTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PWA_SCROLL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SAVED_SCROLL_ROUTES = 20;
export const SCROLL_SAVE_THROTTLE_MS = 250;
export const SCROLL_AT_BOTTOM_THRESHOLD_PX = 24;
export const SCROLL_RESTORE_MAX_WAIT_MS = 2_500;
export const CONVERSATION_RESTORE_SCROLL_EVENT = "learngraph:conversation-restore-scroll";
export const CONVERSATION_SCROLL_BOTTOM_EVENT = "learngraph:conversation-scroll-bottom";

const VALID_WORKSPACE_ROUTE_SEGMENTS = new Set([
  "chats",
  "home",
  "learning-sessions",
  "learning-plan",
  "learning-report",
  "goals",
  "graphs",
  "capabilities",
  "learn",
  "chat",
  "sources",
  "documents",
  "evidence",
  "practice",
  "memory",
  "reflections",
  "settings",
  "artifacts",
  "schedules",
  "channels",
  "companion",
]);

const SEGMENTS_REQUIRING_CHILD = new Set(["chat", "documents"]);

export interface RememberedWorkspaceRoute {
  path: string;
  updatedAt: number;
}

export interface SavedScrollPosition {
  scrollTop: number;
  atBottom: boolean;
  updatedAt: number;
}

type SavedScrollPositionMap = Record<string, SavedScrollPosition>;

function getStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function routeStorageKey(workspaceId: string): string {
  return `${ROUTE_STORAGE_PREFIX}${encodeURIComponent(workspaceId)}`;
}

function stripHash(route: string): string {
  const hashIndex = route.indexOf("#");
  return hashIndex >= 0 ? route.slice(0, hashIndex) : route;
}

function splitPathnameAndSearch(route: string): { pathname: string; search: string } {
  const withoutHash = stripHash(route);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex < 0) {
    return { pathname: withoutHash, search: "" };
  }
  return {
    pathname: withoutHash.slice(0, queryIndex),
    search: withoutHash.slice(queryIndex),
  };
}

/**
 * Validates that `route` is a legitimate workspace route under
 * `/w/${workspaceId}/...` (excluding `/auth/*`, `/share/*`, traversal paths,
 * and unknown top-level workspace segments).
 */
export function isValidWorkspaceRoute(workspaceId: string, route: string): boolean {
  if (!workspaceId || !route || typeof route !== "string") return false;
  if (route.includes("//") || route.includes("..") || /[\r\n\0]/.test(route)) {
    return false;
  }

  const { pathname } = splitPathnameAndSearch(route);
  if (
    pathname === "/" ||
    pathname.startsWith("/auth/") ||
    pathname === "/auth" ||
    pathname.startsWith("/share/") ||
    pathname === "/share" ||
    pathname === "/login"
  ) {
    return false;
  }

  const prefix = `/w/${workspaceId}/`;
  if (!pathname.startsWith(prefix)) return false;

  const rest = pathname.slice(prefix.length);
  if (!rest) return false;

  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  const primary = segments[0];
  if (!primary || !VALID_WORKSPACE_ROUTE_SEGMENTS.has(primary)) {
    return false;
  }

  if (SEGMENTS_REQUIRING_CHILD.has(primary) && segments.length < 2) {
    return false;
  }

  return true;
}

export function isChatRoutePath(routePath: string): boolean {
  const { pathname } = splitPathnameAndSearch(routePath);
  return /^\/w\/[^/]+\/chat\/[^/]+(?:\/|$)/.test(pathname);
}

export function isDocumentRoutePath(routePath: string): boolean {
  const { pathname } = splitPathnameAndSearch(routePath);
  return /^\/w\/[^/]+\/documents\/[^/]+(?:\/|$)/.test(pathname);
}

export function isSourcesRoutePath(routePath: string): boolean {
  const { pathname } = splitPathnameAndSearch(routePath);
  return /^\/w\/[^/]+\/sources\/?$/.test(pathname);
}

export function isFallbackLandingRoute(workspaceId: string, routePath: string): boolean {
  if (!workspaceId) return false;
  const { pathname } = splitPathnameAndSearch(routePath);
  const normalized = pathname.replace(/\/+$/, "");
  return (
    normalized === `/w/${workspaceId}/chats` ||
    normalized === `/w/${workspaceId}/chat/new`
  );
}

export function isDeepWorkspaceRoute(workspaceId: string, routePath: string): boolean {
  if (!workspaceId) return false;
  const { pathname } = splitPathnameAndSearch(routePath);
  const normalized = pathname.replace(/\/+$/, "");
  const prefix = `/w/${workspaceId}/`;
  if (!normalized.startsWith(prefix)) return false;
  const rest = normalized.slice(prefix.length);
  const segments = rest.split("/").filter(Boolean);
  if (segments.length < 2) return false;
  const [primary, child] = segments;
  if (primary === "chat") return Boolean(child && child !== "new");
  return primary === "documents" || primary === "graphs";
}

export function shouldPreserveSavedRouteOnInitialLanding(
  workspaceId: string,
  nextRoute: string,
  savedRoute: string | null,
): boolean {
  if (!savedRoute) return false;
  return (
    isFallbackLandingRoute(workspaceId, nextRoute) &&
    isDeepWorkspaceRoute(workspaceId, savedRoute)
  );
}

/**
 * Normalizes a route key for scroll & retention tracking.
 * Chat session routes (`/w/:wid/chat/:sessionId`) collapse temporary query
 * rewrites such as `?mode=goal` down to their `pathname` so in-flight
 * restoration and saved entries are never invalidated by query churn.
 */
export function normalizeRouteKey(route: string): string {
  const withoutHash = stripHash(route);
  if (isChatRoutePath(withoutHash)) {
    return splitPathnameAndSearch(withoutHash).pathname;
  }
  return withoutHash;
}

/**
 * Persist the last visited valid workspace route (`pathname + search`) isolated
 * by `workspaceId`.
 */
export function saveLastWorkspaceRoute(
  workspaceId: string,
  route: string,
  now: number = Date.now(),
): boolean {
  const storage = getStorage();
  if (!storage || !isValidWorkspaceRoute(workspaceId, route)) return false;

  const normalized = stripHash(route);
  const record: RememberedWorkspaceRoute = {
    path: normalized,
    updatedAt: now,
  };
  try {
    storage.setItem(routeStorageKey(workspaceId), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the last valid, non-expired workspace route for `workspaceId`.
 * Automatically removes corrupted or expired records.
 */
export function readLastWorkspaceRoute(
  workspaceId: string,
  now: number = Date.now(),
): string | null {
  const storage = getStorage();
  if (!storage || !workspaceId) return null;

  const key = routeStorageKey(workspaceId);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<RememberedWorkspaceRoute> | null;
    if (
      !parsed ||
      typeof parsed.path !== "string" ||
      typeof parsed.updatedAt !== "number" ||
      !Number.isFinite(parsed.updatedAt)
    ) {
      storage.removeItem(key);
      return null;
    }
    if (now - parsed.updatedAt > PWA_ROUTE_TTL_MS) {
      storage.removeItem(key);
      return null;
    }
    if (!isValidWorkspaceRoute(workspaceId, parsed.path)) {
      storage.removeItem(key);
      return null;
    }
    return stripHash(parsed.path);
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage cleanup errors.
    }
    return null;
  }
}

/** Remove remembered route(s) for one workspace or all workspaces. */
export function clearLastWorkspaceRoute(workspaceId?: string): void {
  const storage = getStorage();
  if (!storage) return;

  try {
    if (workspaceId) {
      storage.removeItem(routeStorageKey(workspaceId));
      return;
    }
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(ROUTE_STORAGE_PREFIX)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Non-fatal storage cleanup error.
  }
}

/**
 * Clear the remembered route for `workspaceId` if it points to a deleted or
 * inaccessible resource (e.g. 404/403 session or document) so cold starts
 * never loop into a dead route.
 */
export function clearLastWorkspaceRouteIfMatches(
  workspaceId: string,
  targetPathOrPrefix: string,
  now: number = Date.now(),
): boolean {
  if (!workspaceId || !targetPathOrPrefix) return false;
  const saved = readLastWorkspaceRoute(workspaceId, now);
  if (!saved) return false;

  const savedPathname = splitPathnameAndSearch(saved).pathname;
  const targetPathname = splitPathnameAndSearch(targetPathOrPrefix).pathname;
  if (
    savedPathname === targetPathname ||
    savedPathname.startsWith(`${targetPathname}/`)
  ) {
    clearLastWorkspaceRoute(workspaceId);
    clearSavedScrollPosition(saved);
    return true;
  }
  return false;
}

export interface RootRedirectOptions {
  authenticated: boolean;
  workspaceId: string | null | undefined;
  mustChangePassword: boolean | null | undefined;
  /** Override mobile/PWA detection (primarily for unit tests). */
  mobileOrPwa?: boolean;
  now?: number;
}

/**
 * Computes the destination for `/` (`RootRedirect`).
 * - Desktop (`>= 1024px`, non-PWA) always lands on `/w/:id/chat/new`.
 * - Mobile (`< 1024px`) or PWA Standalone restores the last valid workspace
 *   route if one is remembered and unexpired, falling back to `/w/:id/chat/new`.
 */
export function resolveRootRedirectTarget(options: RootRedirectOptions): string {
  if (options.mustChangePassword) {
    return "/auth/change-password";
  }
  if (!options.authenticated || !options.workspaceId) {
    return "/auth/login";
  }

  const isPhone =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 767px)").matches;
  const fallback = `/w/${options.workspaceId}/${isPhone ? "chats" : "chat/new"}`;
  const shouldRestore = options.mobileOrPwa ?? isMobileOrPwaRetentionActive();
  if (!shouldRestore) {
    return `/w/${options.workspaceId}/chat/new`;
  }

  const saved = readLastWorkspaceRoute(options.workspaceId, options.now);
  if (saved && saved !== "/") {
    return saved;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Scroll position persistence (LRU capped at MAX_SAVED_SCROLL_ROUTES = 20)
// ---------------------------------------------------------------------------

function readScrollMap(now: number = Date.now()): SavedScrollPositionMap {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(SCROLL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: SavedScrollPositionMap = {};
    for (const [routeKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Partial<SavedScrollPosition>;
      if (
        typeof candidate.scrollTop !== "number" ||
        !Number.isFinite(candidate.scrollTop) ||
        candidate.scrollTop < 0 ||
        typeof candidate.atBottom !== "boolean" ||
        typeof candidate.updatedAt !== "number" ||
        !Number.isFinite(candidate.updatedAt)
      ) {
        continue;
      }
      if (now - candidate.updatedAt > PWA_SCROLL_TTL_MS) continue;
      const normalizedKey = normalizeRouteKey(routeKey);
      const existing = result[normalizedKey];
      if (existing && existing.updatedAt >= candidate.updatedAt) continue;
      result[normalizedKey] = {
        scrollTop: Math.round(candidate.scrollTop),
        atBottom: candidate.atBottom,
        updatedAt: candidate.updatedAt,
      };
    }
    return result;
  } catch {
    return {};
  }
}

function writeScrollMap(map: SavedScrollPositionMap): void {
  const storage = getStorage();
  if (!storage) return;

  const entries = Object.entries(map)
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .slice(0, MAX_SAVED_SCROLL_ROUTES);

  const bounded: SavedScrollPositionMap = {};
  for (const [key, value] of entries) {
    bounded[key] = value;
  }

  try {
    if (entries.length === 0) {
      storage.removeItem(SCROLL_STORAGE_KEY);
    } else {
      storage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(bounded));
    }
  } catch {
    // Ignore quota / private browsing errors.
  }
}

export function saveScrollPosition(
  routeKey: string,
  position: { scrollTop: number; atBottom: boolean; updatedAt?: number },
): void {
  const normalized = normalizeRouteKey(routeKey);
  if (!normalized.startsWith("/w/")) return;

  const now = position.updatedAt ?? Date.now();
  const map = readScrollMap(now);
  map[normalized] = {
    scrollTop: Math.max(0, Math.round(position.scrollTop)),
    atBottom: position.atBottom,
    updatedAt: now,
  };
  writeScrollMap(map);
}

export function readSavedScrollPosition(
  routeKey: string,
  now: number = Date.now(),
): SavedScrollPosition | null {
  const normalized = normalizeRouteKey(routeKey);
  if (!normalized.startsWith("/w/")) return null;
  const map = readScrollMap(now);
  return map[normalized] ?? null;
}

export function readAllSavedScrollPositions(
  now: number = Date.now(),
): SavedScrollPositionMap {
  return readScrollMap(now);
}

export function clearSavedScrollPosition(routeKey: string): void {
  const normalized = normalizeRouteKey(routeKey);
  const map = readScrollMap();
  if (!(normalized in map)) return;
  delete map[normalized];
  writeScrollMap(map);
}

export function clearSavedScrollPositions(workspaceId?: string): void {
  const storage = getStorage();
  if (!storage) return;

  if (!workspaceId) {
    try {
      storage.removeItem(SCROLL_STORAGE_KEY);
    } catch {
      // Ignore storage cleanup errors.
    }
    return;
  }

  const prefix = `/w/${workspaceId}/`;
  const map = readScrollMap();
  let changed = false;
  for (const key of Object.keys(map)) {
    if (key.startsWith(prefix)) {
      delete map[key];
      changed = true;
    }
  }
  if (changed) writeScrollMap(map);
}

/**
 * Resolves the primary scroll container for the given workspace route:
 * - Chat pages: `[data-conversation-scroll]`
 * - Chats list tab: `[data-mobile-primary-scroll="chats"]` (fallback `.workspace-main`)
 * - Sources / file library tab: `[data-mobile-primary-scroll="sources"]` -> `.file-library-results` (fallback `.workspace-main`)
 * - Document reader pages: `.document-pdf-surface--continuous` -> `.document-learning-main` (fallback `.workspace-main`)
 * - Other workspace pages: `.workspace-main`
 */
export function resolvePrimaryScrollContainer(routePath: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (isChatRoutePath(routePath)) {
    return document.querySelector<HTMLElement>("[data-conversation-scroll]");
  }
  if (/^\/w\/[^/]+\/chats\/?(?:$|\?)/.test(routePath)) {
    return (
      document.querySelector<HTMLElement>('[data-mobile-primary-scroll="chats"]') ??
      document.querySelector<HTMLElement>(".workspace-main")
    );
  }
  if (isSourcesRoutePath(routePath)) {
    return (
      document.querySelector<HTMLElement>('[data-mobile-primary-scroll="sources"]') ??
      document.querySelector<HTMLElement>(".file-library-results") ??
      document.querySelector<HTMLElement>(".workspace-main")
    );
  }
  if (isDocumentRoutePath(routePath)) {
    return (
      document.querySelector<HTMLElement>(".document-pdf-surface--continuous") ??
      document.querySelector<HTMLElement>(".document-learning-main") ??
      document.querySelector<HTMLElement>(".workspace-main")
    );
  }
  return document.querySelector<HTMLElement>(".workspace-main");
}

export function captureElementScrollPosition(
  element: HTMLElement,
): { scrollTop: number; atBottom: boolean } {
  const scrollTop = Math.max(0, Math.round(element.scrollTop));
  const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight);
  const distanceFromBottom = element.scrollHeight - (element.scrollTop + element.clientHeight);
  const atBottom = maxScroll <= 0 || distanceFromBottom <= SCROLL_AT_BOTTOM_THRESHOLD_PX;
  return { scrollTop, atBottom };
}

export interface RestoreScrollOptions {
  maxWaitMs?: number;
  pollIntervalMs?: number;
  onRestored?: (appliedTop: number) => void;
  onCancelled?: () => void;
}

/**
 * Attempts to restore the saved scroll position for `routeKey` once the primary
 * scroll container has mounted and laid out scrollable content.
 *
 * - Chat routes (`/w/:wid/chat/:sessionId`) are delegated to the chat view's
 *   `anchorMessageId` restorer so pixel-based polling never fights or overwrites
 *   anchor restoration.
 * - Continuous PDF document routes (`.document-pdf-surface--continuous`) are
 *   delegated to `ContinuousPdfPages`'s `{ page, pageFraction }` restorer.
 * - Other workspace routes restore `scrollTop` directly.
 * - Any user `touchstart` or `wheel` event immediately cancels pending
 *   restoration so the app never fights the user's scroll gesture.
 */
export function startScrollPositionRestore(
  routeKey: string,
  options: RestoreScrollOptions = {},
): { active: boolean; cancel: () => void } {
  const normalizedRouteKey = normalizeRouteKey(routeKey);
  if (isChatRoutePath(normalizedRouteKey)) {
    return { active: false, cancel: () => undefined };
  }

  const saved = readSavedScrollPosition(normalizedRouteKey);
  if (!saved || saved.scrollTop <= 0) {
    return { active: false, cancel: () => undefined };
  }

  if (typeof window === "undefined" || typeof document === "undefined") {
    return { active: false, cancel: () => undefined };
  }

  const isDocument = isDocumentRoutePath(normalizedRouteKey);
  if (isDocument && document.querySelector(".document-pdf-surface--continuous")) {
    return { active: false, cancel: () => undefined };
  }

  const maxWaitMs = options.maxWaitMs ?? SCROLL_RESTORE_MAX_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const startedAt = Date.now();
  let finished = false;
  let rafId: number | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let lastMaxScroll = -1;
  let stableCount = 0;

  const cleanup = () => {
    if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    document.removeEventListener("touchstart", cancelOnUserInput, true);
    document.removeEventListener("wheel", cancelOnUserInput, true);
  };

  const cancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
    options.onCancelled?.();
  };

  const cancelOnUserInput = () => {
    cancel();
  };

  const applyRestore = (container: HTMLElement, targetTop: number) => {
    finished = true;
    cleanup();
    container.scrollTop = targetTop;
    options.onRestored?.(targetTop);
  };

  const scheduleNextCheck = () => {
    if (finished) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (finished) return;
      if (typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          attempt();
        });
      } else {
        attempt();
      }
    }, pollIntervalMs);
  };

  const attempt = () => {
    if (finished) return;

    const container = resolvePrimaryScrollContainer(normalizedRouteKey);
    const elapsed = Date.now() - startedAt;

    if (isDocument && container?.classList.contains("document-pdf-surface--continuous")) {
      cancel();
      return;
    }

    if (container) {
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      if (maxScroll >= saved.scrollTop) {
        applyRestore(container, saved.scrollTop);
        return;
      }
      if (maxScroll > 0) {
        if (maxScroll === lastMaxScroll) {
          stableCount += 1;
        } else {
          lastMaxScroll = maxScroll;
          stableCount = 1;
        }
        if (stableCount >= 2 || elapsed >= maxWaitMs) {
          applyRestore(container, Math.min(saved.scrollTop, maxScroll));
          return;
        }
      }
    }

    if (elapsed >= maxWaitMs) {
      cancel();
      return;
    }

    scheduleNextCheck();
  };

  document.addEventListener("touchstart", cancelOnUserInput, { capture: true, passive: true });
  document.addEventListener("wheel", cancelOnUserInput, { capture: true, passive: true });

  if (typeof window.requestAnimationFrame === "function") {
    rafId = window.requestAnimationFrame(() => {
      rafId = null;
      attempt();
    });
  } else {
    attempt();
  }

  return { active: true, cancel };
}

/**
 * App-level mobile/PWA retention bridge:
 * - Persists the active valid workspace route (`pathname + search`, normalized
 *   to `pathname` for chat sessions) per workspace.
 * - Records & restores primary scroll container positions with 250ms throttling
 *   and immediate synchronous flush on backgrounding (`hidden` / `pagehide`).
 * - Coordinates background Query Cache flushing & inactive heavy-cache trimming.
 *
 * Completely inactive on desktop (`>= 1024px`, non-PWA).
 */
export function usePwaMobileRetention(queryClient: QueryClient): void {
  const location = useLocation();
  const auth = useAuth();
  const routeKey = normalizeRouteKey(`${location.pathname}${location.search}`);
  const fromPushNotification = Boolean(
    (location.state as { fromPushNotification?: unknown } | null)?.fromPushNotification,
  );
  const pushNavigationKey = fromPushNotification ? location.key : "";
  const stateRef = useRef({
    authenticated: auth.authenticated,
    workspaceId: auth.workspaceId,
    routeKey,
    previousValidRouteKey: null as string | null,
    skipRouteOverwrite: false,
    flushedInHiddenCycle: false,
    restorePending: false,
    userInteracted: false,
    ignoreScrollUntil: 0,
  });

  stateRef.current.authenticated = auth.authenticated;
  stateRef.current.workspaceId = auth.workspaceId;
  stateRef.current.routeKey = routeKey;

  // 1. Remember active valid workspace route & restore its saved scroll position.
  useEffect(() => {
    if (!isMobileOrPwaRetentionActive()) return;
    if (!auth.authenticated || !auth.workspaceId) return;
    if (!isValidWorkspaceRoute(auth.workspaceId, routeKey)) return;

    const isInitialColdLanding =
      stateRef.current.previousValidRouteKey === null &&
      !stateRef.current.userInteracted;
    const existingSaved = isInitialColdLanding
      ? readLastWorkspaceRoute(auth.workspaceId)
      : null;
    const preserveSavedDeepRoute =
      isInitialColdLanding &&
      shouldPreserveSavedRouteOnInitialLanding(
        auth.workspaceId,
        routeKey,
        existingSaved,
      );

    stateRef.current.previousValidRouteKey = routeKey;
    stateRef.current.skipRouteOverwrite = preserveSavedDeepRoute;
    if (!preserveSavedDeepRoute) {
      saveLastWorkspaceRoute(auth.workspaceId, routeKey);
    }

    stateRef.current.userInteracted = false;
    stateRef.current.restorePending = false;

    const isChat = isChatRoutePath(routeKey);
    if (isChat && fromPushNotification) {
      // Tapping a push notification should always jump straight to the latest
      // message at the bottom instead of restoring an older reading offset.
      clearSavedScrollPosition(routeKey);
      window.dispatchEvent(new CustomEvent(CONVERSATION_SCROLL_BOTTOM_EVENT));
      return;
    }
    if (isChat) {
      // Chat reading position is restored via anchorMessageId in chat-pages.tsx;
      // keep route memory above, but never fight it with pixel scrollTop polling.
      return;
    }

    const restore = startScrollPositionRestore(routeKey, {
      onRestored: () => {
        stateRef.current.restorePending = false;
        // Ignore the synthetic scroll events triggered by programmatic restore.
        stateRef.current.ignoreScrollUntil = Date.now() + 400;
      },
      onCancelled: () => {
        stateRef.current.restorePending = false;
      },
    });
    stateRef.current.restorePending = restore.active;

    return () => {
      restore.cancel();
      stateRef.current.restorePending = false;
    };
  }, [auth.authenticated, auth.workspaceId, fromPushNotification, pushNavigationKey, routeKey]);

  // 2. Throttled scroll tracking + background flush & memory trimming.
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastWrittenAt = 0;

    const cancelThrottle = () => {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
    };

    const flushCurrentRouteAndScroll = () => {
      cancelThrottle();
      if (!isMobileOrPwaRetentionActive()) return;

      const {
        authenticated,
        workspaceId,
        routeKey: activeRoute,
        skipRouteOverwrite,
        flushedInHiddenCycle,
        restorePending,
        userInteracted,
      } = stateRef.current;
      if (!authenticated || !workspaceId) return;
      if (!isValidWorkspaceRoute(workspaceId, activeRoute)) return;

      if (!skipRouteOverwrite || userInteracted) {
        saveLastWorkspaceRoute(workspaceId, activeRoute);
      }

      // Avoid clobbering a clean pre-background scroll position on late pagehide
      // or unmount after visibilitychange:hidden already flushed once.
      if (flushedInHiddenCycle) return;
      if (document.visibilityState === "hidden") {
        stateRef.current.flushedInHiddenCycle = true;
      }

      // Avoid clobbering a saved non-zero position while restore is still
      // waiting for async content and the user has not interacted yet.
      if (restorePending && !userInteracted) return;

      const container = resolvePrimaryScrollContainer(activeRoute);
      if (!container) return;
      if (container.clientHeight <= 0 || container.scrollHeight <= 0) return;
      const snapshot = captureElementScrollPosition(container);
      saveScrollPosition(activeRoute, snapshot);
      lastWrittenAt = Date.now();
    };

    const onUserScrollIntent = () => {
      if (!isMobileOrPwaRetentionActive()) return;
      if (document.visibilityState === "hidden") return;
      stateRef.current.userInteracted = true;
      stateRef.current.skipRouteOverwrite = false;
      stateRef.current.ignoreScrollUntil = 0;
    };

    const onForegroundReset = () => {
      if (document.visibilityState !== "hidden") {
        stateRef.current.flushedInHiddenCycle = false;
      }
    };

    const onScrollCapture = (event: Event) => {
      if (!isMobileOrPwaRetentionActive()) return;
      if (document.visibilityState === "hidden" || stateRef.current.flushedInHiddenCycle) {
        return;
      }
      const { authenticated, workspaceId, routeKey: activeRoute, restorePending, userInteracted, ignoreScrollUntil } =
        stateRef.current;
      if (!authenticated || !workspaceId) return;
      if (!isValidWorkspaceRoute(workspaceId, activeRoute)) return;
      if ((restorePending && !userInteracted) || Date.now() < ignoreScrollUntil) {
        return;
      }

      const container = resolvePrimaryScrollContainer(activeRoute);
      if (!container || event.target !== container) return;

      const now = Date.now();
      const elapsed = now - lastWrittenAt;
      if (elapsed >= SCROLL_SAVE_THROTTLE_MS) {
        cancelThrottle();
        saveScrollPosition(activeRoute, captureElementScrollPosition(container));
        lastWrittenAt = now;
      } else if (throttleTimer === null) {
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          if (document.visibilityState === "hidden" || stateRef.current.flushedInHiddenCycle) {
            return;
          }
          const liveContainer = resolvePrimaryScrollContainer(stateRef.current.routeKey);
          if (!liveContainer) return;
          if (!isValidWorkspaceRoute(stateRef.current.workspaceId ?? "", stateRef.current.routeKey)) {
            return;
          }
          saveScrollPosition(
            stateRef.current.routeKey,
            captureElementScrollPosition(liveContainer),
          );
          lastWrittenAt = Date.now();
        }, SCROLL_SAVE_THROTTLE_MS - elapsed);
      }
    };

    document.addEventListener("scroll", onScrollCapture, { capture: true, passive: true });
    document.addEventListener("touchstart", onUserScrollIntent, { capture: true, passive: true });
    document.addEventListener("wheel", onUserScrollIntent, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onForegroundReset);
    window.addEventListener("pageshow", onForegroundReset);

    const uninstallRetention = installMobileBackgroundRetention({
      queryClient,
      onFlushState: flushCurrentRouteAndScroll,
    });

    return () => {
      if (document.visibilityState !== "hidden" && !stateRef.current.flushedInHiddenCycle) {
        flushCurrentRouteAndScroll();
      }
      cancelThrottle();
      document.removeEventListener("scroll", onScrollCapture, true);
      document.removeEventListener("touchstart", onUserScrollIntent, true);
      document.removeEventListener("wheel", onUserScrollIntent, true);
      document.removeEventListener("visibilitychange", onForegroundReset);
      window.removeEventListener("pageshow", onForegroundReset);
      uninstallRetention();
    };
  }, [queryClient]);
}

export function MobileRetentionBridge({ queryClient }: { queryClient: QueryClient }) {
  usePwaMobileRetention(queryClient);
  return null;
}
