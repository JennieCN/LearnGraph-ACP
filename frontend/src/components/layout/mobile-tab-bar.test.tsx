import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  MobileTabBar,
  shouldHideMobileTabBar,
  useMobileKeyboardVisibility,
} from "./mobile-tab-bar";

vi.mock("@/lib/native-bridge", () => ({
  haptic: vi.fn(),
}));

import { haptic } from "@/lib/native-bridge";

function LocationProbe() {
  const { pathname } = useLocation();
  return <div data-testid="current-path">{pathname}</div>;
}

function renderTabBar({
  initialPath = "/w/ws-1/chats",
  hidden = false,
  onReselectTab,
}: {
  initialPath?: string;
  hidden?: boolean;
  onReselectTab?: (tabId: "chats" | "graphs" | "practice" | "sources") => void;
} = {}) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <LocationProbe />
      <Routes>
        <Route
          path="*"
          element={
            <MobileTabBar
              hidden={hidden}
              onReselectTab={onReselectTab}
              workspaceId="ws-1"
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("MobileTabBar (Paradigm A: 4 primary tabs)", () => {
  it("renders exactly 4 primary mobile tabs (对话/图谱/练习/资料) and navigates between them", async () => {
    const user = userEvent.setup();
    renderTabBar({ initialPath: "/w/ws-1/chats" });

    const nav = screen.getByRole("navigation", { name: "底部主导航" });
    expect(nav).toBeInTheDocument();
    expect(nav.querySelectorAll("button")).toHaveLength(4);
    expect(screen.queryByRole("button", { name: "更多" })).not.toBeInTheDocument();

    const chatsBtn = screen.getByRole("button", { name: "对话" });
    const graphsBtn = screen.getByRole("button", { name: "图谱" });
    const practiceBtn = screen.getByRole("button", { name: "练习" });
    const sourcesBtn = screen.getByRole("button", { name: "资料" });

    expect(chatsBtn).toHaveAttribute("aria-current", "page");

    await user.click(graphsBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/graphs");
    expect(graphsBtn).toHaveAttribute("aria-current", "page");

    await user.click(practiceBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/practice");
    expect(practiceBtn).toHaveAttribute("aria-current", "page");

    await user.click(sourcesBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/sources");
    expect(sourcesBtn).toHaveAttribute("aria-current", "page");

    await user.click(chatsBtn);
    expect(screen.getByTestId("current-path")).toHaveTextContent("/w/ws-1/chats");
    expect(chatsBtn).toHaveAttribute("aria-current", "page");
  });

  it("smoothly scrolls to top with haptic feedback when tapping the currently active tab", async () => {
    const user = userEvent.setup();
    vi.mocked(haptic).mockClear();

    const scroller = document.createElement("div");
    scroller.setAttribute("data-mobile-primary-scroll", "chats");
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;
    document.body.appendChild(scroller);

    try {
      renderTabBar({ initialPath: "/w/ws-1/chats" });
      await user.click(screen.getByRole("button", { name: "对话" }));
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
      expect(haptic).toHaveBeenCalledWith(1);
    } finally {
      scroller.remove();
    }
  });

  it("hides cleanly when hidden is true", () => {
    renderTabBar({ hidden: true });
    const nav = document.querySelector(".mobile-tab-bar")!;
    expect(nav).toHaveClass("is-hidden");
    expect(nav).toHaveAttribute("aria-hidden", "true");
    expect(nav).toHaveAttribute("data-mobile-tab-bar-state", "hidden");
  });

  it("shows ONLY on the 4 primary tab paths and hides on all secondary routes and keyboard open", () => {
    // Primary tabs -> visible (false)
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/chats" })).toBe(false);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/graphs" })).toBe(false);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/practice" })).toBe(false);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/sources" })).toBe(false);

    // Secondary routes & overlays -> hidden (true)
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/chat/sess-1" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/chat/new" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/graphs/g-1" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/practice/session/ps-1" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/documents/doc-1" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/artifacts" })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: false, pathname: "/w/ws-1/memory" })).toBe(true);
    expect(shouldHideMobileTabBar({ isSettings: true, isChat: false, keyboardOpen: false })).toBe(true);
    expect(shouldHideMobileTabBar({ keyboardOpen: true, pathname: "/w/ws-1/chats" })).toBe(true);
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
