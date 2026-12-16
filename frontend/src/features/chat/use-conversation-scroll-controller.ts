import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  DEFAULT_NEAR_BOTTOM_THRESHOLD_PX,
  evaluateScrollEvent,
  isNearBottom,
  isPointerOnVerticalScrollbarTrack,
  type ScrollFollowMode,
} from "@/features/chat/scroll-follow-core";

export type ConversationScrollMode = ScrollFollowMode;

export type ConversationScrollReason =
  | "activity-follow"
  | "answer-anchor"
  | "layout-compensate"
  | "message-jump"
  | "return-latest"
  | "user-message";

export interface ConversationScrollSnapshot {
  scrollHeight: number;
  scrollTop: number;
}

export const CHAT_SCROLL_ANCHOR_STORAGE_KEY = "learngraph:chat-scroll-anchors:v1";
export const CHAT_SCROLL_ANCHOR_MAX_ENTRIES = 40;
export const CHAT_SCROLL_ANCHOR_BOTTOM_THRESHOLD_PX = 48;

export interface ChatScrollAnchorRecord {
  anchorMessageId: string;
  offsetTopRatio: number;
  offsetPx: number;
  atBottom: boolean;
  updatedAt: number;
  /** Measured height (px) of the anchor message at capture time to detect incomplete cold-start mounts. */
  messageHeight?: number;
  /** Intra-message atomic block index for ultra-long replies (4,000-6,000px+). */
  blockIndex?: number;
  /** Lowercase tag name of the anchored sub-block (e.g. "h2", "p", "li", "pre"). */
  blockTag?: string;
  /** Normalized leading text fingerprint (<= 64 chars) to re-find the sub-block even if blocks shift above it. */
  blockTextHint?: string;
  /** Pixel offset from the anchored sub-block's top edge to the scroller's top edge. */
  blockOffsetPx?: number;
}

export interface RestoreMessageAnchorOptions {
  offsetTopRatio?: number;
  messageHeight?: number;
  blockIndex?: number;
  blockTag?: string;
  blockTextHint?: string;
  blockOffsetPx?: number;
  maxWaitMs?: number;
  stableChecks?: number;
  /** Keep re-aligning on late async layout growth (fonts/KaTeX/chunks/images) until user input or timeout. */
  postRestoreHoldMs?: number;
  onRestored?: () => void;
  onCancelled?: () => void;
}

type ChatScrollAnchorMap = Record<string, ChatScrollAnchorRecord>;

function getAnchorStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function chatScrollAnchorKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

function readChatScrollAnchorMap(): ChatScrollAnchorMap {
  const storage = getAnchorStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(CHAT_SCROLL_ANCHOR_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: ChatScrollAnchorMap = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Partial<ChatScrollAnchorRecord>;
      if (
        typeof candidate.anchorMessageId !== "string" ||
        typeof candidate.offsetTopRatio !== "number" ||
        !Number.isFinite(candidate.offsetTopRatio) ||
        typeof candidate.offsetPx !== "number" ||
        !Number.isFinite(candidate.offsetPx) ||
        typeof candidate.atBottom !== "boolean" ||
        typeof candidate.updatedAt !== "number" ||
        !Number.isFinite(candidate.updatedAt)
      ) {
        continue;
      }
      const entryRecord: ChatScrollAnchorRecord = {
        anchorMessageId: candidate.anchorMessageId,
        offsetTopRatio: candidate.offsetTopRatio,
        offsetPx: candidate.offsetPx,
        atBottom: candidate.atBottom,
        updatedAt: candidate.updatedAt,
      };
      if (
        typeof candidate.messageHeight === "number" &&
        Number.isFinite(candidate.messageHeight) &&
        candidate.messageHeight > 0
      ) {
        entryRecord.messageHeight = Math.round(candidate.messageHeight);
      }
      if (
        typeof candidate.blockIndex === "number" &&
        Number.isInteger(candidate.blockIndex) &&
        candidate.blockIndex >= 0
      ) {
        entryRecord.blockIndex = candidate.blockIndex;
      }
      if (typeof candidate.blockTag === "string" && candidate.blockTag.length > 0) {
        entryRecord.blockTag = candidate.blockTag.slice(0, 24);
      }
      if (typeof candidate.blockTextHint === "string" && candidate.blockTextHint.length > 0) {
        entryRecord.blockTextHint = candidate.blockTextHint.slice(0, 64);
      }
      if (
        typeof candidate.blockOffsetPx === "number" &&
        Number.isFinite(candidate.blockOffsetPx)
      ) {
        entryRecord.blockOffsetPx = Math.round(candidate.blockOffsetPx);
      }
      result[key] = entryRecord;
    }
    return result;
  } catch {
    return {};
  }
}

function writeChatScrollAnchorMap(map: ChatScrollAnchorMap): void {
  const storage = getAnchorStorage();
  if (!storage) return;
  const entries = Object.entries(map)
    .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
    .slice(0, CHAT_SCROLL_ANCHOR_MAX_ENTRIES);
  const bounded: ChatScrollAnchorMap = {};
  for (const [key, value] of entries) {
    bounded[key] = value;
  }
  try {
    if (entries.length === 0) {
      storage.removeItem(CHAT_SCROLL_ANCHOR_STORAGE_KEY);
    } else {
      storage.setItem(CHAT_SCROLL_ANCHOR_STORAGE_KEY, JSON.stringify(bounded));
    }
  } catch {
    // Ignore quota / private browsing errors.
  }
}

export function readChatScrollAnchor(
  workspaceId: string,
  sessionId: string,
): ChatScrollAnchorRecord | null {
  if (!workspaceId || !sessionId || sessionId === "new") return null;
  const map = readChatScrollAnchorMap();
  return map[chatScrollAnchorKey(workspaceId, sessionId)] ?? null;
}

export function saveChatScrollAnchor(
  workspaceId: string,
  sessionId: string,
  record: Omit<ChatScrollAnchorRecord, "updatedAt"> & { updatedAt?: number },
): void {
  if (!workspaceId || !sessionId || sessionId === "new") return;
  if (!record.anchorMessageId) return;
  const map = readChatScrollAnchorMap();
  const nextRecord: ChatScrollAnchorRecord = {
    anchorMessageId: record.anchorMessageId,
    offsetTopRatio: Number.isFinite(record.offsetTopRatio)
      ? record.offsetTopRatio
      : 0,
    offsetPx: Number.isFinite(record.offsetPx) ? Math.round(record.offsetPx) : 0,
    atBottom: Boolean(record.atBottom),
    updatedAt: record.updatedAt ?? Date.now(),
  };
  if (
    typeof record.messageHeight === "number" &&
    Number.isFinite(record.messageHeight) &&
    record.messageHeight > 0
  ) {
    nextRecord.messageHeight = Math.round(record.messageHeight);
  }
  if (
    typeof record.blockIndex === "number" &&
    Number.isInteger(record.blockIndex) &&
    record.blockIndex >= 0
  ) {
    nextRecord.blockIndex = record.blockIndex;
  }
  if (typeof record.blockTag === "string" && record.blockTag.length > 0) {
    nextRecord.blockTag = record.blockTag.slice(0, 24);
  }
  if (typeof record.blockTextHint === "string" && record.blockTextHint.length > 0) {
    nextRecord.blockTextHint = record.blockTextHint.slice(0, 64);
  }
  if (
    typeof record.blockOffsetPx === "number" &&
    Number.isFinite(record.blockOffsetPx)
  ) {
    nextRecord.blockOffsetPx = Math.round(record.blockOffsetPx);
  }
  map[chatScrollAnchorKey(workspaceId, sessionId)] = nextRecord;
  writeChatScrollAnchorMap(map);
}

