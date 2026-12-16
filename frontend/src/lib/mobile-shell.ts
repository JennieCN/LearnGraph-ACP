/**
 * 移动端统一手势仲裁器与路由层级模型（L1 手势物理层）。
 *
 * 职责：
 *  1. 范式 A 路由层级分类与父级推导（供 workspace-shell / route-motion / mobile-tab-bar / Phase 2 复用）；
 *  2. 手机端（< 768px）彻底关闭全屏左/右抽屉拖拽，仅保留所有二级页的真·整页跟手左缘右滑返回；
 *  3. 平板端（>= 768px）如仍启用抽屉拖拽，收紧为边缘起手 + LOCK_SLOPE >= 1.8 + 甩动速度 > 0.35 px/ms
 *     + 不插值面板本体 opacity + transitionend 后提交状态；
 *  4. 真实体阻尼下拉刷新 Hook（useMobilePullToRefresh），驱动列表容器跟手下移并在松手后弹性回弹；
 *  5. 边缘返回完成标记，供 route-motion 跳过重复退场动画。
 */

import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { haptic } from "@/lib/native-bridge";

export type DrawerSide = "left" | "right";
export type DrawerSurface = "nav" | "graph" | "canvas";
export type MobileTabId = "chats" | "graphs" | "practice" | "sources";

const PHONE_MEDIA_QUERY = "(max-width: 767px)";

export function isPhoneViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(PHONE_MEDIA_QUERY).matches;
}

export function useIsPhoneViewport(): boolean {
  const [isPhone, setIsPhone] = useState<boolean>(() => isPhoneViewport());

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia(PHONE_MEDIA_QUERY);
    const update = () => setIsPhone(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    media.addListener(update);
    return () => media.removeListener(update);
  }, []);

  return isPhone;
}

/* -------------------------------------------------------------------------- *
 * 范式 A 路由层级分类与父级推导（纯函数）
 * -------------------------------------------------------------------------- */

const PRIMARY_TAB_PATTERN = /^\/w\/([^/]+)\/(chats|graphs|practice|sources)\/?$/;
const WORKSPACE_PATH_PATTERN = /^(\/w\/[^/]+)(?:\/(.*))?$/;

/** 识别范式 A 四个一级 Tab：/w/:wid/chats, /graphs, /practice, /sources。 */
export function isMobilePrimaryTabPath(pathname: string): boolean {
  return PRIMARY_TAB_PATTERN.test(pathname);
}

/** 返回一级 Tab ID；非一级 Tab 路径返回 null。 */
export function getMobileTabId(pathname: string): MobileTabId | null {
  const match = PRIMARY_TAB_PATTERN.exec(pathname);
  if (!match) return null;
  return match[2] as MobileTabId;
}

/**
 * 推导任意工作区二级页的父级 Tab 路径（用于无站内历史时的 `< 返回` 兜底目标）。
 * 若当前路径本身是一级 Tab 或不属于工作区路径，返回 null。
 */
export function getMobileParentTabPath(pathname: string): string | null {
  if (isMobilePrimaryTabPath(pathname)) return null;
  const match = WORKSPACE_PATH_PATTERN.exec(pathname);
  if (!match) return null;
  const base = match[1];
  const rest = (match[2] ?? "").replace(/\/+$/, "");
  if (!rest) return null;

  const firstSegment = rest.split("/")[0] ?? "";
  if (firstSegment === "chat") return `${base}/chats`;
  if (
    firstSegment === "graphs" ||
    firstSegment === "capabilities" ||
    firstSegment === "goals" ||
    firstSegment === "learn"
  ) {
    return `${base}/graphs`;
  }
  if (firstSegment === "practice" || firstSegment === "evidence") {
    return `${base}/practice`;
  }
  if (firstSegment === "documents") {
    return `${base}/sources`;
  }
  // settings/*, artifacts, channels/*, memory, reflections/*, schedules,
  // home, learning-*, companion 等二级页统一归属「对话」根 Tab
  return `${base}/chats`;
}

/**
 * 判断当前路由是否属于移动端二级详情页：
 * 在范式 A 下，除四个一级 Tab 之外的所有工作区页面均为二级页，支持左边缘右滑返回与 `< 返回`。
 */
export function isSecondaryDetailRoute(pathname: string): boolean {
  return getMobileParentTabPath(pathname) !== null;
}

