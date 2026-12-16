import { useEffect } from "react";

const OVERFLOW_TOLERANCE_PX = 1;
const HORIZONTAL_LOCK_MIN_PX = 8;
const HORIZONTAL_LOCK_SLOPE = 1.1;

const EXEMPT_INTERACTIVE_SELECTOR =
  'input[type="range"], [role="slider"], .react-flow, [data-image-interactive="true"], [data-ios-scroll-guard="ignore"], [data-ios-lock-touch="false"]';

/**
 * Fixed non-scrolling chrome surfaces where a vertical touch drag would
 * otherwise bleed into iOS WebKit's root viewport and expose blank bands.
 * Main scrolling containers (`.workspace-main`, `[data-conversation-scroll]`,
 * sheet bodies, etc.) are intentionally NOT matched so native iOS momentum
 * scrolling and rubber-band overscroll work uninterrupted with zero
 * per-frame `getComputedStyle` overhead.
 */
const LOCKED_CHROME_SELECTOR = [
  ".workspace-topbar",
  ".mobile-tab-bar",
  ".chat-composer-dock",
  "[data-ios-composer-shell]",
  ".mobile-bottom-sheet__backdrop",
  ".mobile-bottom-sheet__handle-area",
  ".mobile-action-sheet__backdrop",
  ".mobile-nav-drawer-overlay",
  ".graph-drawer-backdrop",
  '[data-ios-lock-touch]:not([data-ios-lock-touch="false"])',
].join(", ");

const PHONE_MEDIA_QUERY = "(max-width: 767px)";
const STANDALONE_TABLET_MEDIA_QUERY = "(max-width: 1023px)";
const KEYBOARD_INSET_THRESHOLD_PX = 80;

function isMobileViewportVarsActive(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.classList.contains("is-native-app")) return true;
  if (typeof window.matchMedia !== "function") return false;
  return window.matchMedia(STANDALONE_TABLET_MEDIA_QUERY).matches;
}

export function clearMobileVisualViewportVars(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.removeProperty("--visual-viewport-height");
  root.style.removeProperty("--visual-viewport-bottom-inset");
  delete root.dataset.keyboardOpen;
}

/**
 * Sync `--visual-viewport-height` and `--visual-viewport-bottom-inset` on mobile
 * viewports (< 1024px or native app) without adding `viewport.offsetTop` (which
 * would cancel out the iOS soft keyboard height).
 */
export function syncMobileVisualViewportVars(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!isMobileViewportVarsActive()) {
    clearMobileVisualViewportVars();
    return;
  }
  const viewport = window.visualViewport;
  if (!viewport) {
    clearMobileVisualViewportVars();
    return;
  }
  if (Math.abs(viewport.scale - 1) > 0.01) {
    clearMobileVisualViewportVars();
    return;
  }
  const root = document.documentElement;
  const visibleHeight = Math.max(0, Math.floor(viewport.height));
  if (visibleHeight <= 0) {
    clearMobileVisualViewportVars();
    return;
  }
  const layoutHeight = Math.max(window.innerHeight, root.clientHeight);
  const rawInset = Math.max(0, Math.round(layoutHeight - viewport.height));
  const keyboardOpen = rawInset > KEYBOARD_INSET_THRESHOLD_PX;
  root.style.setProperty("--visual-viewport-height", `${visibleHeight}px`);
  root.style.setProperty(
    "--visual-viewport-bottom-inset",
    `${keyboardOpen ? rawInset : 0}px`,
  );
  if (keyboardOpen) {
    root.dataset.keyboardOpen = "true";
  } else {
    delete root.dataset.keyboardOpen;
  }
}

/**
 * Reset accidental root-document scroll drift (`window.scrollY` / `scrollX`)
 * that iOS Safari and iOS Standalone PWA can introduce during keyboard focus
 * or rubber-band gestures.
 */
export function resetRootWindowScroll(): boolean {
  if (typeof window === "undefined") return false;
  const scrollY =
    window.scrollY ||
    document.documentElement?.scrollTop ||
    document.body?.scrollTop ||
    0;
  const scrollX =
    window.scrollX ||
    document.documentElement?.scrollLeft ||
    document.body?.scrollLeft ||
    0;
  if (scrollY === 0 && scrollX === 0) return false;
  window.scrollTo(0, 0);
  if (document.documentElement) document.documentElement.scrollTop = 0;
  if (document.body) document.body.scrollTop = 0;
  return true;
}