export function clearChatScrollAnchor(
  workspaceId: string,
  sessionId: string,
): void {
  if (!workspaceId || !sessionId || sessionId === "new") return;
  const key = chatScrollAnchorKey(workspaceId, sessionId);
  const map = readChatScrollAnchorMap();
  if (!(key in map)) return;
  delete map[key];
  writeChatScrollAnchorMap(map);
}

const MESSAGE_BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, p, li, pre, blockquote, table, .katex-display, hr";

function normalizeBlockTextHint(text: string | null | undefined): string {
  if (!text) return "";
  return text.replace(/\s+/g, " ").trim().slice(0, 64);
}

function collectMessageBlocks(messageEl: HTMLElement): HTMLElement[] {
  const root =
    messageEl.querySelector<HTMLElement>("[data-message-content]") ?? messageEl;
  const raw = root.querySelectorAll<HTMLElement>(MESSAGE_BLOCK_SELECTOR);
  const blocks: HTMLElement[] = [];
  for (const el of raw) {
    // Skip wrapper list items / blockquotes that contain finer atomic blocks so
    // an ultra-long <li> with multiple paragraphs anchors to the exact paragraph.
    if (
      (el.tagName === "LI" || el.tagName === "BLOCKQUOTE") &&
      el.querySelector(MESSAGE_BLOCK_SELECTOR)
    ) {
      continue;
    }
    blocks.push(el);
  }
  return blocks;
}

interface VisibleMessageBlock {
  element: HTMLElement;
  blockIndex: number;
  blockTag: string;
  blockTextHint: string;
  blockOffsetPx: number;
}

function findVisibleMessageBlock(
  messageEl: HTMLElement,
  scrollerRect: DOMRect,
): VisibleMessageBlock | null {
  const blocks = collectMessageBlocks(messageEl);
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const rect = block.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;
    if (rect.bottom <= scrollerRect.top + 4) continue;
    if (rect.top >= scrollerRect.bottom - 4) break;
    return {
      element: block,
      blockIndex: index,
      blockTag: block.tagName.toLowerCase(),
      blockTextHint: normalizeBlockTextHint(block.textContent),
      blockOffsetPx: Math.round(scrollerRect.top - rect.top),
    };
  }
  return null;
}

function resolveMessageBlock(
  messageEl: HTMLElement,
  hint: {
    blockIndex?: number;
    blockTag?: string;
    blockTextHint?: string;
  },
): HTMLElement | null {
  const hasIndex =
    typeof hint.blockIndex === "number" &&
    Number.isInteger(hint.blockIndex) &&
    hint.blockIndex >= 0;
  const targetHint = hint.blockTextHint ? normalizeBlockTextHint(hint.blockTextHint) : "";
  const targetTag = hint.blockTag?.toLowerCase();
  if (!hasIndex && !targetHint) return null;

  const blocks = collectMessageBlocks(messageEl);
  if (blocks.length === 0) return null;

  if (hasIndex && hint.blockIndex! < blocks.length) {
    const direct = blocks[hint.blockIndex!]!;
    const directTagOk = !targetTag || direct.tagName.toLowerCase() === targetTag;
    if (!targetHint) {
      if (directTagOk) return direct;
    } else {
      const directText = normalizeBlockTextHint(direct.textContent);
      if (
        directTagOk &&
        (directText === targetHint ||
          (targetHint.length >= 12 &&
            (directText.startsWith(targetHint.slice(0, 24)) ||
              targetHint.startsWith(directText.slice(0, 24)))))
      ) {
        return direct;
      }
    }
  }

  if (targetHint) {
    const preferredIndex = hasIndex ? hint.blockIndex! : 0;
    let bestExact: { el: HTMLElement; dist: number } | null = null;
    let bestPartial: { el: HTMLElement; dist: number } | null = null;
    const prefix = targetHint.slice(0, Math.min(24, targetHint.length));
    for (let i = 0; i < blocks.length; i += 1) {
      const el = blocks[i]!;
      const text = normalizeBlockTextHint(el.textContent);
      if (!text) continue;
      const dist = Math.abs(i - preferredIndex);
      if (text === targetHint) {
        if (!bestExact || dist < bestExact.dist) {
          bestExact = { el, dist };
        }
      } else if (
        prefix.length >= 10 &&
        (text.startsWith(prefix) || targetHint.startsWith(text.slice(0, Math.min(24, text.length))))
      ) {
        if (!bestPartial || dist < bestPartial.dist) {
          bestPartial = { el, dist };
        }
      }
    }
    if (bestExact) return bestExact.el;
    if (bestPartial) return bestPartial.el;
  }

  if (hasIndex && hint.blockIndex! < blocks.length) {
    const fallback = blocks[hint.blockIndex!]!;
    if (!targetTag || fallback.tagName.toLowerCase() === targetTag) {
      return fallback;
    }
  }

  return null;
}

/**
 * Scan `[data-conversation-scroll]` for the visible `[data-message-id]` element
 * closest to the top of the viewport and compute its offset relative to the
 * scroller top plus an intra-message sub-block anchor for ultra-long replies
 * and whether the user is currently near the bottom (`<= 48px`).
 */
