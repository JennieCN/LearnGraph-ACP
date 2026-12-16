import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMobileChatViewport } from "./use-mobile-chat-viewport";

describe("useMobileChatViewport", () => {
  const originalInnerHeight = window.innerHeight;
  const originalVisualViewport = window.visualViewport;
  const originalScrollTo = window.scrollTo;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  beforeEach(() => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    let nextId = 1;
    const pending = new Map<number, FrameRequestCallback>();
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, cb);
      queueMicrotask(() => {
        const fn = pending.get(id);
        if (!fn) return;
        pending.delete(id);
        fn(0);
      });
      return id;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => {
      pending.delete(id);
    }) as typeof window.cancelAnimationFrame;
  });

  afterEach(() => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalInnerHeight,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: originalVisualViewport,
    });
    window.scrollTo = originalScrollTo;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    vi.restoreAllMocks();
  });

  it("keeps height steady when keyboard is closed and tracks viewport.height without offsetTop inflation when open", async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockViewport = {
      height: 852,
      offsetTop: 0,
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
    const emit = async (type: string) => {
      await act(async () => {
        listeners.get(type)?.forEach((fn) => fn(new Event(type)));
        await Promise.resolve();
      });
    };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 852 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockViewport });

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      useMobileChatViewport(ref, true);
      return (
        <main className="workspace-main--chat">
          <div className="chat-canvas-page is-phone-chat" ref={ref} />
        </main>
      );
    }

    const { container } = render(<Harness />);
    const main = container.querySelector<HTMLElement>(".workspace-main--chat")!;

    // Idle state (keyboard closed): no inline height overrides so scroll jitters cannot jump the composer.
    expect(main.style.getPropertyValue("--chat-visible-height")).toBe("");
    expect(main.dataset.keyboardOpen).toBeUndefined();

    // iOS Safari opens keyboard (516px visible) AND pans visualViewport by offsetTop=336px.
    mockViewport.height = 516;
    mockViewport.offsetTop = 336;
    await emit("resize");
    expect(main.style.getPropertyValue("--chat-visible-height")).toBe("516px");
    expect(main.style.getPropertyValue("--chat-bottom-safe-area")).toBe("0px");
    expect(main.style.getPropertyValue("--chat-viewport-top")).toBe("336px");
    expect(main.dataset.keyboardOpen).toBe("true");

    // iOS changes offsetTop during scrolling/typing: visible height MUST stay 516px (never inflated to 852px).
    mockViewport.offsetTop = 120;
    await emit("scroll");
    expect(main.style.getPropertyValue("--chat-visible-height")).toBe("516px");
    expect(main.style.getPropertyValue("--chat-viewport-top")).toBe("120px");

    // Keyboard closes: all keyboard overrides clear cleanly.
    mockViewport.height = 852;
    mockViewport.offsetTop = 0;
    await emit("resize");
    expect(main.style.getPropertyValue("--chat-visible-height")).toBe("");
    expect(main.style.getPropertyValue("--chat-bottom-safe-area")).toBe("");
    expect(main.style.getPropertyValue("--chat-viewport-top")).toBe("");
    expect(main.dataset.keyboardOpen).toBeUndefined();
  });

  it("resets window scrollY drift when keyboard is closed and clamps excessive offsetTop when open", async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const mockViewport = {
      height: 852,
      offsetTop: 0,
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
    const emit = async (type: string) => {
      await act(async () => {
        listeners.get(type)?.forEach((fn) => fn(new Event(type)));
        await Promise.resolve();
      });
    };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 852 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: mockViewport });
    Object.defineProperty(window, "scrollY", { configurable: true, value: 64 });

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      useMobileChatViewport(ref, true);
      return (
        <main className="workspace-main--chat">
          <div className="chat-canvas-page is-phone-chat" ref={ref} />
        </main>
      );
    }

    const { container } = render(<Harness />);
    const main = container.querySelector<HTMLElement>(".workspace-main--chat")!;

    // Even with keyboard closed, initial drift must be reset immediately to 0.
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(main.style.getPropertyValue("--chat-viewport-top")).toBe("");
    expect(main.dataset.keyboardOpen).toBeUndefined();

    // Window scroll events while keyboard is closed also snap back to 0.
    vi.mocked(window.scrollTo).mockClear();
    window.dispatchEvent(new Event("scroll"));
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);

    // Transient WebKit offsetTop larger than (layoutHeight - visibleHeight) is clamped
    // so the container can never translate past the bottom edge.
    mockViewport.height = 516;
    mockViewport.offsetTop = 420;
    await emit("resize");
    expect(main.style.getPropertyValue("--chat-visible-height")).toBe("516px");
    expect(main.style.getPropertyValue("--chat-viewport-top")).toBe("336px");

    Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
  });
});
