import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { WorkspaceShell } from "@/components/layout/workspace-shell";
import { TooltipProvider } from "@/components/ui/tooltip";
import { abortSessionStream } from "@/lib/session-streams";
import { deferred } from "@/test/async";
import { renderWithProviders } from "@/test/render";
import type { Message, Session } from "@/types/sessions";
import {
  ChatCanvasPage,
  findPersistedUserTwin,
  RECENTLY_CLEARED_SUBMISSION_GUARD_MS,
} from "./chat-pages";
import {
  captureVisibleMessageAnchor,
  CHAT_SCROLL_ANCHOR_MAX_ENTRIES,
  CHAT_SCROLL_ANCHOR_STORAGE_KEY,
  clearChatScrollAnchor,
  readChatScrollAnchor,
  saveChatScrollAnchor,
  useConversationScrollController,
} from "./use-conversation-scroll-controller";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({
    workspaceId: "track1-ws",
    username: "tester",
    workspaceName: "Track1 Workspace",
    effectivePermissions: [],
  }),
}));

function stubViewportMatchMedia(width: number) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => {
      const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
      const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
      let matches = false;
      if (maxMatch) {
        matches = width <= Number(maxMatch[1]);
      } else if (minMatch) {
        matches = width >= Number(minMatch[1]);
      }
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  );
}

function makeMessage(overrides: Partial<Message>): Message {
  return {
    id: "m-1",
    workspace_id: "track1-ws",
    session_id: "sess-1",
    role: "user",
    content: "ok",
    parts: [{ id: "p-1", type: "text", status: "completed", sequence: 0, content: "ok" }],
    status: "completed",
    version: 1,
    parent_message_id: null,
    provider_trace: {},
    created_at: "2026-12-16T00:00:00Z",
    ...overrides,
  } as Message;
}

function makeSession(sessionId: string): Session {
  return {
    id: sessionId,
    workspace_id: "track1-ws",
    title: "测试会话",
    status: "active",
    memory_enabled: true,
    model_snapshot: {},
    context_capsule: {},
    project_id: null,
    graph_id: null,
    goal_id: null,
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
  } as Session;
}

function mockStandardChatApis(
  sessionId: string,
  messages: Message[],
  overrides: {
    onPost?: (path: string, body?: unknown) => Promise<unknown>;
    onPostSse?: () => AsyncGenerator<unknown>;
    queuedTurns?: () => unknown[];
  } = {},
) {
  const session = makeSession(sessionId);

  vi.spyOn(apiClient, "getConditional").mockImplementation((async (
    path: string,
    _etag?: string | null,
    options?: Parameters<typeof apiClient.getConditional>[2],
  ) => ({
    notModified: false,
    etag: null,
    data: await apiClient.get(path, options),
  })) as typeof apiClient.getConditional);

  vi.spyOn(apiClient, "get").mockImplementation(async (path) => {
    if (path === "/providers") {
      return [
        {
          id: "provider-1",
          provider_type: "openai_compatible_chat",
          display_name: "测试模型",
          enabled: true,
          remote_capability: true,
          capabilities: { default_model: "model-1" },
        },
      ];
    }
    if (path === "/providers/provider-1/models") {
      return {
        provider_id: "provider-1",
        status: "ok",
        models: [
          {
            id: "model-1",
            roles: ["llm"],
            enabled: true,
            remote: true,
            streaming: true,
          },
        ],
      };
    }
    if (path === "/settings") {
      return [{ key: "chat.default_response_mode", value: { response_mode: "fast" } }];
    }
    if (path === "/sessions") return [session];
    if (path === `/sessions/${sessionId}`) return session;
    if (path === `/sessions/${sessionId}/messages`) {
      return { items: messages, total_count: messages.length, has_more_before: false };
    }
    if (path === `/sessions/${sessionId}/queued-turns`) {
      return { items: overrides.queuedTurns ? overrides.queuedTurns() : [] };
    }
    if (path === "/stickers/search") return { method: "keyword", total: 0, candidates: [] };
    if (path === "/stickers/pipeline") {
      return { assets: [], packs: [], auto_analyze: false, available: false };
    }
    return [];
  });

  if (overrides.onPost) {
    vi.spyOn(apiClient, "post").mockImplementation((path, body) =>
      overrides.onPost!(path, body),
    );
  }
  if (overrides.onPostSse) {
    vi.spyOn(apiClient, "postSse").mockImplementation(
      overrides.onPostSse as typeof apiClient.postSse,
    );
  }
}