/** 二级详情页缺少浏览器历史时，返回应回到的父级 Tab 路由。 */
export function resolveDetailParentRoute(
  workspaceId: string,
  pathname: string,
): string {
  const derived = getMobileParentTabPath(pathname);
  if (derived) return derived;
  const base = workspaceId ? `/w/${workspaceId}` : "";
  if (/\/documents\/[^/]+/.test(pathname)) return `${base}/sources`;
  if (/\/graphs\/[^/]+/.test(pathname)) return `${base}/graphs`;
  if (/\/practice\//.test(pathname)) return `${base}/practice`;
  return `${base}/chats`;
}

/* -------------------------------------------------------------------------- *
 * 路由转场协作标记（edge-back 手势完成 / 点击 `< 返回`）
 * -------------------------------------------------------------------------- */

let edgeBackGestureCompleted = false;
let mobileBackNavigationPending = false;

/** 告知 route-motion 本次退栈已由左缘手势整页滑出完成，跳过重复 CSS 退场动画。 */
export function markEdgeBackGestureCompleted(): void {
  edgeBackGestureCompleted = true;
}

/** 读取并重置手势退栈完成标记。 */
export function consumeEdgeBackGestureCompleted(): boolean {
  const value = edgeBackGestureCompleted;
  edgeBackGestureCompleted = false;
  return value;
}

/** 告知 route-motion 下一次路由切换为点击 `< 返回` 触发的退栈。 */
export function markMobileBackNavigation(): void {
  mobileBackNavigationPending = true;
}

/** 读取并重置 `< 返回` 退栈标记。 */
export function consumeMobileBackNavigation(): boolean {
  const value = mobileBackNavigationPending;
  mobileBackNavigationPending = false;
  return value;
}

/** 跨组件打开手机端「更多/账号」Bottom Sheet 的全局事件。 */
export const MOBILE_MORE_SHEET_OPEN_EVENT = "learngraph:open-mobile-more-sheet";

export function openMobileMoreSheet(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(MOBILE_MORE_SHEET_OPEN_EVENT));
}

/* -------------------------------------------------------------------------- *
 * 抽屉进度与状态变量（保留给平板端 >= 768px 兼容）
 * -------------------------------------------------------------------------- */

const PROGRESS_VAR: Record<DrawerSide, string> = {
  left: "--lg-left-drawer-progress",
  right: "--lg-right-drawer-progress",
};

const PROGRESS_TARGETS: Record<DrawerSide, string[]> = {
  left: [".mobile-nav-drawer", ".mobile-nav-drawer-overlay"],
  right: [".context-rail", ".graph-drawer-backdrop"],
};

const progressTargetCache: Record<DrawerSide, HTMLElement[]> = {
  left: [],
  right: [],
};

function progressTargets(side: DrawerSide): HTMLElement[] {
  const cached = progressTargetCache[side];
  if (cached.length && cached.every((node) => node.isConnected)) return cached;
  const found: HTMLElement[] = [];
  for (const selector of PROGRESS_TARGETS[side]) {
    const node = document.querySelector(selector);
    if (node instanceof HTMLElement) found.push(node);
  }
  progressTargetCache[side] = found;
  return found;
}

function fallbackDrawerWidth(side: DrawerSide): number {
  return side === "left"
    ? 286
    : Math.min(420, Math.max(240, Math.round(window.innerWidth * 0.94)));
}

const DRAWER_SELECTOR: Record<DrawerSide, string> = {
  left: ".mobile-nav-drawer",
  right: ".context-rail",
};

/** 水平方向锁定最小位移（px）。 */
export const GESTURE_LOCK_DISTANCE_PX = 10;
/** 严格方向锁斜率阈值：|dx| / max(1, |dy|) >= 1.8。 */
export const GESTURE_LOCK_SLOPE = 1.8;
/** 甩动速度阈值（px/ms）。 */
export const GESTURE_FLICK_VELOCITY_PX_MS = 0.35;
/** 速度采样窗口（ms）。 */
const VELOCITY_WINDOW_MS = 80;
/** 抽屉拖拽超过一半即吸附展开。 */
const DRAWER_COMMIT_RATIO = 0.5;
/** 边缘起手最大 X 坐标（px）。 */
export const EDGE_BACK_START_MAX_X = 28;
/** 整页左缘右滑返回提交位移比例。 */
export const EDGE_BACK_COMMIT_RATIO = 0.34;
/** 甩动触发返回的最小位移（px）。 */
const EDGE_BACK_FLICK_MIN_DX = 40;
/** 整页滑出过渡时长（ms）及 transitionend 兜底时长（ms）。 */
const EDGE_BACK_EXIT_DURATION_MS = 240;
const EDGE_BACK_EXIT_FALLBACK_MS = 280;
const EDGE_BACK_CANCEL_DURATION_MS = 220;
const EDGE_BACK_CANCEL_FALLBACK_MS = 260;
const EDGE_BACK_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const DRAWER_COMMIT_FALLBACK_MS = 320;

const SCROLL_LOCK_CLASS = "has-mobile-drawer";
const DRAGGING_ATTR = "data-drawer-dragging";
const EDGE_BACK_DRAGGING_ATTR = "data-edge-back-dragging";
const EDGE_BACK_PROGRESS_VAR = "--lg-edge-back-progress";
const SURFACE_ATTR = "data-drawer-surface";
const SWIPE_HOOK_ATTR = "data-drawer-swipe";
const OPEN_LAYERS_ATTR = "data-drawer-open";

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function setDrawerProgress(side: DrawerSide, progress: number): void {
  const value = String(clamp01(progress));
  const targets = progressTargets(side);
  if (!targets.length) {
    document.documentElement.style.setProperty(PROGRESS_VAR[side], value);
    return;
  }
  for (const node of targets) node.style.setProperty(PROGRESS_VAR[side], value);
}

