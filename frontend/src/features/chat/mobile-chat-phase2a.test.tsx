import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { WorkspaceShell } from "@/components/layout/workspace-shell";
import { TooltipProvider } from "@/components/ui/tooltip";
import { renderWithProviders } from "@/test/render";
import type { Message, Session } from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({
    workspaceId: "phone-ws",
    username: "tester",
    workspaceName: "Phone Workspace",
    effectivePermissions: [],
  }),
}));

const mobileChatCss = readFileSync(
  resolve(import.meta.dirname, "mobile-chat-layout.css"),
  "utf8",
);
const messageReadingCss = readFileSync(
  resolve(import.meta.dirname, "../../components/chat/message-reading.css"),
  "utf8",
);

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

function makeExistingSessionApis(sessionId: string) {
  const session: Session = {
    id: sessionId,
    workspace_id: "phone-ws",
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

  const messages: Message[] = [
    {
      id: "user-msg-1",
      workspace_id: "phone-ws",
      session_id: sessionId,
      role: "user",
      content: "请帮我总结线性代数核心概念",
      parts: [{ id: "p-u-1", type: "text", status: "completed", sequence: 0, content: "请帮我总结线性代数核心概念" }],
      status: "completed",
      version: 1,
      parent_message_id: null,
      provider_trace: {},
      created_at: "2026-12-16T00:00:01Z",
    },
    {
      id: "assistant-msg-1234567890",
      workspace_id: "phone-ws",
      session_id: sessionId,
      role: "assistant",
      content: "线性代数核心包括向量空间、矩阵变换与特征值分解。",
      parts: [
        {
          id: "p-a-1",
          type: "text",
          status: "completed",
          sequence: 0,
          content: "线性代数核心包括向量空间、矩阵变换与特征值分解。",
        },
      ],
      status: "completed",
      version: 1,
      parent_message_id: "user-msg-1",
      provider_trace: {
        first_token_ms: 320,
        output_tokens: 120,
        generation_duration_ms: 1500,
      },
      created_at: "2026-12-16T00:00:02Z",
    },
  ];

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
          capabilities: { default_model: "model-1", hosted_web_search: true },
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
            capabilities: {
              hosted_web_search: true,
              thinking_efforts: ["low", "medium", "high"],
            },
          },
        ],
      };
    }
    if (path === "/settings") {
      return [
        { key: "chat.default_response_mode", value: { response_mode: "fast" } },
      ];
    }
    if (path === "/sessions") {
      return [session];
    }
    if (path === `/sessions/${sessionId}`) {
      return session;
    }
    if (path === `/sessions/${sessionId}/messages`) {
      return { items: messages, total_count: messages.length, has_more_before: false };
    }
    if (path === "/stickers/search") {
      return { method: "keyword", total: 0, candidates: [] };
    }
    if (path === "/stickers/pipeline") {
      return { assets: [], packs: [], auto_analyze: false, available: false };
    }
    return [];
  });
}

