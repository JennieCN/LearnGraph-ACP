import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient } from "@/api/client";
import { WorkspaceShell } from "@/components/layout/workspace-shell";
import { TooltipProvider } from "@/components/ui/tooltip";
import { abortSessionStream } from "@/lib/session-streams";
import { deferred } from "@/test/async";
import { renderWithProviders } from "@/test/render";
import type { Session } from "@/types/sessions";
import { ChatCanvasPage } from "./chat-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({
    workspaceId: "mobile-ws",
    username: "tester",
    workspaceName: "Test workspace",
    effectivePermissions: [],
  }),
}));

describe("mobile chat composer stability & clear-on-submit", () => {
  beforeEach(() => {
    vi.spyOn(apiClient, "getConditional").mockImplementation((async (
      path: string,
      _etag?: string | null,
      options?: Parameters<typeof apiClient.getConditional>[2],
    ) => ({
      notModified: false,
      etag: null,
      data: await apiClient.get(path, options),
    })) as typeof apiClient.getConditional);
  });

  function mockChatApi(created: ReturnType<typeof deferred<Session>>) {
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
        return [
          { key: "chat.default_response_mode", value: { response_mode: "fast" } },
        ];
      }
      if (/\/messages$/.test(path)) {
        return { items: [], total_count: 0, has_more_before: false };
      }
      return [];
    });
    vi.spyOn(apiClient, "post").mockImplementation((path) => {
      if (path === "/sessions") return created.promise;
      if (path === "/sessions/opening-prompts") {
        return Promise.resolve({ prompts: [] });
      }
      return Promise.reject(new Error(`Unexpected write: ${path}`));
    });
    vi.spyOn(apiClient, "postSse").mockImplementation(() =>
      (async function* () {
        yield {
          event: "message.accepted",
          rawData: "",
          data: {
            type: "message.accepted",
            message_id: "assistant-1",
            payload: { user_message_id: "user-1" },
          },
        };
        yield {
          event: "message.completed",
          rawData: "",
          data: { type: "message.completed", message_id: "assistant-1" },
        };
      })(),
    );
  }

  it("clears persisted multiline draft immediately on submit, blocks late iOS IME echo, keeps tab bar hidden, and allows immediate new typing", async () => {
    const workspace = `mobile-submit-${crypto.randomUUID()}`;
    const created = deferred<Session>();
    const session = {
      id: `sess-${crypto.randomUUID()}`,
      workspace_id: workspace,
      title: "新会话",
      status: "active",
      memory_enabled: true,
      model_snapshot: {},
      context_capsule: {},
      project_id: null,
      graph_id: null,
      goal_id: null,
    } as Session;
    mockChatApi(created);

    // Seed a persisted multiline draft before mount (simulates PWA reopen with draft)
    const initialDraft = "第一行问题\n第二行补充";
    localStorage.setItem(
      `lg:composer-state:v2:${workspace}:new:root`,
      JSON.stringify({
        version: 2,
        updatedAt: Date.now(),
        fields: { text: initialDraft },
      }),
    );

    const view = renderWithProviders(
      <TooltipProvider>
        <Routes>
          <Route path="/w/:workspaceId" element={<WorkspaceShell />}>
            <Route path="chat/:sessionId" element={<ChatCanvasPage />} />
          </Route>
        </Routes>
      </TooltipProvider>,
      { initialEntries: [`/w/${workspace}/chat/new`] },
    );

    try {
      await screen.findByText("极速");
      await waitFor(() =>
        expect(apiClient.get).toHaveBeenCalledWith("/providers/provider-1/models"),
      );

      // Mobile tab bar stays hidden on chat routes so focus/send never causes vertical jumps.
      const shell = view.container.querySelector(".workspace-shell")!;
      expect(shell).toHaveAttribute("data-mobile-tab-bar", "hidden");

      const composer = view.container.querySelector<HTMLTextAreaElement>(
        'textarea[name="message"]',
      )!;
      expect(composer).toHaveValue(initialDraft);

      // Simulate iOS Chinese IME active composition when user taps Send.
      fireEvent.focusIn(composer);
      fireEvent.compositionStart(composer);
      expect(shell).toHaveAttribute("data-mobile-tab-bar", "hidden");

      const submitBtn = screen.getByRole("button", { name: "发送消息" });
      fireEvent.focusOut(composer);
      fireEvent.click(submitBtn);

      // Input clears immediately on submit even for multiline text and persisted defaultValue.
      await waitFor(() => expect(composer).toHaveValue(""));
      expect(composer.defaultValue).toBe("");
      expect(shell).toHaveAttribute("data-mobile-tab-bar", "hidden");

      // Simulate iOS WebKit firing delayed compositionend + change echoing the just-sent text.
      fireEvent.compositionEnd(composer, { target: { value: initialDraft } });
      fireEvent.change(composer, { target: { value: initialDraft } });
      expect(composer).toHaveValue("");

      // Promote /chat/new -> /chat/:sessionId: sent text must NOT resurrect after navigation.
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
      await waitFor(() =>
        expect(view.container.querySelector(".chat-canvas-page")).toHaveAttribute(
          "data-session-id",
          session.id,
        ),
      );
      expect(composer).toHaveValue("");
      expect(shell).toHaveAttribute("data-mobile-tab-bar", "hidden");

      // Genuine new typing immediately afterward works without losing characters.
      fireEvent.keyDown(composer, { key: "下" });
      fireEvent.change(composer, { target: { value: "下一句新消息" } });
      expect(composer).toHaveValue("下一句新消息");
    } finally {
      abortSessionStream(session.id);
      await act(async () => {
        created.resolve(session);
      });
      view.unmount();
    }
  }, 15_000);
});