export function readDrawerProgress(side: DrawerSide): number {
  const [node] = progressTargets(side);
  const raw = (
    node
      ? node.style.getPropertyValue(PROGRESS_VAR[side])
      : document.documentElement.style.getPropertyValue(PROGRESS_VAR[side])
  ).trim();
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? clamp01(value) : 0;
}

export function setDrawerScrollLock(locked: boolean): void {
  document.documentElement.classList.toggle(SCROLL_LOCK_CLASS, locked);
}

const openLayerSides = new Set<DrawerSide>();

export function setDrawerLayerOpen(side: DrawerSide, open: boolean): void {
  if (open) openLayerSides.add(side);
  else openLayerSides.delete(side);
  const root = document.documentElement;
  if (openLayerSides.size) {
    root.setAttribute(OPEN_LAYERS_ATTR, [...openLayerSides].join(" "));
    return;
  }
  root.removeAttribute(OPEN_LAYERS_ATTR);
}

let draggingSide: DrawerSide | null = null;
const dragListeners = new Set<() => void>();

function emitDragChange(): void {
  for (const listener of dragListeners) listener();
}

function subscribeDrawerDrag(listener: () => void): () => void {
  dragListeners.add(listener);
  return () => {
    dragListeners.delete(listener);
  };
}

function readDraggingDrawer(): DrawerSide | null {
  return draggingSide;
}

export function useDraggingDrawer(side: DrawerSide): boolean {
  return (
    useSyncExternalStore(
      subscribeDrawerDrag,
      readDraggingDrawer,
      readDraggingDrawer,
    ) === side
  );
}

function beginDrawerDrag(side: DrawerSide): void {
  if (draggingSide === side) return;
  draggingSide = side;
  document.documentElement.setAttribute(DRAGGING_ATTR, side);
  emitDragChange();
}

function endDrawerDrag(): void {
  if (!draggingSide) return;
  draggingSide = null;
  document.documentElement.removeAttribute(DRAGGING_ATTR);
  emitDragChange();
}

/* -------------------------------------------------------------------------- *
 * 速度采样工具（近 80ms 滑动窗口）
 * -------------------------------------------------------------------------- */

type VelocitySample = { pos: number; time: number };

function recordVelocitySample(
  samples: VelocitySample[],
  pos: number,
  now: number,
): void {
  samples.push({ pos, time: now });
  const cutoff = now - VELOCITY_WINDOW_MS;
  while (samples.length > 2 && samples[0]!.time < cutoff) {
    samples.shift();
  }
}

/** 计算窗口内平均速度（px/ms）。 */
export function computeVelocityPxPerMs(samples: VelocitySample[]): number {
  if (samples.length < 2) return 0;
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const dt = last.time - first.time;
  if (dt <= 0) return 0;
  return (last.pos - first.pos) / dt;
}

/* -------------------------------------------------------------------------- *
 * 不判定条件（用于平板抽屉手势）
 * -------------------------------------------------------------------------- */

const INTERACTIVE_TAGS = new Set([
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "VIDEO",
  "AUDIO",
]);

const INTERACTIVE_ROLES = new Set([
  "slider",
  "spinbutton",
  "textbox",
  "searchbox",
]);

const BLOCKING_SELECTOR =
  'table,[role="table"],[role="grid"],[data-streamdown="table-wrapper"],[data-mobile-swipe-row="true"]';

const HORIZONTAL_SCROLL_VALUES = new Set(["auto", "scroll", "overlay"]);
const HORIZONTAL_OVERFLOW_SLOP = 8;

function blocksDrawerSwipe(element: Element): boolean {
  if (INTERACTIVE_TAGS.has(element.tagName)) return true;
  if (element.matches(BLOCKING_SELECTOR)) return true;
  const editable = element.getAttribute("contenteditable");
  if (editable !== null && editable !== "false") return true;
  const role = element.getAttribute("role");
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  const style = window.getComputedStyle(element);
  const touchAction = style.touchAction ?? "";
  if (touchAction === "none" || touchAction.includes("pan-x")) return true;
  if (!HORIZONTAL_SCROLL_VALUES.has(style.overflowX)) return false;
  return element.scrollWidth - element.clientWidth > HORIZONTAL_OVERFLOW_SLOP;
}

export function shouldIgnoreDrawerSwipe(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  let node: Element | null = target;
  while (node && node !== document.documentElement) {
    const hook = node.getAttribute(SWIPE_HOOK_ATTR);
    if (hook === "allow") return false;
    if (hook === "ignore") return true;
    if (blocksDrawerSwipe(node)) return true;
    node = node.parentElement;
  }
  return false;
}

/* -------------------------------------------------------------------------- *
 * 真·整页跟手左缘右滑返回辅助函数
 * -------------------------------------------------------------------------- */

function getEdgeBackScrim(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".mobile-edge-back-scrim");
}

function getEdgeBackTarget(selector = ".workspace-main"): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

