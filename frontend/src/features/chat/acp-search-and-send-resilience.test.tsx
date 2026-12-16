import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiClient } from "@/api/client";
import { WorkspaceShell } from "@/components/layout/workspace-shell";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  readDefaultSearchRoutePreference,
  setSessionComposerPrefs,
  writeDefaultSearchRoutePreference,
} from "@/lib/session-composer-prefs";
import { getSessionStream } from "@/lib/session-streams";
import { renderWithProviders } from "@/test/render";
import type { Message, Session } from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({
    workspaceId: "acp-ws",
    username: "tester",
    workspaceName: "ACP Workspace",
    effectivePermissions: [],
  }),
}));

function stubViewportWidth(width: number) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => {
      const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
      const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
      let matches = false;
      if (maxMatch) matches = width <= Number(maxMatch[1]);
      else if (minMatch) matches = width >= Number(minMatch[1]);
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

function makeAcpSession(sessionId: string): Session {
  return {
    id: sessionId,
    workspace_id: "acp-ws",
    title: "ACP 测试会话",
    status: "active",
    memory_enabled: true,
    model_snapshot: {
      provider_id: "acp-provider-1",
      model_id: "gemini-4-neon",
      thinking_mode: "off",
      agent_mode: false,
    },
    context_capsule: {},
    project_id: null,
    graph_id: null,
    goal_id: null,
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
  } as Session;
}

function setupAcpApis(
  sessionId: string,
  options: {
    modelHostedWebSearch?: boolean;
    initialMessages?: Message[];
  } = {},
) {
  const session = makeAcpSession(sessionId);
  const messages = options.initialMessages ?? [];

  vi.spyOn(apiClient, "getConditional").mockImplementation((async (
    path: string,
    _etag?: string | null,
    reqOptions?: Parameters<typeof apiClient.getConditional>[2],
  ) => ({
    notModified: false,
    etag: null,
    data: await apiClient.get(path, reqOptions),
  })) as typeof apiClient.getConditional);

  vi.spyOn(apiClient, "get").mockImplementation(async (path) => {
    if (path === "/providers") {
      return [
        {
          id: "acp-provider-1",
          provider_type: "antigravity_acp",
          display_name: "Antigravity ACP",
          enabled: true,
          remote_capability: true,
          capabilities: {
            default_model: "gemini-4-neon",
            hosted_web_search: true,
            default_search_route: "model_native",
            reasoning_efforts: ["low", "medium", "high", "xhigh"],
          },
        },
      ];
    }
    if (path === "/providers/acp-provider-1/models") {
      return {
        provider_id: "acp-provider-1",
        status: "ok",
        models: [
          {
            id: "gemini-4-neon",
            roles: ["llm"],
            enabled: true,
            remote: true,
            streaming: true,
            capabilities: {
              hosted_web_search: options.modelHostedWebSearch ?? true,
              default_search_route: "model_native",
              reasoning_efforts: ["low", "medium", "high", "xhigh"],
            },
          },
        ],
      };
    }
    if (path === "/settings") {
      return [{ key: "chat.default_response_mode", value: { response_mode: "fast" } }];
    }
    if (path === "/sessions") return [session];
    if (path === "/sessions/page") {
      return {
        items: [session],
        has_more: false,
        next_cursor: null,
        has_previous: false,
        previous_cursor: null,
      };
    }
    if (path === `/sessions/${sessionId}`) return session;
    if (path === `/sessions/${sessionId}/messages`) {
      return { items: messages, total_count: messages.length, has_more_before: false };
    }
    if (path === "/stickers/search") return { method: "keyword", total: 0, candidates: [] };
    if (path === "/stickers/pipeline") {
      return { assets: [], packs: [], auto_analyze: false, available: false };
    }
    return [];
  });

  vi.spyOn(apiClient, "post").mockResolvedValue(session);
  vi.spyOn(apiClient, "postSse").mockImplementation(() =>
    (async function* () {
      yield {
        event: "message.accepted",
        rawData: "",
        data: {
          type: "message.accepted",
          message_id: "assistant-ok",
          payload: { user_message_id: "user-ok" },
        },
      };
      yield {
        event: "message.completed",
        rawData: "",
        data: { type: "message.completed", message_id: "assistant-ok" },
      };
    })(),
  );
}

describe("ACP hosted_web_search toggle & chat send resilience", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.stubGlobal("matchMedia", originalMatchMedia);
    vi.restoreAllMocks();
  });

  it("unlocks desktop 联网 button for antigravity_acp (hosted_web_search: true) and submits model_native / disabled", async () => {
    stubViewportWidth(1280);
    const sessionId = `acp-desktop-${crypto.randomUUID()}`;
    setSessionComposerPrefs(sessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
    });
    setupAcpApis(sessionId);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${sessionId}`] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );

      const searchButton = await screen.findByRole("button", { name: "联网" });
      await waitFor(() => expect(searchButton).not.toBeDisabled());
      expect(searchButton).toHaveAttribute("aria-pressed", "false");

      // Enable 联网 -> sends web_search: true + search_route: "model_native"
      fireEvent.click(searchButton);
      const activeButton = await screen.findByRole("button", { name: "联网中" });
      expect(activeButton).toHaveAttribute("aria-pressed", "true");

      const input = view.container.querySelector("textarea")!;
      fireEvent.change(input, { target: { value: "查一下今天最新公告" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
      expect(vi.mocked(apiClient.postSse).mock.calls[0][1]).toMatchObject({
        provider_id: "acp-provider-1",
        model_id: "gemini-4-neon",
        web_search: true,
        search_route: "model_native",
      });
      await waitFor(() => expect(getSessionStream(sessionId)).toBeUndefined());

      // Disable 联网 -> sends web_search: false + search_route: "disabled"
      fireEvent.click(screen.getByRole("button", { name: "联网中" }));
      await screen.findByRole("button", { name: "联网" });

      fireEvent.change(input, { target: { value: "不联网回答 1+1" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(2));
      expect(vi.mocked(apiClient.postSse).mock.calls[1][1]).toMatchObject({
        provider_id: "acp-provider-1",
        model_id: "gemini-4-neon",
        web_search: false,
        search_route: "disabled",
      });
      await waitFor(() => expect(getSessionStream(sessionId)).toBeUndefined());
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("unlocks mobile '+' nine-grid 联网搜索 tile for antigravity_acp even when model snapshot had stale hosted_web_search=false", async () => {
    stubViewportWidth(390);
    const sessionId = `acp-mobile-${crypto.randomUUID()}`;
    setSessionComposerPrefs(sessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
    });
    setupAcpApis(sessionId, {
      modelHostedWebSearch: false,
      initialMessages: [
        {
          id: "u-1",
          workspace_id: "acp-ws",
          session_id: sessionId,
          role: "user",
          content: "历史问题",
          parts: [{ id: "pu-1", type: "text", status: "completed", sequence: 0, content: "历史问题" }],
          status: "completed",
          version: 1,
          parent_message_id: null,
          provider_trace: {},
          created_at: "2026-12-17T00:00:01Z",
        },
        {
          id: "a-1",
          workspace_id: "acp-ws",
          session_id: sessionId,
          role: "assistant",
          content: "历史回答",
          parts: [{ id: "pa-1", type: "text", status: "completed", sequence: 0, content: "历史回答" }],
          status: "completed",
          version: 1,
          parent_message_id: "u-1",
          provider_trace: {},
          created_at: "2026-12-17T00:00:02Z",
        },
      ],
    });

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
            <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
          </Route>
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${sessionId}`] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );

      const plusButton = screen.getByRole("button", { name: "打开对话功能菜单" });
      fireEvent.click(plusButton);

      const sheet = await screen.findByRole("dialog", { name: "更多功能" });
      const searchTile = within(sheet).getByRole("button", { name: "联网搜索" });
      await waitFor(() => expect(searchTile).not.toBeDisabled());
      expect(searchTile).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(searchTile);
      await screen.findByTestId("mobile-active-mode-chips");

      const input = view.container.querySelector("textarea")!;
      fireEvent.change(input, { target: { value: "手机端联网提问" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(apiClient.postSse).toHaveBeenCalledTimes(1));
      expect(vi.mocked(apiClient.postSse).mock.calls[0][1]).toMatchObject({
        provider_id: "acp-provider-1",
        model_id: "gemini-4-neon",
        web_search: true,
        search_route: "model_native",
      });
      await waitFor(() => expect(getSessionStream(sessionId)).toBeUndefined());
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("preserves draft text and shows an actionable error notice on HTTP 409 rejection so user can resend immediately", async () => {
    stubViewportWidth(1280);
    const sessionId = `acp-409-${crypto.randomUUID()}`;
    setSessionComposerPrefs(sessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
    });
    setupAcpApis(sessionId);

    const postSseSpy = vi.mocked(apiClient.postSse);
    postSseSpy.mockImplementationOnce(() =>
      (async function* () {
        throw new ApiError({
          status: 409,
          code: "turn_in_progress",
          message: "Another turn is already running",
          method: "POST",
          url: `/sessions/${sessionId}/messages/stream`,
        });
      })(),
    );

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${sessionId}`] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );

      const input = view.container.querySelector("textarea")!;
      fireEvent.change(input, { target: { value: "不能被吞掉的重要草稿 409" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(postSseSpy).toHaveBeenCalledTimes(1));
      // Draft text is restored into the composer and the inline error notice stays visible.
      await waitFor(() => expect(input).toHaveValue("不能被吞掉的重要草稿 409"));
      expect(await screen.findByText(/HTTP 409/)).toBeInTheDocument();

      // One-click resend succeeds immediately with the preserved text.
      fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(postSseSpy).toHaveBeenCalledTimes(2));
      expect(postSseSpy.mock.calls[1][1]).toMatchObject({
        content: "不能被吞掉的重要草稿 409",
      });
      await waitFor(() => expect(getSessionStream(sessionId)).toBeUndefined());
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("preserves draft text and shows an actionable error notice on HTTP 502 failure", async () => {
    stubViewportWidth(1280);
    const sessionId = `acp-502-${crypto.randomUUID()}`;
    setSessionComposerPrefs(sessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
    });
    setupAcpApis(sessionId);

    const postSseSpy = vi.mocked(apiClient.postSse);
    const reject502 = () =>
      (async function* () {
        throw new ApiError({
          status: 502,
          code: "bad_gateway",
          message: "Bad Gateway",
          method: "POST",
          url: `/sessions/${sessionId}/messages/stream`,
        });
      })();
    // Initial attempt + 1 pre-accept retry fail with 502; next manual resend succeeds.
    postSseSpy.mockImplementationOnce(reject502).mockImplementationOnce(reject502);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${sessionId}`] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );

      const input = view.container.querySelector("textarea")!;
      fireEvent.change(input, { target: { value: "502 后必须保留的草稿" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(postSseSpy).toHaveBeenCalledTimes(2), {
        timeout: 5_000,
      });
      await waitFor(() => expect(input).toHaveValue("502 后必须保留的草稿"), {
        timeout: 5_000,
      });
      expect(await screen.findByText(/服务暂时不可用（HTTP 502）/)).toBeInTheDocument();

      // Resend succeeds with the preserved draft.
      fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(postSseSpy).toHaveBeenCalledTimes(3));
      expect(postSseSpy.mock.calls[2][1]).toMatchObject({
        content: "502 后必须保留的草稿",
      });
      await waitFor(() => expect(getSessionStream(sessionId)).toBeUndefined());
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("preserves draft text and shows an error notice on network error (Failed to fetch)", async () => {
    stubViewportWidth(1280);
    const sessionId = `acp-net-${crypto.randomUUID()}`;
    setSessionComposerPrefs(sessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "disabled",
    });
    setupAcpApis(sessionId);

    const postSseSpy = vi.mocked(apiClient.postSse);
    const rejectNetwork = () =>
      (async function* () {
        throw new TypeError("Failed to fetch");
      })();
    postSseSpy.mockImplementationOnce(rejectNetwork).mockImplementationOnce(rejectNetwork);

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${sessionId}`] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );

      const input = view.container.querySelector("textarea")!;
      fireEvent.change(input, { target: { value: "断网重发草稿" } });
      fireEvent.submit(input.closest("form")!);

      await waitFor(() => expect(postSseSpy).toHaveBeenCalledTimes(2), {
        timeout: 5_000,
      });
      await waitFor(() => expect(input).toHaveValue("断网重发草稿"), {
        timeout: 5_000,
      });
      expect(await screen.findByText(/Failed to fetch/)).toBeInTheDocument();
    } finally {
      view.unmount();
    }
  }, 15_000);

  it("persists user's explicit 联网 toggle across /chat/new while preserving per-session overrides", async () => {
    stubViewportWidth(1280);
    const existingSessionId = `acp-existing-${crypto.randomUUID()}`;
    setSessionComposerPrefs(existingSessionId, {
      providerId: "acp-provider-1",
      modelId: "gemini-4-neon",
      responseMode: "fast",
      thinkingMode: "off",
      searchRoute: "model_native",
    });
    setupAcpApis(existingSessionId);

    // 1. Open /chat/new, explicitly disable 联网 -> updates global preference to "disabled"
    const firstNewView = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: ["/w/acp-ws/chat/new"] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/acp-provider-1/models"),
      );
      const activeSearchBtn = await screen.findByRole("button", { name: "联网中" });
      await waitFor(() => expect(activeSearchBtn).not.toBeDisabled());
      fireEvent.click(activeSearchBtn);

      const offSearchBtn = await screen.findByRole("button", { name: "联网" });
      expect(offSearchBtn).toHaveAttribute("aria-pressed", "false");
      expect(readDefaultSearchRoutePreference()).toBe("disabled");
    } finally {
      firstNewView.unmount();
    }

    // 2. Open a fresh /chat/new (simulating refresh / new chat) -> inherits "disabled"
    const secondNewView = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: ["/w/acp-ws/chat/new"] },
    );

    try {
      const inheritedOffBtn = await screen.findByRole("button", { name: "联网" });
      await waitFor(() => expect(inheritedOffBtn).not.toBeDisabled());
      expect(inheritedOffBtn).toHaveAttribute("aria-pressed", "false");

      // Re-enable 联网 on /chat/new -> updates global preference to "model_native"
      fireEvent.click(inheritedOffBtn);
      const reEnabledBtn = await screen.findByRole("button", { name: "联网中" });
      expect(reEnabledBtn).toHaveAttribute("aria-pressed", "true");
      expect(readDefaultSearchRoutePreference()).toBe("model_native");
    } finally {
      secondNewView.unmount();
    }

    // 3. Existing session with explicit per-session preference is unaffected by global default
    writeDefaultSearchRoutePreference("disabled");
    const existingView = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/acp-ws/chat/${existingSessionId}`] },
    );

    try {
      const sessionActiveBtn = await screen.findByRole("button", { name: "联网中" });
      await waitFor(() => expect(sessionActiveBtn).not.toBeDisabled());
      expect(sessionActiveBtn).toHaveAttribute("aria-pressed", "true");
    } finally {
      existingView.unmount();
    }
  }, 15_000);

  it("disables 联网 on /chat/new when the selected model does not support web search even if global preference is enabled", async () => {
    stubViewportWidth(1280);
    writeDefaultSearchRoutePreference("model_native");

    vi.spyOn(apiClient, "getConditional").mockImplementation((async (
      path: string,
      _etag?: string | null,
      reqOptions?: Parameters<typeof apiClient.getConditional>[2],
    ) => ({
      notModified: false,
      etag: null,
      data: await apiClient.get(path, reqOptions),
    })) as typeof apiClient.getConditional);

    vi.spyOn(apiClient, "get").mockImplementation(async (path) => {
      if (path === "/providers") {
        return [
          {
            id: "plain-provider",
            provider_type: "openai",
            role: "model",
            display_name: "Plain LLM",
            enabled: true,
            remote_capability: true,
            capabilities: {
              default_model: "plain-model",
              hosted_web_search: false,
            },
          },
        ];
      }
      if (path === "/providers/plain-provider/models") {
        return {
          provider_id: "plain-provider",
          status: "ok",
          models: [
            {
              id: "plain-model",
              roles: ["llm"],
              enabled: true,
              remote: true,
              streaming: true,
              capabilities: { hosted_web_search: false },
            },
          ],
        };
      }
      if (path === "/settings") {
        return [{ key: "chat.default_response_mode", value: { response_mode: "fast" } }];
      }
      if (path === "/sessions/page") {
        return {
          items: [],
          has_more: false,
          next_cursor: null,
          has_previous: false,
          previous_cursor: null,
        };
      }
      if (path === "/stickers/search") return { method: "keyword", total: 0, candidates: [] };
      if (path === "/stickers/pipeline") {
        return { assets: [], packs: [], auto_analyze: false, available: false };
      }
      return [];
    });

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId/chat/:sessionId" element={<ChatCanvasPage />} />
        </Routes>
      </TooltipProvider>,
      { initialEntries: ["/w/acp-ws/chat/new"] },
    );

    try {
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/plain-provider/models"),
      );
      const searchBtn = await screen.findByRole("button", { name: "联网" });
      await waitFor(() => expect(searchBtn).toBeDisabled());
      expect(searchBtn).toHaveAttribute("aria-pressed", "false");
      // Automatic model-capability fallback must not overwrite user's saved global preference.
      expect(readDefaultSearchRoutePreference()).toBe("model_native");
    } finally {
      view.unmount();
    }
  }, 15_000);
});
