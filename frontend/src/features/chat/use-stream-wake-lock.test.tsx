import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useStreamWakeLock } from "./use-stream-wake-lock";

function setMatchMedia(matchesMap: Record<string, boolean>) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: Boolean(matchesMap[query]),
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

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function createFakeSentinel() {
  const listeners = new Set<() => void>();
  const sentinel = {
    released: false,
    release: vi.fn(async () => {
      sentinel.released = true;
      for (const listener of listeners) listener();
    }),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "release") listeners.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "release") listeners.delete(listener);
    }),
  };
  return sentinel;
}

function WakeLockHarness({ streaming }: { streaming: boolean }) {
  useStreamWakeLock(streaming);
  return null;
}

describe("useStreamWakeLock", () => {
  const originalMatchMedia = window.matchMedia;
  const originalWakeLock = (navigator as Navigator & { wakeLock?: unknown }).wakeLock;

  beforeEach(() => {
    document.documentElement.classList.remove("is-pwa-standalone");
    setVisibility("visible");
    setMatchMedia({ "(max-width: 1023px)": true });
  });

  afterEach(() => {
    document.documentElement.classList.remove("is-pwa-standalone");
    setVisibility("visible");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: originalWakeLock,
    });
    vi.restoreAllMocks();
  });

  it("acquires wake lock while streaming on mobile/PWA and releases immediately when streaming stops", async () => {
    const sentinel = createFakeSentinel();
    const request = vi.fn().mockResolvedValue(sentinel);
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    const { rerender } = render(<WakeLockHarness streaming={false} />);
    expect(request).not.toHaveBeenCalled();

    rerender(<WakeLockHarness streaming={true} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("screen");
    expect(sentinel.release).not.toHaveBeenCalled();

    rerender(<WakeLockHarness streaming={false} />);
    expect(sentinel.release).toHaveBeenCalledTimes(1);
  });

  it("releases on unmount and on visibility hidden, and re-acquires when returning visible while still streaming", async () => {
    const first = createFakeSentinel();
    const second = createFakeSentinel();
    const request = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    const { unmount } = render(<WakeLockHarness streaming={true} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);

    // Hide page -> immediately release first sentinel
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(first.release).toHaveBeenCalledTimes(1);

    // Return to foreground while still streaming -> re-acquire wake lock
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(second.release).not.toHaveBeenCalled();

    // Unmount -> immediately release second sentinel
    unmount();
    expect(second.release).toHaveBeenCalledTimes(1);
  });

  it("releases late-resolved sentinel immediately if streaming ended before request settled", async () => {
    let resolveLock!: (sentinel: ReturnType<typeof createFakeSentinel>) => void;
    const request = vi.fn(
      () =>
        new Promise<ReturnType<typeof createFakeSentinel>>((resolve) => {
          resolveLock = resolve;
        }),
    );
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    const { rerender } = render(<WakeLockHarness streaming={true} />);
    rerender(<WakeLockHarness streaming={false} />);

    const lateSentinel = createFakeSentinel();
    await act(async () => {
      resolveLock(lateSentinel);
      await Promise.resolve();
    });

    expect(lateSentinel.release).toHaveBeenCalledTimes(1);
  });

  it("does not request wake lock on desktop (>= 1024px, non-PWA)", async () => {
    setMatchMedia({ "(max-width: 1023px)": false, "(display-mode: standalone)": false });
    const request = vi.fn();
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    render(<WakeLockHarness streaming={true} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("degrades silently when wakeLock API is missing or request rejects (e.g. Low Power Mode)", async () => {
    // Missing wakeLock API
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: undefined,
    });
    const first = render(<WakeLockHarness streaming={true} />);
    first.unmount();

    // Rejected promise
    const request = vi.fn().mockRejectedValue(new DOMException("Low Power Mode", "NotAllowedError"));
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request },
    });

    expect(() => render(<WakeLockHarness streaming={true} />)).not.toThrow();
    await act(async () => {
      await Promise.resolve();
    });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
