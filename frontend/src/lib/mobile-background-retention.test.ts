import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authStore } from "@/api/auth-store";
import {
  hydratePersistedQueryCache,
  startPersistedQueryCache,
} from "@/lib/query-persistence";
import { ConditionalSessionTimeline } from "@/lib/session-timeline-sync";
import type { Message, MessageListPage } from "@/types/sessions";

import {
  installMobileBackgroundRetention,
  isMobileOrPwaRetentionActive,
  isRetainedCoreMetadataQueryKey,
  MOBILE_BACKGROUND_TRIM_DELAY_MS,
  trimInactiveQueriesForBackground,
} from "./mobile-background-retention";

function setMatchMedia(matchesMap: Record<string, boolean>) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: Boolean(matchesMap[query]),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

describe("mobile-background-retention", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove("is-pwa-standalone");
    setVisibility("visible");
    setMatchMedia({ "(max-width: 1023px)": true });
    authStore.setSession({
      accessToken: "retention-token",
      userId: "user-retention",
      workspaceId: "ws-retention",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    authStore.clear();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove("is-pwa-standalone");
    setVisibility("visible");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  it("activates only on mobile viewports (< 1024px) or PWA standalone mode", () => {
    setMatchMedia({ "(max-width: 1023px)": false, "(display-mode: standalone)": false });
    expect(isMobileOrPwaRetentionActive()).toBe(false);

    document.documentElement.classList.add("is-pwa-standalone");
    expect(isMobileOrPwaRetentionActive()).toBe(true);

    document.documentElement.classList.remove("is-pwa-standalone");
    setMatchMedia({ "(max-width: 1023px)": true });
    expect(isMobileOrPwaRetentionActive()).toBe(true);
  });

  it("identifies core metadata query keys to retain", () => {
    expect(isRetainedCoreMetadataQueryKey(["auth-me"])).toBe(true);
    expect(isRetainedCoreMetadataQueryKey(["workspaces"])).toBe(true);
    expect(isRetainedCoreMetadataQueryKey(["deployment-profile"])).toBe(true);
    expect(isRetainedCoreMetadataQueryKey(["identity", "u1", "profile"])).toBe(true);
    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "sessions"])).toBe(true);
    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "settings"])).toBe(true);

    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "messages", "s1"])).toBe(false);
    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "files", "f1"])).toBe(false);
    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "graphs", "g1"])).toBe(false);
    expect(isRetainedCoreMetadataQueryKey(["workspace", "ws-1", "artifacts"])).toBe(false);
  });

  it("flushes persisted cache immediately on hidden, waits 150ms, then trims unobserved heavy caches while keeping active observers and core metadata", () => {
    expect(MOBILE_BACKGROUND_TRIM_DELAY_MS).toBe(150);
    const queryClient = new QueryClient();
    const stopPersist = startPersistedQueryCache(queryClient);
    const onFlushState = vi.fn();
    const uninstall = installMobileBackgroundRetention({
      queryClient,
      onFlushState,
    });

    // Populate core metadata, active observed heavy cache, and unobserved heavy caches.
    const activeMsgKey = ["workspace", "ws-retention", "messages", "s-active"];
    const inactiveMsgKey = ["workspace", "ws-retention", "messages", "s-inactive"];
    const docPreviewKey = ["workspace", "ws-retention", "documents", "doc-1"];
    const graphKey = ["workspace", "ws-retention", "graphs", "g-1"];
    const artifactsKey = ["workspace", "ws-retention", "artifacts", "list"];
    const sessionsKey = ["workspace", "ws-retention", "sessions"];
    const settingsKey = ["workspace", "ws-retention", "settings"];
    const authKey = ["auth-me"];
    const workspacesKey = ["workspaces"];
    const deploymentKey = ["deployment-profile"];

    queryClient.setQueryData(activeMsgKey, [{ id: "m-active" }]);
    queryClient.setQueryData(inactiveMsgKey, [{ id: "m-old" }]);
    queryClient.setQueryData(docPreviewKey, { pages: [1, 2, 3] });
    queryClient.setQueryData(graphKey, { nodes: [1, 2] });
    queryClient.setQueryData(artifactsKey, [{ id: "a1" }]);
    queryClient.setQueryData(sessionsKey, [{ id: "s-active" }]);
    queryClient.setQueryData(settingsKey, [{ key: "theme", value: "light" }]);
    queryClient.setQueryData(authKey, { id: "user-retention" });
    queryClient.setQueryData(workspacesKey, [{ id: "ws-retention" }]);
    queryClient.setQueryData(deploymentKey, { single_user: false });

    // Attach an active observer to the currently visible session's messages.
    const observer = new QueryObserver(queryClient, {
      queryKey: activeMsgKey,
      enabled: false,
    });
    const unsubscribeObserver = observer.subscribe(() => undefined);

    // Transition to hidden: state + persisted cache must flush synchronously right away.
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onFlushState).toHaveBeenCalledTimes(1);

    // Persisted cache must already be written to localStorage before the 650ms debounce.
    const hydratedBeforeTrim = new QueryClient();
    hydratePersistedQueryCache(hydratedBeforeTrim);
    expect(hydratedBeforeTrim.getQueryData(activeMsgKey)).toEqual([{ id: "m-active" }]);
    expect(hydratedBeforeTrim.getQueryData(inactiveMsgKey)).toEqual([{ id: "m-old" }]);

    // Before 150ms grace period elapses, nothing has been trimmed from RAM yet.
    vi.advanceTimersByTime(MOBILE_BACKGROUND_TRIM_DELAY_MS - 50);
    expect(queryClient.getQueryData(inactiveMsgKey)).toEqual([{ id: "m-old" }]);

    // After 150ms still hidden, unobserved heavy caches are evicted.
    vi.advanceTimersByTime(60);
    expect(queryClient.getQueryData(inactiveMsgKey)).toBeUndefined();
    expect(queryClient.getQueryData(docPreviewKey)).toBeUndefined();
    expect(queryClient.getQueryData(graphKey)).toBeUndefined();
    expect(queryClient.getQueryData(artifactsKey)).toBeUndefined();

    // Active observer and core metadata remain intact in RAM.
    expect(queryClient.getQueryData(activeMsgKey)).toEqual([{ id: "m-active" }]);
    expect(queryClient.getQueryData(sessionsKey)).toEqual([{ id: "s-active" }]);
    expect(queryClient.getQueryData(settingsKey)).toEqual([{ key: "theme", value: "light" }]);
    expect(queryClient.getQueryData(authKey)).toEqual({ id: "user-retention" });
    expect(queryClient.getQueryData(workspacesKey)).toEqual([{ id: "ws-retention" }]);
    expect(queryClient.getQueryData(deploymentKey)).toEqual({ single_user: false });

    // Persisted snapshot on disk must still retain the flushed snapshot even after RAM trim.
    const hydratedAfterTrim = new QueryClient();
    hydratePersistedQueryCache(hydratedAfterTrim);
    expect(hydratedAfterTrim.getQueryData(activeMsgKey)).toEqual([{ id: "m-active" }]);
    expect(hydratedAfterTrim.getQueryData(inactiveMsgKey)).toEqual([{ id: "m-old" }]);

    // A subsequent pagehide after RAM trim must NOT overwrite localStorage with the trimmed cache.
    window.dispatchEvent(new Event("pagehide"));
    const hydratedAfterPageHide = new QueryClient();
    hydratePersistedQueryCache(hydratedAfterPageHide);
    expect(hydratedAfterPageHide.getQueryData(inactiveMsgKey)).toEqual([{ id: "m-old" }]);
    expect(hydratedAfterPageHide.getQueryData(graphKey)).toEqual({ nodes: [1, 2] });

    // Returning visible re-enables persistence cleanly.
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    const freshKey = ["workspace", "ws-retention", "graphs", "g-fresh"];
    queryClient.setQueryData(freshKey, { nodes: [9] });
    vi.advanceTimersByTime(1_300);
    const hydratedAfterVisible = new QueryClient();
    hydratePersistedQueryCache(hydratedAfterVisible);
    expect(hydratedAfterVisible.getQueryData(freshKey)).toEqual({ nodes: [9] });

    unsubscribeObserver();
    uninstall();
    stopPersist();
  });

  it("cancels scheduled trim when returning visible before the grace period (e.g. control center)", () => {
    const queryClient = new QueryClient();
    const uninstall = installMobileBackgroundRetention({ queryClient });
    const inactiveMsgKey = ["workspace", "ws-retention", "messages", "s-old"];
    queryClient.setQueryData(inactiveMsgKey, [{ id: "m1" }]);

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(MOBILE_BACKGROUND_TRIM_DELAY_MS - 50);

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5_000);

    expect(queryClient.getQueryData(inactiveMsgKey)).toEqual([{ id: "m1" }]);
    uninstall();
  });

  it("releases in-memory serialized query cache and trims session timeline pages on background trim", async () => {
    const queryClient = new QueryClient();
    const stopPersist = startPersistedQueryCache(queryClient);
    const uninstall = installMobileBackgroundRetention({ queryClient });

    const activeMsgKey = ["workspace", "ws-retention", "messages", "s-heap"];
    const observer = new QueryObserver(queryClient, {
      queryKey: activeMsgKey,
      enabled: false,
    });
    const unsubscribeObserver = observer.subscribe(() => undefined);
    queryClient.setQueryData(activeMsgKey, [{ id: "m1", content: "payload" }]);

    const makeMessage = (id: string) => ({ id, session_id: "s-heap", role: "assistant", content: id, status: "completed", parts: [], version: 1 } as unknown as Message);
    const makePage = (items: Message[], more: boolean): MessageListPage => ({
      items,
      has_more_before: more,
      total_count: 8,
      oldest_id: items[0]?.id ?? null,
      newest_id: items.at(-1)?.id ?? null,
    });

    const getConditional = vi.fn()
      .mockResolvedValueOnce({ data: makePage([makeMessage("m7"), makeMessage("m8")], true), etag: "e4" })
      .mockResolvedValueOnce({ data: makePage([makeMessage("m5"), makeMessage("m6")], true), etag: "e3" })
      .mockResolvedValueOnce({ data: makePage([makeMessage("m3"), makeMessage("m4")], true), etag: "e2" })
      .mockResolvedValueOnce({ data: makePage([makeMessage("m1"), makeMessage("m2")], false), etag: "e1" });

    const timeline = new ConditionalSessionTimeline({ getConditional }, () => "u:ws-retention");
    await timeline.read("s-heap", 2, undefined, [
      makeMessage("m1"), makeMessage("m2"), makeMessage("m3"), makeMessage("m4"),
      makeMessage("m5"), makeMessage("m6"), makeMessage("m7"), makeMessage("m8"),
    ]);
    expect(timeline.cachedPageCount).toBe(4);

    // Hide for >= 150ms: flushes localStorage, releases serialized JSON strings, and trims timeline to 2 pages.
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(MOBILE_BACKGROUND_TRIM_DELAY_MS);

    expect(timeline.cachedPageCount).toBe(2);

    // Returning visible and persisting another query must re-serialize activeMsgKey because its in-memory JSON mirror was released.
    const stringifySpy = vi.spyOn(JSON, "stringify");
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    queryClient.setQueryData(["workspace", "ws-retention", "sessions"], [{ id: "s-heap" }]);
    stringifySpy.mockClear();
    vi.advanceTimersByTime(1_300);

    const activeHash = JSON.stringify(activeMsgKey);
    const reserializedActive = stringifySpy.mock.calls.filter(
      ([arg]) => typeof arg === "object" && arg !== null && "queryHash" in arg && (arg as { queryHash: string }).queryHash === activeHash,
    );
    expect(reserializedActive.length).toBeGreaterThanOrEqual(1);

    unsubscribeObserver();
    uninstall();
    stopPersist();
  });

  it("flushes and trims immediately on pagehide without waiting for debounce", () => {
    const queryClient = new QueryClient();
    const stopPersist = startPersistedQueryCache(queryClient);
    const onFlushState = vi.fn();
    const uninstall = installMobileBackgroundRetention({
      queryClient,
      onFlushState,
    });

    const inactiveGraphKey = ["workspace", "ws-retention", "graphs", "g-2"];
    queryClient.setQueryData(inactiveGraphKey, { nodes: [1] });

    window.dispatchEvent(new Event("pagehide"));

    expect(onFlushState).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(inactiveGraphKey)).toBeUndefined();

    // Persisted before trim.
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(inactiveGraphKey)).toEqual({ nodes: [1] });

    uninstall();
    stopPersist();
  });

  it("stays completely inert on desktop (>= 1024px, non-PWA)", () => {
    setMatchMedia({ "(max-width: 1023px)": false, "(display-mode: standalone)": false });
    const queryClient = new QueryClient();
    const onFlushState = vi.fn();
    const uninstall = installMobileBackgroundRetention({
      queryClient,
      onFlushState,
    });

    const inactiveMsgKey = ["workspace", "ws-retention", "messages", "s-desktop"];
    queryClient.setQueryData(inactiveMsgKey, [{ id: "m-desk" }]);

    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5_000);
    window.dispatchEvent(new Event("pagehide"));

    expect(onFlushState).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(inactiveMsgKey)).toEqual([{ id: "m-desk" }]);
    expect(trimInactiveQueriesForBackground(new QueryClient())).toBe(0);

    uninstall();
  });
});
