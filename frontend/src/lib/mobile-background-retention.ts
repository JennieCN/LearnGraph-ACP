import type { QueryClient, QueryKey } from "@tanstack/react-query";

import {
  flushPersistedQueryCacheNow,
  releaseInMemorySerializedQueryCache,
  setPersistedQueryCachePaused,
} from "@/lib/query-persistence";
import { trimSessionTimelineCache } from "@/lib/session-timeline-sync";

const MOBILE_VIEWPORT_MEDIA_QUERY = "(max-width: 1023px)";
const STANDALONE_DISPLAY_MEDIA_QUERY = "(display-mode: standalone)";

export const MOBILE_BACKGROUND_TRIM_DELAY_MS = 150;

const RETAINED_TOP_LEVEL_KEYS = new Set([
  "auth",
  "auth-me",
  "auth-sessions",
  "workspaces",
  "workspace-list",
  "sessions",
  "deployment",
  "deployment-profile",
  "settings",
  "identity",
]);

const RETAINED_WORKSPACE_RESOURCES = new Set([
  "auth",
  "workspaces",
  "workspace",
  "sessions",
  "deployment",
  "deployment-profile",
  "settings",
  "native-settings",
  "workspace-settings",
]);

/**
 * Returns `true` when running on a mobile/narrow viewport (`< 1024px`) or inside
 * a standalone PWA shell (`html.is-pwa-standalone` / `display-mode: standalone`
 * / iOS `navigator.standalone`). Desktop browsers (`>= 1024px`, non-PWA) always
 * return `false`.
 */
export function isMobileOrPwaRetentionActive(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (document.documentElement.classList.contains("is-pwa-standalone")) {
    return true;
  }
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia(STANDALONE_DISPLAY_MEDIA_QUERY).matches) {
      return true;
    }
    if (window.matchMedia(MOBILE_VIEWPORT_MEDIA_QUERY).matches) {
      return true;
    }
  }
  return false;
}

/**
 * Identifies lightweight core metadata queries that should remain resident in
 * memory even after background trimming (auth, workspaces, sessions, deployment,
 * settings, and identity-scoped metadata).
 */
export function isRetainedCoreMetadataQueryKey(queryKey: QueryKey): boolean {
  if (!Array.isArray(queryKey) || queryKey.length === 0) return false;
  const first = typeof queryKey[0] === "string" ? queryKey[0].toLowerCase() : "";
  if (!first) return false;

  if (
    RETAINED_TOP_LEVEL_KEYS.has(first) ||
    first.startsWith("auth-") ||
    first.startsWith("deployment-")
  ) {
    return true;
  }

  if (first === "workspace" && typeof queryKey[2] === "string") {
    const resource = queryKey[2].toLowerCase();
    return (
      RETAINED_WORKSPACE_RESOURCES.has(resource) ||
      resource.startsWith("auth-") ||
      resource.startsWith("deployment-")
    );
  }

  return false;
}

/**
 * Evicts unobserved (`getObserversCount() === 0`), non-fetching heavy queries
 * from the React Query cache to shrink WebKit heap footprint while in the
 * background, reducing iOS Jetsam termination likelihood.
 *
 * Active page observers and lightweight core metadata queries are preserved.
 */
export function trimInactiveQueriesForBackground(queryClient: QueryClient): number {
  const cache = queryClient.getQueryCache();
  let removed = 0;

  for (const query of cache.getAll()) {
    if (query.getObserversCount() > 0) continue;
    if (query.state.fetchStatus === "fetching") continue;
    if (isRetainedCoreMetadataQueryKey(query.queryKey)) continue;
    cache.remove(query);
    removed += 1;
  }

  return removed;
}

export interface MobileBackgroundRetentionOptions {
  queryClient: QueryClient;
  /** Synchronously flush route / scroll / transient UI snapshots before trimming. */
  onFlushState?: () => void;
  /** Delay before trimming unobserved queries after `visibilityState === 'hidden'`. */
  trimDelayMs?: number;
}

/**
 * Installs mobile/PWA background retention hooks:
 * 1. Immediately flushes route/scroll state and persisted React Query cache on
 *    `visibilitychange === 'hidden'` and `pagehide`.
 * 2. After a brief hidden grace period (`150ms` by default so trimming runs
 *    before iOS PWA suspends JS in `<1s`, or immediately on `pagehide`),
 *    trims unobserved heavy query caches and releases redundant heap mirrors
 *    while keeping active observers and core metadata intact.
 *
 * Completely inert on desktop (`>= 1024px`, non-PWA).
 */
export function installMobileBackgroundRetention(
  options: MobileBackgroundRetentionOptions,
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  const { queryClient, onFlushState, trimDelayMs = MOBILE_BACKGROUND_TRIM_DELAY_MS } = options;
  let trimTimer: ReturnType<typeof setTimeout> | null = null;
  let flushedWhileHidden = false;
  let trimmedWhileHidden = false;

  const cancelTrimTimer = () => {
    if (trimTimer !== null) {
      clearTimeout(trimTimer);
      trimTimer = null;
    }
  };

  const restorePersistenceOnForeground = () => {
    cancelTrimTimer();
    flushedWhileHidden = false;
    trimmedWhileHidden = false;
    setPersistedQueryCachePaused(queryClient, false);
  };

  const flushAllNow = () => {
    try {
      onFlushState?.();
    } catch {
      // Flushing auxiliary state must never block persisting the query cache.
    }
    flushPersistedQueryCacheNow(queryClient);
  };

  const trimForBackgroundNow = () => {
    trimmedWhileHidden = true;
    setPersistedQueryCachePaused(queryClient, true);
    trimInactiveQueriesForBackground(queryClient);
    releaseInMemorySerializedQueryCache(queryClient);
    trimSessionTimelineCache(2);
  };

  const onVisibilityChange = () => {
    if (!isMobileOrPwaRetentionActive()) {
      restorePersistenceOnForeground();
      return;
    }

    if (document.visibilityState === "hidden") {
      if (!flushedWhileHidden && !trimmedWhileHidden) {
        flushedWhileHidden = true;
        flushAllNow();
      }
      cancelTrimTimer();
      trimTimer = setTimeout(() => {
        trimTimer = null;
        if (document.visibilityState === "hidden" && isMobileOrPwaRetentionActive()) {
          trimForBackgroundNow();
        }
      }, trimDelayMs);
    } else {
      restorePersistenceOnForeground();
    }
  };

  const onPageHide = () => {
    if (!isMobileOrPwaRetentionActive()) return;
    cancelTrimTimer();
    if (trimmedWhileHidden) {
      // Cache was already persisted before background RAM trim; keep persistence
      // paused so pagehide never overwrites localStorage with the trimmed RAM state.
      return;
    }
    if (!flushedWhileHidden) {
      flushedWhileHidden = true;
      flushAllNow();
    }
    trimForBackgroundNow();
  };

  const onPageShow = () => {
    restorePersistenceOnForeground();
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);

  return () => {
    restorePersistenceOnForeground();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
  };
}
