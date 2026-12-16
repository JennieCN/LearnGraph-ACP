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
    vi.restoreAllMocks();
  });

  it("blocks vertical swipes on fixed non-scrolling chrome (topbar, tab bar, composer dock, backdrops, data-ios-lock-touch)", () => {
    const chromeClasses = [
      "workspace-topbar",
      "mobile-tab-bar",
      "chat-composer-dock",
      "mobile-bottom-sheet__backdrop",
      "mobile-action-sheet__backdrop",
    ];
    for (const cls of chromeClasses) {
      const host = document.createElement("div");
      host.className = cls;
      const button = document.createElement("button");
      host.appendChild(button);
      document.body.appendChild(host);

      expect(shouldPreventRootOverscrollTouchMove(button, 0, -24)).toBe(true);
      expect(shouldPreventRootOverscrollTouchMove(button, 0, 24)).toBe(true);
      host.remove();
    }

    const explicit = document.createElement("div");
    explicit.setAttribute("data-ios-lock-touch", "true");
    document.body.appendChild(explicit);
    expect(shouldPreventRootOverscrollTouchMove(explicit, 0, -18)).toBe(true);
  });

  it("allows native iOS rubber-band bounce at top/bottom of scrollable containers with zero getComputedStyle calls", () => {
    const styleSpy = vi.spyOn(window, "getComputedStyle");

    const scroller = document.createElement("div");
    scroller.className = "workspace-main";
    setScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 1500, scrollTop: 0 });
    const msg = document.createElement("p");
    scroller.appendChild(msg);
    document.body.appendChild(scroller);

    // At top (pulling down) -> allowed for native rubber-band!
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, 20)).toBe(false);
    // Middle of list -> allowed
    scroller.scrollTop = 400;
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, -20)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, 20)).toBe(false);
    // At bottom (pushing up) -> allowed for native rubber-band!
    scroller.scrollTop = 1000;
    expect(shouldPreventRootOverscrollTouchMove(msg, 0, -20)).toBe(false);

    // Zero per-frame getComputedStyle layout thrashing!
    expect(styleSpy).not.toHaveBeenCalled();
  });

  it("allows overflowing multiline textarea scrolling inside composer dock and locks single-line textarea", () => {
    const dock = document.createElement("div");
    dock.className = "chat-composer-dock";
    const textarea = document.createElement("textarea");
    dock.appendChild(textarea);
    document.body.appendChild(dock);

    // Single-line (no overflow): swiping up must not drag the whole page.
    setScrollMetrics(textarea, { clientHeight: 44, scrollHeight: 44, scrollTop: 0 });
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, -16)).toBe(true);

    // Multiline overflowing textarea: allow native vertical scroll & rubber-band.
    setScrollMetrics(textarea, { clientHeight: 120, scrollHeight: 280, scrollTop: 40 });
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, -16)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(textarea, 0, 16)).toBe(false);
  });

  it("allows horizontal swipes and exempt interactive widgets even inside chrome", () => {
    const dock = document.createElement("div");
    dock.className = "chat-composer-dock";
    document.body.appendChild(dock);

    expect(shouldPreventRootOverscrollTouchMove(dock, 24, -4)).toBe(false);
    expect(shouldPreventRootOverscrollTouchMove(dock, -2, -1, -28, -4)).toBe(false);

    const slider = document.createElement("input");
    slider.type = "range";
    dock.appendChild(slider);
    expect(shouldPreventRootOverscrollTouchMove(slider, 0, -25)).toBe(false);

    const optOut = document.createElement("div");
    optOut.setAttribute("data-ios-lock-touch", "false");
    dock.appendChild(optOut);
    expect(shouldPreventRootOverscrollTouchMove(optOut, 0, -25)).toBe(false);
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

  it("prevents vertical drag on fixed chrome, allows main content rubber-band, and resets root scroll drift", () => {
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
      const topbar = document.createElement("header");
      topbar.className = "workspace-topbar";
      document.body.appendChild(topbar);

      topbar.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 1, clientX: 160, clientY: 30 }]),
      );
      const chromeMove = makeTouchEvent("touchmove", [{ identifier: 1, clientX: 160, clientY: 90 }]);
      topbar.dispatchEvent(chromeMove);
      expect(chromeMove.defaultPrevented).toBe(true);
      topbar.dispatchEvent(makeTouchEvent("touchend", []));

      const main = document.createElement("main");
      main.className = "workspace-main";
      document.body.appendChild(main);
      main.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 2, clientX: 160, clientY: 300 }]),
      );
      const contentMove = makeTouchEvent("touchmove", [{ identifier: 2, clientX: 160, clientY: 360 }]);
      main.dispatchEvent(contentMove);
      expect(contentMove.defaultPrevented).toBe(false);
      main.dispatchEvent(makeTouchEvent("touchend", []));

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
      const topbar = document.createElement("header");
      topbar.className = "workspace-topbar";
      document.body.appendChild(topbar);

      topbar.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 1, clientX: 160, clientY: 30 }]),
      );
      const move = makeTouchEvent("touchmove", [{ identifier: 1, clientX: 160, clientY: 90 }]);
      topbar.dispatchEvent(move);
      expect(move.defaultPrevented).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("never keeps a permanent non-passive touchmove listener during normal vertical chat scrolling", () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const cleanup = installIosViewportGuard();
    try {
      // No permanent touchmove listener registered on install.
      const installTouchMoves = addSpy.mock.calls.filter(([type]) => type === "touchmove");
      expect(installTouchMoves).toHaveLength(0);

      // Touching inside the conversation scroller must never attach touchmove.
      const scroller = document.createElement("div");
      scroller.setAttribute("data-conversation-scroll", "true");
      const para = document.createElement("p");
      scroller.appendChild(para);
      document.body.appendChild(scroller);

      para.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 10, clientX: 180, clientY: 420 }]),
      );
      expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(0);
      para.dispatchEvent(
        makeTouchEvent("touchmove", [{ identifier: 10, clientX: 180, clientY: 260 }]),
      );
      para.dispatchEvent(makeTouchEvent("touchend", []));
      expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(0);

      // Touching fixed chrome attaches scoped touchmove and removes it on touchend.
      const topbar = document.createElement("header");
      topbar.className = "workspace-topbar";
      document.body.appendChild(topbar);
      topbar.dispatchEvent(
        makeTouchEvent("touchstart", [{ identifier: 11, clientX: 160, clientY: 20 }]),
      );
      expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(1);
      topbar.dispatchEvent(makeTouchEvent("touchend", []));
      expect(removeSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(1);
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