/**
 * Decide whether a single-finger `touchmove` event should be prevented to stop
 * pass-through scrolling on fixed non-scrolling chrome surfaces.
 *
 * Design principles (L1 Native Physics):
 * - Zero `window.getComputedStyle()` calls in `touchmove`.
 * - Never calls `preventDefault()` on scrollable containers at `atTop`/`atBottom`,
 *   restoring native iOS rubber-band bounce and momentum scrolling.
 * - Only locks vertical touch drag on fixed non-scrolling chrome (top bar,
 *   bottom tab bar, composer shell, backdrops, or `[data-ios-lock-touch]`),
 *   while allowing overflowing multiline `<textarea>` elements inside the
 *   composer shell to scroll natively.
 */
export function shouldPreventRootOverscrollTouchMove(
  target: EventTarget | null,
  deltaX: number,
  deltaY: number,
  totalDeltaX = deltaX,
  totalDeltaY = deltaY,
): boolean {
  if (!(target instanceof Element)) return false;
  if (deltaY === 0) return false;
  if (Math.abs(deltaX) > Math.abs(deltaY)) return false;
  if (
    Math.abs(totalDeltaX) >= HORIZONTAL_LOCK_MIN_PX &&
    Math.abs(totalDeltaX) > Math.abs(totalDeltaY) * HORIZONTAL_LOCK_SLOPE
  ) {
    return false;
  }

  if (target.closest(EXEMPT_INTERACTIVE_SELECTOR)) {
    return false;
  }

  // Allow overflowing multiline textareas (e.g. inside the chat composer dock)
  // to scroll natively, including their own rubber-band boundaries.
  const textarea = target.closest("textarea");
  if (
    textarea instanceof HTMLTextAreaElement &&
    textarea.scrollHeight > textarea.clientHeight + OVERFLOW_TOLERANCE_PX
  ) {
    return false;
  }

  // Only block pass-through vertical drag on fixed non-scrolling chrome.
  return Boolean(target.closest(LOCKED_CHROME_SELECTOR));
}

function isViewportGuardActive(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  if (window.matchMedia(PHONE_MEDIA_QUERY).matches) return true;
  if (
    document.documentElement.classList.contains("is-pwa-standalone") &&
    window.matchMedia(STANDALONE_TABLET_MEDIA_QUERY).matches
  ) {
    return true;
  }
  return false;
}

type TouchTrack = {
  identifier: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
};

function findTouch(list: TouchList, identifier: number): Touch | null {
  for (let index = 0; index < list.length; index += 1) {
    const touch = list[index];
    if (touch && touch.identifier === identifier) return touch;
  }
  return null;
}

function isLockedChromeTouchStart(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(EXEMPT_INTERACTIVE_SELECTOR)) return false;
  const textarea = target.closest("textarea");
  if (
    textarea instanceof HTMLTextAreaElement &&
    textarea.scrollHeight > textarea.clientHeight + OVERFLOW_TOLERANCE_PX
  ) {
    return false;
  }
  return Boolean(target.closest(LOCKED_CHROME_SELECTOR));
}

/**
 * Installs mobile root-viewport overscroll protection on `document` & `window`.
 * Inactive on desktop (`>= 1024px`) and non-PWA tablet (`768px-1023px`).
 *
 * Performance contract (iOS WebKit compositor scrolling):
 * - NEVER keeps a permanent `{ passive: false }` `touchmove` listener on
 *   `document` (which forces WebKit onto synchronous main-thread scrolling for
 *   every frame of every scroll container).
 * - Dynamically attaches `{ passive: false }` `touchmove` ONLY for the lifespan
 *   of a touch that actually started on a locked non-scrolling chrome surface,
 *   and removes it immediately on `touchend` / `touchcancel`.
 */
