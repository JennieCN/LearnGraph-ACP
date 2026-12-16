import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { createPortal } from "react-dom";
import { computeVelocityPxPerMs, GESTURE_FLICK_VELOCITY_PX_MS } from "@/lib/mobile-shell";
import { haptic } from "@/lib/native-bridge";
import { cn } from "@/lib/utils";
import "./mobile-bottom-sheet.css";

export interface MobileBottomSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  headerLeft?: ReactNode;
  headerRight?: ReactNode;
  footer?: ReactNode;
  /** Viewport height fractions (0..1), e.g. [0.45, 0.85]. Omit for auto content height. */
  snapPoints?: number[];
  initialSnapIndex?: number;
  activeSnapIndex?: number;
  onSnapChange?: (index: number) => void;
  /**
   * When `true` (default), renders a backdrop and blocks interaction behind the sheet.
   * When `false`, no blocking backdrop is rendered so the viewport above (e.g. PDF reader)
   * stays freely scrollable and selectable.
   */
  modal?: boolean;
  /** Whether drag-down, backdrop click, or Escape can dismiss the sheet. Default: true. */
  dismissible?: boolean;
  className?: string;
  bodyClassName?: string;
  ariaLabel?: string;
  container?: HTMLElement | null;
}

let openModalSheetCount = 0;

function incrementModalSheetLock(): void {
  openModalSheetCount += 1;
  document.documentElement.setAttribute("data-mobile-sheet-open", "true");
  document.documentElement.classList.add("has-mobile-sheet-open");
}

function decrementModalSheetLock(): void {
  openModalSheetCount = Math.max(0, openModalSheetCount - 1);
  if (openModalSheetCount === 0) {
    document.documentElement.removeAttribute("data-mobile-sheet-open");
    document.documentElement.classList.remove("has-mobile-sheet-open");
  }
}

function clampSnapIndex(index: number, snapPoints?: number[]): number {
  if (!snapPoints || snapPoints.length === 0) return 0;
  return Math.max(0, Math.min(snapPoints.length - 1, index));
}

function getViewportHeight(): number {
  if (typeof window === "undefined") return 800;
  return window.visualViewport?.height || window.innerHeight || 800;
}

type DragSession = {
  identifier: number;
  startY: number;
  lastDy: number;
  fromBody: boolean;
  locked: boolean;
  samples: Array<{ pos: number; time: number }>;
};

