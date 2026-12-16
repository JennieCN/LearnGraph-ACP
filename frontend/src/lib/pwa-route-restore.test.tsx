import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { RootRedirect } from "@/App";

import {
  clearLastWorkspaceRoute,
  clearLastWorkspaceRouteIfMatches,
  CONVERSATION_RESTORE_SCROLL_EVENT,
  isValidWorkspaceRoute,
  MAX_SAVED_SCROLL_ROUTES,
  MobileRetentionBridge,
  normalizeRouteKey,
  PWA_ROUTE_TTL_MS,
  readAllSavedScrollPositions,
  readLastWorkspaceRoute,
  readSavedScrollPosition,
  resolvePrimaryScrollContainer,
  resolveRootRedirectTarget,
  saveLastWorkspaceRoute,
  saveScrollPosition,
  SCROLL_SAVE_THROTTLE_MS,
  startScrollPositionRestore,
} from "./pwa-route-restore";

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

function makeAuthValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
  return {
    authenticated: true,
    restoring: false,
    user: null,
    workspaces: [],
    workspaceId: "ws-1",
    workspaceName: "Personal",
    mustChangePassword: false,
    login: vi.fn(),
    demoLogin: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
    setWorkspaceId: vi.fn(),
    changePassword: vi.fn(),
    ...overrides,
  };
}

function setScrollMetrics(
  element: HTMLElement,
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    value: metrics.scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    value: metrics.clientHeight,
  });
  element.scrollTop = metrics.scrollTop;
}

