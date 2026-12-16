import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuProvider } from "@/components/shared/context-menu";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { MOBILE_MORE_SHEET_OPEN_EVENT } from "@/lib/mobile-shell";
import { MobileConversationsTab } from "./mobile-conversations-tab";

const mockListProjects = vi.fn();
const mockListSessionPage = vi.fn();
const mockUpdateSession = vi.fn();

vi.mock("@/api", () => ({
  createProject: vi.fn(),
  deleteSession: vi.fn(),
  getSessionDeleteImpact: vi.fn(),
  listProjects: (...args: unknown[]) => mockListProjects(...args),
  updateSession: (...args: unknown[]) => mockUpdateSession(...args),
}));

vi.mock("@/api/session-browser", () => ({
  listSessionPage: (...args: unknown[]) => mockListSessionPage(...args),
}));

function LocationProbe() {
  const { pathname } = useLocation();
  return <div data-testid="location-probe">{pathname}</div>;
}

function makeAuth(): AuthContextValue {
  return {
    authenticated: true,
    restoring: false,
    user: null,
    username: "Alice",
    avatarUrl: null,
    userId: "u-1",
    isSystemAdmin: false,
    effectivePermissions: [],
    workspaces: [],
    workspaceId: "ws-1",
    workspaceName: "个人工作区",
    mustChangePassword: false,
    login: vi.fn(),
    demoLogin: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
    setWorkspaceId: vi.fn(),
    changePassword: vi.fn(),
  } as unknown as AuthContextValue;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("MobileConversationsTab", () => {
  it("renders iOS large-title header, project filter strip, pinned/recent sessions, and navigates on click", async () => {
    mockListProjects.mockResolvedValue([
      { id: "proj-1", title: "线性代数", status: "active" },
    ]);
    mockListSessionPage.mockResolvedValue({
      items: [
        {
          id: "sess-pin",
          workspace_id: "ws-1",
          title: "矩阵分解专题",
          pinned: true,
          status: "active",
          project_id: "proj-1",
          updated_at: new Date().toISOString(),
          has_children: false,
        },
        {
          id: "sess-recent",
          workspace_id: "ws-1",
          title: "日常问答",
          pinned: false,
          status: "active",
          project_id: null,
          updated_at: new Date().toISOString(),
          has_children: false,
        },
      ],
      next_cursor: null,
      previous_cursor: null,
      has_more: false,
      has_previous: false,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const moreListener = vi.fn();
    window.addEventListener(MOBILE_MORE_SHEET_OPEN_EVENT, moreListener);

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider value={makeAuth()}>
            <ContextMenuProvider>
              <MemoryRouter initialEntries={["/w/ws-1/chats"]}>
                <LocationProbe />
                <Routes>
                  <Route path="/w/:workspaceId/chats" element={<MobileConversationsTab />} />
                  <Route path="/w/:workspaceId/chat/:sessionId" element={<div>Chat Page</div>} />
                </Routes>
              </MemoryRouter>
            </ContextMenuProvider>
          </AuthContext.Provider>
        </QueryClientProvider>,
      );

      expect(screen.getByRole("heading", { name: "对话" })).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText("矩阵分解专题")).toBeInTheDocument();
        expect(screen.getByText("日常问答")).toBeInTheDocument();
      });
      expect(screen.getByText("置顶对话")).toBeInTheDocument();
      expect(screen.getByText("最近对话")).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "全部" })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "线性代数" })).toBeInTheDocument();

      // Avatar button opens MobileMoreSheet
      fireEvent.click(screen.getByRole("button", { name: "账号与更多" }));
      expect(moreListener).toHaveBeenCalledTimes(1);

      // Clicking a conversation row pushes into /chat/:id
      fireEvent.click(screen.getByText("日常问答"));
      expect(screen.getByTestId("location-probe")).toHaveTextContent(
        "/w/ws-1/chat/sess-recent",
      );
    } finally {
      window.removeEventListener(MOBILE_MORE_SHEET_OPEN_EVENT, moreListener);
    }
  });
});
