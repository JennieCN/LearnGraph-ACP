import { useEffect } from "react";

import { isMobileOrPwaRetentionActive } from "@/lib/mobile-background-retention";

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

type NavigatorWithWakeLock = Omit<Navigator, "wakeLock"> & {
  wakeLock?: {
    request?: (type: "screen") => Promise<WakeLockSentinelLike>;
  };
};

/**
 * Keeps the screen awake on mobile / PWA standalone viewports strictly while
 * an assistant response is actively streaming and the page is visible.
 *
 * - Never requests a lock on desktop (`>= 1024px`, non-PWA).
 * - Immediately releases the lock when streaming finishes/errors/stops, when
 *   the page becomes hidden, or when the component unmounts.
 * - Re-acquires automatically if the user returns to the foreground while
 *   streaming is still active.
 * - Silently degrades if the Screen Wake Lock API is unavailable or rejected
 *   (e.g. Low Power Mode, browser policy, unsupported platform).
 */
export function useStreamWakeLock(streaming: boolean): void {
  useEffect(() => {
    if (!streaming) return;
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (!isMobileOrPwaRetentionActive()) return;

    const wakeLock = (window.navigator as NavigatorWithWakeLock).wakeLock;
    if (!wakeLock || typeof wakeLock.request !== "function") return;
    const requestWakeLock = wakeLock.request.bind(wakeLock);

    let cancelled = false;
    let requesting = false;
    let activeSentinel: WakeLockSentinelLike | null = null;

    const detachSentinel = (sentinel: WakeLockSentinelLike | null) => {
      if (!sentinel) return;
      sentinel.removeEventListener?.("release", onSentinelRelease);
      if (activeSentinel === sentinel) {
        activeSentinel = null;
      }
    };

    const onSentinelRelease = () => {
      detachSentinel(activeSentinel);
    };

    const releaseCurrent = () => {
      const sentinel = activeSentinel;
      if (!sentinel) return;
      detachSentinel(sentinel);
      try {
        void Promise.resolve(sentinel.release()).catch(() => undefined);
      } catch {
        // Ignore release errors on already-released sentinels.
      }
    };

    const requestLock = async () => {
      if (cancelled || requesting) return;
      if (document.visibilityState !== "visible") return;
      if (!isMobileOrPwaRetentionActive()) return;
      if (activeSentinel && activeSentinel.released !== true) return;

      requesting = true;
      try {
        const sentinel = await requestWakeLock("screen");
        if (
          cancelled ||
          document.visibilityState !== "visible" ||
          !isMobileOrPwaRetentionActive()
        ) {
          try {
            await sentinel.release();
          } catch {
            // Silent degradation.
          }
          return;
        }
        activeSentinel = sentinel;
        sentinel.addEventListener?.("release", onSentinelRelease);
      } catch {
        // Low Power Mode, permission refusal, or unsupported WebView: degrade silently.
      } finally {
        requesting = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void requestLock();
      } else {
        releaseCurrent();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void requestLock();

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseCurrent();
    };
  }, [streaming]);
}