describe("pwa-route-restore", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove("is-pwa-standalone");
    setMatchMedia({ "(max-width: 1023px)": false, "(display-mode: standalone)": false });
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.classList.remove("is-pwa-standalone");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  describe("route validation & RootRedirect restoration", () => {
    it("accepts valid workspace routes and rejects /auth, /share, cross-workspace, and unknown paths", () => {
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/chat/s-100")).toBe(true);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/documents/file-42?page=3")).toBe(true);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/graphs/g-1?panel=plan")).toBe(true);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/practice")).toBe(true);

      expect(isValidWorkspaceRoute("ws-1", "/auth/login")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/share/abc123")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-2/chat/s-100")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/unknown-page")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/chat")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/w/ws-1/documents")).toBe(false);
      expect(isValidWorkspaceRoute("ws-1", "/")).toBe(false);
    });

    it("restores saved route on mobile (< 1024px) and PWA standalone, but keeps /chat/new on desktop", () => {
      const now = Date.now();
      expect(saveLastWorkspaceRoute("ws-1", "/w/ws-1/chat/sess-42?view=outline", now)).toBe(true);

      // Desktop (>= 1024px, non-PWA) -> always /chat/new
      setMatchMedia({ "(max-width: 1023px)": false, "(display-mode: standalone)": false });
      expect(
        resolveRootRedirectTarget({
          authenticated: true,
          workspaceId: "ws-1",
          mustChangePassword: false,
          now,
        }),
      ).toBe("/w/ws-1/chat/new");

      // Mobile (< 1024px) -> restores saved chat session
      setMatchMedia({ "(max-width: 1023px)": true });
      expect(
        resolveRootRedirectTarget({
          authenticated: true,
          workspaceId: "ws-1",
          mustChangePassword: false,
          now,
        }),
      ).toBe("/w/ws-1/chat/sess-42?view=outline");

      // Wide PWA standalone -> restores saved document route
      setMatchMedia({ "(max-width: 1023px)": false });
      document.documentElement.classList.add("is-pwa-standalone");
      saveLastWorkspaceRoute("ws-1", "/w/ws-1/documents/doc-9", now);
      expect(
        resolveRootRedirectTarget({
          authenticated: true,
          workspaceId: "ws-1",
          mustChangePassword: false,
          now,
        }),
      ).toBe("/w/ws-1/documents/doc-9");
    });

    it("renders RootRedirect to saved route on mobile and to /chat/new on desktop", () => {
      saveLastWorkspaceRoute("ws-1", "/w/ws-1/documents/file-88");

      // Desktop render
      setMatchMedia({ "(max-width: 1023px)": false });
      const desktopView = render(
        <AuthContext.Provider value={makeAuthValue()}>
          <MemoryRouter initialEntries={["/"]}>
            <Routes>
              <Route path="/" element={<RootRedirect />} />
              <Route path="/w/:workspaceId/chat/new" element={<div data-testid="new-chat">New Chat</div>} />
              <Route path="/w/:workspaceId/documents/:fileId" element={<div data-testid="doc-page">Doc 88</div>} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(screen.getByTestId("new-chat")).toBeInTheDocument();
      desktopView.unmount();

      // Mobile render
      setMatchMedia({ "(max-width: 1023px)": true });
      render(
        <AuthContext.Provider value={makeAuthValue()}>
          <MemoryRouter initialEntries={["/"]}>
            <Routes>
              <Route path="/" element={<RootRedirect />} />
              <Route path="/w/:workspaceId/chat/new" element={<div data-testid="new-chat">New Chat</div>} />
              <Route path="/w/:workspaceId/documents/:fileId" element={<div data-testid="doc-page">Doc 88</div>} />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>,
      );
      expect(screen.getByTestId("doc-page")).toBeInTheDocument();
    });

    it("isolates routes per workspace, expires entries after 7 days, and clears deleted/invalid routes", () => {
      const t0 = 1_700_000_000_000;
      saveLastWorkspaceRoute("ws-1", "/w/ws-1/chat/s-1", t0);
      saveLastWorkspaceRoute("ws-2", "/w/ws-2/graphs", t0);

      // Cross-workspace isolation
      expect(readLastWorkspaceRoute("ws-1", t0)).toBe("/w/ws-1/chat/s-1");
      expect(readLastWorkspaceRoute("ws-2", t0)).toBe("/w/ws-2/graphs");
      expect(readLastWorkspaceRoute("ws-3", t0)).toBeNull();

      // Clear deleted session prevents restore loop
      expect(clearLastWorkspaceRouteIfMatches("ws-1", "/w/ws-1/chat/s-1", t0)).toBe(true);
      expect(readLastWorkspaceRoute("ws-1", t0)).toBeNull();
      expect(readLastWorkspaceRoute("ws-2", t0)).toBe("/w/ws-2/graphs");

      // Expired after 7 days
      expect(readLastWorkspaceRoute("ws-2", t0 + PWA_ROUTE_TTL_MS + 1)).toBeNull();
      clearLastWorkspaceRoute();
    });
  });

  describe("scroll position memory & restoration", () => {
    it("enforces an LRU cap of 20 routes", () => {
      const baseTime = 1_700_000_000_000;
      for (let i = 1; i <= 25; i += 1) {
        saveScrollPosition(`/w/ws-1/chat/s-${i}`, {
          scrollTop: i * 100,
          atBottom: false,
          updatedAt: baseTime + i * 1000,
        });
      }

      const all = readAllSavedScrollPositions(baseTime + 30_000);
      expect(Object.keys(all)).toHaveLength(MAX_SAVED_SCROLL_ROUTES);
      // Oldest 5 evicted, newest 20 retained
      expect(all["/w/ws-1/chat/s-1"]).toBeUndefined();
      expect(all["/w/ws-1/chat/s-5"]).toBeUndefined();
      expect(all["/w/ws-1/chat/s-6"]?.scrollTop).toBe(600);
      expect(all["/w/ws-1/chat/s-25"]?.scrollTop).toBe(2500);
    });

    it("does not override stick-to-bottom on chat pages when atBottom === true", () => {
      const scroller = document.createElement("div");
      scroller.setAttribute("data-conversation-scroll", "true");
      setScrollMetrics(scroller, { scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
      document.body.appendChild(scroller);

      const route = "/w/ws-1/chat/s-bottom";
      saveScrollPosition(route, { scrollTop: 1200, atBottom: true });

      const onRestoreEvent = vi.fn();
      window.addEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestoreEvent);

      const handle = startScrollPositionRestore(route);
      expect(handle.active).toBe(false);
      vi.advanceTimersByTime(500);
      expect(onRestoreEvent).not.toHaveBeenCalled();

      window.removeEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestoreEvent);
      scroller.remove();
    });

    it("delegates chat scroll restoration to anchorMessageId instead of pixel-writing scrollTop", () => {
      const scroller = document.createElement("div");
      scroller.setAttribute("data-conversation-scroll", "true");
      setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 2400, clientHeight: 800 });
      const scrollToSpy = vi.fn((options?: ScrollToOptions | number) => {
        if (typeof options === "object" && typeof options?.top === "number") {
          scroller.scrollTop = options.top;
        }
      });
      scroller.scrollTo = scrollToSpy as HTMLElement["scrollTo"];
      document.body.appendChild(scroller);

      const route = "/w/ws-1/chat/s-review";
      saveLastWorkspaceRoute("ws-1", route);
      saveScrollPosition(route, { scrollTop: 640, atBottom: false });

      const events: CustomEvent[] = [];
      const onRestoreEvent = (event: Event) => events.push(event as CustomEvent);
      window.addEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestoreEvent);

      const onRestored = vi.fn();
      const handle = startScrollPositionRestore(route, { onRestored });
      expect(handle.active).toBe(false);

      vi.advanceTimersByTime(200);

      expect(readLastWorkspaceRoute("ws-1")).toBe(route);
      expect(events).toHaveLength(0);
      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(scroller.scrollTop).toBe(0);
      expect(onRestored).not.toHaveBeenCalled();

      window.removeEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestoreEvent);
      scroller.remove();
    });

    it("normalizes chat route keys across ?mode=goal rewrites and preserves retention without resetting", () => {
      expect(normalizeRouteKey("/w/ws-1/chat/s-goal?mode=goal")).toBe("/w/ws-1/chat/s-goal");
      expect(normalizeRouteKey("/w/ws-1/chat/s-goal?mode=goal#top")).toBe("/w/ws-1/chat/s-goal");
      expect(normalizeRouteKey("/w/ws-1/documents/doc-1?page=3")).toBe("/w/ws-1/documents/doc-1?page=3");

      saveScrollPosition("/w/ws-1/chat/s-goal?mode=goal", { scrollTop: 520, atBottom: false });
      expect(readSavedScrollPosition("/w/ws-1/chat/s-goal")?.scrollTop).toBe(520);
      expect(readSavedScrollPosition("/w/ws-1/chat/s-goal?mode=goal&from=home")?.scrollTop).toBe(520);

      setMatchMedia({ "(max-width: 1023px)": true });
      const queryClient = new QueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={["/w/ws-1/chat/s-goal"]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-conversation-scroll="true" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chat/s-goal");

      rerender(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={["/w/ws-1/chat/s-goal?mode=goal"]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-conversation-scroll="true" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chat/s-goal");
    });

    it("resolves /sources to [data-mobile-primary-scroll='sources'] or .file-library-results before .workspace-main", () => {
      const main = document.createElement("main");
      main.className = "workspace-main";
      setScrollMetrics(main, { scrollTop: 0, scrollHeight: 700, clientHeight: 700 });

      const results = document.createElement("div");
      results.className = "file-library-results";
      setScrollMetrics(results, { scrollTop: 0, scrollHeight: 2800, clientHeight: 700 });
      main.appendChild(results);
      document.body.appendChild(main);

      expect(resolvePrimaryScrollContainer("/w/ws-1/sources")).toBe(results);

      const route = "/w/ws-1/sources";
      saveScrollPosition(route, { scrollTop: 610, atBottom: false });
      const handle = startScrollPositionRestore(route);
      expect(handle.active).toBe(true);
      vi.advanceTimersByTime(100);
      expect(results.scrollTop).toBe(610);
      expect(main.scrollTop).toBe(0);

      const explicit = document.createElement("div");
      explicit.setAttribute("data-mobile-primary-scroll", "sources");
      main.appendChild(explicit);
      expect(resolvePrimaryScrollContainer("/w/ws-1/sources")).toBe(explicit);

      main.remove();
    });

    it("resolves /documents/:id to .document-pdf-surface--continuous and skips pixel restore in continuous PDF mode", () => {
      const reader = document.createElement("main");
      reader.className = "document-learning-main";
      setScrollMetrics(reader, { scrollTop: 0, scrollHeight: 4000, clientHeight: 700 });

      const pdfSurface = document.createElement("div");
      pdfSurface.className = "document-pdf-surface document-pdf-surface--continuous";
      setScrollMetrics(pdfSurface, { scrollTop: 0, scrollHeight: 6000, clientHeight: 700 });
      reader.appendChild(pdfSurface);
      document.body.appendChild(reader);

      const docRoute = "/w/ws-1/documents/pdf-continuous";
      expect(resolvePrimaryScrollContainer(docRoute)).toBe(pdfSurface);

      saveScrollPosition(docRoute, { scrollTop: 1800, atBottom: false });
      const onRestored = vi.fn();
      const handle = startScrollPositionRestore(docRoute, { onRestored });
      expect(handle.active).toBe(false);
      vi.advanceTimersByTime(200);
      expect(pdfSurface.scrollTop).toBe(0);
      expect(reader.scrollTop).toBe(0);
      expect(onRestored).not.toHaveBeenCalled();

      reader.remove();
    });

    it("restores scrollTop on non-chat .workspace-main and non-PDF .document-learning-main pages", () => {
      const main = document.createElement("main");
      main.className = "workspace-main";
      setScrollMetrics(main, { scrollTop: 0, scrollHeight: 3000, clientHeight: 700 });
      document.body.appendChild(main);

      const route = "/w/ws-1/practice";
      saveScrollPosition(route, { scrollTop: 920, atBottom: false });

      const handle = startScrollPositionRestore(route);
      expect(handle.active).toBe(true);
      vi.advanceTimersByTime(100);

      expect(main.scrollTop).toBe(920);
      main.remove();

      const reader = document.createElement("main");
      reader.className = "document-learning-main";
      setScrollMetrics(reader, { scrollTop: 0, scrollHeight: 4000, clientHeight: 700 });
      document.body.appendChild(reader);

      const docRoute = "/w/ws-1/documents/md-1";
      saveScrollPosition(docRoute, { scrollTop: 1500, atBottom: false });
      startScrollPositionRestore(docRoute);
      vi.advanceTimersByTime(100);

      expect(reader.scrollTop).toBe(1500);
      reader.remove();
    });

    it("immediately cancels pending restoration when the user touches or wheels", () => {
      // Container starts not yet scrollable (data still loading).
      const scroller = document.createElement("div");
      scroller.className = "file-library-results";
      setScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 700, clientHeight: 700 });
      document.body.appendChild(scroller);

      const route = "/w/ws-1/sources";
      saveScrollPosition(route, { scrollTop: 500, atBottom: false });

      const onCancelled = vi.fn();
      const onRestored = vi.fn();
      startScrollPositionRestore(route, { onCancelled, onRestored });

      // User initiates touch scroll before data arrives.
      document.dispatchEvent(new Event("touchstart", { bubbles: true }));
      expect(onCancelled).toHaveBeenCalledTimes(1);

      // Even after data finishes loading and container becomes tall, we never touch scrollTop.
      setScrollMetrics(scroller, { scrollTop: 120, scrollHeight: 2400, clientHeight: 700 });
      vi.advanceTimersByTime(1000);

      expect(onRestored).not.toHaveBeenCalled();
      expect(scroller.scrollTop).toBe(120);
      scroller.remove();
    });

    it("cancels pending restoration on wheel event as well", () => {
      const main = document.createElement("main");
      main.className = "workspace-main";
      setScrollMetrics(main, { scrollTop: 0, scrollHeight: 600, clientHeight: 600 });
      document.body.appendChild(main);

      const route = "/w/ws-1/sources";
      saveScrollPosition(route, { scrollTop: 400, atBottom: false });

      const onCancelled = vi.fn();
      startScrollPositionRestore(route, { onCancelled });

      document.dispatchEvent(new Event("wheel", { bubbles: true }));
      expect(onCancelled).toHaveBeenCalledTimes(1);

      setScrollMetrics(main, { scrollTop: 50, scrollHeight: 2000, clientHeight: 600 });
      vi.advanceTimersByTime(1000);
      expect(main.scrollTop).toBe(50);
      main.remove();
    });

    it("records throttled scroll and flushes immediately on hidden via MobileRetentionBridge", () => {
      setMatchMedia({ "(max-width: 1023px)": true });
      const queryClient = new QueryClient();

      render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={["/w/ws-1/chat/s-live"]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-conversation-scroll="true" data-testid="chat-scroller" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chat/s-live");

      const scroller = screen.getByTestId("chat-scroller");
      setScrollMetrics(scroller, { scrollTop: 320, scrollHeight: 2000, clientHeight: 700 });
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(SCROLL_SAVE_THROTTLE_MS + 20);

      expect(readSavedScrollPosition("/w/ws-1/chat/s-live")?.scrollTop).toBe(320);
      expect(readSavedScrollPosition("/w/ws-1/chat/s-live")?.atBottom).toBe(false);

      // Scroll further, then background immediately before throttle elapses -> synchronous flush!
      scroller.scrollTop = 780;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));

      expect(readSavedScrollPosition("/w/ws-1/chat/s-live")?.scrollTop).toBe(780);
    });

    it("skips saved scroll restore on push notification chat navigation and requests scroll-to-bottom", () => {
      setMatchMedia({ "(max-width: 1023px)": true });
      const queryClient = new QueryClient();
      const route = "/w/ws-1/chat/s-push";
      saveScrollPosition(route, { scrollTop: 420, atBottom: false });

      const onRestore = vi.fn();
      const onScrollBottom = vi.fn();
      window.addEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestore);
      window.addEventListener("learngraph:conversation-scroll-bottom", onScrollBottom);

      render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={[{ pathname: route, state: { fromPushNotification: true } }]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-conversation-scroll="true" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      vi.advanceTimersByTime(200);
      expect(onRestore).not.toHaveBeenCalled();
      expect(onScrollBottom).toHaveBeenCalledOnce();
      expect(readSavedScrollPosition(route)).toBeNull();

      window.removeEventListener(CONVERSATION_RESTORE_SCROLL_EVENT, onRestore);
      window.removeEventListener("learngraph:conversation-scroll-bottom", onScrollBottom);
    });

    it("does not overwrite a saved /chat/:id or /documents/:id route on initial cold-start landing at /chats, and blocks hidden-cycle scroll clobber", () => {
      setMatchMedia({ "(max-width: 1023px)": true });
      const queryClient = new QueryClient();
      saveLastWorkspaceRoute("ws-1", "/w/ws-1/chat/sess-reading");

      const view = render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={["/w/ws-1/chats"]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-mobile-primary-scroll="chats" data-testid="chats-scroller" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      // Cold-start landing on /chats must NOT clobber the saved /chat/sess-reading route!
      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chat/sess-reading");

      // Even if backgrounded immediately before any user interaction, saved deep route stays intact.
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pagehide"));
      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chat/sess-reading");

      // Once user actually interacts on /chats, saving /chats resumes normally.
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("touchstart", { bubbles: true }));
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(readLastWorkspaceRoute("ws-1")).toBe("/w/ws-1/chats");

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      view.unmount();
    });

    it("ignores synthetic drift scroll events after visibilitychange:hidden and prevents duplicate pagehide overwrite", () => {
      setMatchMedia({ "(max-width: 1023px)": true });
      const queryClient = new QueryClient();

      const view = render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuthValue()}>
            <MemoryRouter initialEntries={["/w/ws-1/sources"]}>
              <MobileRetentionBridge queryClient={queryClient} />
              <div data-mobile-primary-scroll="sources" data-testid="sources-scroller" />
            </MemoryRouter>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      const scroller = screen.getByTestId("sources-scroller");
      setScrollMetrics(scroller, { scrollTop: 940, scrollHeight: 3000, clientHeight: 700 });

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(readSavedScrollPosition("/w/ws-1/sources")?.scrollTop).toBe(940);

      // Simulate iOS WebKit resetting scrollTop to 0 during backgrounding before pagehide fires.
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new Event("pagehide"));
      expect(readSavedScrollPosition("/w/ws-1/sources")?.scrollTop).toBe(940);

      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      view.unmount();
    });
  });
});