export function MobileBottomSheet({
  open,
  onOpenChange,
  children,
  title,
  description,
  headerLeft,
  headerRight,
  footer,
  snapPoints,
  initialSnapIndex = 0,
  activeSnapIndex,
  onSnapChange,
  modal = true,
  dismissible = true,
  className,
  bodyClassName,
  ariaLabel,
  container,
}: MobileBottomSheetProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragSession | null>(null);

  const [internalSnapIndex, setInternalSnapIndex] = useState(() =>
    clampSnapIndex(initialSnapIndex, snapPoints),
  );
  const [dragging, setDragging] = useState(false);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const currentSnapIndex = clampSnapIndex(
    activeSnapIndex !== undefined ? activeSnapIndex : internalSnapIndex,
    snapPoints,
  );

  const setSnapIndex = useCallback(
    (nextIndex: number) => {
      const clamped = clampSnapIndex(nextIndex, snapPoints);
      if (activeSnapIndex === undefined) {
        setInternalSnapIndex(clamped);
      }
      if (clamped !== currentSnapIndex) {
        haptic(1);
        onSnapChange?.(clamped);
      }
    },
    [activeSnapIndex, currentSnapIndex, onSnapChange, snapPoints],
  );

  // Reset to initialSnapIndex each time the sheet opens.
  useEffect(() => {
    if (!open) {
      setDragging(false);
      setDragOffsetY(0);
      dragRef.current = null;
      return;
    }
    if (activeSnapIndex === undefined) {
      setInternalSnapIndex(clampSnapIndex(initialSnapIndex, snapPoints));
    }
  }, [activeSnapIndex, initialSnapIndex, open, snapPoints]);

  // Modal scroll & gesture arbitration lock.
  useEffect(() => {
    if (!open || !modal) return;
    incrementModalSheetLock();
    return () => {
      decrementModalSheetLock();
    };
  }, [modal, open]);

  // Escape key dismissal.
  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissible, onOpenChange, open]);

  const startDrag = useCallback(
    (event: ReactTouchEvent, fromBody: boolean) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      if (fromBody && bodyRef.current && bodyRef.current.scrollTop > 0) {
        return;
      }
      dragRef.current = {
        identifier: touch.identifier,
        startY: touch.clientY,
        lastDy: 0,
        fromBody,
        locked: !fromBody,
        samples: [{ pos: touch.clientY, time: performance.now() }],
      };
      if (!fromBody) {
        setDragging(true);
      }
    },
    [],
  );

  const moveDrag = useCallback(
    (event: ReactTouchEvent) => {
      const session = dragRef.current;
      if (!session) return;
      let touch: React.Touch | null = null;
      for (let i = 0; i < event.touches.length; i += 1) {
        if (event.touches[i]?.identifier === session.identifier) {
          touch = event.touches[i]!;
          break;
        }
      }
      if (!touch) return;

      const rawDy = touch.clientY - session.startY;
      if (!session.locked) {
        if (Math.abs(rawDy) < 6) return;
        // Body scroll drag only hijacks downward pull when already at scrollTop === 0.
        if (rawDy <= 0 || (bodyRef.current && bodyRef.current.scrollTop > 0)) {
          dragRef.current = null;
          return;
        }
        session.locked = true;
        setDragging(true);
      }

      const now = performance.now();
      session.samples.push({ pos: touch.clientY, time: now });
      const cutoff = now - 80;
      while (session.samples.length > 2 && session.samples[0]!.time < cutoff) {
        session.samples.shift();
      }

      // Apply upward resistance when already at the highest snap point or auto-height.
      const atHighestSnap =
        !snapPoints || snapPoints.length === 0 || currentSnapIndex >= snapPoints.length - 1;
      let visualOffset = rawDy;
      if (rawDy < 0 && atHighestSnap) {
        visualOffset = -Math.round(32 * (1 - Math.exp(rawDy / 96)));
      }
      session.lastDy = rawDy;
      setDragOffsetY(visualOffset);
    },
    [currentSnapIndex, snapPoints],
  );

  const finishDrag = useCallback(() => {
    const session = dragRef.current;
    dragRef.current = null;
    if (!session || !session.locked) {
      setDragging(false);
      setDragOffsetY(0);
      return;
    }

    const vy = computeVelocityPxPerMs(session.samples);
    const dy = session.lastDy;
    const viewportH = getViewportHeight();
    const panelHeight = panelRef.current?.getBoundingClientRect().height || viewportH * 0.5;

    setDragging(false);
    setDragOffsetY(0);

    if (snapPoints && snapPoints.length > 0) {
      const currentFraction = snapPoints[currentSnapIndex] ?? snapPoints[0]!;
      // Fast upward flick -> step up one snap point.
      if (vy < -GESTURE_FLICK_VELOCITY_PX_MS && dy < -24) {
        if (currentSnapIndex < snapPoints.length - 1) {
          setSnapIndex(currentSnapIndex + 1);
        }
        return;
      }
      // Fast downward flick -> step down or dismiss.
      if (vy > GESTURE_FLICK_VELOCITY_PX_MS && dy > 24) {
        if (currentSnapIndex > 0) {
          setSnapIndex(currentSnapIndex - 1);
        } else if (dismissible) {
          haptic(1);
          onOpenChange(false);
        }
        return;
      }

      // Position-based settlement.
      const resultingFraction = (currentFraction * viewportH - dy) / Math.max(1, viewportH);
      const lowestSnap = snapPoints[0]!;
      if (
        dismissible &&
        (resultingFraction < lowestSnap * 0.62 || (currentSnapIndex === 0 && dy > 110))
      ) {
        haptic(1);
        onOpenChange(false);
        return;
      }

      let bestIndex = currentSnapIndex;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < snapPoints.length; i += 1) {
        const dist = Math.abs(snapPoints[i]! - resultingFraction);
        if (dist < bestDist) {
          bestDist = dist;
          bestIndex = i;
        }
      }
      setSnapIndex(bestIndex);
      return;
    }

    // Auto-height mode.
    const shouldDismiss =
      dismissible &&
      ((vy > GESTURE_FLICK_VELOCITY_PX_MS && dy > 28) ||
        dy > Math.min(120, panelHeight * 0.35));
    if (shouldDismiss) {
      haptic(1);
      onOpenChange(false);
    }
  }, [currentSnapIndex, dismissible, onOpenChange, setSnapIndex, snapPoints]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const activeFraction =
    snapPoints && snapPoints.length > 0 ? snapPoints[currentSnapIndex] : undefined;
  const hasHeader = Boolean(title || description || headerLeft || headerRight);
  const leftAlignedHeader = Boolean(!headerLeft && title);

  const panelStyle: React.CSSProperties = {
    ...(activeFraction !== undefined
      ? { height: `calc(var(--visual-viewport-height, 100dvh) * ${activeFraction})` }
      : {}),
    ...(dragOffsetY !== 0 ? { transform: `translate3d(0, ${dragOffsetY}px, 0)` } : {}),
  };

  const portalHost = container ?? document.body;

  return createPortal(
    <div
      className={cn(
        "mobile-bottom-sheet-root",
        !modal && "mobile-bottom-sheet-root--non-modal",
      )}
      data-modal={modal ? "true" : "false"}
      data-snap-index={snapPoints?.length ? currentSnapIndex : undefined}
    >
      {modal ? (
        <div
          aria-hidden="true"
          className="mobile-bottom-sheet__backdrop"
          data-ios-lock-touch="true"
          onClick={() => {
            if (dismissible) onOpenChange(false);
          }}
        />
      ) : null}
      <div
        aria-label={!title ? ariaLabel : undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-modal={modal ? true : undefined}
        className={cn(
          "mobile-bottom-sheet__panel",
          dragging && "is-dragging",
          className,
        )}
        data-drawer-swipe="ignore"
        data-pull-refresh="ignore"
        ref={panelRef}
        role="dialog"
        style={panelStyle}
      >
        <div
          className="mobile-bottom-sheet__handle-area"
          data-ios-lock-touch="true"
          onTouchCancel={finishDrag}
          onTouchEnd={finishDrag}
          onTouchMove={moveDrag}
          onTouchStart={(event) => startDrag(event, false)}
        >
          <span aria-hidden="true" className="mobile-bottom-sheet__grabber" />
        </div>
        {hasHeader ? (
          <div
            className={cn(
              "mobile-bottom-sheet__header",
              leftAlignedHeader && "mobile-bottom-sheet__header--left-aligned",
            )}
            data-ios-lock-touch="true"
            onTouchCancel={finishDrag}
            onTouchEnd={finishDrag}
            onTouchMove={moveDrag}
            onTouchStart={(event) => startDrag(event, false)}
          >
            <div className="mobile-bottom-sheet__header-left">{headerLeft}</div>
            <div className="mobile-bottom-sheet__header-center">
              {title ? (
                <h2 className="mobile-bottom-sheet__title" id={titleId}>
                  {title}
                </h2>
              ) : null}
              {description ? (
                <p className="mobile-bottom-sheet__description">{description}</p>
              ) : null}
            </div>
            <div className="mobile-bottom-sheet__header-right">{headerRight}</div>
          </div>
        ) : null}
        <div
          className={cn("mobile-bottom-sheet__body", bodyClassName)}
          onTouchCancel={finishDrag}
          onTouchEnd={finishDrag}
          onTouchMove={moveDrag}
          onTouchStart={(event) => startDrag(event, true)}
          ref={bodyRef}
        >
          {children}
        </div>
        {footer ? (
          <div className="mobile-bottom-sheet__footer" data-ios-lock-touch="true">
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    portalHost,
  );
}
