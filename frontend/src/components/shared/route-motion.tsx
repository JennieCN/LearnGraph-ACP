import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { useLocation, useNavigationType } from "react-router-dom";
import {
  consumeEdgeBackGestureCompleted,
  consumeMobileBackNavigation,
  isMobilePrimaryTabPath,
  isPhoneViewport,
} from "@/lib/mobile-shell";

export type RouteTransitionKind = "desktop" | "tab" | "push" | "pop" | "none";

/**
 * In-memory scroll position cache for the 4 Paradigm-A primary tabs on phone
 * viewports so 0ms instant tab switching preserves each list's exact scrollTop.
 */
const primaryTabScrollCache = new Map<string, number>();

export function clearPrimaryTabScrollCache(): void {
  primaryTabScrollCache.clear();
}

export function readPrimaryTabScrollTop(pathname: string): number | undefined {
  return primaryTabScrollCache.get(pathname);
}

function resolveTabScrollElement(
  pathname: string,
  allowWorkspaceMainFallback = true,
): HTMLElement | null {
  if (typeof document === "undefined") return null;
  if (/\/chats\/?$/.test(pathname)) {
    return (
      document.querySelector<HTMLElement>('[data-mobile-primary-scroll="chats"]') ??
      (allowWorkspaceMainFallback
        ? document.querySelector<HTMLElement>(".workspace-main")
        : null)
    );
  }
  if (/\/sources\/?$/.test(pathname)) {
    return (
      document.querySelector<HTMLElement>('[data-mobile-primary-scroll="sources"]') ??
      document.querySelector<HTMLElement>(".file-library-results") ??
      (allowWorkspaceMainFallback
        ? document.querySelector<HTMLElement>(".workspace-main")
        : null)
    );
  }
  if (/\/documents\/[^/]+(?:\/|$)/.test(pathname)) {
    return (
      document.querySelector<HTMLElement>(".document-pdf-surface--continuous") ??
      document.querySelector<HTMLElement>(".document-learning-main") ??
      (allowWorkspaceMainFallback
        ? document.querySelector<HTMLElement>(".workspace-main")
        : null)
    );
  }
  return document.querySelector<HTMLElement>(".workspace-main");
}

function classifyMobileTransition(
  prevPath: string,
  nextPath: string,
  navigationType: "POP" | "PUSH" | "REPLACE",
  gestureCompleted: boolean,
  explicitBack: boolean,
): RouteTransitionKind {
  if (gestureCompleted) {
    return "none";
  }
  const prevPrimary = isMobilePrimaryTabPath(prevPath);
  const nextPrimary = isMobilePrimaryTabPath(nextPath);

  if (prevPrimary && nextPrimary) {
    return "tab";
  }
  if (explicitBack || navigationType === "POP") {
    return "pop";
  }
  if (!nextPrimary) {
    return "push";
  }
  // Returning from a secondary page back to a primary tab via navigate()
  if (!prevPrimary && nextPrimary) {
    return "pop";
  }
  return "push";
}

/**
 * Route transition controller:
 * - Desktop (`>= 768px`): keeps the existing subtle `data-route-animate="true"`
 *   enter animation without blocking the shell.
 * - Phone (`< 768px`, Paradigm A):
 *   - Primary Tab <-> Primary Tab: 0ms instant switch (`tab`) with in-memory
 *     `scrollTop` preservation/restoration.
 *   - Primary Tab -> Secondary Detail (or deeper): native iOS horizontal push.
 *   - Secondary Detail -> Back: native iOS pop, or skipped (`none`) when the
 *     L1 left-edge interactive swipe-back gesture already animated the exit.
 */
