import { cleanup, screen } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getPracticeSessionReport } from "@/api";
import { renderWithProviders } from "@/test/render";
import { PracticeReportPage } from "./practice-report-page";

vi.mock("@/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api")>()),
  getPracticeSessionReport: vi.fn(),
  createPracticeSession: vi.fn(),
}));
vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "ws-1" }),
}));

const sampleReport = {
  session: {
    id: "sess-1",
    workspace_id: "ws-1",
    mode: "scheduled" as const,
    status: "completed" as const,
    title: "今日练习",
    planned_question_count: 3,
    completed_question_count: 3,
    first_try_correct_count: 2,
    final_correct_count: 3,
    first_try_accuracy: 0.67,
    final_accuracy: 1,
    total_attempt_count: 4,
    duration_seconds: 120,
    created_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
  },
  consolidated: [],
  attention: [],
  misconceptions: [],
  mastery_changes: [],
  next_review: {
    due_at: null,
    node_count: 0,
    estimated_minutes: 0,
  },
  items: [],
};

function mockViewport(isPhone: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("max-width: 767px") ? isPhone : false,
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

describe("Practice mobile Paradigm A polish", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("hides duplicate back button on PracticeReportPage on phone viewport while keeping it on desktop", async () => {
    vi.mocked(getPracticeSessionReport).mockResolvedValue(sampleReport as never);

    mockViewport(true);
    const { unmount } = renderWithProviders(
      <Routes>
        <Route
          element={<PracticeReportPage />}
          path="/w/:workspaceId/practice/report/:practiceSessionId"
        />
      </Routes>,
      { initialEntries: ["/w/ws-1/practice/report/sess-1"] },
    );

    await screen.findByRole("heading", { name: "本次练习完成" });
    expect(screen.queryByRole("link", { name: /返回练习中心/ })).not.toBeInTheDocument();
    unmount();

    mockViewport(false);
    renderWithProviders(
      <Routes>
        <Route
          element={<PracticeReportPage />}
          path="/w/:workspaceId/practice/report/:practiceSessionId"
        />
      </Routes>,
      { initialEntries: ["/w/ws-1/practice/report/sess-1"] },
    );

    await screen.findByRole("heading", { name: "本次练习完成" });
    expect(screen.getByRole("link", { name: /返回练习中心/ })).toBeInTheDocument();
  });
});
