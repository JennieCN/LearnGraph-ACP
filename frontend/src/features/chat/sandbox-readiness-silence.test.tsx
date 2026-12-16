import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/api/client";
import { toast } from "@/lib/notifications";
import { renderWithProviders } from "@/test/render";
import { ModeCapabilities } from "@/components/chat/generation-config/mode-capabilities";
import { SandboxReadinessNotice } from "@/features/chat/chat-pages";
import { SandboxAdministration } from "@/features/settings/control-pages";
import { DocumentChatPanel } from "@/features/resources/document-chat-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { documentPreviewFile, documentPreviewModels, documentPreviewProviders } from "@/test/fixtures/document-model";
import { discoverProviderModels, listProviders } from "@/api/providers";
import { createSession, listSessionMessages, listSessions, streamSessionMessage } from "@/api/sessions";

vi.mock("@/lib/notifications", () => ({
  toast: {
    message: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));
vi.mock("@/api/providers", () => ({ listProviders: vi.fn(), discoverProviderModels: vi.fn() }));
vi.mock("@/api/sessions", () => ({
  listSessions: vi.fn(),
  listSessionMessages: vi.fn(),
  createSession: vi.fn(),
  streamSessionMessage: vi.fn(),
  cancelSessionMessage: vi.fn(),
}));
vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-silence", userId: "user-1" }),
}));
vi.mock("@/api/session-browser", () => ({
  getSession: vi.fn(async (id: string) => ({ id, status: "active" })),
}));
vi.mock("@/api/stickers", async (original) => ({
  ...(await original<typeof import("@/api/stickers")>()),
  searchStickers: vi.fn(async () => ({ candidates: [], total: 0 })),
  getStickerPipeline: vi.fn(async () => ({ assets: [], packs: [] })),
}));
vi.mock("@/components/chat/sticker-image", () => ({
  StickerImage: ({ alt }: { alt: string }) => <img alt={alt} />,
  StickerPart: () => <span>表情消息</span>,
}));

describe("sandbox disabled silence & zero polling", () => {
  let sandboxEnabled = false;
  let readinessPayload: Record<string, unknown>;
  let getSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    sandboxEnabled = false;
    readinessPayload = {
      available: false,
      code: "sandbox_agent_disabled",
      message: "Agent sandbox is disabled",
      authorized: true,
      sandbox_enabled: false,
      agent_enabled: false,
      backend_id: "docker",
      platform: "linux",
      capabilities: [],
      remediation_steps: [],
    };
    vi.mocked(listProviders).mockResolvedValue(documentPreviewProviders);
    vi.mocked(discoverProviderModels).mockImplementation(async (id) => ({
      provider_id: id,
      status: "ok",
      models: documentPreviewModels(documentPreviewProviders.find((p) => p.id === id)!),
    }));
    vi.mocked(listSessions).mockResolvedValue([]);
    vi.mocked(listSessionMessages).mockResolvedValue([]);
    vi.mocked(createSession).mockResolvedValue({
      id: "doc-session-1",
      status: "active",
    } as Awaited<ReturnType<typeof createSession>>);
    vi.mocked(streamSessionMessage).mockImplementation(() =>
      (async function* () {
        yield { event: "message.completed", rawData: "", data: { type: "message.completed" } };
      })(),
    );

    getSpy = vi.spyOn(apiClient, "get").mockImplementation(async (path: string) => {
      if (path === "/deployment/profile") {
        return {
          deployment_profile: "self_hosted_team",
          single_user: false,
          registration_enabled: false,
          demo_login_enabled: false,
          sandbox_enabled: sandboxEnabled,
        };
      }
      if (path === "/sandbox/agent/readiness") {
        return readinessPayload;
      }
      if (path === "/sandbox/preview-config") {
        return {
          origin: "https://preview.learn.example.com",
          source: "env",
          persisted: false,
          updated_at: null,
          updated_by: null,
        };
      }
      if (path === "/auth/me") {
        return { id: "u1", is_system_admin: true };
      }
      return {};
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("SandboxReadinessNotice renders nothing and skips readiness/bootstrap polling when sandbox_enabled is false", async () => {
    const { container } = renderWithProviders(
      <SandboxReadinessNotice workspaceId="ws-silence" />,
    );
    await waitFor(() =>
      expect(getSpy).toHaveBeenCalledWith("/deployment/profile", { auth: false }),
    );
    // Give microtasks a tick to confirm readiness query stays disabled
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(container.firstChild).toBeNull();
    expect(getSpy).not.toHaveBeenCalledWith("/sandbox/agent/readiness");
    expect(getSpy).not.toHaveBeenCalledWith("/sandbox/bootstrap/status");
  });

  it("SandboxReadinessNotice does not poll every 5s when backend reports sandbox_agent_disabled", async () => {
    sandboxEnabled = true;
    const { container } = renderWithProviders(
      <SandboxReadinessNotice workspaceId="ws-silence" />,
    );
    await waitFor(() =>
      expect(getSpy).toHaveBeenCalledWith("/sandbox/agent/readiness"),
    );
    expect(container.firstChild).toBeNull();
    const initialCalls = getSpy.mock.calls.filter(([p]) => p === "/sandbox/agent/readiness").length;
    expect(initialCalls).toBe(1);
  });

  it("ModeCapabilities hides the sandbox capability icon when sandbox_enabled is false", async () => {
    const { container } = renderWithProviders(
      <ModeCapabilities mode="agentic" supportsAgent />,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-capability="sandbox"]')).toBeNull(),
    );
    expect(container.querySelector('[data-capability="search"]')).not.toBeNull();
    expect(container.querySelector('[data-capability="files"]')).not.toBeNull();
  });

  it("SandboxAdministration keeps SubApp preview origin and hides Docker sandbox panels & polling when sandbox_enabled is false", async () => {
    renderWithProviders(<SandboxAdministration />);
    expect(await screen.findByText("子应用预览域名")).toBeInTheDocument();
    expect(await screen.findByText("https://preview.learn.example.com")).toBeInTheDocument();
    expect(screen.queryByText("沙箱一键初始化")).not.toBeInTheDocument();
    expect(screen.queryByText("沙箱运行态与队列概览")).not.toBeInTheDocument();
    expect(screen.queryByText("Sandbox Session 清理")).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith("/sandbox/bootstrap/status");
    expect(getSpy).not.toHaveBeenCalledWith("/sandbox/pool/summary");
  });

  it("DocumentChatPanel sends in agentic mode without sandbox toast or readiness request when sandbox_enabled is false", async () => {
    renderWithProviders(
      <TooltipProvider>
        <DocumentChatPanel
          file={documentPreviewFile}
          onClearSelection={vi.fn()}
          onSessionChange={vi.fn()}
          selection={null}
          sessionId=""
          workspaceId={documentPreviewFile.workspace_id}
        />
      </TooltipProvider>,
    );
    await waitFor(() =>
      expect(getSpy).toHaveBeenCalledWith("/deployment/profile", { auth: false }),
    );
    const input = await screen.findByRole("textbox", { name: "询问当前文档" });
    await userEvent.type(input, "请总结这一节内容{Enter}");
    await waitFor(() => expect(streamSessionMessage).toHaveBeenCalled());
    expect(getSpy).not.toHaveBeenCalledWith("/sandbox/agent/readiness");
    expect(toast.message).not.toHaveBeenCalled();
  });
});
