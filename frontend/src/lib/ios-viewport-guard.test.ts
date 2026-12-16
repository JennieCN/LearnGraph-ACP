import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMobileVisualViewportVars,
  installIosViewportGuard,
  resetRootWindowScroll,
  shouldPreventRootOverscrollTouchMove,
  syncMobileVisualViewportVars,
} from "./ios-viewport-guard";

function setScrollMetrics(
  element: HTMLElement,
  {
    clientHeight,
    scrollHeight,
    scrollTop = 0,
  }: { clientHeight: number; scrollHeight: number; scrollTop?: number },
) {
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    value: clientHeight,
  });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    value: scrollHeight,
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    writable: true,
    value: scrollTop,
  });
}

function makeTouchEvent(
  type: "touchstart" | "touchmove" | "touchend",
  touches: Array<{ identifier: number; clientX: number; clientY: number }>,
) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const list = Object.assign([...touches], {
    item: (index: number) => touches[index] ?? null,
  });
  Object.defineProperty(event, "touches", { configurable: true, value: list });
  return event;
}

describe("shouldPreventRootOverscrollTouchMove", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("blocks vertical swipes on non-scrollable regions (topbar / composer dock)", () => {
    const dock = document.createElement("div");
    dock.className = "chat-composer-dock";
    const button = document.createElement("button");
    dock.appendChild(button);
    document.body.appendChild(dock);

    // Swipe UP (deltaY < 0) and swipe DOWN (deltaY > 0) must both be blocked.
    expect(shouldPreventRootOverscrollTouchMove(button, 0, -24)).toBe(true);
    expect(shouldPreventRootOverscrollTouchMove(button, 0, 24)).toBe(true);
  });

  it("blocks vertical swipes inside a scroll container that does not overflow (empty welcome / short chat)", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    setScrollMetrics(scroller, { clientHeight: 600, scrollHeight: 520, scrollTop: 0 });
    const child = document.createElement("div");
    scroller.appendChild(child);
    document.body.appendChild(scroller);

    expect(shouldPreventRootOverscrollTouchMove(child, 0, -30)).toBe(true);
    expect(shouldPreventRootOverscrollTouchMove(child, 0, 30)).toBe(true);
  });

  it("allows middle-of-list scrolling and blocks boundary overscroll chaining", () => {
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    scroller.style.overscrollBehaviorY = "contain";
    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 1500, scrollTop: 400 });
    const msg = document.createElement("p");
    scroller.appendChild(msg);
    document.body.appendChild(scroller);

    // Middle of list: both directions allowed.
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, -20)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, 20)).toBe(false);

    // At very bottom (scrollTop + clientHeight === scrollHeight):
    // swiping UP (trying to scroll past bottom) is blocked; swiping DOWN (scrolling back up) is allowed.
    scroller.scrollTop = 1000;
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, -20)).toBe(true);
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, 20)).toBe(false);

    // At very top (scrollTop === 0):
    // swiping DOWN (pulling past top) is blocked; swiping UP (scrolling down) is allowed.
    scroller.scrollTop = 0;
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, 20)).toBe(true);
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, -20)).toBe(false);
  });

  it("allows multiline textarea scrolling when overflowing and blocks when single-line", () => {
    const textarea = document.createElement("textarea");
    textarea.style.overflowY = "auto";
    document.body.appendChild(textarea);

    // Single-line (no overflow): swiping up must not drag the whole page.
    setScrollMetrics(textarea, { clientHeight: 44, scrollHeight: 44, scrollTop: 0 });
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, -16)).toBe(true);

    // Multiline overflowing textarea in the middle: allow vertical scroll.
    setScrollMetrics(textarea, { clientHeight: 120, scrollHeight: 280, scrollTop: 40 });
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, -16)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, 16)).toBe(false);

    // Multiline textarea already at bottom: block further upward drag.
    textarea.scrollTop = 160;
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, -16)).toBe(true);
  });

  it("allows horizontal swipes (drawer drag / horizontal scroll) and interactive canvases", () => {
    const dock = document.createElement("div");
    document.body.appendChild(dock);

    // Predominantly horizontal movement is never blocked.
    expect(shouldPreventRootOverscrollTouchMove(dock, 24, -4)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(dock, -2, -1, -28, -4)).toBe(false);

    // React Flow canvas and range sliders manage their own touch gestures.
    const graph = document.createElement("div");
    graph.className = "react-flow";
    const node = document.createElement("div");
    graph.appendChild(node);
    document.body.appendChild(graph);
    expect(shouldPreventRootOverscrollTouchMove(node, 0, -25)).toBe(false);

    const slider = document.createElement("input");
    slider.type = "range";
    document.body.appendChild(slider);
    expect(shouldPreventRootOverscrollTouchMove(slider, 0, -25)).toBe(false);
  });
});

describe("installIosViewportGuard & resetRootWindowScroll", () => {
  const originalMatchMedia = window.matchMedia;
  const originalScrollTo = window.scrollTo;
  const originalScrollY = Object.getOwnPropertyDescriptor(window, "scrollY");

  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.matchMedia = originalMatchMedia;
    window.scrollTo = originalScrollTo;
    if (originalScrollY) {
      Object.defineProperty(window, "scrollY", originalScrollY);
    } else {
      Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
    }
    vi.restoreAllMocks();
  });

  it("prevents upward touchmove on non-scrollable targets on phone viewports and resets window scroll drift", () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const cleanup = installIosViewportGuard();
    try {
      const target = document.createElement("div");
      document.body.appendChild(target);

      const start = makeTouchEvent("touchstart", [{ identifier: 1, clientX: 160, clientY: 600 }]);
      target.dispatchEvent(start);

      const moveUp = makeTouchEvent("touchmove", [{ identifier: 1, clientX: 160, clientY: 540 }]);
      target.dispatchEvent(moveUp);
      expect(moveUp.defaultPrevented).toBe(true);

      const end = makeTouchEvent("touchend", []);
      target.dispatchEvent(end);

      // Simulate iOS window scrollY drift.
      Object.defineProperty(window, "scrollY", { configurable: true, value: 48 });
      window.dispatchEvent(new Event("scroll"));
      expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
      expect(resetRootWindowScroll()).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("stays completely inactive on desktop viewports (>= 1024px)", () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const cleanup = installIosViewportGuard();
    try {
      const target = document.createElement("div");
      document.body.appendChild(target);

      target.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 1, clientX: 160, clientY: 600 }]),
      );
      const moveUp = makeTouchEvent("touchmove", [{ identifier: 1, clientX: 160, clientY: 540 }]);
      target.dispatchEvent(moveUp);
      expect(moveUp.defaultPrevented).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("syncs --visual-viewport-height and --visual-viewport-bottom-inset on mobile without adding offsetTop", () => {
    const originalVisualViewport = window.visualViewport;
    const originalInnerHeight = window.innerHeight;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 1023px)" || query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: {
        height: 500,
        offsetTop: 120,
        scale: 1,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });
    try {
      syncMobileVisualViewportVars();
      expect(document.documentElement.style.getPropertyValue("--visual-viewport-height")).toBe("500px");
      expect(document.documentElement.style.getPropertyValue("--visual-viewport-bottom-inset")).toBe("344px");
      expect(document.documentElement.dataset.keyboardOpen).toBe("true");
    } finally {
      clearMobileVisualViewportVars();
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: originalVisualViewport,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });
});