function setEdgeBackVisual(
  target: HTMLElement | null,
  dx: number,
  width: number,
): void {
  const clampedDx = Math.max(0, Math.min(width, dx));
  const progress = clamp01(clampedDx / Math.max(1, width));
  if (target) {
    target.style.transition = "none";
    target.style.willChange = "transform";
    target.style.transform = `translate3d(${Math.round(clampedDx)}px, 0, 0)`;
  }
  const scrim = getEdgeBackScrim();
  if (scrim) {
    scrim.style.transition = "none";
    scrim.style.setProperty(EDGE_BACK_PROGRESS_VAR, String(progress));
  }
}

function clearEdgeBackVisual(target: HTMLElement | null): void {
  document.documentElement.removeAttribute(EDGE_BACK_DRAGGING_ATTR);
  if (target) {
    target.style.removeProperty("transform");
    target.style.removeProperty("transition");
    target.style.removeProperty("will-change");
  }
  const scrim = getEdgeBackScrim();
  if (scrim) {
    scrim.style.removeProperty("transition");
    scrim.style.setProperty(EDGE_BACK_PROGRESS_VAR, "0");
  }
}

function waitForTransformTransitionEnd(
  element: HTMLElement | null,
  fallbackMs: number,
  onDone: () => void,
): () => void {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (element) {
      element.removeEventListener("transitionend", onTransitionEnd);
    }
    window.clearTimeout(timer);
    onDone();
  };
  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target === element && event.propertyName === "transform") {
      finish();
    }
  };
  if (element) {
    element.addEventListener("transitionend", onTransitionEnd);
  }
  const timer = window.setTimeout(finish, fallbackMs);
  return () => {
    if (finished) return;
    finished = true;
    if (element) {
      element.removeEventListener("transitionend", onTransitionEnd);
    }
    window.clearTimeout(timer);
  };
}

/* -------------------------------------------------------------------------- *
 * 统一手势仲裁 Hook：useMobileDrawerDrag
 * -------------------------------------------------------------------------- */

type DrawerDragResolution = { side: DrawerSide; base: number };

type GestureTrack = {
  identifier: number;
  startX: number;
  startY: number;
  target: Element;
  axis: "pending" | "horizontal" | "edge-back" | "dead";
  side: DrawerSide;
  base: number;
  width: number;
  progress: number;
  lastDx: number;
  samples: VelocitySample[];
  pageTarget: HTMLElement | null;
};

export type MobileDrawerDragOptions = {
  /** 左侧导航抽屉是否可用（手机端 < 768px 自动禁用）。 */
  leftAvailable: boolean;
  /** 右侧图谱抽屉是否可用（手机端 < 768px 自动禁用，改用 Bottom Sheet）。 */
  rightAvailable: boolean;
  /** 平板端松手吸附结果：open=true 展开，false 收起。 */
  onCommit: (side: DrawerSide, open: boolean) => void;
  /** 所有二级详情页启用左边缘（<= 28px）整页跟手右滑返回。 */
  edgeBackEnabled?: boolean;
  /** 左边缘右滑达到阈值并完成滑出动画后触发返回。 */
  onEdgeBack?: () => void;
  /** 可选自定义整页跟随容器选择器，默认为 `.workspace-main`。 */
  edgeBackTargetSelector?: string;
};

type PendingCommit = {
  side: DrawerSide;
  open: boolean;
  cancel: () => void;
  commit: (side: DrawerSide, open: boolean) => void;
};

let pendingCommit: PendingCommit | null = null;

function takePendingCommit(): PendingCommit | null {
  const pending = pendingCommit;
  pendingCommit = null;
  if (pending) pending.cancel();
  return pending;
}

function flushPendingCommit(): void {
  const pending = takePendingCommit();
  if (pending) pending.commit(pending.side, pending.open);
}

function cancelPendingCommit(): void {
  void takePendingCommit();
}

function scheduleDrawerCommit(
  side: DrawerSide,
  open: boolean,
  commit: (side: DrawerSide, open: boolean) => void,
): void {
  flushPendingCommit();
  const drawerEl = document.querySelector<HTMLElement>(DRAWER_SELECTOR[side]);
  const cancel = waitForTransformTransitionEnd(
    drawerEl,
    DRAWER_COMMIT_FALLBACK_MS,
    () => {
      const pending = takePendingCommit();
      if (pending) pending.commit(pending.side, pending.open);
    },
  );
  pendingCommit = { side, open, cancel, commit };
}

