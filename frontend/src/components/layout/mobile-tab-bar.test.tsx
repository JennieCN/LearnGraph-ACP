import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  MobileTabBar,
  shouldHideMobileTabBar,
  useMobileKeyboardVisibility,
} from "./mobile-tab-bar";

function LocationProbe() {
  const { pathname } = useLocation();
  return <div data-testid="current-path">{pathname}</div>;
}

function renderTabBar({
  initialPath = "/w/ws-1/chat/new",
  activeChatSessionId = "sess-42",
  moreOpen = false,
  hidden = false,
  onToggleMore = vi.fn(),
}: {
  initialPath?: string;
  activeChatSessionId?: string | null;
  moreOpen?: boolean;
  hidden?: boolean;
  onToggleMore?: () => void;
} = {}) {
  const view = render(
    <MemoryRouter initialEntries={[initialPath]}>
      <LocationProbe />
      <Routes>
        <Route
          path="*"
          element={
            <MobileTabBar
              activeChatSessionId={activeChatSessionId}
              hidden={hidden}
              moreOpen={moreOpen}
              onToggleMore={onToggleMore}
              workspaceId="ws-1"
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  );
  return { ...view, onToggleMore };
}

describe("MobileTabBar", () => {
  it("renders all 5 primary mobile entries and navigates between tabs", async () => {
    const user = userEvent.setup();
    const { onToggleMore } = renderTabBar({ initialPath: "/w/ws-1/chat/sess-42" });

    expect(screen.getByRole("navigation", { name: "底部主导航" })).toBeInTheDocument();
    const chatBtn = screen.getByRole("button", { name: "对话" });
    const graphsBtn = screen.getByRole("button", { name: "图谱" });
    const practiceBtn = screen.getByRole("button", { name: "练习" });
    const sourcesBtn = screen.getByRole("button", { name: "资料" });
    const moreBtn = screen.getByRole("button", { name: "更多" });

    expect(chatBtn).toHaveAttribute("aria-current", "page");

    await user.click(graphsBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/graphs");
    expect(graphsBtn).toHaveAttribute("aria-current", "page");

    await user.click(practiceBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/practice");
    expect(practiceBtn).toHaveAttribute("aria-current", "page");

    await user.click(sourcesBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/sources");
    expect(sourcesBtn).toHaveAttribute("aria-current", "page");

    // Switching back to Chat restores the active chat session
    await user.click(chatBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/chat/sess-42");

    // Tapping More toggles the drawer callback without navigating away
    await user.click(moreBtn);
    expect(onToggleMore).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/chat/sess-42");
  });

  it("falls back to /chat/new when no active chat session is recorded", async () => {
    const user = userEvent.setup();
    renderTabBar({ initialPath: "/w/ws-1/graphs", activeChatSessionId: null });
    await user.click(screen.getByRole("button", { name: "对话" }));
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/chat/new");
  });

  it("hides cleanly when hidden is true (soft keyboard / modal state)", () => {
    renderTabBar({ hidden: true });
    const nav = document.querySelector(".mobile-tab-bar")!;
    expect(nav).toHaveClass("is-hidden");
    expect(nav).toHaveAttribute("aria-hidden", "true");
    expect(nav).toHaveAttribute("data-mobile-tab-bar-state", "hidden");
  });

  it("tracks editable input focus in useMobileKeyboardVisibility", () => {
    vi.useFakeTimers();
    function Harness() {
      const keyboardOpen = useMobileKeyboardVisibility();
      return (
        <div>
          <textarea aria-label="输入消息" />
          <span data-testid="kb">{keyboardOpen ? "open" : "closed"}</span>
        </div>
      );
    }
    render(<Harness />);
    const textarea = screen.getByLabelText("输入消息");
    expect(screen.getByTestId("kb")).toHaveTextContent("closed");

    fireEvent.focusIn(textarea);
    expect(screen.getByTestId("kb")).toHaveTextContent("open");

    fireEvent.focusOut(textarea);
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(screen.getByTestId("kb")).toHaveTextContent("closed");
    vi.useRealTimers();
  });

  it("hides the mobile tab bar on chat, settings, keyboard, practice session, and document routes", () => {
    expect(
      shouldHideMobileTabBar({ isSettings: false, isChat: true, keyboardOpen: false }),
    ).toBe(true);
    expect(
      shouldHideMobileTabBar({ isSettings: true, isChat: false, keyboardOpen: false }),
    ).toBe(true);
    expect(
      shouldHideMobileTabBar({ isSettings: false, isChat: false, keyboardOpen: true }),
    ).toBe(true);
    expect(
      shouldHideMobileTabBar({
        isSettings: false,
        isChat: false,
        keyboardOpen: false,
        pathname: "/w/ws-1/practice/session/ps-1",
      }),
    ).toBe(true);
    expect(
      shouldHideMobileTabBar({
        isSettings: false,
        isChat: false,
        keyboardOpen: false,
        pathname: "/w/ws-1/documents/doc-1",
      }),
    ).toBe(true);
    expect(
      shouldHideMobileTabBar({
        isSettings: false,
        isChat: false,
        keyboardOpen: false,
        pathname: "/w/ws-1/practice",
      }),
    ).toBe(false);
    expect(
      shouldHideMobileTabBar({
        isSettings: false,
        isChat: false,
        keyboardOpen: false,
        pathname: "/w/ws-1/sources",
      }),
    ).toBe(false);
  });

  it("keeps keyboardOpen true when iOS visualViewport pans offsetTop > 0", () => {
    const originalInnerHeight = window.innerHeight;
    const originalVisualViewport = window.visualViewport;
    const listeners = new Map<string, Set<EventListener>>();
    const mockViewport = {
      height: 500,
      offsetTop: 344,
      scale: 1,
      addEventListener: (type: string, listener: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, listener: EventListener) => {
        listeners.get(type)?.delete(listener);
      },
    };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockViewport });
    try {
      function Harness() {
        const keyboardOpen = useMobileKeyboardVisibility();
        return <span data-testid="kb">{keyboardOpen ? "open" : "closed"}</span>;
      }
      render(<Harness />);
      expect(screen.getByTestId("kb")).toHaveTextContent("open");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: originalVisualViewport });
    }
  });
});
