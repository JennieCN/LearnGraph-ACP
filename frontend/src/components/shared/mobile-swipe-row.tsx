import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import {
  EDGE_BACK_START_MAX_X,
  GESTURE_LOCK_DISTANCE_PX,
  GESTURE_LOCK_SLOPE,
  useIsPhoneViewport,
} from "@/lib/mobile-shell";
import { haptic } from "@/lib/native-bridge";
import { cn } from "@/lib/utils";
import "./mobile-swipe-row.css";

export interface MobileSwipeAction {
  key: string;
  label: string;
  icon?: ReactNode;
  tone?: "default" | "primary" | "danger";
  onClick: () => void;
}

export interface MobileSwipeRowProps {
  actions: MobileSwipeAction[];
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  actionWidth?: number;
  /** Force enable swipe behavior regardless of viewport media query (useful in tests). */
  forceMobile?: boolean;
  onOpenChange?: (open: boolean) => void;
}

let activeCloseRow: (() => void) | null = null;

/** Close whichever MobileSwipeRow is currently open, if any. */
export function closeActiveSwipeRow(): void {
  if (activeCloseRow) {
    const fn = activeCloseRow;
    activeCloseRow = null;
    fn();
  }
}

type SwipeTrack = {
  identifier: number;
  startX: number;
  startY: number;
  baseOffset: number;
  axis: "pending" | "horizontal" | "dead";
  lastOffset: number;
};

export function MobileSwipeRow({
  actions,
  children,
  disabled = false,
  className,
  actionWidth = 74,
  forceMobile = false,
  onOpenChange,
}: MobileSwipeRowProps): ReactElement {
  const isPhone = useIsPhoneViewport();
  const enabled = !disabled && actions.length > 0 && (forceMobile || isPhone);
  const totalWidth = actions.length * actionWidth;

  const [open, setOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [offsetX, setOffsetX] = useState(0);
  const trackRef = useRef<SwipeTrack | null>(null);
  const openRef = useRef(false);
  const suppressNextClickRef = useRef(false);

  const commitOpen = useCallback(
    (nextOpen: boolean) => {
      openRef.current = nextOpen;
      setOpen(nextOpen);
      setOffsetX(nextOpen ? -totalWidth : 0);
      onOpenChange?.(nextOpen);
    },
    [onOpenChange, totalWidth],
  );

  const closeSelf = useCallback(() => {
    if (openRef.current) {
      commitOpen(false);
    } else {
      setOffsetX(0);
    }
  }, [commitOpen]);

  useEffect(() => {
    if (!open) return;
    const prev = activeCloseRow;
    if (prev && prev !== closeSelf) {
      prev();
    }
    activeCloseRow = closeSelf;
    return () => {
      if (activeCloseRow === closeSelf) {
        activeCloseRow = null;
      }
    };
  }, [closeSelf, open]);

  // If disabled/desktop transitions while open, reset cleanly.
  useEffect(() => {
    if (!enabled && openRef.current) {
      commitOpen(false);
    }
  }, [commitOpen, enabled]);

  if (!enabled) {
    return <>{children}</>;
  }

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch) return;

    // Close any other open row when touching a new row.
    if (activeCloseRow && activeCloseRow !== closeSelf) {
      closeActiveSwipeRow();
    }

    trackRef.current = {
      identifier: touch.identifier,
      startX: touch.clientX,
      startY: touch.clientY,
      baseOffset: openRef.current ? -totalWidth : 0,
      axis: "pending",
      lastOffset: openRef.current ? -totalWidth : 0,
    };
  };

  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    const track = trackRef.current;
    if (!track) return;
    let touch: React.Touch | null = null;
    for (let i = 0; i < event.touches.length; i += 1) {
      if (event.touches[i]?.identifier === track.identifier) {
        touch = event.touches[i]!;
        break;
      }
    }
    if (!touch) return;

    const dx = touch.clientX - track.startX;
    const dy = touch.clientY - track.startY;

    if (track.axis === "pending") {
      if (
        Math.abs(dy) >= GESTURE_LOCK_DISTANCE_PX &&
        Math.abs(dy) >= Math.abs(dx)
      ) {
        track.axis = "dead";
        return;
      }
      if (Math.abs(dx) <= GESTURE_LOCK_DISTANCE_PX) return;
      const slope = Math.abs(dx) / Math.max(1, Math.abs(dy));
      if (slope < GESTURE_LOCK_SLOPE) return;

      // Never fight left-edge swipe-back when row is closed and finger moves right.
      if (!openRef.current && dx > 0 && track.startX <= EDGE_BACK_START_MAX_X) {
        track.axis = "dead";
        return;
      }
      // When closed, ignore rightward swipes completely.
      if (!openRef.current && dx > 0) {
        track.axis = "dead";
        return;
      }

      track.axis = "horizontal";
      setDragging(true);
    }

    if (track.axis !== "horizontal") return;

    const rawNext = track.baseOffset + dx;
    let nextOffset: number;
    if (rawNext > 0) {
      nextOffset = 0;
    } else if (rawNext < -totalWidth) {
      const over = -totalWidth - rawNext;
      nextOffset = -totalWidth - Math.round(28 * (1 - Math.exp(-over / 80)));
    } else {
      nextOffset = Math.round(rawNext);
    }
    track.lastOffset = nextOffset;
    setOffsetX(nextOffset);
  };

  const onTouchFinish = () => {
    const track = trackRef.current;
    trackRef.current = null;
    if (!track || track.axis !== "horizontal") {
      setDragging(false);
      return;
    }

    setDragging(false);
    suppressNextClickRef.current = true;
    window.setTimeout(() => {
      suppressNextClickRef.current = false;
    }, 280);

    const shouldOpen = track.lastOffset <= -totalWidth * 0.38;
    if (shouldOpen !== openRef.current) {
      haptic(1);
    }
    commitOpen(shouldOpen);
  };

  const onContentClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppressNextClickRef.current) {
      event.preventDefault();
      event.stopPropagation();
      suppressNextClickRef.current = false;
      return;
    }
    if (openRef.current) {
      event.preventDefault();
      event.stopPropagation();
      commitOpen(false);
    }
  };

  return (
    <div
      className={cn("mobile-swipe-row", className)}
      data-drawer-swipe="ignore"
      data-mobile-swipe-row="true"
      data-swipe-open={open ? "true" : "false"}
    >
      <div
        aria-hidden={!open}
        className="mobile-swipe-row__actions"
        style={{ width: `${totalWidth}px` }}
      >
        {actions.map((action) => (
          <button
            className={cn(
              "mobile-swipe-row__action",
              `mobile-swipe-row__action--${action.tone ?? "default"}`,
            )}
            key={action.key}
            onClick={(event) => {
              event.stopPropagation();
              haptic(1);
              commitOpen(false);
              action.onClick();
            }}
            style={{ width: `${actionWidth}px` }}
            tabIndex={open ? 0 : -1}
            type="button"
          >
            {action.icon ? (
              <span aria-hidden="true" className="mobile-swipe-row__action-icon">
                {action.icon}
              </span>
            ) : null}
            <span>{action.label}</span>
          </button>
        ))}
      </div>
      <div
        className={cn("mobile-swipe-row__content", dragging && "is-dragging")}
        onClickCapture={onContentClickCapture}
        onTouchCancel={onTouchFinish}
        onTouchEnd={onTouchFinish}
        onTouchMove={onTouchMove}
        onTouchStart={onTouchStart}
        style={{
          transform: offsetX !== 0 ? `translate3d(${offsetX}px, 0, 0)` : undefined,
        }}
      >
        {children}
      </div>
    </div>
  );
}
