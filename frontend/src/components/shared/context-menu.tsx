import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { createContext, Fragment, useContext, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { haptic } from "@/lib/native-bridge";
import { withScrollLockBypass } from "@/lib/scroll-lock";
import { cn } from "@/lib/utils";
import { ActionRegistry, type ContextTarget, type MenuAction } from "./context-actions";
import "./context-menu.css";

const LONG_PRESS_MOVE_TOLERANCE_PX = 12;

type Point = { x: number; y: number };
type OpenMenu = {
  target: ContextTarget;
  actions: MenuAction[];
  point?: Point;
  rect: DOMRect;
  touch: boolean;
  compact: boolean;
  mobileSheet: boolean;
  origin: Element;
  focus: HTMLElement | null;
  serial: number;
};
type MenuController = (target: ContextTarget, origin: Element, point?: Point, options?: { touch?: boolean; toggle?: boolean; focus?: HTMLElement | null }) => boolean;
const MenuContext = createContext<MenuController | null>(null);

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const parent = useContext(MenuContext);
  return parent ? children : <ContextMenuRoot>{children}</ContextMenuRoot>;
}

function ContextMenuRoot({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState<OpenMenu>();
  const serial = useRef(0);
  const open = useRef<MenuController>((target, origin, point, options) => {
    const actions = ActionRegistry.resolve(target);
    if (!actions.length || !origin.isConnected) return false;
    const isPhone = Boolean(window.matchMedia?.("(max-width: 767px)").matches);
    const next: OpenMenu = {
      target,
      actions,
      origin,
      point,
      rect: origin.getBoundingClientRect(),
      touch: Boolean(options?.touch),
      compact: Boolean(options?.touch || isPhone),
      mobileSheet: isPhone,
      focus: options?.focus ?? (origin instanceof HTMLElement ? origin : null),
      serial: ++serial.current,
    };
    if (isPhone) {
      haptic(1);
    }
    setMenu(current => options?.toggle && current?.origin === origin ? undefined : next);
    return true;
  }).current;
  const close = () => setMenu(undefined);
  useEffect(() => {
    if (!menu) return;
    if (menu.mobileSheet) {
      document.documentElement.setAttribute("data-mobile-action-sheet-open", "true");
    }
    const observer = new MutationObserver(() => { if (!menu.origin.isConnected) close(); });
    observer.observe(document.body, { childList: true, subtree: true });
    // CloseWatcher handles the platform Back gesture without adding router history entries.
    const Watcher = (window as Window & { CloseWatcher?: new () => EventTarget & { destroy(): void } }).CloseWatcher;
    const watcher = menu.compact && Watcher ? new Watcher() : undefined;
    watcher?.addEventListener("close", close);
    // Desktop anchored popover uses viewport coordinates; dismiss if the underlying view moves.
    // Mobile Action Sheet is bottom-docked, so background scroll listeners are not needed.
    const onScroll = (event: Event) => {
      if (menu.mobileSheet) return;
      if (event.target instanceof Element && event.target.closest(".object-menu-popover")) return;
      close();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (menu.mobileSheet && event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    window.addEventListener("popstate", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      if (menu.mobileSheet) {
        document.documentElement.removeAttribute("data-mobile-action-sheet-open");
      }
      observer.disconnect();
      watcher?.destroy();
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("popstate", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);
  return <MenuContext.Provider value={open}>{children}{menu && (menu.mobileSheet ? <MobileActionSheetMenu key={menu.serial} menu={menu} close={close} /> : <ContextMenu key={menu.serial} menu={menu} close={close} />)}</MenuContext.Provider>;
}

function MobileActionSheetMenu({ menu, close }: { menu: OpenMenu; close: () => void }) {
  useUiLocale();
  const [level, setLevel] = useState<MenuAction>();
  const activeActions = level?.children ?? menu.actions;

  const run = (callback: () => void) => {
    haptic(1);
    close();
    callback();
  };

  return createPortal(
    <>
      <div
        aria-hidden="true"
        className="mobile-action-sheet__backdrop"
        data-ios-lock-touch="true"
        onClick={close}
      />
      <div
        aria-label={`${menu.target.title}的操作`}
        className="mobile-action-sheet"
        data-context-menu={menu.target.kind}
        data-drawer-swipe="ignore"
        role="menu"
      >
        <div className="mobile-action-sheet__group">
          {level ? (
            <button
              className="mobile-action-sheet__item mobile-action-sheet__item--back"
              onClick={() => setLevel(undefined)}
              role="menuitem"
              type="button"
            >
              {translateUi("‹ 返回", "‹ Back")}
            </button>
          ) : menu.target.title ? (
            <div className="mobile-action-sheet__header">{menu.target.title}</div>
          ) : null}
          {activeActions.map((action, index) => (
            <Fragment key={action.id}>
              {action.destructive && index > 0 && !activeActions[index - 1]?.destructive ? (
                <div className="mobile-action-sheet__separator" role="separator" />
              ) : null}
              <button
                className={cn(
                  "mobile-action-sheet__item",
                  action.destructive && "mobile-action-sheet__item--destructive",
                )}
                disabled={action.disabled}
                onClick={() => {
                  if (action.children) {
                    setLevel(action);
                  } else if (action.run) {
                    run(action.run);
                  }
                }}
                role="menuitem"
                type="button"
              >
                {action.icon}
                <span className="min-w-0 truncate">{action.label}</span>
                {action.children ? (
                  <span aria-hidden="true" className="mobile-action-sheet__chevron">
                    ›
                  </span>
                ) : null}
              </button>
            </Fragment>
          ))}
        </div>
        <button
          className="mobile-action-sheet__cancel"
          onClick={close}
          type="button"
        >
          {translateUi("取消", "Cancel")}
        </button>
      </div>
    </>,
    document.body,
  );
}

function ContextMenu({ menu, close }: { menu: OpenMenu; close: () => void }) {
  useUiLocale();
  const [level, setLevel] = useState<MenuAction>();
  const selected = useRef(false);
  const run = (callback: () => void) => {
    selected.current = true;
    close();
    callback();
  };
  const renderActions = (actions: MenuAction[]): ReactNode => actions.map((action, index) => <Fragment key={action.id}>
    {action.destructive && index > 0 && !actions[index - 1].destructive && <DropdownMenuSeparator />}
    {action.children && !menu.compact ? <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={action.disabled}>{action.icon}<span className="min-w-0 truncate">{action.label}</span></DropdownMenuSubTrigger>
      <DropdownMenuPortal><DropdownMenuSubContent className="object-menu-popover object-menu-sub" collisionPadding={8} sideOffset={4}
        onWheel={withScrollLockBypass()} onTouchMove={withScrollLockBypass()}>{renderActions(action.children)}</DropdownMenuSubContent></DropdownMenuPortal>
    </DropdownMenuSub> : <DropdownMenuItem disabled={action.disabled} variant={action.destructive ? "destructive" : "default"} onSelect={event => {
      if (action.children) { event.preventDefault(); setLevel(action); }
      else if (action.run) run(action.run);
    }}>{action.icon}<span className="min-w-0 truncate">{action.label}</span>{action.children && <span className="ml-auto" aria-hidden="true">›</span>}</DropdownMenuItem>}
  </Fragment>);
  const { point, rect } = menu;
  return <DropdownMenu open modal={false} onOpenChange={next => { if (!next) close(); }}>
    {createPortal(<DropdownMenuTrigger asChild><button aria-hidden="true" tabIndex={-1} className="object-menu-anchor" style={point
      ? { left: point.x, top: point.y, width: 0, height: 0 }
      : { left: rect.left, top: rect.top, width: rect.width, height: rect.height }} /></DropdownMenuTrigger>, document.body)}
    <DropdownMenuContent align={point ? "start" : "end"} side="bottom" sideOffset={4} collisionPadding={8}
      className="object-menu-popover" aria-label={`${menu.target.title}的操作`} data-context-menu={menu.target.kind}
      onInteractOutside={event => {
        const atOrigin = event.target instanceof Node && menu.origin.contains(event.target);
        // Releasing a long press may focus the pressed control before its click is suppressed.
        const touchReleaseFocus = menu.touch && event.detail.originalEvent.type === "focusin";
        if (atOrigin && (touchReleaseFocus || (!point && menu.origin.hasAttribute("data-context-trigger")))) {
          event.preventDefault();
          return;
        }
        selected.current = true;
      }} onCloseAutoFocus={event => {
        event.preventDefault();
        if (!selected.current && menu.focus?.isConnected) menu.focus.focus({ preventScroll: true });
      }}>
      {level && <DropdownMenuItem onSelect={event => { event.preventDefault(); setLevel(undefined); }}>{translateUi("‹ 返回", "‹ Back")}</DropdownMenuItem>}
      {renderActions(level?.children ?? menu.actions)}
    </DropdownMenuContent>
  </DropdownMenu>;
}

const nativeSelector = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [data-native-context-menu], [data-message-content], .document-pdf-text-layer, [role="textbox"]';
function nativeTarget(target: EventTarget | null) {
  if (!(target instanceof Element) || target.closest(nativeSelector)) return true;
  const selection = target.ownerDocument.getSelection();
  return Boolean(selection && !selection.isCollapsed && (
    selection.containsNode(target, true) ||
    (selection.anchorNode && target.contains(selection.anchorNode)) ||
    (selection.focusNode && target.contains(selection.focusNode))
  ));
}
function focusTarget(event: MouseEvent<Element> | KeyboardEvent<Element> | PointerEvent<Element>) {
  return event.target instanceof Element ? event.target.closest<HTMLElement>('button, a[href], [tabindex]') : null;
}

export function useContextMenu() {
  const open = useContext(MenuContext);
  const cancelRef = useRef<() => void>(undefined);
  const gesture = useRef<{ origin: Element; until: number }>(undefined);
  useEffect(() => () => cancelRef.current?.(), []);
  const bind = (target: ContextTarget | undefined) => !target || !open ? {} : {
    "data-context-target": target.kind,
    onContextMenu(event: MouseEvent<Element>) {
      if (event.defaultPrevented || nativeTarget(event.target)) return;
      const fromTouch = (event.nativeEvent as globalThis.PointerEvent).pointerType === "touch"
        || (gesture.current?.origin === event.currentTarget && gesture.current.until > Date.now());
      const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined;
      if (!fromTouch && !open(target, event.currentTarget, point, { focus: focusTarget(event) })) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onKeyDown(event: KeyboardEvent<Element>) {
      if (event.defaultPrevented || event.repeat || nativeTarget(event.target) || !(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) return;
      const focus = focusTarget(event);
      if (!open(target, focus ?? event.currentTarget, undefined, { focus })) return;
      event.preventDefault();
      event.stopPropagation();
    },
    onPointerDown(event: PointerEvent<Element>) {
      if (!event.isPrimary || event.pointerType !== "touch" || event.button !== 0 || nativeTarget(event.target)) return;
      // Only the innermost opted-in target owns the gesture. Do not stop the
      // pointerdown itself: dragging, focus and scrolling still need it.
      if (event.target instanceof Element && event.target.closest("[data-context-target]") !== event.currentTarget) return;
      if (event.target instanceof Element && event.target.closest("[data-context-trigger]")) return;
      cancelRef.current?.();
      const origin = event.currentTarget;
      const focus = focusTarget(event);
      const doc = origin.ownerDocument;
      const { pointerId, clientX: x, clientY: y } = event;
      gesture.current = { origin, until: Date.now() + 1200 };
      function hasActiveSelection() {
        const selection = doc.getSelection();
        return Boolean(selection && !selection.isCollapsed);
      }
      function cancel() {
        window.clearTimeout(timer);
        doc.removeEventListener("pointerdown", cancel, true);
        doc.removeEventListener("pointermove", move, true);
        doc.removeEventListener("pointerup", cancel, true);
        doc.removeEventListener("pointercancel", cancel, true);
        doc.removeEventListener("scroll", cancel, true);
        doc.removeEventListener("wheel", cancel, true);
        doc.removeEventListener("dragstart", cancel, true);
        doc.removeEventListener("selectionchange", onSelectionChange);
        cancelRef.current = undefined;
      }
      function onSelectionChange() {
        if (hasActiveSelection()) {
          cancel();
        }
      }
      function isCanvasPanning() {
        return Boolean(
          origin.closest('[data-panning="true"], .react-flow__pane.dragging, .dragging'),
        );
      }
      function move(next: globalThis.PointerEvent) {
        if (
          isCanvasPanning() ||
          (next.pointerId === pointerId && Math.hypot(next.clientX - x, next.clientY - y) > LONG_PRESS_MOVE_TOLERANCE_PX)
        ) {
          cancel();
        }
      }
      const timer = window.setTimeout(() => {
        const panning = isCanvasPanning();
        const selecting = hasActiveSelection();
        cancel();
        if (panning || selecting) return;
        if (!open(target, origin, { x, y }, { touch: true, focus })) return;
        const clear = () => {
          window.clearTimeout(expiry);
          doc.removeEventListener("click", suppress, true);
          doc.removeEventListener("pointerdown", clear, true);
        };
        const suppress = (click: globalThis.MouseEvent) => {
          if (click.detail === 0) return;
          click.preventDefault();
          click.stopImmediatePropagation();
          clear();
        };
        const expiry = window.setTimeout(clear, 1000);
        doc.addEventListener("click", suppress, true);
        doc.addEventListener("pointerdown", clear, true);
      }, 500);
      cancelRef.current = cancel;
      doc.addEventListener("pointerdown", cancel, { capture: true, passive: true });
      doc.addEventListener("pointermove", move, { capture: true, passive: true });
      doc.addEventListener("pointerup", cancel, { capture: true, passive: true });
      doc.addEventListener("pointercancel", cancel, { capture: true, passive: true });
      doc.addEventListener("scroll", cancel, { capture: true, passive: true });
      doc.addEventListener("wheel", cancel, { capture: true, passive: true });
      doc.addEventListener("dragstart", cancel, { capture: true, passive: true });
      doc.addEventListener("selectionchange", onSelectionChange, { passive: true });
    },
  };
  const trigger = (target: ContextTarget) => ({
    "data-context-trigger": "",
    "aria-haspopup": "menu" as const,
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (!open || event.repeat || !["Enter", " ", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      open(target, event.currentTarget, undefined, { toggle: event.key !== "ArrowDown" });
    },
    onClick(event: MouseEvent<HTMLElement>) {
      event.stopPropagation();
      open?.(target, event.currentTarget, undefined, { toggle: true });
    },
  });
  return { bind, trigger, open };
}