export function captureVisibleMessageAnchor(
  scroller: HTMLElement | null,
): Omit<ChatScrollAnchorRecord, "updatedAt"> | null {
  if (!scroller) return null;
  if (scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  const distanceFromBottom =
    scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
  const atBottom =
    scroller.scrollHeight <= scroller.clientHeight ||
    distanceFromBottom <= CHAT_SCROLL_ANCHOR_BOTTOM_THRESHOLD_PX;

  const mountedNodes = scroller.querySelectorAll<HTMLElement>("[data-message-id]");
  const candidates =
    mountedNodes.length > 0
      ? mountedNodes
      : scroller.querySelectorAll<HTMLElement>("[data-message-mount-id]");

  let chosen: HTMLElement | null = null;
  let chosenRect: DOMRect | null = null;
  for (const node of candidates) {
    const id = node.dataset.messageId || node.dataset.messageMountId;
    if (!id || id.startsWith("temp") || id === "welcome-local") continue;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;
    if (rect.bottom <= scrollerRect.top + 4) continue;
    if (rect.top >= scrollerRect.bottom - 4) {
      if (chosen) break;
      chosen = node;
      chosenRect = rect;
      break;
    }
    chosen = node;
    chosenRect = rect;
    break;
  }

  if (!chosen || !chosenRect) return null;
  const anchorMessageId =
    chosen.dataset.messageId || chosen.dataset.messageMountId || "";
  if (!anchorMessageId) return null;
  const offsetPx = Math.round(scrollerRect.top - chosenRect.top);
  const offsetTopRatio =
    chosenRect.height > 0
      ? Number(clamp(offsetPx / chosenRect.height, -1, 2).toFixed(4))
      : 0;
  const record: Omit<ChatScrollAnchorRecord, "updatedAt"> = {
    anchorMessageId,
    offsetTopRatio,
    offsetPx,
    atBottom,
  };
  if (chosenRect.height > 0) {
    record.messageHeight = Math.round(chosenRect.height);
  }
  const visibleBlock = findVisibleMessageBlock(chosen, scrollerRect);
  if (visibleBlock) {
    record.blockIndex = visibleBlock.blockIndex;
    record.blockTag = visibleBlock.blockTag;
    if (visibleBlock.blockTextHint) {
      record.blockTextHint = visibleBlock.blockTextHint;
    }
    record.blockOffsetPx = visibleBlock.blockOffsetPx;
  }
  return record;
}

interface ReadingAnchor {
  element: HTMLElement;
  viewportTop: number;
  /**
   * Re-resolve the anchor when its DOM node was replaced — a lazy message row
   * unmounting, or the optimistic → persisted id swap at the end of a turn.
   * Returning null means "give up on this anchor": a detached node reports an
   * all-zero rect, and compensating against it produced a wrong jump of up to a
   * full viewport height.
   */
  resolve: () => HTMLElement | null;
}

export interface ConversationScrollController {
  contentRef: (node: HTMLDivElement | null) => void;
  hasCommittedAnswer: boolean;
  hasNewContent: boolean;
  isAtBottom: boolean;
  mode: ConversationScrollMode;
  handleKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  handlePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handleScroll: () => void;
  handleTouchEnd: (event: ReactTouchEvent<HTMLDivElement>) => void;
  handleTouchStart: (event: ReactTouchEvent<HTMLDivElement>) => void;
  handleWheel: (event: ReactWheelEvent<HTMLDivElement>) => void;
  notifyActivityUpdated: () => void;
  notifyCommittedAnswerStarted: (turnId: string) => void;
  notifyLayoutChanged: () => void;
  notifyUserTurnStarted: (messageId: string) => void;
  returnToLatest: () => void;
  scrollMessageIntoView: (messageId: string, block?: "start" | "center") => void;
  captureScrollSnapshot: () => ConversationScrollSnapshot | null;
  restoreScrollSnapshot: (snapshot: ConversationScrollSnapshot | null) => void;
  scrollRef: (node: HTMLDivElement | null) => void;
  /** Reset scroll state when switching to a different conversation. */
  resetConversation: (options?: { initialMode?: ConversationScrollMode }) => void;
  /**
   * Restore scroll position by message ID anchor + offsetPx once the target
   * `[data-message-id]` has mounted with stable height, locking the controller
   * in `MANUAL_READING` unless the user intervenes with touch/wheel.
   */
  restoreToMessageAnchor: (
    anchorMessageId: string,
    offsetPx: number,
    options?: RestoreMessageAnchorOptions,
  ) => () => void;
  /**
   * Trailing space (px) reserved below the content so the active turn anchor is
   * actually reachable. Hosts must apply it to the content's bottom padding;
   * it only ever grows during a session, so it can never clamp the viewport and
   * move content the learner is reading.
   */
  tailSpace: number;
}

const NEAR_BOTTOM_THRESHOLD = DEFAULT_NEAR_BOTTOM_THRESHOLD_PX;
/**
 * Extra tail space kept beyond the strictly required amount, so the anchored
 * turn always sits clear of the "near bottom" band. Without it the anchor would
 * land exactly on the bottom, activity-follow would consider itself at the
 * bottom, and the canvas would keep following the thinking chain downward.
 */
const ANCHOR_BOTTOM_SLACK = NEAR_BOTTOM_THRESHOLD + 32;
const ANCHOR_RETRY_FRAMES = 36;
const DESIRED_USER_TOP_RATIO = 0.15;

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function maxScrollTop(element: HTMLElement) {
  return Math.max(0, element.scrollHeight - element.clientHeight);
}

function findMessageAnchor(messageId: string) {
  return document.getElementById(`conversation-jump-${messageId}`) ??
    document.querySelector<HTMLElement>(`[data-message-mount-id="${CSS.escape(messageId)}"]`);
}

function relativeTop(element: HTMLElement, scroller: HTMLElement) {
  return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function findVisibleReadingAnchor(element: HTMLElement) {
  const scrollerRect = element.getBoundingClientRect();
  // Message-mount wrappers come first: they stay in the DOM when a lazy row
  // unmounts its children, so they survive as a stable reading anchor.
  const messages = element.querySelectorAll<HTMLElement>(
    ".chat-messages-content [data-message-mount-id], .chat-messages-content [data-message-id], .chat-messages-content [data-conversation-anchor]",
  );
  let fallback: HTMLElement | null = null;
  for (const message of messages) {
    const rect = message.getBoundingClientRect();
    if (rect.bottom <= scrollerRect.top + 8) continue;
    if (rect.top >= scrollerRect.bottom - 8) break;
    // When reading inside an ultra-long message whose top edge is far above the
    // viewport, anchor to the visible atomic sub-block so growth in earlier
    // paragraphs/math inside the same message is still compensated.
    if (rect.top < scrollerRect.top - 8) {
      const innerBlock = findVisibleMessageBlock(message, scrollerRect);
      if (innerBlock) return innerBlock.element;
    }
    if (!fallback) fallback = message;
    if (rect.top >= scrollerRect.top - 8) return message;
  }
  return fallback;
}

/** An anchor is only usable while its node is still inside the scroller. */
function isAnchorAttached(element: HTMLElement, scroller: HTMLElement) {
  return element.isConnected && scroller.contains(element);
}

export function useConversationScrollController(): ConversationScrollController {
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const contentElementRef = useRef<HTMLDivElement | null>(null);
  const modeRef = useRef<ConversationScrollMode>("FOLLOW_ACTIVITY");
  const isAtBottomRef = useRef(true);
  const activeAnchorRef = useRef<ReadingAnchor | null>(null);
  const lastScrollTopRef = useRef(0);
  const lastContentHeightRef = useRef(0);
  /** Anchor's offset from the content top; grows only when content above it does. */
  const lastAnchorOffsetRef = useRef<number | null>(null);
  const tailSpaceRef = useRef(0);
  const layoutFrameRef = useRef<number | null>(null);
  const adoptRafRef = useRef<number | null>(null);
  const ignoreManualUntilRef = useRef(0);
  const expectedProgrammaticTopRef = useRef<number | null>(null);
  const userTurnRef = useRef<{ messageId: string; element?: HTMLElement } | null>(null);
  const processedAnswerTurnRef = useRef<string | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const contentObserverRef = useRef<ResizeObserver | null>(null);
  const messageAnchorRestoreActiveRef = useRef(false);
  const messageAnchorRestoreGuardUntilRef = useRef(0);
  const activeAnchorRestoreCancelRef = useRef<(() => void) | null>(null);
  const postRestoreHoldRef = useRef<{
    realign: () => void;
    cancel: () => void;
  } | null>(null);

  const [mode, setModeState] = useState<ConversationScrollMode>(
    "FOLLOW_ACTIVITY",
  );
  const [isAtBottom, setIsAtBottomState] = useState(true);
  const [hasNewContent, setHasNewContent] = useState(false);
  const [hasCommittedAnswer, setHasCommittedAnswer] = useState(false);
  const [tailSpace, setTailSpaceState] = useState(0);

  const setMode = useCallback((next: ConversationScrollMode) => {
    modeRef.current = next;
    setModeState((current) => (current === next ? current : next));
    if (next === "FOLLOW_ACTIVITY") setHasNewContent(false);
  }, []);

  const setIsAtBottom = useCallback((next: boolean) => {
    isAtBottomRef.current = next;
    setIsAtBottomState((current) => (current === next ? current : next));
  }, []);

  const updateReadingAnchor = useCallback(
    (anchor: ReadingAnchor | null) => {
      activeAnchorRef.current = anchor;
    },
    [],
  );

  const markProgrammaticScroll = useCallback((top: number) => {
    expectedProgrammaticTopRef.current = top;
    ignoreManualUntilRef.current = performance.now() + 120;
  }, []);

  const setScrollTop = useCallback(
    (
      top: number,
      _reason: ConversationScrollReason,
      options: { preserveManual?: boolean } = {},
    ) => {
      const element = scrollElementRef.current;
      if (!element) return 0;
      const next = clamp(top, 0, maxScrollTop(element));
      if (!options.preserveManual) markProgrammaticScroll(next);
      element.scrollTop = next;
      lastScrollTopRef.current = next;
      expectedProgrammaticTopRef.current = next;
      return next;
    },
    [markProgrammaticScroll],
  );

  const scrollToBottom = useCallback(
    (reason: ConversationScrollReason = "activity-follow") => {
      const element = scrollElementRef.current;
      if (!element) return;
      setScrollTop(maxScrollTop(element), reason);
      setIsAtBottom(true);
    },
    [setIsAtBottom, setScrollTop],
  );

  /** Recompute "at bottom" from the live DOM, without waiting for a scroll event. */
  const refreshAtBottom = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) return;
    const threshold = modeRef.current === "ANSWER_ANCHORED" ? 2 : NEAR_BOTTOM_THRESHOLD;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    setIsAtBottom(
      isNearBottom(
        {
          scrollTop: element.scrollTop,
          scrollHeight: element.scrollHeight,
          clientHeight: element.clientHeight,
        },
        threshold,
        dpr,
      ),
    );
  }, [setIsAtBottom]);

  /**
   * Return a live anchor node, re-resolving it when the old node was detached
   * (lazy unmount / id swap). `null` means the anchor is gone for good.
   */
  const resolveLiveAnchor = useCallback((anchor: ReadingAnchor) => {
    const scroller = scrollElementRef.current;
    if (!scroller) return null;
    if (isAnchorAttached(anchor.element, scroller)) return anchor.element;
    const next = anchor.resolve();
    if (!next || !isAnchorAttached(next, scroller)) return null;
    anchor.element = next;
    return next;
  }, []);

  /**
   * Reserve enough trailing space for `element` to actually reach
   * `desiredViewportTop`. Without it every anchor request is silently clamped
   * away — the newest card can never sit higher than the composer safe area —
   * and the resting position is then decided by activity-follow instead of by
   * the anchor. The reservation is monotonic, so it never clamps the viewport.
   */
  const reserveTailFor = useCallback(
    (element: HTMLElement, desiredViewportTop: number) => {
      const scroller = scrollElementRef.current;
      const content = contentElementRef.current;
      if (!scroller || !content) return;
      const anchorRect = element.getBoundingClientRect();
      if (!anchorRect.height && !anchorRect.width) return;
      // Distance from the anchor's top edge to the end of the scrolled content,
      // including the bottom padding already in effect.
      const trailing = content.getBoundingClientRect().bottom - anchorRect.top;
      const need =
        scroller.clientHeight -
        desiredViewportTop -
        trailing +
        ANCHOR_BOTTOM_SLACK;
      if (need <= tailSpaceRef.current + 0.5) return;
      const next = Math.ceil(need);
      tailSpaceRef.current = next;
      setTailSpaceState(next);
    },
    [setTailSpaceState],
  );

  const resetTailSpace = useCallback(() => {
    if (tailSpaceRef.current === 0) return;
    tailSpaceRef.current = 0;
    setTailSpaceState(0);
  }, [setTailSpaceState]);

  const positionAnchor = useCallback(
    (
      element: HTMLElement,
      desiredViewportTop: number,
      reason: ConversationScrollReason,
      resolve?: () => HTMLElement | null,
    ) => {
      const scroller = scrollElementRef.current;
      if (!scroller) return;
      // Reserve before measuring: growing the tail only adds space *below* the
      // anchor, so nothing already on screen can move.
      reserveTailFor(element, desiredViewportTop);
      const anchor: ReadingAnchor = {
        element,
        viewportTop: desiredViewportTop,
        resolve: resolve ?? (() => null),
      };
      activeAnchorRef.current = anchor;
      const scrollerRect = scroller.getBoundingClientRect();
      const anchorRect = element.getBoundingClientRect();
      const nextTop =
        scroller.scrollTop + anchorRect.top - scrollerRect.top - desiredViewportTop;
      setScrollTop(nextTop, reason);
      // A deliberate anchor always beats activity-follow — even while a freshly
      // reserved tail space is still uncommitted and the request is clamped:
      // following now would immediately steal the turn (and the canvas would
      // slide down with the thinking chain again).
      setIsAtBottom(false);
      if (reason === "answer-anchor") setHasNewContent(false);
      let correctionFrames = 0;
      const commitCorrection = () => {
        if (activeAnchorRef.current !== anchor) return;
        const live = resolveLiveAnchor(anchor);
        if (!live) {
          updateReadingAnchor(null);
          return;
        }
        reserveTailFor(live, desiredViewportTop);
        const currentScrollerRect = scroller.getBoundingClientRect();
        const currentAnchorRect = live.getBoundingClientRect();
        const correctedTop =
          scroller.scrollTop +
          currentAnchorRect.top -
          currentScrollerRect.top -
          desiredViewportTop;
        setScrollTop(correctedTop, reason);
        refreshAtBottom();
        anchor.viewportTop = relativeTop(live, scroller);
        lastScrollTopRef.current = scroller.scrollTop;
        // A freshly reserved tail is committed one frame later; re-run while the
        // clamp still truncated the requested position.
        if (
          correctionFrames < 3 &&
          Math.abs(correctedTop - scroller.scrollTop) > 0.5
        ) {
          correctionFrames += 1;
          window.requestAnimationFrame(commitCorrection);
        }
      };
      window.requestAnimationFrame(commitCorrection);
    },
    [
      refreshAtBottom,
      reserveTailFor,
      resolveLiveAnchor,
      setScrollTop,
      setIsAtBottom,
      updateReadingAnchor,
    ],
  );

  const compensateLayoutChange = useCallback(() => {
    const anchor = activeAnchorRef.current;
    if (!anchor) return false;
    const element = scrollElementRef.current;
    if (!element) return false;
    const previousElement = anchor.element;
    const live = resolveLiveAnchor(anchor);
    if (!live) {
      // The node is gone for good (not just replaced): drop the anchor rather
      // than measuring a detached element, whose rect is all zeros.
      activeAnchorRef.current = null;
      return false;
    }
    if (live !== previousElement) {
      // Re-resolved after a remount: adopt where the replacement sits right
      // now, so the swap itself never moves the viewport.
      anchor.viewportTop = relativeTop(live, element);
      return false;
    }
    const nextTop = relativeTop(live, element);
    const delta = nextTop - anchor.viewportTop;
    if (Math.abs(delta) < 0.5) return false;
    const nextScrollTop = clamp(
      element.scrollTop + delta,
      0,
      maxScrollTop(element),
    );
    setScrollTop(nextScrollTop, "layout-compensate", {
      preserveManual: true,
    });
    anchor.viewportTop = nextTop - delta;
    return true;
  }, [resolveLiveAnchor, setScrollTop]);

  // Floor the total content height at the latest question's scroll target plus
  // one viewport. The answer, composer clearance and follow-up prompts all
  // share this space instead of adding a blank viewport below completed answers.
  const refreshTurnFloor = useCallback(() => {
    const scroller = scrollElementRef.current;
    const content = contentElementRef.current;
    const question = userTurnRef.current?.element;
    if (!scroller || !content || !question || !isAnchorAttached(question, scroller)) return;
    const offset = question.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const target = Math.max(0, offset - scroller.clientHeight * DESIRED_USER_TOP_RATIO);
    content.style.minHeight = `${Math.ceil(target + scroller.clientHeight)}px`;
    return target;
  }, []);

  const clearTurnFloor = useCallback(() => {
    userTurnRef.current = null;
    contentElementRef.current?.style.removeProperty("min-height");
  }, []);

  const scheduleLayoutDecision = useCallback(() => {
    if (layoutFrameRef.current !== null) return;
    layoutFrameRef.current = window.requestAnimationFrame(() => {
      layoutFrameRef.current = null;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const element = scrollElementRef.current;
      if (!element) return;
      if (postRestoreHoldRef.current && modeRef.current === "MANUAL_READING") {
        postRestoreHoldRef.current.realign();
        lastContentHeightRef.current = element.scrollHeight;
        refreshAtBottom();
        return;
      }
      refreshTurnFloor();
      const nextHeight = element.scrollHeight;
      const previousHeight = lastContentHeightRef.current;
      lastContentHeightRef.current = nextHeight;
      // "New content" means content grew *above* the pinned anchor. Growth below
      // it — the streaming answer, the thinking chain, or the composer-driven
      // bottom padding — is not something the learner has to scroll back for and
      // must not flash the "还有新内容" button.
      const anchor = activeAnchorRef.current;
      const liveAnchor = anchor ? resolveLiveAnchor(anchor) : null;
      let grew: boolean;
      if (liveAnchor) {
        const elementRect = element.getBoundingClientRect();
        const offsetTop =
          element.scrollTop +
          liveAnchor.getBoundingClientRect().top -
          elementRect.top;
        const previousOffset = lastAnchorOffsetRef.current;
        grew = previousOffset !== null && offsetTop > previousOffset + 1;
        lastAnchorOffsetRef.current = offsetTop;
      } else {
        lastAnchorOffsetRef.current = null;
        grew = nextHeight > previousHeight + 1;
      }

      if (modeRef.current === "FOLLOW_ACTIVITY") {
        if (isAtBottomRef.current) scrollToBottom("activity-follow");
        return;
      }

      compensateLayoutChange();
      refreshAtBottom();
      if (grew || (modeRef.current === "MANUAL_READING" && nextHeight > previousHeight + 1)) setHasNewContent(true);
    });
  }, [compensateLayoutChange, refreshAtBottom, refreshTurnFloor, resolveLiveAnchor, scrollToBottom]);

  const notifyLayoutChanged = useCallback(() => {
    scheduleLayoutDecision();
  }, [scheduleLayoutDecision]);

  const resolveUserTurnAnchor = useCallback(
    function resolve(turn: NonNullable<typeof userTurnRef.current>, frame = 0) {
      if (userTurnRef.current !== turn || modeRef.current !== "ANSWER_ANCHORED") return;
      const scroller = scrollElementRef.current;
      const element = findMessageAnchor(turn.messageId);
      if (element && scroller && isAnchorAttached(element, scroller)) {
        turn.element = element;
        const target = refreshTurnFloor();
        if (target !== undefined) setScrollTop(target, "user-message");
        updateReadingAnchor({
          element,
          viewportTop: relativeTop(element, scroller),
          resolve: () => findMessageAnchor(turn.messageId),
        });
        lastAnchorOffsetRef.current = null;
        refreshAtBottom();
        return;
      }
      if (frame < ANCHOR_RETRY_FRAMES) {
        window.requestAnimationFrame(() => resolve(turn, frame + 1));
      }
    },
    [refreshAtBottom, refreshTurnFloor, setScrollTop, updateReadingAnchor],
  );

  const notifyUserTurnStarted = useCallback(
    (messageId: string) => {
      activeAnchorRestoreCancelRef.current?.();
      activeAnchorRestoreCancelRef.current = null;
      postRestoreHoldRef.current?.cancel();
      postRestoreHoldRef.current = null;
      processedAnswerTurnRef.current = null;
      updateReadingAnchor(null);
      setHasCommittedAnswer(false);
      setHasNewContent(false);
      setMode("ANSWER_ANCHORED");
      const turn = { messageId };
      userTurnRef.current = turn;
      resolveUserTurnAnchor(turn);
    },
    [resolveUserTurnAnchor, setMode, updateReadingAnchor],
  );

  const notifyCommittedAnswerStarted = useCallback((turnId: string) => {
    if (processedAnswerTurnRef.current === turnId) return;
    processedAnswerTurnRef.current = turnId;
    setHasCommittedAnswer(true);
    if (modeRef.current === "MANUAL_READING") setHasNewContent(true);
  }, []);

  const notifyActivityUpdated = useCallback(() => {
    if (modeRef.current !== "FOLLOW_ACTIVITY") return;
    scheduleLayoutDecision();
  }, [scheduleLayoutDecision]);

  const adoptManualAnchor = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) return;
    const visible = findVisibleReadingAnchor(element);
    if (!visible) {
      updateReadingAnchor(null);
      return;
    }
    updateReadingAnchor({
      element: visible,
      viewportTop: relativeTop(visible, element),
      resolve: () => findVisibleReadingAnchor(element),
    });
  }, [updateReadingAnchor]);

  const scheduleAdoptManualAnchor = useCallback(() => {
    if (adoptRafRef.current !== null) return;
    adoptRafRef.current = window.requestAnimationFrame(() => {
      adoptRafRef.current = null;
      adoptManualAnchor();
    });
  }, [adoptManualAnchor]);

  const enterManualReading = useCallback(() => {
    if (modeRef.current !== "MANUAL_READING") {
      setMode("MANUAL_READING");
      setHasNewContent(false);
    }
    scheduleAdoptManualAnchor();
  }, [scheduleAdoptManualAnchor, setMode]);

  const handleScroll = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) return;
    const nextTop = element.scrollTop;
    const previousTop = lastScrollTopRef.current;
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const decision = evaluateScrollEvent({
      mode: modeRef.current,
      previousScrollTop: previousTop,
      metrics: {
        scrollTop: nextTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      },
      nowMs: performance.now(),
      ignoreManualUntilMs: ignoreManualUntilRef.current,
      expectedProgrammaticTop: expectedProgrammaticTopRef.current,
      nearBottomThresholdPx: NEAR_BOTTOM_THRESHOLD,
      devicePixelRatio: dpr,
    });

    // Fold user/browser scroll displacement into the anchor baseline so an
    // already-scheduled layout frame never mistakes user scroll for growth above.
    if (decision.scrollDelta !== 0 && activeAnchorRef.current) {
      activeAnchorRef.current.viewportTop -= decision.scrollDelta;
    }
    lastScrollTopRef.current = nextTop;
    setIsAtBottom(decision.nearBottom);
    if (decision.clearExpectedProgrammaticTop) {
      expectedProgrammaticTopRef.current = null;
    }
    if (decision.isProgrammatic) {
      return;
    }
    if (decision.nextMode === "MANUAL_READING" && modeRef.current !== "MANUAL_READING") {
      enterManualReading();
      return;
    }
    if (decision.adoptManualAnchor) {
      scheduleAdoptManualAnchor();
    }
  }, [enterManualReading, scheduleAdoptManualAnchor, setIsAtBottom]);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (event.deltaY < 0 && modeRef.current !== "MANUAL_READING") {
        enterManualReading();
      }
    },
    [enterManualReading],
  );

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      touchStartYRef.current = event.touches[0]?.clientY ?? null;
    },
    [],
  );

  const handleTouchEnd = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const startY = touchStartYRef.current;
      const endY = event.changedTouches[0]?.clientY;
      if (
        startY !== null &&
        typeof endY === "number" &&
        endY > startY + 12
      ) {
        enterManualReading();
      }
      touchStartYRef.current = null;
    },
    [enterManualReading],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const element = scrollElementRef.current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      const direction =
        typeof window !== "undefined" &&
        window.getComputedStyle(element).direction === "rtl"
          ? "rtl"
          : "ltr";
      if (
        isPointerOnVerticalScrollbarTrack({
          clientX: event.clientX,
          rectLeft: rect.left,
          rectRight: rect.right,
          offsetWidth: element.offsetWidth,
          clientWidth: element.clientWidth,
          direction,
        })
      ) {
        postRestoreHoldRef.current?.cancel();
        postRestoreHoldRef.current = null;
        enterManualReading();
      }
      if (event.pointerType === "touch") {
        touchStartYRef.current = event.clientY;
      }
    },
    [enterManualReading],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        event.key === "PageUp" ||
        event.key === "Home" ||
        event.key === "ArrowUp"
      ) {
        enterManualReading();
      }
    },
    [enterManualReading],
  );

  const resetConversation = useCallback(
    (options?: { initialMode?: ConversationScrollMode }) => {
      activeAnchorRestoreCancelRef.current?.();
      activeAnchorRestoreCancelRef.current = null;
      postRestoreHoldRef.current?.cancel();
      postRestoreHoldRef.current = null;
      if (adoptRafRef.current !== null) {
        window.cancelAnimationFrame(adoptRafRef.current);
        adoptRafRef.current = null;
      }
      clearTurnFloor();
      resetTailSpace();
      updateReadingAnchor(null);
      lastAnchorOffsetRef.current = null;
      processedAnswerTurnRef.current = null;
      setHasCommittedAnswer(false);
      setHasNewContent(false);
      if (options?.initialMode === "MANUAL_READING") {
        // Message-ID anchor restoration owns this session mount: lock MANUAL_READING
        // so ResizeObserver / activity-follow never slams the viewport to the bottom,
        // and shield against stale pixel-based restore events while mounting.
        messageAnchorRestoreGuardUntilRef.current = performance.now() + 2_500;
        setMode("MANUAL_READING");
        setIsAtBottom(false);
        return;
      }
      messageAnchorRestoreActiveRef.current = false;
      messageAnchorRestoreGuardUntilRef.current = 0;
      setMode("FOLLOW_ACTIVITY");
      setIsAtBottom(true);
      scheduleLayoutDecision();
    },
    [
      clearTurnFloor,
      resetTailSpace,
      scheduleLayoutDecision,
      setIsAtBottom,
      setMode,
      updateReadingAnchor,
    ],
  );

  const restoreToMessageAnchor = useCallback(
    (
      anchorMessageId: string,
      offsetPx: number,
      options?: RestoreMessageAnchorOptions,
    ) => {
      activeAnchorRestoreCancelRef.current?.();
      activeAnchorRestoreCancelRef.current = null;
      postRestoreHoldRef.current?.cancel();
      postRestoreHoldRef.current = null;

      if (!anchorMessageId || typeof window === "undefined" || typeof document === "undefined") {
        return () => undefined;
      }

      const maxWaitMs = options?.maxWaitMs ?? 4_000;
      const requiredStableChecks = options?.stableChecks ?? 2;
      const postRestoreHoldMs = options?.postRestoreHoldMs ?? 3_000;
      const expectedMessageHeight =
        typeof options?.messageHeight === "number" &&
        Number.isFinite(options.messageHeight) &&
        options.messageHeight > 0
          ? options.messageHeight
          : 0;
      const hasSubBlockHint =
        Boolean(options?.blockTextHint) ||
        (typeof options?.blockIndex === "number" &&
          Number.isInteger(options.blockIndex) &&
          options.blockIndex >= 0);
      const blockOffsetPx =
        typeof options?.blockOffsetPx === "number" && Number.isFinite(options.blockOffsetPx)
          ? options.blockOffsetPx
          : 0;
      const startedAt = Date.now();
      let finished = false;
      let rafId: number | null = null;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let positionedOnce = false;
      let lastTargetHeight = -1;
      let lastScrollHeight = -1;
      let stableCount = 0;

      // Immediately lock into MANUAL_READING so layout growth / activity-follow
      // cannot yank the viewport to the bottom while messages hydrate.
      setMode("MANUAL_READING");
      setIsAtBottom(false);
      setHasNewContent(false);
      messageAnchorRestoreActiveRef.current = true;
      messageAnchorRestoreGuardUntilRef.current = performance.now() + maxWaitMs + 600;

      const findTargetMessage = (scroller: HTMLElement): HTMLElement | null => {
        const el = scroller.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(anchorMessageId)}"]`,
        );
        return el && isAnchorAttached(el, scroller) ? el : null;
      };

      const computeAlignment = (scroller: HTMLElement, targetEl: HTMLElement) => {
        const scrollerRect = scroller.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const matchedBlock = hasSubBlockHint
          ? resolveMessageBlock(targetEl, {
              blockIndex: options?.blockIndex,
              blockTag: options?.blockTag,
              blockTextHint: options?.blockTextHint,
            })
          : null;
        if (matchedBlock && isAnchorAttached(matchedBlock, scroller)) {
          const blockRect = matchedBlock.getBoundingClientRect();
          if (blockRect.height > 0 || blockRect.width > 0) {
            const desiredTop =
              scroller.scrollTop + (blockRect.top - scrollerRect.top) + blockOffsetPx;
            return {
              pinEl: matchedBlock,
              matchedBlock: true,
              desiredTop,
              expectedRelTop: -blockOffsetPx,
              targetHeight: targetRect.height,
            };
          }
        }
        // Fallback when sub-block is absent or not yet rendered: use offsetPx
        // (or proportional offsetTopRatio only if message height changed dramatically
        // on orientation/width change while still near full height).
        let effectiveOffsetPx = offsetPx;
        if (
          expectedMessageHeight > 300 &&
          targetRect.height > expectedMessageHeight * 0.7 &&
          typeof options?.offsetTopRatio === "number" &&
          Number.isFinite(options.offsetTopRatio) &&
          options.offsetTopRatio > 0 &&
          Math.abs(targetRect.height - expectedMessageHeight) > expectedMessageHeight * 0.25
        ) {
          effectiveOffsetPx = Math.round(options.offsetTopRatio * targetRect.height);
        }
        const desiredTop =
          scroller.scrollTop + (targetRect.top - scrollerRect.top) + effectiveOffsetPx;
        return {
          pinEl: targetEl,
          matchedBlock: false,
          desiredTop,
          expectedRelTop: -effectiveOffsetPx,
          targetHeight: targetRect.height,
        };
      };

      const applyAlignment = (scroller: HTMLElement, targetEl: HTMLElement) => {
        const info = computeAlignment(scroller, targetEl);
        const maxTop = maxScrollTop(scroller);
        const clampedTop = clamp(info.desiredTop, 0, maxTop);
        if (Math.abs(scroller.scrollTop - clampedTop) > 1.5) {
          setScrollTop(clampedTop, "message-jump");
        } else {
          lastScrollTopRef.current = scroller.scrollTop;
        }
        const wasClamped = info.desiredTop > maxTop + 2;
        const afterRelTop = relativeTop(info.pinEl, scroller);
        const aligned =
          !wasClamped &&
          (Math.abs(afterRelTop - info.expectedRelTop) <= 2.5 ||
            (info.desiredTop <= 0 && clampedTop === 0));
        return { ...info, clampedTop, wasClamped, aligned };
      };

      const startPostRestoreHold = (scroller: HTMLElement) => {
        if (postRestoreHoldMs <= 0) return;
        let holdActive = true;
        let holdTimer: ReturnType<typeof setTimeout> | null = null;

        const cancelHold = () => {
          if (!holdActive) return;
          holdActive = false;
          if (holdTimer !== null) {
            clearTimeout(holdTimer);
            holdTimer = null;
          }
          document.removeEventListener("touchstart", cancelHold, true);
          document.removeEventListener("wheel", cancelHold, true);
          document.removeEventListener("keydown", onHoldKeyDown, true);
          if (postRestoreHoldRef.current?.cancel === cancelHold) {
            postRestoreHoldRef.current = null;
          }
        };

        const onHoldKeyDown = (event: KeyboardEvent) => {
          if (
            event.key === "PageUp" ||
            event.key === "PageDown" ||
            event.key === "Home" ||
            event.key === "End" ||
            event.key === "ArrowUp" ||
            event.key === "ArrowDown" ||
            event.key === " "
          ) {
            cancelHold();
          }
        };

        const realign = () => {
          if (!holdActive) return;
          if (document.visibilityState === "hidden") return;
          const liveScroller = scrollElementRef.current ?? scroller;
          if (!liveScroller || modeRef.current !== "MANUAL_READING") return;
          const targetEl = findTargetMessage(liveScroller);
          if (!targetEl) return;
          const result = applyAlignment(liveScroller, targetEl);
          updateReadingAnchor({
            element: result.pinEl,
            viewportTop: relativeTop(result.pinEl, liveScroller),
            resolve: () => {
              const msg = findTargetMessage(liveScroller);
              if (!msg) return findMessageAnchor(anchorMessageId);
              if (hasSubBlockHint) {
                const blk = resolveMessageBlock(msg, {
                  blockIndex: options?.blockIndex,
                  blockTag: options?.blockTag,
                  blockTextHint: options?.blockTextHint,
                });
                if (blk) return blk;
              }
              return msg;
            },
          });
          lastScrollTopRef.current = liveScroller.scrollTop;
          lastContentHeightRef.current = liveScroller.scrollHeight;
        };

        postRestoreHoldRef.current = { realign, cancel: cancelHold };
        document.addEventListener("touchstart", cancelHold, { capture: true, passive: true });
        document.addEventListener("wheel", cancelHold, { capture: true, passive: true });
        document.addEventListener("keydown", onHoldKeyDown, { capture: true });
        if (typeof document.fonts?.ready?.then === "function") {
          void document.fonts.ready.then(() => {
            if (holdActive) realign();
          });
        }
        holdTimer = setTimeout(cancelHold, postRestoreHoldMs);
      };

      const cleanup = () => {
        if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        document.removeEventListener("touchstart", onUserInput, true);
        document.removeEventListener("wheel", onUserInput, true);
      };

      const cancel = (userTriggered = false) => {
        if (finished) return;
        finished = true;
        cleanup();
        postRestoreHoldRef.current?.cancel();
        postRestoreHoldRef.current = null;
        messageAnchorRestoreActiveRef.current = false;
        if (userTriggered) {
          messageAnchorRestoreGuardUntilRef.current = 0;
        }
        if (activeAnchorRestoreCancelRef.current === cancelRefFn) {
          activeAnchorRestoreCancelRef.current = null;
        }
        if (userTriggered) {
          options?.onCancelled?.();
        }
      };

      const cancelRefFn = () => cancel(false);
      const onUserInput = () => cancel(true);

      const finishRestored = (scroller: HTMLElement, pinEl: HTMLElement) => {
        if (finished) return;
        finished = true;
        cleanup();
        messageAnchorRestoreActiveRef.current = false;
        messageAnchorRestoreGuardUntilRef.current = performance.now() + 600;
        if (activeAnchorRestoreCancelRef.current === cancelRefFn) {
          activeAnchorRestoreCancelRef.current = null;
        }
        updateReadingAnchor({
          element: pinEl,
          viewportTop: relativeTop(pinEl, scroller),
          resolve: () => {
            const msg = findTargetMessage(scroller);
            if (!msg) return findMessageAnchor(anchorMessageId);
            if (hasSubBlockHint) {
              const blk = resolveMessageBlock(msg, {
                blockIndex: options?.blockIndex,
                blockTag: options?.blockTag,
                blockTextHint: options?.blockTextHint,
              });
              if (blk) return blk;
            }
            return msg;
          },
        });
        lastScrollTopRef.current = scroller.scrollTop;
        lastContentHeightRef.current = scroller.scrollHeight;
        refreshAtBottom();
        startPostRestoreHold(scroller);
        options?.onRestored?.();
      };

      const scheduleNext = () => {
        if (finished) return;
        pollTimer = setTimeout(() => {
          pollTimer = null;
          if (finished) return;
          if (typeof window.requestAnimationFrame === "function") {
            rafId = window.requestAnimationFrame(() => {
              rafId = null;
              attempt();
            });
          } else {
            attempt();
          }
        }, 40);
      };

      const attempt = () => {
        if (finished) return;
        const scroller = scrollElementRef.current;
        const elapsed = Date.now() - startedAt;

        if (scroller) {
          const targetEl = findTargetMessage(scroller);
          if (targetEl) {
            const targetRect = targetEl.getBoundingClientRect();
            if (targetRect.height > 0 || elapsed >= maxWaitMs) {
              const result = applyAlignment(scroller, targetEl);
              positionedOnce = true;

              const currentHeight = Math.round(result.targetHeight);
              const currentScrollHeight = Math.round(scroller.scrollHeight);

              // Detect incomplete cold-start placeholder state (e.g. LazyStreamdown /
              // Suspense / KaTeX chunks still expanding from ~60px to 5,000px).
              const stillPlaceholderHeight =
                expectedMessageHeight > 300 &&
                currentHeight < Math.min(expectedMessageHeight * 0.7, expectedMessageHeight - 150);
              const waitingForSubBlock = hasSubBlockHint && !result.matchedBlock;
              const hasSuspensePlaceholder = Boolean(
                targetEl.querySelector(".answer-preview-placeholder"),
              );
              const contentReady =
                !stillPlaceholderHeight &&
                !waitingForSubBlock &&
                !hasSuspensePlaceholder &&
                !result.wasClamped;

              if (
                contentReady &&
                currentHeight === lastTargetHeight &&
                currentScrollHeight === lastScrollHeight
              ) {
                stableCount += 1;
              } else {
                lastTargetHeight = currentHeight;
                lastScrollHeight = currentScrollHeight;
                stableCount = contentReady ? 1 : 0;
              }

              if ((stableCount >= requiredStableChecks && result.aligned) || elapsed >= maxWaitMs) {
                finishRestored(scroller, result.pinEl);
                return;
              }
            }
          }
        }

        if (elapsed >= maxWaitMs) {
          if (positionedOnce && scroller) {
            const targetEl = findTargetMessage(scroller);
            if (targetEl) {
              const finalResult = applyAlignment(scroller, targetEl);
              finishRestored(scroller, finalResult.pinEl);
              return;
            }
          }
          cancel(false);
          return;
        }

        scheduleNext();
      };

      activeAnchorRestoreCancelRef.current = cancelRefFn;
      document.addEventListener("touchstart", onUserInput, { capture: true, passive: true });
      document.addEventListener("wheel", onUserInput, { capture: true, passive: true });

      if (typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          attempt();
        });
      } else {
        attempt();
      }

      return cancelRefFn;
    },
    [refreshAtBottom, setIsAtBottom, setMode, setScrollTop, updateReadingAnchor],
  );

  const returnToLatest = useCallback(() => {
    activeAnchorRestoreCancelRef.current?.();
    activeAnchorRestoreCancelRef.current = null;
    postRestoreHoldRef.current?.cancel();
    postRestoreHoldRef.current = null;
    if (adoptRafRef.current !== null) {
      window.cancelAnimationFrame(adoptRafRef.current);
      adoptRafRef.current = null;
    }
    clearTurnFloor();
    // The learner asked for the true bottom: drop the reserved tail so the last
    // message sits directly above the composer again.
    resetTailSpace();
    updateReadingAnchor(null);
    setMode("FOLLOW_ACTIVITY");
    setHasNewContent(false);
    scrollToBottom("return-latest");
  }, [clearTurnFloor, resetTailSpace, scrollToBottom, setMode, updateReadingAnchor]);

  const scrollMessageIntoView = useCallback(
    (messageId: string, block: "start" | "center" = "center") => {
      activeAnchorRestoreCancelRef.current?.();
      activeAnchorRestoreCancelRef.current = null;
      postRestoreHoldRef.current?.cancel();
      postRestoreHoldRef.current = null;
      const element = findMessageAnchor(messageId);
      const scroller = scrollElementRef.current;
      if (!element || !scroller) return;
      const desired =
        block === "start"
          ? scroller.clientHeight * DESIRED_USER_TOP_RATIO
          : (scroller.clientHeight - element.offsetHeight) / 2;
      positionAnchor(element, desired, "message-jump", () =>
        findMessageAnchor(messageId),
      );
      setMode("MANUAL_READING");
    },
    [positionAnchor, setMode],
  );

  const captureScrollSnapshot = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) return null;
    return {
      scrollHeight: element.scrollHeight,
      scrollTop: element.scrollTop,
    };
  }, []);

  const restoreScrollSnapshot = useCallback(
    (snapshot: ConversationScrollSnapshot | null) => {
      const element = scrollElementRef.current;
      if (!element || !snapshot) return;
      const delta = element.scrollHeight - snapshot.scrollHeight;
      setScrollTop(snapshot.scrollTop + delta, "layout-compensate", {
        preserveManual: true,
      });
    },
    [setScrollTop],
  );

  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    const previous = scrollElementRef.current;
    if (previous) contentObserverRef.current?.unobserve(previous);
    scrollElementRef.current = node;
    if (node) {
      contentObserverRef.current?.observe(node);
      lastScrollTopRef.current = node.scrollTop;
      lastContentHeightRef.current = node.scrollHeight;
    }
  }, []);

  const contentRef = useCallback(
    (node: HTMLDivElement | null) => {
      contentObserverRef.current?.disconnect();
      contentObserverRef.current = null;
      contentElementRef.current = node;
      if (!node || typeof ResizeObserver === "undefined") return;
      contentObserverRef.current = new ResizeObserver(() => {
        scheduleLayoutDecision();
      });
      contentObserverRef.current.observe(node);
      const scroller = scrollElementRef.current;
      if (scroller) contentObserverRef.current.observe(scroller);
      scheduleLayoutDecision();
    },
    [scheduleLayoutDecision],
  );

  useEffect(() => {
    const onConversationJump = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          block?: "start" | "center";
          messageId?: string;
        }>
      ).detail;
      if (!detail?.messageId) return;
      scrollMessageIntoView(detail.messageId, detail.block);
    };
    const onConversationRestoreScroll = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          scrollTop?: number;
          smooth?: boolean;
        }>
      ).detail;
      const top = detail?.scrollTop;
      if (typeof top !== "number" || !Number.isFinite(top) || top < 0) return;
      const element = scrollElementRef.current;
      if (!element) return;
      event.preventDefault();
      // When message-ID anchor restoration owns this session, swallow stale
      // pixel-based restore events so they never overwrite the anchored position.
      if (
        messageAnchorRestoreActiveRef.current ||
        performance.now() < messageAnchorRestoreGuardUntilRef.current
      ) {
        return;
      }
      setMode("MANUAL_READING");
      setHasNewContent(false);
      const next = clamp(top, 0, maxScrollTop(element));
      markProgrammaticScroll(next);
      if (typeof element.scrollTo === "function") {
        try {
          element.scrollTo({ top: next, behavior: "auto" });
        } catch {
          element.scrollTop = next;
        }
      } else {
        element.scrollTop = next;
      }
      if (element.scrollTop !== next) {
        element.scrollTop = next;
      }
      lastScrollTopRef.current = next;
      refreshAtBottom();
      adoptManualAnchor();
    };
    const onConversationScrollBottom = () => {
      if (!scrollElementRef.current) return;
      returnToLatest();
    };
    window.addEventListener("learngraph:conversation-jump", onConversationJump);
    window.addEventListener(
      "learngraph:conversation-restore-scroll",
      onConversationRestoreScroll,
    );
    window.addEventListener(
      "learngraph:conversation-scroll-bottom",
      onConversationScrollBottom,
    );
    return () => {
      window.removeEventListener(
        "learngraph:conversation-jump",
        onConversationJump,
      );
      window.removeEventListener(
        "learngraph:conversation-restore-scroll",
        onConversationRestoreScroll,
      );
      window.removeEventListener(
        "learngraph:conversation-scroll-bottom",
        onConversationScrollBottom,
      );
    };
  }, [
    adoptManualAnchor,
    markProgrammaticScroll,
    refreshAtBottom,
    returnToLatest,
    scrollMessageIntoView,
    setMode,
  ]);

  useEffect(
    () => () => {
      activeAnchorRestoreCancelRef.current?.();
      activeAnchorRestoreCancelRef.current = null;
      postRestoreHoldRef.current?.cancel();
      postRestoreHoldRef.current = null;
      contentObserverRef.current?.disconnect();
      if (layoutFrameRef.current !== null) {
        window.cancelAnimationFrame(layoutFrameRef.current);
      }
      if (adoptRafRef.current !== null) {
        window.cancelAnimationFrame(adoptRafRef.current);
      }
    },
    [],
  );

  return useMemo(
    () => ({
      captureScrollSnapshot,
      contentRef,
      handleKeyDown,
      handlePointerDown,
      handleScroll,
      handleTouchEnd,
      handleTouchStart,
      handleWheel,
      hasCommittedAnswer,
      hasNewContent,
      isAtBottom,
      mode,
      notifyActivityUpdated,
      notifyCommittedAnswerStarted,
      notifyLayoutChanged,
      notifyUserTurnStarted,
      returnToLatest,
      restoreScrollSnapshot,
      restoreToMessageAnchor,
      scrollMessageIntoView,
      scrollRef,
      resetConversation,
      tailSpace,
    }),
    [
      captureScrollSnapshot,
      contentRef,
      handleKeyDown,
      handlePointerDown,
      handleScroll,
      handleTouchEnd,
      handleTouchStart,
      handleWheel,
      hasCommittedAnswer,
      hasNewContent,
      isAtBottom,
      mode,
      notifyActivityUpdated,
      notifyCommittedAnswerStarted,
      notifyLayoutChanged,
      notifyUserTurnStarted,
      returnToLatest,
      restoreScrollSnapshot,
      restoreToMessageAnchor,
      scrollMessageIntoView,
      scrollRef,
      resetConversation,
      tailSpace,
    ],
  );
}
