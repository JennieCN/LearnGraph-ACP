import { useLayoutEffect, type RefObject } from "react";
import { resetRootWindowScroll } from "@/lib/ios-viewport-guard";

const KEYBOARD_HEIGHT_THRESHOLD_PX = 100;

/**
 * Fit the mobile chat container to the visible viewport when the soft keyboard
 * opens, without letting iOS Safari visualViewport panning (`offsetTop`) or
 * idle scroll jitters bounce the composer vertically or expose bottom whitespace.
 */
export function useMobileChatViewport(canvas: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const main = canvas.current?.closest<HTMLElement>(".workspace-main--chat");
    const viewport = window.visualViewport;
    if (!enabled || !main || !viewport) return;

    let frame = 0;
    const clear = () => {
      main.style.removeProperty("--chat-visible-height");
      main.style.removeProperty("--chat-bottom-safe-area");
      main.style.removeProperty("--chat-viewport-top");
      delete main.dataset.keyboardOpen;
    };
    const update = () => {
      frame = 0;
      resetRootWindowScroll();
      if (Math.abs(viewport.scale - 1) > 0.01) {
        clear();
        return;
      }
      const layoutHeight = Math.max(
        window.innerHeight,
        document.documentElement.clientHeight,
      );
      const visibleHeight = Math.floor(viewport.height);
      if (visibleHeight <= 0) {
        clear();
        return;
      }
      const keyboardOpen = layoutHeight - viewport.height > KEYBOARD_HEIGHT_THRESHOLD_PX;
      if (!keyboardOpen) {
        // When the keyboard is closed, let the fixed 100% viewport container own
        // the height so minor iOS scroll / rubber-band events never nudge the composer.
        clear();
        return;
      }

      // Keyboard is open: size strictly to visualViewport.height (never
      // height + offsetTop, which oscillates as iOS pans the visual viewport).
      main.style.setProperty("--chat-visible-height", `${visibleHeight}px`);
      main.style.setProperty("--chat-bottom-safe-area", "0px");
      main.dataset.keyboardOpen = "true";

      const maxOffsetTop = Math.max(0, layoutHeight - visibleHeight);
      const offsetTop = Math.min(Math.max(0, Math.round(viewport.offsetTop)), maxOffsetTop);
      if (offsetTop > 0) {
        main.style.setProperty("--chat-viewport-top", `${offsetTop}px`);
      } else {
        main.style.removeProperty("--chat-viewport-top");
      }
    };
    const onWindowScroll = () => {
      resetRootWindowScroll();
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", onWindowScroll, { passive: true });
    return () => {
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onWindowScroll);
      cancelAnimationFrame(frame);
      clear();
    };
  }, [canvas, enabled]);
}
