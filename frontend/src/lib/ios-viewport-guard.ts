import { useEffect } from "react";

const SCROLLABLE_OVERFLOW_VALUES = new Set(["auto", "scroll", "overlay"]);
const OVERFLOW_TOLERANCE_PX = 1;
const HORIZONTAL_LOCK_MIN_PX = 8;
const HORIZONTAL_LOCK_SLOPE = 1.1;

const EXEMPT_INTERACTIVE_SELECTOR =
  'input[type="range"], [role="slider"], .react-flow, [data-image-interactive="true"], [data-ios-scroll-guard="ignore"]';

const PHONE_MEDIA_QUERY = "(max-width: 767px)";
const STANDALONE_TABLET_MEDIA_QUERY = "(max-width: 1023px)";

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

function isVerticallyScrollableStyle(element: Element, style: CSSStyleDeclaration): boolean {
  if (SCROLLABLE_OVERFLOW_VALUES.has(style.overflowY)) return true;
  if (element.tagName === "TEXTAREA") {
    return style.overflowY !== "hidden" && style.overflowY !== "clip";
  }
  return false;
}

/**
 * Decide whether a single-finger `touchmove` event would chain into iOS WebKit's
 * root viewport and drag the whole page (exposing whitespace below the composer).
 *
 * Returns `true` when the event should be `preventDefault()`'d:
 * - Vertical gesture (`deltaY !== 0` and not predominantly horizontal), AND
 * - No scrollable ancestor inside `<body>` can scroll further in the swipe direction.
 *
 * Always returns `false` (allows native behavior) for:
 * - Horizontal swipes (drawer gestures, horizontal tables/code/toolbars),
 * - Custom touch surfaces (React Flow canvas, range sliders, interactive image zoom, `touch-action: none`),
 * - Any overflowing scroll container (message list, non-chat `.workspace-main`, drawers, sheets,
 *   multiline `<textarea>`) that still has scroll room in the swipe direction.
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

  let node: Element | null = target;
  while (node && node !== document.body && node !== document.documentElement) {
    if (node.matches(EXEMPT_INTERACTIVE_SELECTOR)) return false;

    const style = window.getComputedStyle(node);
    if (style.touchAction === "none") return false;

    if (
      isVerticallyScrollableStyle(node, style) &&
      node.scrollHeight > node.clientHeight + OVERFLOW_TOLERANCE_PX
    ) {
      const atTop = node.scrollTop <= OVERFLOW_TOLERANCE_PX;
      const atBottom =
        node.scrollTop + node.clientHeight >= node.scrollHeight - OVERFLOW_TOLERANCE_PX;

      // deltaY < 0: finger moves UP -> scrolling content DOWN (toward bottom).
      // deltaY > 0: finger moves DOWN -> scrolling content UP (toward top).
      if ((deltaY < 0 && !atBottom) || (deltaY > 0 && !atTop)) {
        return false;
      }

      // Container explicitly stops scroll chaining and is already at its boundary:
      // prevent iOS WebKit from rubber-banding the outer root viewport.
      if (
        style.overscrollBehaviorY === "contain" ||
        style.overscrollBehaviorY === "none"
      ) {
        return true;
      }
    }

    node = node.parentElement;
  }

  return true;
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

/**
 * Installs mobile root-viewport overscroll protection on `document` & `window`.
 * Inactive on desktop (`>= 1024px`) and non-PWA tablet (`768px-1023px`).
 */
export function installIosViewportGuard(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  let active = isViewportGuardActive();
  let track: TouchTrack | null = null;

  const syncActive = () => {
    active = isViewportGuardActive();
    if (!active) {
      track = null;
      return;
    }
    resetRootWindowScroll();
  };

  const onTouchStart = (event: TouchEvent) => {
    if (!active) return;
    if (event.touches.length !== 1) {
      track = null;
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
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!active || !track || event.defaultPrevented) return;
    if (event.touches.length !== 1) {
      track = null;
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
    if (!track) return;
    if (!findTouch(event.touches, track.identifier)) {
      track = null;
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
  document.addEventListener("touchmove", onTouchMove, { passive: false });
  document.addEventListener("touchend", onTouchFinish, { passive: true });
  document.addEventListener("touchcancel", onTouchFinish, { passive: true });
  window.addEventListener("scroll", onWindowScroll, { passive: true });

  syncActive();

  return () => {
    unbindPhone();
    unbindTablet();
    document.removeEventListener("touchstart", onTouchStart);
    document.removeEventListener("touchmove", onTouchMove);
    document.removeEventListener("touchend", onTouchFinish);
    document.removeEventListener("touchcancel", onTouchFinish);
    window.removeEventListener("scroll", onWindowScroll);
    track = null;
  };
}

export function IosViewportGuard() {
  useEffect(() => installIosViewportGuard(), []);
  return null;
}