export function RouteMotion({
  children,
  contentRef,
}: {
  children: ReactNode;
  contentRef?: RefObject<HTMLDivElement | null>;
}) {
  const location = useLocation();
  const navigationType = useNavigationType();

  // Query parameters represent in-page state, including graph selection and filters.
  // Chat owns live stream state and resets session-specific UI itself. Keep
  // that canvas mounted across /chat/new -> /chat/:id and session switches;
  // replacing it here strands SSE updates in the outgoing component until
  // the durable history is fetched after generation finishes.
  const chatWorkspacePath = location.pathname.match(/^(\/w\/[^/]+\/chat)\/[^/]+$/)?.[1];
  const routeKey = chatWorkspacePath ?? location.pathname;

  const previousKeyRef = useRef(routeKey);
  const previousPathRef = useRef(location.pathname);
  const hasNavigatedRef = useRef(false);
  const transitionKindRef = useRef<RouteTransitionKind>("none");

  if (previousKeyRef.current !== routeKey) {
    const prevPath = previousPathRef.current;
    previousKeyRef.current = routeKey;
    previousPathRef.current = location.pathname;
    hasNavigatedRef.current = true;

    const gestureDone = consumeEdgeBackGestureCompleted();
    const explicitBack = consumeMobileBackNavigation();

    if (isPhoneViewport()) {
      transitionKindRef.current = classifyMobileTransition(
        prevPath,
        location.pathname,
        navigationType,
        gestureDone,
        explicitBack,
      );
    } else {
      transitionKindRef.current = "desktop";
    }
  } else {
    previousPathRef.current = location.pathname;
  }

  // Track scrollTop while on a primary tab so switching away and returning
  // restores the exact offset immediately.
  useEffect(() => {
    if (!isPhoneViewport() || !isMobilePrimaryTabPath(location.pathname)) {
      return;
    }
    const currentPath = location.pathname;
    const capture = () => {
      // During unmount cleanup, dedicated per-tab scrollers (chats/sources)
      // are already detached from the DOM; avoid falling back to the
      // overflow-hidden `.workspace-main` and clobbering the cached offset with 0.
      const scroller = resolveTabScrollElement(currentPath, false);
      if (scroller) {
        primaryTabScrollCache.set(currentPath, scroller.scrollTop);
      }
    };
    const onScroll = (event: Event) => {
      const scroller = resolveTabScrollElement(currentPath);
      if (scroller && event.target === scroller) {
        primaryTabScrollCache.set(currentPath, scroller.scrollTop);
      }
    };
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      capture();
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [location.pathname]);

  // Restore cached scrollTop immediately when re-entering a primary tab on phone.
  useLayoutEffect(() => {
    if (!isPhoneViewport() || !isMobilePrimaryTabPath(location.pathname)) {
      return;
    }
    const savedTop = primaryTabScrollCache.get(location.pathname);
    if (savedTop === undefined || savedTop <= 0) {
      return;
    }
    const apply = () => {
      const scroller = resolveTabScrollElement(location.pathname);
      if (scroller && scroller.scrollTop !== savedTop) {
        scroller.scrollTop = savedTop;
      }
    };
    apply();
    const rafId = window.requestAnimationFrame(apply);
    return () => window.cancelAnimationFrame(rafId);
  }, [location.pathname]);

  const transitionKind = hasNavigatedRef.current ? transitionKindRef.current : "none";
  const shouldAnimate =
    hasNavigatedRef.current &&
    transitionKind !== "tab" &&
    transitionKind !== "none";

  const internalRef = useRef<HTMLDivElement | null>(null);
  const assignRef = (node: HTMLDivElement | null) => {
    internalRef.current = node;
    if (contentRef) {
      contentRef.current = node;
    }
  };

  useEffect(() => {
    const node = internalRef.current;
    if (!node || !shouldAnimate) return;
    const clearAnimationLayer = (event: AnimationEvent) => {
      if (event.target !== node) return;
      // Release animation/compositing layer once push/pop/enter finishes so
      // iOS Safari never keeps a huge transformed texture over the chat scroll.
      node.removeAttribute("data-route-animate");
      node.style.willChange = "auto";
    };
    node.addEventListener("animationend", clearAnimationLayer);
    return () => {
      node.removeEventListener("animationend", clearAnimationLayer);
    };
  }, [routeKey, shouldAnimate]);

  return (
    <div
      className="workspace-route-motion"
      data-route-animate={shouldAnimate ? "true" : undefined}
      data-route-transition={hasNavigatedRef.current ? transitionKind : undefined}
      key={routeKey}
      ref={assignRef}
    >
      {children}
    </div>
  );
}