describe("Track 1 regressions", () => {
  const originalMatchMedia = window.matchMedia;
  const originalGetSelection = window.getSelection;
  const domRoots: HTMLElement[] = [];

  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    domRoots.splice(0).forEach((el) => el.remove());
    vi.useRealTimers();
    vi.stubGlobal("matchMedia", originalMatchMedia);
    window.getSelection = originalGetSelection;
    vi.restoreAllMocks();
  });

  describe("1. Phone text selection bar (selectionchange + 350ms tap guard, no scroll dismiss)", () => {
    it("shows fixed mobile selection bar on selectionchange, survives scroll & tap selection-collapse, and quotes into composer on 追问", async () => {
      stubViewportMatchMedia(390);
      const sessionId = `sess-sel-${crypto.randomUUID()}`;
      const messages = [
        makeMessage({
          id: "u-sel-1",
          session_id: sessionId,
          role: "user",
          content: "什么是特征值？",
          parts: [{ id: "pu-1", type: "text", status: "completed", sequence: 0, content: "什么是特征值？" }],
        }),
        makeMessage({
          id: "a-sel-1",
          session_id: sessionId,
          role: "assistant",
          content: "特征值衡量线性变换沿特征向量的伸缩比例。",
          parts: [
            {
              id: "pa-1",
              type: "text",
              status: "completed",
              sequence: 0,
              content: "特征值衡量线性变换沿特征向量的伸缩比例。",
            },
          ],
          parent_message_id: "u-sel-1",
        }),
      ];
      mockStandardChatApis(sessionId, messages);

      const view = renderWithProviders(
        <TooltipProvider>
          <Routes>
            <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
              <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
            </Route>
          </Routes>
        </TooltipProvider>,
        { initialEntries: [`/w/track1-ws/chat/${sessionId}`] },
      );

      try {
        const answerTextEl = await screen.findByText(
          "特征值衡量线性变换沿特征向量的伸缩比例。",
        );
        const textNode = answerTextEl.firstChild!;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, 3); // "特征值"

        let currentSelected = true;
        window.getSelection = vi.fn(() => {
          if (!currentSelected) {
            return {
              rangeCount: 0,
              isCollapsed: true,
              toString: () => "",
              removeAllRanges: vi.fn(),
            } as unknown as Selection;
          }
          return {
            rangeCount: 1,
            isCollapsed: false,
            toString: () => "特征值",
            getRangeAt: () => range,
            removeAllRanges: vi.fn(() => {
              currentSelected = false;
            }),
          } as unknown as Selection;
        });

        // Fire selectionchange and wait past 120ms debounce.
        act(() => {
          document.dispatchEvent(new Event("selectionchange"));
        });
        const bar = await screen.findByTestId("mobile-selection-bar");
        expect(within(bar).getByRole("button", { name: "追问" })).toBeInTheDocument();
        expect(within(bar).getByRole("button", { name: "复制划词文本" })).toBeInTheDocument();
        expect(within(bar).getByRole("button", { name: "取消划词" })).toBeInTheDocument();
        // Desktop floating menu must NOT render on phone.
        expect(view.container.querySelector(".chat-selection-menu")).toBeNull();

        // Micro-scroll on mobile must NOT dismiss the bottom selection bar.
        fireEvent.scroll(window);
        expect(screen.getByTestId("mobile-selection-bar")).toBeInTheDocument();

        // Simulate iOS tap: touchStart sets 350ms guard, browser collapses selection before click fires.
        const followUpBtn = within(bar).getByRole("button", { name: "追问" });
        fireEvent.touchStart(followUpBtn);
        currentSelected = false;
        act(() => {
          document.dispatchEvent(new Event("selectionchange"));
        });
        // Even after debounce fires inside 350ms guard, bar stays alive with snapshot.
        await new Promise((r) => setTimeout(r, 150));
        expect(screen.getByTestId("mobile-selection-bar")).toBeInTheDocument();

        fireEvent.click(followUpBtn);
        const composer = view.container.querySelector<HTMLTextAreaElement>(
          'textarea[name="message"]',
        )!;
        await waitFor(() => expect(composer.value).toContain("> 特征值"));
        expect(screen.queryByTestId("mobile-selection-bar")).not.toBeInTheDocument();
      } finally {
        view.unmount();
      }
    }, 15_000);
  });

  describe("2. Message-ID scroll anchor storage & cold-start / visibility restore", () => {
    it("persists anchors per workspace:session with LRU cap 40 and captures top visible message offset", () => {
      for (let i = 1; i <= 45; i += 1) {
        saveChatScrollAnchor("ws-1", `sess-${i}`, {
          anchorMessageId: `msg-${i}`,
          offsetTopRatio: 0.25,
          offsetPx: 40,
          atBottom: false,
          updatedAt: 1_000 + i,
        });
      }
      const raw = JSON.parse(
        window.localStorage.getItem(CHAT_SCROLL_ANCHOR_STORAGE_KEY) || "{}",
      ) as Record<string, unknown>;
      expect(Object.keys(raw)).toHaveLength(CHAT_SCROLL_ANCHOR_MAX_ENTRIES);
      expect(readChatScrollAnchor("ws-1", "sess-1")).toBeNull();
      expect(readChatScrollAnchor("ws-1", "sess-45")).toMatchObject({
        anchorMessageId: "msg-45",
        offsetPx: 40,
        atBottom: false,
      });

      clearChatScrollAnchor("ws-1", "sess-45");
      expect(readChatScrollAnchor("ws-1", "sess-45")).toBeNull();

      // Test captureVisibleMessageAnchor with scroller + two messages.
      const scroller = document.createElement("div");
      const m1 = document.createElement("div");
      m1.dataset.messageId = "msg-a";
      const m2 = document.createElement("div");
      m2.dataset.messageId = "msg-b";
      scroller.append(m1, m2);
      document.body.append(scroller);
      domRoots.push(scroller);

      Object.defineProperties(scroller, {
        clientHeight: { value: 500 },
        scrollHeight: { value: 2000 },
        scrollTop: { value: 420, writable: true },
      });
      scroller.getBoundingClientRect = () =>
        ({ top: 100, bottom: 600, height: 500, width: 390 } as DOMRect);
      m1.getBoundingClientRect = () =>
        ({ top: -200, bottom: 50, height: 250, width: 390 } as DOMRect);
      m2.getBoundingClientRect = () =>
        ({ top: 40, bottom: 440, height: 400, width: 390 } as DOMRect);

      const captured = captureVisibleMessageAnchor(scroller);
      expect(captured).toEqual({
        anchorMessageId: "msg-b",
        offsetPx: 60,
        offsetTopRatio: 0.15,
        atBottom: false,
        messageHeight: 400,
      });
    });

    it("restores by anchorMessageId in MANUAL_READING without bottom snap, ignores stale pixel restore event, and cancels immediately on user touchstart", () => {
      vi.useFakeTimers();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        return window.setTimeout(() => cb(performance.now()), 16);
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        window.clearTimeout(id);
      });

      const scroller = document.createElement("div");
      const content = document.createElement("div");
      content.className = "chat-messages-content";
      const targetMsg = document.createElement("div");
      targetMsg.dataset.messageId = "msg-target";
      content.append(targetMsg);
      scroller.append(content);
      document.body.append(scroller);
      domRoots.push(scroller);

      let currentScrollTop = 0;
      const contentTopOfTarget = 1200;
      Object.defineProperties(scroller, {
        clientHeight: { value: 500 },
        scrollHeight: { value: 3000 },
        scrollTop: {
          get: () => currentScrollTop,
          set: (v: number) => {
            currentScrollTop = v;
          },
        },
      });
      scroller.getBoundingClientRect = () =>
        ({ top: 0, bottom: 500, height: 500, width: 390 } as DOMRect);
      targetMsg.getBoundingClientRect = () =>
        ({
          top: contentTopOfTarget - currentScrollTop,
          bottom: contentTopOfTarget + 400 - currentScrollTop,
          height: 400,
          width: 390,
        } as DOMRect);

      const hook = renderHook(() => useConversationScrollController());
      act(() => {
        hook.result.current.scrollRef(scroller);
        hook.result.current.contentRef(content);
      });

      // Reset with MANUAL_READING must NOT jump to bottom (2500).
      act(() => {
        hook.result.current.resetConversation({ initialMode: "MANUAL_READING" });
      });
      expect(hook.result.current.mode).toBe("MANUAL_READING");
      expect(currentScrollTop).toBe(0);

      const onRestored = vi.fn();
      act(() => {
        hook.result.current.restoreToMessageAnchor("msg-target", 80, {
          onRestored,
        });
      });

      // Stale pixel restore event from pwa-route-restore must be absorbed, not overwrite scrollTop.
      act(() => {
        window.dispatchEvent(
          new CustomEvent("learngraph:conversation-restore-scroll", {
            cancelable: true,
            detail: { scrollTop: 999, smooth: false },
          }),
        );
      });

      act(() => {
        vi.advanceTimersByTime(150);
      });

      expect(currentScrollTop).toBe(1280);
      expect(hook.result.current.mode).toBe("MANUAL_READING");
      expect(onRestored).toHaveBeenCalledTimes(1);

      // Layout growth after anchor restore must NOT snap back to bottom.
      act(() => {
        hook.result.current.notifyLayoutChanged();
        vi.advanceTimersByTime(50);
      });
      expect(currentScrollTop).toBe(1280);

      // User touchstart during a new restore cancels immediately.
      const onCancelled = vi.fn();
      act(() => {
        hook.result.current.restoreToMessageAnchor("msg-target", 120, {
          onCancelled,
        });
        document.dispatchEvent(new Event("touchstart", { bubbles: true }));
      });
      expect(onCancelled).toHaveBeenCalledTimes(1);
    });

    it("keeps active session (<= 40 rows) untrimmed on hot switch, ignores hidden/pagehide drift scrolls, and preserves reading anchor at 0px drift", async () => {
      stubViewportMatchMedia(390);
      const sessionId = `sess-vis-${crypto.randomUUID()}`;
      const messages: Message[] = [];
      for (let i = 1; i <= 12; i += 1) {
        messages.push(
          makeMessage({
            id: `msg-${i}`,
            session_id: sessionId,
            role: i % 2 === 1 ? "user" : "assistant",
            content: `第 ${i} 条消息内容`,
            parts: [
              {
                id: `p-${i}`,
                type: "text",
                status: "completed",
                sequence: 0,
                content: `第 ${i} 条消息内容`,
              },
            ],
            parent_message_id: i % 2 === 0 ? `msg-${i - 1}` : null,
          }),
        );
      }

      // Seed saved reading anchor at msg-3 (far from tail-6) so cold-start eagerMounts msg-3 ± 2.
      saveChatScrollAnchor("track1-ws", sessionId, {
        anchorMessageId: "msg-3",
        offsetTopRatio: 0.1,
        offsetPx: 20,
        atBottom: false,
      });

      mockStandardChatApis(sessionId, messages);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });

      const view = renderWithProviders(
        <TooltipProvider>
          <Routes>
            <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
              <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
            </Route>
          </Routes>
        </TooltipProvider>,
        { initialEntries: [`/w/track1-ws/chat/${sessionId}`] },
      );

      try {
        // msg-3 (index 2 of 12, outside tail-6) must be eager-mounted immediately via anchor ± 2.
        await screen.findByText("第 3 条消息内容");
        const scroller = view.container.querySelector<HTMLElement>("[data-conversation-scroll]")!;
        expect(scroller).toBeTruthy();

        // Hide document (hot app switch) -> <= 40 rows keeps DOM intact (no backgroundTrimmed reflow).
        act(() => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "hidden",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });

        const msg3Host = view.container.querySelector<HTMLElement>('[data-message-mount-id="msg-3"]');
        const msg8Host = view.container.querySelector<HTMLElement>('[data-message-mount-id="msg-8"]');
        expect(msg3Host).not.toHaveAttribute("data-background-trimmed");
        expect(msg8Host).not.toHaveAttribute("data-background-trimmed");
        expect(screen.getByText("第 3 条消息内容")).toBeInTheDocument();

        // Synthetic scroll while hidden + subsequent pagehide must NOT overwrite saved anchor msg-3.
        Object.defineProperties(scroller, {
          clientHeight: { configurable: true, value: 500 },
          scrollHeight: { configurable: true, value: 2000 },
          scrollTop: { configurable: true, value: 1500, writable: true },
        });
        fireEvent.scroll(scroller);
        act(() => {
          window.dispatchEvent(new Event("pagehide"));
        });
        expect(readChatScrollAnchor("track1-ws", sessionId)?.anchorMessageId).toBe("msg-3");
        expect(readChatScrollAnchor("track1-ws", sessionId)?.atBottom).toBe(false);

        // Return to visible -> drift scroll event during foreground settle must NOT overwrite saved anchor msg-3.
        act(() => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "visible",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        fireEvent.scroll(scroller);

        expect(readChatScrollAnchor("track1-ws", sessionId)?.anchorMessageId).toBe("msg-3");
        expect(readChatScrollAnchor("track1-ws", sessionId)?.atBottom).toBe(false);
      } finally {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        view.unmount();
      }
    }, 15_000);

    it("captures & restores exact mid-message sub-block position inside a 5,200px reply even when earlier content shifts height", () => {
      vi.useFakeTimers();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        return window.setTimeout(() => cb(performance.now()), 16);
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        window.clearTimeout(id);
      });

      const scroller = document.createElement("div");
      const content = document.createElement("div");
      content.className = "chat-messages-content";
      const longMsg = document.createElement("div");
      longMsg.dataset.messageId = "msg-ultra-long";
      const body = document.createElement("div");
      body.setAttribute("data-message-content", "true");

      const h1 = document.createElement("h2");
      h1.textContent = "第一步：问题拆解与前置条件";
      const p1 = document.createElement("p");
      p1.textContent = "前置推导内容...";
      const h2 = document.createElement("h2");
      h2.textContent = "第二步：核心矩阵分解推导";
      const p2 = document.createElement("p");
      p2.textContent = "关键中间步骤推导详情...";
      const h3 = document.createElement("h2");
      h3.textContent = "第三步：边界条件与收敛性证明";
      body.append(h1, p1, h2, p2, h3);
      longMsg.append(body);
      content.append(longMsg);
      scroller.append(content);
      document.body.append(scroller);
      domRoots.push(scroller);

      // User is reading right in the middle of a 5,200px message (between Step 2 & Step 3).
      let currentScrollTop = 2800;
      const msgContentTop = 400;
      let step1ExtraGrowth = 0;
      const scrollerViewportTop = 48;

      const blockLayouts = () => [
        { el: h1, top: msgContentTop + 0, height: 60 },
        { el: p1, top: msgContentTop + 60, height: 2240 + step1ExtraGrowth },
        { el: h2, top: msgContentTop + 2300 + step1ExtraGrowth, height: 60 },
        { el: p2, top: msgContentTop + 2360 + step1ExtraGrowth, height: 1400 },
        { el: h3, top: msgContentTop + 3760 + step1ExtraGrowth, height: 1440 },
      ];

      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 700 },
        scrollHeight: {
          configurable: true,
          get: () => 5800 + step1ExtraGrowth,
        },
        scrollTop: {
          configurable: true,
          get: () => currentScrollTop,
          set: (v: number) => {
            currentScrollTop = v;
          },
        },
      });
      scroller.getBoundingClientRect = () =>
        ({ top: scrollerViewportTop, bottom: scrollerViewportTop + 700, height: 700, width: 390 } as DOMRect);
      longMsg.getBoundingClientRect = () =>
        ({
          top: scrollerViewportTop + msgContentTop - currentScrollTop,
          bottom: scrollerViewportTop + msgContentTop + 5200 + step1ExtraGrowth - currentScrollTop,
          height: 5200 + step1ExtraGrowth,
          width: 390,
        } as DOMRect);
      for (const item of blockLayouts()) {
        const target = item.el;
        target.getBoundingClientRect = () => {
          const live = blockLayouts().find((b) => b.el === target)!;
          return {
            top: scrollerViewportTop + live.top - currentScrollTop,
            bottom: scrollerViewportTop + live.top + live.height - currentScrollTop,
            height: live.height,
            width: 390,
          } as DOMRect;
        };
      }

      // At scrollTop = 2800: msg top = 400 - 2800 = -2400 relative to scroller; p2 top = 2760 - 2800 = -40 relative to scroller.
      const captured = captureVisibleMessageAnchor(scroller);
      expect(captured).toMatchObject({
        anchorMessageId: "msg-ultra-long",
        offsetPx: 2400,
        messageHeight: 5200,
        blockIndex: 3,
        blockTag: "p",
        blockTextHint: "关键中间步骤推导详情...",
        blockOffsetPx: 40,
        atBottom: false,
      });

      // Persist & reload (cold start): Step 1 above grew by +600px (e.g. KaTeX/thinking-chain expansion).
      saveChatScrollAnchor("ws-long", "sess-long", captured!);
      const reloaded = readChatScrollAnchor("ws-long", "sess-long")!;
      step1ExtraGrowth = 600;
      currentScrollTop = 0;

      const hook = renderHook(() => useConversationScrollController());
      act(() => {
        hook.result.current.scrollRef(scroller);
        hook.result.current.contentRef(content);
        hook.result.current.resetConversation({ initialMode: "MANUAL_READING" });
      });

      const onRestored = vi.fn();
      act(() => {
        hook.result.current.restoreToMessageAnchor(reloaded.anchorMessageId, reloaded.offsetPx, {
          offsetTopRatio: reloaded.offsetTopRatio,
          messageHeight: reloaded.messageHeight,
          blockIndex: reloaded.blockIndex,
          blockTag: reloaded.blockTag,
          blockTextHint: reloaded.blockTextHint,
          blockOffsetPx: reloaded.blockOffsetPx,
          onRestored,
        });
      });

      act(() => {
        vi.advanceTimersByTime(250);
      });

      // Exact sub-block restoration lands at 2800 + 600 = 3400 (0px drift on p2 despite +600px growth in Step 1!).
      expect(currentScrollTop).toBe(3400);
      expect(p2.getBoundingClientRect().top - scrollerViewportTop).toBe(-40);
      expect(onRestored).toHaveBeenCalledTimes(1);
    });

    it("waits for LazyStreamdown async chunk expansion from placeholder (80px -> 5,200px) and holds exact alignment across late KaTeX/font growth until touchstart", () => {
      vi.useFakeTimers();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        return window.setTimeout(() => cb(performance.now()), 16);
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        window.clearTimeout(id);
      });

      const scroller = document.createElement("div");
      const content = document.createElement("div");
      content.className = "chat-messages-content";
      const longMsg = document.createElement("div");
      longMsg.dataset.messageId = "msg-lazy-chunk";
      const body = document.createElement("div");
      body.setAttribute("data-message-content", "true");
      longMsg.append(body);
      content.append(longMsg);
      scroller.append(content);
      document.body.append(scroller);
      domRoots.push(scroller);

      let currentScrollTop = 0;
      let chunkLoaded = false;
      let lateGrowthAbove = 0;
      const msgContentTop = 200;

      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 700 },
        scrollHeight: {
          configurable: true,
          get: () => (chunkLoaded ? 5600 + lateGrowthAbove : 820),
        },
        scrollTop: {
          configurable: true,
          get: () => currentScrollTop,
          set: (v: number) => {
            currentScrollTop = v;
          },
        },
      });
      scroller.getBoundingClientRect = () =>
        ({ top: 0, bottom: 700, height: 700, width: 390 } as DOMRect);
      longMsg.getBoundingClientRect = () =>
        ({
          top: msgContentTop + lateGrowthAbove - currentScrollTop,
          bottom:
            msgContentTop +
            lateGrowthAbove +
            (chunkLoaded ? 5200 : 80) -
            currentScrollTop,
          height: chunkLoaded ? 5200 : 80,
          width: 390,
        } as DOMRect);

      const hook = renderHook(() => useConversationScrollController());
      act(() => {
        hook.result.current.scrollRef(scroller);
        hook.result.current.contentRef(content);
        hook.result.current.resetConversation({ initialMode: "MANUAL_READING" });
      });

      const onRestored = vi.fn();
      act(() => {
        hook.result.current.restoreToMessageAnchor("msg-lazy-chunk", 2400, {
          offsetTopRatio: 0.4615,
          messageHeight: 5200,
          blockIndex: 1,
          blockTag: "h2",
          blockTextHint: "第二步：拉格朗日对偶展开",
          blockOffsetPx: 24,
          maxWaitMs: 4_000,
          stableChecks: 2,
          postRestoreHoldMs: 3_000,
          onRestored,
        });
      });

      // Phase 1: 240ms elapsed while LazyStreamdown is still showing an 80px placeholder (clamped maxScrollTop = 120).
      // MUST NOT prematurely finish!
      act(() => {
        vi.advanceTimersByTime(240);
      });
      expect(onRestored).not.toHaveBeenCalled();

      // Phase 2: LazyStreamdown chunk resolves -> real 5,200px DOM + headings mount!
      const h1 = document.createElement("h2");
      h1.textContent = "第一步：原问题建模";
      h1.getBoundingClientRect = () =>
        ({
          top: msgContentTop + lateGrowthAbove - currentScrollTop,
          bottom: msgContentTop + lateGrowthAbove + 60 - currentScrollTop,
          height: 60,
          width: 390,
        } as DOMRect);
      const h2 = document.createElement("h2");
      h2.textContent = "第二步：拉格朗日对偶展开";
      h2.getBoundingClientRect = () =>
        ({
          top: msgContentTop + 2376 + lateGrowthAbove - currentScrollTop,
          bottom: msgContentTop + 2436 + lateGrowthAbove - currentScrollTop,
          height: 60,
          width: 390,
        } as DOMRect);
      body.append(h1, h2);
      chunkLoaded = true;

      act(() => {
        vi.advanceTimersByTime(200);
      });

      // Target: msgContentTop (200) + 2376 + blockOffsetPx (24) = 2600.
      expect(onRestored).toHaveBeenCalledTimes(1);
      expect(currentScrollTop).toBe(2600);
      expect(h2.getBoundingClientRect().top).toBe(-24);

      // Phase 3: Late KaTeX font / lazy upper row expands above by +450px AFTER onRestored.
      // Post-restore hold keeps h2 locked at -24px (0px drift)!
      lateGrowthAbove = 450;
      act(() => {
        hook.result.current.notifyLayoutChanged();
        vi.advanceTimersByTime(40);
      });
      expect(currentScrollTop).toBe(3050);
      expect(h2.getBoundingClientRect().top).toBe(-24);

      // Phase 4: User touches and scrolls -> post-restore hold cancels immediately so we never fight the user.
      act(() => {
        document.dispatchEvent(new Event("touchstart", { bubbles: true }));
        currentScrollTop = 1800;
        hook.result.current.handleScroll();
        vi.advanceTimersByTime(40);
      });
      lateGrowthAbove = 550;
      act(() => {
        hook.result.current.notifyLayoutChanged();
        vi.advanceTimersByTime(40);
      });
      // Compensates +100px from the user's new position (1800 -> 1900), never snapping back to 3150.
      expect(currentScrollTop).toBe(1900);
    });
  });

  describe("3. Duplicate send elimination (all 4 race conditions)", () => {
    it("findPersistedUserTwin never matches older repeated 'ok' messages before optimistic_prior_last_message_id", () => {
      const history: Message[] = [
        makeMessage({ id: "u1", content: "ok", created_at: "2026-12-16T00:00:01Z" }),
        makeMessage({ id: "a1", role: "assistant", content: "r1", created_at: "2026-12-16T00:00:02Z" }),
        makeMessage({ id: "u2", content: "ok", created_at: "2026-12-16T00:00:03Z" }),
        makeMessage({ id: "a2", role: "assistant", content: "r2", created_at: "2026-12-16T00:00:04Z" }),
        makeMessage({ id: "u3", content: "ok", created_at: "2026-12-16T00:00:05Z" }),
        makeMessage({ id: "a3", role: "assistant", content: "r3", created_at: "2026-12-16T00:00:06Z" }),
        makeMessage({ id: "u4", content: "ok", created_at: "2026-12-16T00:00:07Z" }),
        makeMessage({ id: "a4", role: "assistant", content: "r4", created_at: "2026-12-16T00:00:08Z" }),
      ];

      const optimistic5 = makeMessage({
        id: "temp-user-5",
        content: "ok",
        provider_trace: {
          optimistic_prior_last_message_id: "a4",
          optimistic_created_at_ms: Date.parse("2026-12-16T00:01:00Z"),
        },
        created_at: "2026-12-16T00:01:00Z",
      });

      // Before u5 is persisted, MUST NOT match u4!
      expect(findPersistedUserTwin(optimistic5, history)).toBeUndefined();

      // Once u5 is appended after a4, matches u5 accurately!
      const persisted5 = makeMessage({
        id: "u5",
        content: "ok",
        created_at: "2026-12-16T00:01:01Z",
      });
      expect(findPersistedUserTwin(optimistic5, [...history, persisted5])?.id).toBe("u5");
    });

    it("sendDispatchLockRef synchronously blocks rapid double-tap sends so only one request & Idempotency-Key fires", async () => {
      const created = deferred<Session>();
      const sessionId = `sess-lock-${crypto.randomUUID()}`;
      const session = makeSession(sessionId);
      const sseCalls: Array<unknown> = [];

      mockStandardChatApis("new", [], {
        onPost: async (path) => {
          if (path === "/sessions") return created.promise;
          if (path === "/sessions/opening-prompts") return { prompts: [] };
          return {};
        },
        onPostSse: () => {
          sseCalls.push(true);
          return (async function* () {
            yield {
              event: "message.accepted",
              rawData: "",
              data: {
                type: "message.accepted",
                message_id: "a-lock-1",
                payload: { user_message_id: "u-lock-1" },
              },
            };
            yield {
              event: "message.completed",
              rawData: "",
              data: { type: "message.completed", message_id: "a-lock-1" },
            };
          })();
        },
      });

      const view = renderWithProviders(
        <TooltipProvider>
          <Routes>
            <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
              <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
            </Route>
          </Routes>
        </TooltipProvider>,
        { initialEntries: ["/w/track1-ws/chat/new"] },
      );

      try {
        await screen.findByText("极速");
        await waitFor(() =>
          expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
        );

        const composer = view.container.querySelector<HTMLTextAreaElement>(
          'textarea[name="message"]',
        )!;
        fireEvent.change(composer, { target: { value: "只应发送一次" } });

        const form = composer.closest("form")!;
        // Rapid synchronous double-submit while ensureDraftSession is still pending.
        fireEvent.submit(form);
        fireEvent.submit(form);

        await waitFor(() =>
          expect(apiClient.post).toHaveBeenCalledWith(
            "/sessions",
            expect.anything(),
            expect.anything(),
          ),
        );
        await act(async () => {
          created.resolve(session);
        });
        await waitFor(() => expect(sseCalls).toHaveLength(1));
        // Confirm still strictly 1 SSE request after settling.
        await new Promise((r) => setTimeout(r, 60));
        expect(sseCalls).toHaveLength(1);
      } finally {
        abortSessionStream(sessionId);
        await act(async () => {
          created.resolve(session);
        });
        view.unmount();
      }
    }, 15_000);

    it("iOS IME guard blocks delayed WebKit backfill within 1000ms and clears early only for distinct new text", async () => {
      expect(RECENTLY_CLEARED_SUBMISSION_GUARD_MS).toBe(1_000);

      const sessionId = `sess-ime-${crypto.randomUUID()}`;
      mockStandardChatApis(sessionId, [], {
        onPost: async () => ({}),
        onPostSse: () =>
          (async function* () {
            yield {
              event: "message.accepted",
              rawData: "",
              data: {
                type: "message.accepted",
                message_id: "a-ime-1",
                payload: { user_message_id: "u-ime-1" },
              },
            };
            yield {
              event: "message.completed",
              rawData: "",
              data: { type: "message.completed", message_id: "a-ime-1" },
            };
          })(),
      });

      const view = renderWithProviders(
        <TooltipProvider>
          <Routes>
            <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
              <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
            </Route>
          </Routes>
        </TooltipProvider>,
        { initialEntries: [`/w/track1-ws/chat/${sessionId}`] },
      );

      try {
        await screen.findByText("极速");
        await waitFor(() =>
          expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
        );

        const composer = view.container.querySelector<HTMLTextAreaElement>(
          'textarea[name="message"]',
        )!;
        const sentText = "中文输入法测试";
        fireEvent.change(composer, { target: { value: sentText } });
        fireEvent.compositionStart(composer);

        const submitBtn = screen.getByRole("button", { name: "发送消息" });
        fireEvent.click(submitBtn);
        await waitFor(() => expect(composer).toHaveValue(""));

        // Wait 600ms (> old 350ms window, < new 1000ms window): delayed WebKit echo must still be blocked!
        await new Promise((r) => setTimeout(r, 600));
        fireEvent.keyDown(composer, { key: "Enter" });
        fireEvent.compositionEnd(composer, { target: { value: sentText } });
        fireEvent.change(composer, { target: { value: sentText } });
        expect(composer).toHaveValue("");

        // Distinct new text clears the guard early and is accepted immediately.
        fireEvent.change(composer, { target: { value: "全新的一句话" } });
        expect(composer).toHaveValue("全新的一句话");
      } finally {
        abortSessionStream(sessionId);
        view.unmount();
      }
    }, 15_000);

    it("does not double-send when local pendingSendQueue dispatches before enqueueQueuedTurn resolves and completes server turn", async () => {
      const sessionId = `sess-qrace-${crypto.randomUUID()}`;
      const firstStreamRelease = deferred<void>();
      const enqueueDeferred = deferred<{
        id: string;
        workspace_id: string;
        session_id: string;
        created_by: string;
        client_request_id: string;
        position: number;
        status: string;
        content: string;
        payload: Record<string, unknown>;
        dispatched_message_id: null;
        created_at: string;
        updated_at: string;
      }>();

      let sseCallCount = 0;
      let capturedClientRequestId = "";
      let serverQueuedTurns: unknown[] = [];
      const completedTurnPaths: string[] = [];

      mockStandardChatApis(sessionId, [], {
        queuedTurns: () => serverQueuedTurns,
        onPost: async (path, body) => {
          if (path === `/sessions/${sessionId}/queued-turns`) {
            capturedClientRequestId = String(
              (body as { client_request_id?: string } | undefined)?.client_request_id ?? "",
            );
            return enqueueDeferred.promise;
          }
          if (path.endsWith("/complete")) {
            completedTurnPaths.push(path);
            serverQueuedTurns = [];
            return { id: "srv-turn-1", status: "dispatched" };
          }
          return {};
        },
        onPostSse: () => {
          sseCallCount += 1;
          const callNum = sseCallCount;
          return (async function* () {
            yield {
              event: "message.accepted",
              rawData: "",
              data: {
                type: "message.accepted",
                message_id: `a-qrace-${callNum}`,
                payload: { user_message_id: `u-qrace-${callNum}` },
              },
            };
            if (callNum === 1) {
              await firstStreamRelease.promise;
            }
            yield {
              event: "message.completed",
              rawData: "",
              data: { type: "message.completed", message_id: `a-qrace-${callNum}` },
            };
          })();
        },
      });

      const view = renderWithProviders(
        <TooltipProvider>
          <Routes>
            <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
              <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
            </Route>
          </Routes>
        </TooltipProvider>,
        { initialEntries: [`/w/track1-ws/chat/${sessionId}`] },
      );

      try {
        await screen.findByText("极速");
        await waitFor(() =>
          expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
        );

        const composer = view.container.querySelector<HTMLTextAreaElement>(
          'textarea[name="message"]',
        )!;
        const form = composer.closest("form")!;

        // 1. Send first message (holds stream open).
        fireEvent.change(composer, { target: { value: "第一条问题" } });
        fireEvent.submit(form);
        await waitFor(() => expect(sseCallCount).toBe(1));

        // 2. While stream #1 is running, queue second message (enqueueQueuedTurn stays pending).
        fireEvent.change(composer, { target: { value: "排队追问" } });
        fireEvent.submit(form);
        await waitFor(() => expect(capturedClientRequestId).not.toBe(""));
        expect(screen.getByRole("region", { name: "待发送队列" })).toBeInTheDocument();

        // 3. Stream #1 finishes BEFORE enqueueQueuedTurn resolves -> local queue auto-dispatches stream #2!
        await act(async () => {
          firstStreamRelease.resolve();
        });
        await waitFor(() => expect(sseCallCount).toBe(2));

        // 4. Now late enqueueQueuedTurn resolves & server still reports it as "queued".
        const lateServerRecord = {
          id: "srv-turn-1",
          workspace_id: "track1-ws",
          session_id: sessionId,
          created_by: "tester",
          client_request_id: capturedClientRequestId,
          position: 0,
          status: "queued",
          content: "排队追问",
          payload: {},
          dispatched_message_id: null,
          created_at: "2026-12-16T00:00:05Z",
          updated_at: "2026-12-16T00:00:05Z",
        };
        serverQueuedTurns = [lateServerRecord];
        await act(async () => {
          enqueueDeferred.resolve(lateServerRecord);
        });

        // 5. Server turn must be completed asynchronously and NEVER dispatched a 3rd time!
        await waitFor(() =>
          expect(completedTurnPaths).toContain(
            `/sessions/${sessionId}/queued-turns/srv-turn-1/complete`,
          ),
        );
        await new Promise((r) => setTimeout(r, 80));
        expect(sseCallCount).toBe(2);
        expect(screen.queryByRole("region", { name: "待发送队列" })).not.toBeInTheDocument();
      } finally {
        abortSessionStream(sessionId);
        firstStreamRelease.resolve();
        view.unmount();
      }
    }, 15_000);
  });
});