export function useMobileDrawerDrag(options: MobileDrawerDragOptions): void {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  useEffect(() => {
    let track: GestureTrack | null = null;
    let cancelEdgeBackSettle: (() => void) | null = null;
    let touchMoveBound = false;

    const unbindTouchMove = () => {
      if (!touchMoveBound) return;
      touchMoveBound = false;
      window.removeEventListener("touchmove", onTouchMove, { capture: true });
    };

    const bindTouchMove = () => {
      if (touchMoveBound) return;
      touchMoveBound = true;
      window.addEventListener("touchmove", onTouchMove, {
        capture: true,
        passive: false,
      });
    };

    const findTouch = (list: TouchList, identifier: number) => {
      for (let index = 0; index < list.length; index += 1) {
        const item = list[index];
        if (item && item.identifier === identifier) return item;
      }
      return null;
    };

    const measureWidth = (side: DrawerSide) => {
      const element = document.querySelector(DRAWER_SELECTOR[side]);
      const width = element ? element.getBoundingClientRect().width : 0;
      return width > 40 ? width : fallbackDrawerWidth(side);
    };

    const measurePageWidth = (target: HTMLElement | null) => {
      const rectWidth = target ? target.getBoundingClientRect().width : 0;
      if (rectWidth > 120) return rectWidth;
      return Math.max(240, window.innerWidth || 375);
    };

    const resolveTabletDrawerDrag = (
      surface: DrawerSurface,
      dx: number,
      startX: number,
    ): DrawerDragResolution | null => {
      // 范式 A：手机端 (< 768px) 彻底禁用全屏左/右抽屉拖拽。
      if (isPhoneViewport()) return null;
      const { leftAvailable, rightAvailable } = latest.current;
      if (surface === "nav") return leftAvailable ? { side: "left", base: 1 } : null;
      if (surface === "graph") {
        return rightAvailable ? { side: "right", base: 1 } : null;
      }
      // 平板端收紧为左缘起手（<= 28px）才可拉出左侧导航；右侧抽屉同理收紧为右缘起手。
      if (dx > 0) {
        return leftAvailable && startX <= EDGE_BACK_START_MAX_X
          ? { side: "left", base: 0 }
          : null;
      }
      const viewportW = window.innerWidth || 0;
      const fromRightEdge = viewportW > 0 && viewportW - startX <= EDGE_BACK_START_MAX_X;
      return rightAvailable && fromRightEdge ? { side: "right", base: 0 } : null;
    };

    const isBlockedByOverlayOrSelection = (): boolean => {
      if (document.body.hasAttribute("data-scroll-locked")) return true;
      if (document.documentElement.hasAttribute("data-mobile-sheet-open")) return true;
      if (document.documentElement.hasAttribute("data-mobile-action-sheet-open")) return true;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return true;
      return false;
    };

    /**
     * Only attach a non-passive `touchmove` listener when the touch starts in an
     * eligible edge/drawer zone. Normal center-screen vertical scrolling never
     * registers a `{ passive: false }` `touchmove` listener on `window`, keeping
     * iOS WebKit's 60/120fps asynchronous scroll compositor fully active.
     */
    const isTouchStartEligible = (target: Element, startX: number): boolean => {
      if (target.closest(".mobile-bottom-sheet__panel")) return false;
      const { edgeBackEnabled, onEdgeBack, leftAvailable, rightAvailable } = latest.current;
      const fromLeftEdge = startX <= EDGE_BACK_START_MAX_X;
      if (isPhoneViewport()) {
        return Boolean(edgeBackEnabled && onEdgeBack && fromLeftEdge);
      }
      const surfaceElement = target.closest(`[${SURFACE_ATTR}]`);
      const surface = (surfaceElement?.getAttribute(SURFACE_ATTR) ??
        "canvas") as DrawerSurface;
      if (surface === "nav") return leftAvailable;
      if (surface === "graph") return rightAvailable;
      if (fromLeftEdge && (leftAvailable || (edgeBackEnabled && Boolean(onEdgeBack)))) {
        return true;
      }
      const viewportW = window.innerWidth || 0;
      const fromRightEdge = viewportW > 0 && viewportW - startX <= EDGE_BACK_START_MAX_X;
      return Boolean(rightAvailable && fromRightEdge);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      if (cancelEdgeBackSettle) {
        return;
      }
      if (track) {
        if (findTouch(event.touches, track.identifier)) return;
        track = null;
        unbindTouchMove();
      }
      const target = event.target;
      const touch = event.touches[0];
      if (!touch || !(target instanceof Element)) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) {
        unbindTouchMove();
        return;
      }
      if (!isTouchStartEligible(target, touch.clientX)) {
        unbindTouchMove();
        return;
      }
      flushPendingCommit();
      const now = performance.now();
      track = {
        identifier: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        target,
        axis: "pending",
        side: "left",
        base: 0,
        width: 0,
        progress: 0,
        lastDx: 0,
        samples: [{ pos: touch.clientX, time: now }],
        pageTarget: null,
      };
      bindTouchMove();
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!track) return;
      const touch = findTouch(event.touches, track.identifier);
      if (!touch) return;
      const dx = touch.clientX - track.startX;
      const dy = touch.clientY - track.startY;
      const now = performance.now();

      if (track.axis === "pending") {
        // 纵向先动：让位给原生垂直滚动，立即作废并解绑非被动 touchmove。
        if (
          Math.abs(dy) >= GESTURE_LOCK_DISTANCE_PX &&
          Math.abs(dy) >= Math.abs(dx)
        ) {
          track.axis = "dead";
          unbindTouchMove();
          return;
        }
        if (Math.abs(dx) <= GESTURE_LOCK_DISTANCE_PX) return;
        const slope = Math.abs(dx) / Math.max(1, Math.abs(dy));
        if (slope < GESTURE_LOCK_SLOPE) return;

        if (isBlockedByOverlayOrSelection()) {
          track.axis = "dead";
          unbindTouchMove();
          return;
        }

        const surfaceElement = track.target.closest(`[${SURFACE_ATTR}]`);
        const surface = (surfaceElement?.getAttribute(SURFACE_ATTR) ??
          "canvas") as DrawerSurface;

        // 非模态 MobileBottomSheet（如 PDF AI 伴读）内操作不得误触发整页边缘返回
        if (track.target.closest(".mobile-bottom-sheet__panel")) {
          track.axis = "dead";
          unbindTouchMove();
          return;
        }

        // 二级详情页左缘（<= 28px）右滑返回：优先于画布 touch-action: none 与横向滚动拦截
        if (
          surface === "canvas" &&
          dx > 0 &&
          track.startX <= EDGE_BACK_START_MAX_X &&
          latest.current.edgeBackEnabled &&
          latest.current.onEdgeBack
        ) {
          const pageTarget = getEdgeBackTarget(latest.current.edgeBackTargetSelector);
          track.axis = "edge-back";
          track.pageTarget = pageTarget;
          track.width = measurePageWidth(pageTarget);
          track.lastDx = dx;
          track.progress = clamp01(dx / track.width);
          document.documentElement.setAttribute(EDGE_BACK_DRAGGING_ATTR, "true");
          setEdgeBackVisual(pageTarget, dx, track.width);
          recordVelocitySample(track.samples, touch.clientX, now);
          if (event.cancelable) event.preventDefault();
          return;
        }

        if (shouldIgnoreDrawerSwipe(track.target)) {
          track.axis = "dead";
          unbindTouchMove();
          return;
        }

        const resolved = resolveTabletDrawerDrag(surface, dx, track.startX);
        if (!resolved) {
          track.axis = "dead";
          unbindTouchMove();
          return;
        }
        track.axis = "horizontal";
        track.side = resolved.side;
        track.base = resolved.base;
        track.width = measureWidth(resolved.side);
        track.progress = resolved.base;
        setDrawerProgress(track.side, resolved.base);
        beginDrawerDrag(track.side);
      }

      if (track.axis === "edge-back") {
        const clampedDx = Math.max(0, dx);
        track.lastDx = clampedDx;
        track.progress = clamp01(clampedDx / Math.max(1, track.width));
        recordVelocitySample(track.samples, touch.clientX, now);
        setEdgeBackVisual(track.pageTarget, clampedDx, track.width);
        if (event.cancelable) event.preventDefault();
        return;
      }

      if (track.axis !== "horizontal") return;

      recordVelocitySample(track.samples, touch.clientX, now);
      const travel = track.side === "left" ? dx : -dx;
      const progress = clamp01(track.base + travel / track.width);
      track.progress = progress;
      setDrawerProgress(track.side, progress);
      if (event.cancelable) event.preventDefault();
    };

    const onTouchFinish = (event: TouchEvent) => {
      if (!track) {
        unbindTouchMove();
        return;
      }
      if (findTouch(event.touches, track.identifier)) return;
      const gesture = track;
      track = null;
      unbindTouchMove();

      if (gesture.axis === "edge-back") {
        const vx = computeVelocityPxPerMs(gesture.samples);
        const width = Math.max(1, gesture.width);
        const dx = gesture.lastDx;
        const shouldGoBack =
          event.type === "touchend" &&
          (dx > width * EDGE_BACK_COMMIT_RATIO ||
            (dx > EDGE_BACK_FLICK_MIN_DX && vx > GESTURE_FLICK_VELOCITY_PX_MS));

        const target = gesture.pageTarget;
        const scrim = getEdgeBackScrim();

        if (shouldGoBack) {
          if (target) {
            target.style.transition = `transform ${EDGE_BACK_EXIT_DURATION_MS}ms ${EDGE_BACK_EASING}`;
            target.style.transform = `translate3d(${Math.round(width)}px, 0, 0)`;
          }
          if (scrim) {
            scrim.style.transition = `opacity ${EDGE_BACK_EXIT_DURATION_MS}ms ease-out`;
            scrim.style.setProperty(EDGE_BACK_PROGRESS_VAR, "1");
          }
          cancelEdgeBackSettle = waitForTransformTransitionEnd(
            target,
            EDGE_BACK_EXIT_FALLBACK_MS,
            () => {
              cancelEdgeBackSettle = null;
              clearEdgeBackVisual(target);
              markEdgeBackGestureCompleted();
              haptic(1);
              latest.current.onEdgeBack?.();
            },
          );
        } else {
          if (target) {
            target.style.transition = `transform ${EDGE_BACK_CANCEL_DURATION_MS}ms ${EDGE_BACK_EASING}`;
            target.style.transform = "translate3d(0px, 0, 0)";
          }
          if (scrim) {
            scrim.style.transition = `opacity ${EDGE_BACK_CANCEL_DURATION_MS}ms ease-out`;
            scrim.style.setProperty(EDGE_BACK_PROGRESS_VAR, "0");
          }
          cancelEdgeBackSettle = waitForTransformTransitionEnd(
            target,
            EDGE_BACK_CANCEL_FALLBACK_MS,
            () => {
              cancelEdgeBackSettle = null;
              clearEdgeBackVisual(target);
            },
          );
        }
        return;
      }

      if (gesture.axis !== "horizontal") return;

      const rawVx = computeVelocityPxPerMs(gesture.samples);
      // 沿抽屉展开方向的速度（正值 = 展开方向，负值 = 收起方向）
      const openVx = gesture.side === "left" ? rawVx : -rawVx;
      let open: boolean;
      if (gesture.base === 0) {
        open =
          gesture.progress > DRAWER_COMMIT_RATIO ||
          (gesture.progress > 0.12 && openVx > GESTURE_FLICK_VELOCITY_PX_MS);
      } else {
        open =
          gesture.progress > DRAWER_COMMIT_RATIO &&
          !(gesture.progress < 0.88 && openVx < -GESTURE_FLICK_VELOCITY_PX_MS);
      }

      endDrawerDrag();
      setDrawerProgress(gesture.side, open ? 1 : 0);
      scheduleDrawerCommit(gesture.side, open, (side, nextOpen) =>
        latest.current.onCommit(side, nextOpen),
      );
    };

    window.addEventListener("touchstart", onTouchStart, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchend", onTouchFinish, {
      capture: true,
      passive: true,
    });
    window.addEventListener("touchcancel", onTouchFinish, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener("touchstart", onTouchStart, { capture: true });
      unbindTouchMove();
      window.removeEventListener("touchend", onTouchFinish, { capture: true });
      window.removeEventListener("touchcancel", onTouchFinish, { capture: true });
      if (cancelEdgeBackSettle) {
        cancelEdgeBackSettle();
        cancelEdgeBackSettle = null;
      }
      clearEdgeBackVisual(
        getEdgeBackTarget(latest.current.edgeBackTargetSelector),
      );
      endDrawerDrag();
      cancelPendingCommit();
    };
  }, []);
}