export function installIosViewportGuard(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  let active = isViewportGuardActive();
  let track: TouchTrack | null = null;
  let touchMoveBound = false;
  let viewportFrame = 0;

  const unbindTouchMove = () => {
    if (!touchMoveBound) return;
    touchMoveBound = false;
    document.removeEventListener("touchmove", onTouchMove);
  };

  const bindTouchMove = () => {
    if (touchMoveBound) return;
    touchMoveBound = true;
    document.addEventListener("touchmove", onTouchMove, { passive: false });
  };

  const scheduleViewportSync = () => {
    if (viewportFrame) return;
    viewportFrame = window.requestAnimationFrame(() => {
      viewportFrame = 0;
      syncMobileVisualViewportVars();
    });
  };

  const syncActive = () => {
    active = isViewportGuardActive();
    syncMobileVisualViewportVars();
    if (!active) {
      track = null;
      unbindTouchMove();
      return;
    }
    resetRootWindowScroll();
  };

  const onTouchStart = (event: TouchEvent) => {
    if (!active) return;
    if (event.touches.length !== 1 || !isLockedChromeTouchStart(event.target)) {
      track = null;
      unbindTouchMove();
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    track = {
      identifier: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
    };
    bindTouchMove();
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!active || !track || event.defaultPrevented) return;
    if (event.touches.length !== 1) {
      track = null;
      unbindTouchMove();
      return;
    }
    const touch = findTouch(event.touches, track.identifier);
    if (!touch) return;

    const deltaX = touch.clientX - track.lastX;
    const deltaY = touch.clientY - track.lastY;
    const totalDeltaX = touch.clientX - track.startX;
    const totalDeltaY = touch.clientY - track.startY;
    track.lastX = touch.clientX;
    track.lastY = touch.clientY;

    if (
      shouldPreventRootOverscrollTouchMove(
        event.target,
        deltaX,
        deltaY,
        totalDeltaX,
        totalDeltaY,
      ) &&
      event.cancelable
    ) {
      event.preventDefault();
    }
  };

  const onTouchFinish = (event: TouchEvent) => {
    if (!track) {
      unbindTouchMove();
      return;
    }
    if (!findTouch(event.touches, track.identifier)) {
      track = null;
      unbindTouchMove();
    }
  };

  const onWindowScroll = () => {
    if (!active) return;
    resetRootWindowScroll();
  };

  const phoneMedia = window.matchMedia(PHONE_MEDIA_QUERY);
  const standaloneTabletMedia = window.matchMedia(STANDALONE_TABLET_MEDIA_QUERY);
  const bindMedia = (media: MediaQueryList) => {
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", syncActive);
      return () => media.removeEventListener("change", syncActive);
    }
    media.addListener(syncActive);
    return () => media.removeListener(syncActive);
  };
  const unbindPhone = bindMedia(phoneMedia);
  const unbindTablet = bindMedia(standaloneTabletMedia);

  document.addEventListener("touchstart", onTouchStart, { passive: true });
  document.addEventListener("touchend", onTouchFinish, { passive: true });
  document.addEventListener("touchcancel", onTouchFinish, { passive: true });
  window.addEventListener("scroll", onWindowScroll, { passive: true });
  window.addEventListener("resize", scheduleViewportSync, { passive: true });
  window.visualViewport?.addEventListener("resize", scheduleViewportSync);
  window.visualViewport?.addEventListener("scroll", scheduleViewportSync);

  syncActive();

  return () => {
    unbindPhone();
    unbindTablet();
    document.removeEventListener("touchstart", onTouchStart);
    unbindTouchMove();
    document.removeEventListener("touchend", onTouchFinish);
    document.removeEventListener("touchcancel", onTouchFinish);
    window.removeEventListener("scroll", onWindowScroll);
    window.removeEventListener("resize", scheduleViewportSync);
    window.visualViewport?.removeEventListener("resize", scheduleViewportSync);
    window.visualViewport?.removeEventListener("scroll", scheduleViewportSync);
    if (viewportFrame) window.cancelAnimationFrame(viewportFrame);
    clearMobileVisualViewportVars();
    track = null;
  };
}

export function IosViewportGuard() {
  useEffect(() => installIosViewportGuard(), []);
  return null;
}