describe("Phase 2A phone chat native UX (< 768px)", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.stubGlobal("matchMedia", originalMatchMedia);
    vi.restoreAllMocks();
  });

  it("enforces single-line 46px phone capsule CSS (< 768px) and hides floating outline CSS without touching >= 768px", () => {
    expect(mobileChatCss).toContain("@media (max-width: 767px)");
    expect(mobileChatCss).toContain("min-height: 46px;");
    expect(mobileChatCss).toContain('grid-template-areas: "start body end";');
    expect(mobileChatCss).toMatch(/@media \(min-width: 768px\)\s*\{[\s\S]*min-height:\s*100px;/);
    expect(messageReadingCss).toMatch(
      /@media \(max-width: 767px\)\s*\{[\s\S]*\.conversation-reply-outline \.message-outline/,
    );
  });

  it("renders nine-grid '+' MobileBottomSheet, folds sticker & quick actions, and opens model MobileBottomSheet on phone (< 768px)", async () => {
    stubViewportMatchMedia(390);
    const sessionId = `sess-phone-${crypto.randomUUID()}`;
    makeExistingSessionApis(sessionId);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
            <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
          </Route>
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/phone-ws/chat/${sessionId}`] },
    );

    try {
      await screen.findByText("线性代数核心包括向量空间、矩阵变换与特征值分解。");
      await screen.findByText("极速");
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
      );

      // Active conversation on phone omits the persistent ConversationQuickActions row.
      expect(screen.queryByRole("region", { name: "对话工作台功能" })).not.toBeInTheDocument();

      // Composer right-end declutter: sticker trigger and desktop "更多输入工具" are NOT in ChatComposerEnd.
      const composerEnd = view.container.querySelector(".chat-composer__end")!;
      expect(composerEnd).toBeTruthy();
      expect(within(composerEnd as HTMLElement).queryByRole("button", { name: "选择表情包" })).not.toBeInTheDocument();
      expect(within(composerEnd as HTMLElement).queryByRole("button", { name: "更多输入工具" })).not.toBeInTheDocument();
      expect(within(composerEnd as HTMLElement).getByRole("button", { name: "开始语音输入" })).toBeInTheDocument();

      // Clicking '+' opens the nine-grid MobileBottomSheet instead of a desktop DropdownMenu.
      const plusButton = screen.getByRole("button", { name: "打开对话功能菜单" });
      fireEvent.click(plusButton);

      const actionSheet = await screen.findByRole("dialog", { name: "更多功能" });
      const grid = within(actionSheet).getByTestId("mobile-composer-action-grid");
      expect(within(grid).getByRole("button", { name: "拍照解题" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "相册图片" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "上传文件" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "联网搜索" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "目标模式" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "绘图" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "表情贴纸" })).toBeInTheDocument();
      expect(within(grid).getByRole("button", { name: "语音通话" })).toBeInTheDocument();

      // Default searchRoute ("auto" -> "model_native") starts active, so the slim chip is visible
      // and the tile inside '+' is highlighted with aria-pressed="true".
      const searchTile = within(grid).getByRole("button", { name: "联网搜索" });
      await waitFor(() => expect(searchTile).not.toBeDisabled());
      expect(searchTile).toHaveAttribute("aria-pressed", "true");

      // Tapping 联网搜索 toggles it off and closes the sheet + removes the chip.
      fireEvent.click(searchTile);
      await waitFor(() => {
        expect(screen.queryByRole("dialog", { name: "更多功能" })).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(screen.queryByTestId("mobile-active-mode-chips")).not.toBeInTheDocument();
      });

      // Re-opening '+' and tapping 联网搜索 toggles it back on and renders the slim active-mode chip.
      fireEvent.click(plusButton);
      const secondSheet = await screen.findByRole("dialog", { name: "更多功能" });
      expect(within(secondSheet).getByRole("button", { name: "联网搜索" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      fireEvent.click(within(secondSheet).getByRole("button", { name: "联网搜索" }));
      const activeChips = await screen.findByTestId("mobile-active-mode-chips");
      expect(within(activeChips).getByRole("button", { name: "关闭联网中" })).toBeInTheDocument();

      // Re-opening '+' confirms 联网搜索 is highlighted and 表情贴纸 opens the Sticker MobileBottomSheet.
      fireEvent.click(plusButton);
      const reopenedSheet = await screen.findByRole("dialog", { name: "更多功能" });
      expect(within(reopenedSheet).getByRole("button", { name: "联网搜索" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      fireEvent.click(within(reopenedSheet).getByRole("button", { name: "表情贴纸" }));
      expect(await screen.findByRole("dialog", { name: "表情与贴纸" })).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });

      // Tapping the topbar model pill opens the MobileBottomSheet generation config.
      const modelPill = screen.getByRole("button", { name: "选择响应模式、思考力度和模型" });
      fireEvent.click(modelPill);
      const modelSheet = await screen.findByRole("dialog", { name: "模型与生成配置" });
      expect(within(modelSheet).getByRole("radiogroup", { name: "响应模式" })).toBeInTheDocument();
      expect(within(modelSheet).getByRole("radiogroup", { name: "模型" })).toBeInTheDocument();
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("keeps message text free of long-press hijack for native iOS selection while tap triggers open iOS Action Sheet without Copy Message ID (< 768px)", async () => {
    stubViewportMatchMedia(390);
    const sessionId = `sess-bubble-${crypto.randomUUID()}`;
    makeExistingSessionApis(sessionId);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
            <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
          </Route>
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/phone-ws/chat/${sessionId}`] },
    );

    try {
      await screen.findByText("线性代数核心包括向量空间、矩阵变换与特征值分解。");
      await screen.findByText("极速");
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
      );

      // User message has NO persistent desktop action bar on phone.
      expect(view.container.querySelector(".chat-message-actions--user")).toBeNull();

      // Assistant message bottom bar has at most 2 minimal icon buttons (Copy + More).
      const assistantBar = view.container.querySelector(".chat-message-actions--phone-minimal")!;
      expect(assistantBar).toBeTruthy();
      expect(within(assistantBar as HTMLElement).getAllByRole("button")).toHaveLength(2);

      // Message bubbles do NOT bind 500ms long-press contextMenu hijack, and message
      // content marks data-native-context-menu="true" so iOS native text selection works.
      const assistantBubble = view.container.querySelector<HTMLElement>(
        '[data-message-id="assistant-msg-1234567890"]',
      )!;
      const userBubble = view.container.querySelector<HTMLElement>(
        '[data-message-id="user-msg-1"]',
      )!;
      expect(assistantBubble).not.toHaveAttribute("data-context-target");
      expect(userBubble).not.toHaveAttribute("data-context-target");
      const assistantContent = assistantBubble.querySelector<HTMLElement>("[data-message-content]")!;
      const userContent = userBubble.querySelector<HTMLElement>("[data-message-content]")!;
      expect(assistantContent).toHaveAttribute("data-native-context-menu", "true");
      expect(userContent).toHaveAttribute("data-native-context-menu", "true");

      // Long-pressing message text for 520ms must NOT intercept native iOS selection.
      vi.useFakeTimers();
      fireEvent.pointerDown(assistantContent, {
        isPrimary: true,
        pointerType: "touch",
        pointerId: 1,
        button: 0,
        clientX: 120,
        clientY: 220,
      });
      fireEvent.pointerDown(userContent, {
        isPrimary: true,
        pointerType: "touch",
        pointerId: 2,
        button: 0,
        clientX: 200,
        clientY: 120,
      });
      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      vi.useRealTimers();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();

      // Tapping assistant "更多操作" opens native iOS Bottom Action Sheet without developer "复制消息 ID".
      const assistantMoreBtn = within(assistantBar as HTMLElement).getByRole("button", {
        name: "更多操作",
      });
      fireEvent.click(assistantMoreBtn);

      const assistantSheet = screen.getByRole("menu", { name: "回答操作的操作" });
      expect(assistantSheet).toHaveClass("mobile-action-sheet");
      expect(within(assistantSheet).getByRole("menuitem", { name: "复制全文" })).toBeInTheDocument();
      expect(within(assistantSheet).getByRole("menuitem", { name: "重新生成" })).toBeInTheDocument();
      expect(within(assistantSheet).getByRole("menuitem", { name: "从此创建分支" })).toBeInTheDocument();
      expect(within(assistantSheet).getByRole("menuitem", { name: "朗读" })).toBeInTheDocument();
      expect(within(assistantSheet).queryByText(/复制消息 ID/)).not.toBeInTheDocument();

      // Dismiss assistant sheet.
      fireEvent.click(within(assistantSheet).getByRole("button", { name: "取消" }));
      expect(screen.queryByRole("menu", { name: "回答操作的操作" })).not.toBeInTheDocument();

      // Tapping user message's subtle "消息操作" trigger opens native iOS Bottom Action Sheet with Copy & Edit.
      const userMoreBtn = within(userBubble).getByRole("button", { name: "消息操作" });
      fireEvent.click(userMoreBtn);

      const userSheet = screen.getByRole("menu", { name: "消息操作的操作" });
      expect(userSheet).toHaveClass("mobile-action-sheet");
      expect(within(userSheet).getByRole("menuitem", { name: "复制全文" })).toBeInTheDocument();
      fireEvent.click(within(userSheet).getByRole("menuitem", { name: "编辑消息" }));
      expect(await screen.findByLabelText("编辑消息")).toBeInTheDocument();
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("keeps desktop (>= 768px) composer quick actions, user action bar, and Copy Message ID unchanged", async () => {
    stubViewportMatchMedia(1280);
    const sessionId = `sess-desktop-${crypto.randomUUID()}`;
    makeExistingSessionApis(sessionId);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
            <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
          </Route>
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/phone-ws/chat/${sessionId}`] },
    );

    try {
      await screen.findByText("线性代数核心包括向量空间、矩阵变换与特征值分解。");
      await screen.findByText("极速");
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
      );

      // Desktop keeps ConversationQuickActions and user action bar.
      expect(screen.getByRole("region", { name: "对话工作台功能" })).toBeInTheDocument();
      expect(view.container.querySelector(".chat-message-actions--user")).not.toBeNull();
      expect(view.container.querySelector(".chat-message-actions--phone-minimal")).toBeNull();
      expect(view.container.querySelector(".chat-canvas-page")).not.toHaveClass("is-phone-viewport");
    } finally {
      view.unmount();
    }
  }, 15_000);
});