/* -------------------------------------------------------------------------- *
 * 真实体阻尼下拉刷新 Hook（用于四个一级 Tab 列表页）
 * -------------------------------------------------------------------------- */

export type MobilePullToRefreshPhase = "idle" | "pulling" | "ready" | "refreshing";

export interface MobilePullToRefreshOptions {
  /** 可滚动容器（用于判断 scrollTop === 0 与绑定触摸事件）。 */
  containerRef: RefObject<HTMLElement | null>;
  /** 实际跟随下移的内容容器（若省略则平移 containerRef 自身的首个可平移子节点或自身）。 */
  contentRef?: RefObject<HTMLElement | null>;
  /** 是否启用下拉刷新。 */
  enabled: boolean;
  /** 触发刷新回调，可返回 Promise。 */
  onRefresh: () => Promise<unknown> | void;
  /** 触发刷新的阻尼后距离阈值（px），默认 60。 */
  thresholdPx?: number;
  /** 最大下拉阻尼位移（px），默认 104。 */
  maxPullPx?: number;
  /** 强制启用（跳过 viewport 媒体查询检查，便于测试）。 */
  forceEligible?: boolean;
}

export interface MobilePullToRefreshState {
  phase: MobilePullToRefreshPhase;
  pullDistance: number;
}

const PULL_HOLD_PX = 48;
const PULL_MIN_REFRESH_MS = 320;

/** 阻尼物理曲线：平滑递增并渐近趋近 maxPullPx。 */
export function applyPullDamping(rawDy: number, maxPullPx = 104): number {
  if (rawDy <= 0) return 0;
  return Math.round(maxPullPx * (1 - Math.exp(-rawDy / (maxPullPx * 1.65))));
}

function hasBlockingPullAncestor(
  target: EventTarget | null,
  container: HTMLElement,
): boolean {
  if (document.body.hasAttribute("data-scroll-locked")) return true;
  if (document.documentElement.hasAttribute("data-mobile-sheet-open")) return true;
  if (document.documentElement.hasAttribute("data-mobile-action-sheet-open")) return true;
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      '.react-flow, .stream-ui__graph, textarea, input, select, [contenteditable="true"], [contenteditable=""], [data-pull-refresh="ignore"]',
    )
  ) {
    return true;
  }
  let node: Element | null = target;
  while (node && node !== container && node !== document.documentElement) {
    if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight + 1) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function useMobilePullToRefresh(
  options: MobilePullToRefreshOptions,
): MobilePullToRefreshState {
  const {
    containerRef,
    contentRef,
    enabled,
    onRefresh,
    thresholdPx = 60,
    maxPullPx = 104,
    forceEligible = false,
  } = options;

  const [state, setState] = useState<MobilePullToRefreshState>({
    phase: "idle",
    pullDistance: 0,
  });
  const onRefreshRef = useRef(onRefresh);
  useEffect(() => {
    onRefreshRef.current = onRefresh;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !enabled) {
      setState({ phase: "idle", pullDistance: 0 });
      return;
    }

    let startY: number | null = null;
    let startX = 0;
    let activePull = 0;
    let lockedPull = false;
    let refreshing = false;
    let currentPhase: MobilePullToRefreshPhase = "idle";
    let finishTimer: number | null = null;
    let cleanupTimer: number | null = null;

    const getMovingEl = () => contentRef?.current ?? container;

    const isEligible = () => {
      if (forceEligible) return true;
      if (typeof window.matchMedia !== "function") return false;
      if (window.matchMedia(PHONE_MEDIA_QUERY).matches) return true;
      return (
        window.matchMedia("(max-width: 1023px)").matches &&
        document.documentElement.classList.contains("is-pwa-standalone")
      );
    };

    const setTransform = (y: number, animate: boolean) => {
      const target = getMovingEl();
      if (!target) return;
      if (cleanupTimer !== null) {
        window.clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      if (animate) {
        target.style.transition = `transform 240ms ${EDGE_BACK_EASING}`;
      } else {
        target.style.transition = "none";
      }
      if (y > 0) {
        target.style.willChange = "transform";
        target.style.transform = `translate3d(0, ${y}px, 0)`;
      } else if (animate) {
        target.style.transform = "translate3d(0, 0, 0)";
        cleanupTimer = window.setTimeout(() => {
          cleanupTimer = null;
          target.style.removeProperty("transform");
          target.style.removeProperty("transition");
          target.style.removeProperty("will-change");
        }, 260);
      } else {
        target.style.removeProperty("transform");
        target.style.removeProperty("transition");
        target.style.removeProperty("will-change");
      }
    };

    const updatePhase = (phase: MobilePullToRefreshPhase, distance: number) => {
      if (currentPhase !== phase && phase === "ready") {
        haptic(1);
      }
      currentPhase = phase;
      setState({ phase, pullDistance: distance });
    };

    const reset = (animate: boolean) => {
      activePull = 0;
      lockedPull = false;
      setTransform(0, animate);
      updatePhase("idle", 0);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (refreshing) {
        startY = null;
        return;
      }
      if (
        event.touches.length !== 1 ||
        container.scrollTop > 0 ||
        window.scrollY > 0 ||
        !isEligible() ||
        hasBlockingPullAncestor(event.target, container)
      ) {
        startY = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      startY = touch.clientY;
      startX = touch.clientX;
      activePull = 0;
      lockedPull = false;
    };

    const onTouchMove = (event: TouchEvent) => {
      if (refreshing || startY === null || event.touches.length !== 1) return;
      if (container.scrollTop > 0 || window.scrollY > 0) {
        startY = null;
        if (activePull > 0) reset(true);
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const rawDy = touch.clientY - startY;
      const rawDx = Math.abs(touch.clientX - startX);
      if (!lockedPull) {
        if (rawDy <= 6) return;
        if (rawDx > rawDy) {
          startY = null;
          return;
        }
        lockedPull = true;
      }
      if (rawDy <= 0) {
        if (activePull > 0) reset(false);
        return;
      }
      activePull = applyPullDamping(rawDy, maxPullPx);
      setTransform(activePull, false);
      updatePhase(activePull >= thresholdPx ? "ready" : "pulling", activePull);
    };

    const onTouchEnd = () => {
      if (refreshing || startY === null) return;
      startY = null;
      const shouldRefresh = lockedPull && activePull >= thresholdPx;
      lockedPull = false;
      activePull = 0;

      if (!shouldRefresh) {
        reset(true);
        return;
      }

      refreshing = true;
      setTransform(PULL_HOLD_PX, true);
      updatePhase("refreshing", PULL_HOLD_PX);
      const startedAt = Date.now();
      let refreshPromise: Promise<unknown>;
      try {
        refreshPromise = Promise.resolve(onRefreshRef.current());
      } catch {
        refreshPromise = Promise.resolve();
      }
      void refreshPromise
        .catch(() => undefined)
        .finally(() => {
          const remaining = Math.max(0, PULL_MIN_REFRESH_MS - (Date.now() - startedAt));
          finishTimer = window.setTimeout(() => {
            finishTimer = null;
            refreshing = false;
            reset(true);
          }, remaining);
        });
    };

    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: true });
    container.addEventListener("touchend", onTouchEnd, { passive: true });
    container.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      if (finishTimer !== null) window.clearTimeout(finishTimer);
      if (cleanupTimer !== null) window.clearTimeout(cleanupTimer);
      refreshing = false;
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", onTouchEnd);
      const target = getMovingEl();
      if (target) {
        target.style.removeProperty("transform");
        target.style.removeProperty("transition");
        target.style.removeProperty("will-change");
      }
    };
  }, [containerRef, contentRef, enabled, forceEligible, maxPullPx, thresholdPx]);

  return state;
}
