import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { ListTree } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import { Button } from "@/components/ui/button";
import { useIsPhoneViewport } from "@/lib/mobile-shell";
import { affectsReplyHeadings, jumpToReplyHeading, readReplyOutline, ReplyOutline, sameHeadings } from "./message-reading";

type Headings = ReturnType<typeof readReplyOutline>["headings"];
const switchMargin = 12;
const minReadingOffset = 108;

/** One outline per main chat, anchored to the canvas rather than the message log. */
export function ConversationReplyOutline({ sessionId }: { sessionId: string }) {
  useUiLocale();
  const isPhone = useIsPhoneViewport();
  const layer = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const jumpOffset = useRef(minReadingOffset);
  const [headings, setHeadings] = useState<Headings>([]);
  const [active, setActive] = useState<HTMLElement>();
  const [expanded, setExpanded] = useState(false);
  const [topbarActionsHost, setTopbarActionsHost] = useState<HTMLElement | null>(null);
  const isPhoneRef = useRef(isPhone);
  isPhoneRef.current = isPhone;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const refreshActiveRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const host = layer.current;
    const canvas = host?.parentElement;
    const scroll = canvas?.querySelector<HTMLElement>("[data-conversation-scroll]");
    const content = scroll?.querySelector<HTMLElement>(".chat-messages-content");
    if (!host || !canvas || !scroll || !content) return;
    scroller.current = scroll;
    const toolbar = canvas.closest(".workspace-main")?.querySelector<HTMLElement>(":scope > .workspace-topbar");
    const actionsHost =
      toolbar?.querySelector<HTMLElement>(".workspace-topbar__actions") ?? toolbar ?? null;
    setTopbarActionsHost(actionsHost);
    const dock = canvas.querySelector<HTMLElement>(".chat-composer-dock");
    let frame = 0;
    let currentRow: HTMLElement | undefined;
    let nearEnd = false;
    let found: Headings = [];
    let dirty = true;
    let layoutDirty = true;
    let cachedToolbarBottom = 44;
    let lastToolbarBottom = Number.NaN;
    let lastPanelRoom = Number.NaN;
    let headingCount = 0;
    let rows: HTMLElement[] | undefined;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    const updateHeadings = () => { dirty = true; layoutDirty = true; schedule(); };
    const replyChanges = new MutationObserver(records => {
      if (headingCount === 2 || affectsReplyHeadings(records)) dirty = true;
      schedule(); // Even prose can move an existing heading vertically.
    });
    const rowChanges = new MutationObserver(() => { rows = undefined; schedule(); });
    rowChanges.observe(content, { childList: true });

    const measure = () => {
      const shouldSyncLayoutVars = layoutDirty;
      layoutDirty = false;
      const canvasBox = canvas.getBoundingClientRect();
      const scrollBox = scroll.getBoundingClientRect();
      const top = scrollBox.top + scroll.clientTop;
      const dockTop = dock?.getBoundingClientRect().top;
      const bottom = Math.min(top + scroll.clientHeight, dockTop !== undefined && dockTop > top ? dockTop : Infinity);
      const toolbarBottom = shouldSyncLayoutVars
        ? (toolbar ? Math.max(0, toolbar.getBoundingClientRect().bottom - canvasBox.top) : 44)
        : cachedToolbarBottom;
      if (shouldSyncLayoutVars) {
        cachedToolbarBottom = toolbarBottom;
      }
      // 10px between the global controls and the 32px outline trigger.
      const triggerBottom = canvasBox.top + toolbarBottom + 42;
      const panelRoom = Math.max(0, bottom - triggerBottom - 12);
      const readingLine = Math.min(bottom, Math.max(top + minReadingOffset, triggerBottom + 16));
      // Keep the clicked heading just above the chapter detection line.
      jumpOffset.current = Math.max(0, readingLine - scrollBox.top - 4);

      let nextRow: HTMLElement | undefined;
      let nearest = Infinity;
      const maxScroll = scroll.scrollHeight - scroll.clientHeight;
      // The last short reply may not reach the reading line before the scroll limit.
      nearEnd = maxScroll > 2 && maxScroll - scroll.scrollTop <= (nearEnd ? 18 : 6);
      // Message mounts are direct children in normal, top-to-bottom column
      // flow. Find the viewport's first possible row without measuring old
      // off-screen messages every time a token arrives or the user scrolls.
      rows ??= Array.from(content.children).filter((child): child is HTMLElement =>
        child instanceof HTMLElement && child.hasAttribute("data-message-mount-id"));
      let start = 0;
      let end = rows.length;
      while (start < end) {
        const mid = (start + end) >>> 1;
        if (rows[mid].getBoundingClientRect().bottom <= top) start = mid + 1;
        else end = mid;
      }
      for (let i = start; i < rows.length; i++) {
        const child = rows[i];
        const box = child.getBoundingClientRect();
        if (box.top >= bottom) break;
        if (box.height <= 0) continue;
        if (nearEnd) {
          nextRow = child;
          continue;
        }
        // Give the current row a small advantage around gaps and boundaries.
        const distance = Math.max(box.top - readingLine, readingLine - box.bottom, 0)
          - (child === currentRow ? switchMargin : 0);
        if (distance < nearest) {
          nearest = distance;
          nextRow = child;
        }
      }
      if (nextRow !== currentRow) {
        replyChanges.disconnect();
        currentRow = nextRow;
        if (nextRow) replyChanges.observe(nextRow, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ["hidden", "aria-hidden", "open", "data-outline-heading", "class"],
        });
        dirty = true;
      }
      if (dirty) {
        dirty = false;
        const body = currentRow?.querySelector<HTMLElement>(".message-reading__body");
        const result = body ? readReplyOutline(body) : undefined;
        headingCount = result?.count ?? 0;
        const next = result?.headings ?? [];
        found = next;
        setHeadings(previous => sameHeadings(previous, next) ? previous : next);
        if (next.length === 0) setExpanded(false);
      }
      // On phone (< 768px) while the outline sheet is closed, only the icon's
      // presence (`headings.length > 0`) is visible — skip per-heading
      // getBoundingClientRect() + setActive re-renders on every scroll frame.
      if (!isPhoneRef.current || expandedRef.current) {
        let chapter = found[0]?.target;
        for (const { target } of found) {
          if (target.getBoundingClientRect().top <= readingLine) chapter = target;
        }
        setActive(previous => (previous === chapter ? previous : chapter));
      }

      // Strict read-then-write separation: only touch CSS custom properties on
      // initial mount or resize/ResizeObserver, never during scroll frames, and
      // skip writes when the geometry moved by <= 0.5px.
      if (shouldSyncLayoutVars) {
        if (Number.isNaN(lastToolbarBottom) || Math.abs(toolbarBottom - lastToolbarBottom) > 0.5) {
          lastToolbarBottom = toolbarBottom;
          host.style.setProperty("--outline-toolbar-bottom", `${toolbarBottom}px`);
        }
        if (Number.isNaN(lastPanelRoom) || Math.abs(panelRoom - lastPanelRoom) > 0.5) {
          lastPanelRoom = panelRoom;
          host.style.setProperty("--outline-panel-room", `${panelRoom}px`);
        }
      }
    };

    refreshActiveRef.current = () => {
      if (!found.length) return;
      const scrollBox = scroll.getBoundingClientRect();
      const top = scrollBox.top + scroll.clientTop;
      const readingLine = top + Math.max(minReadingOffset, cachedToolbarBottom + 58);
      let chapter = found[0]?.target;
      for (const { target } of found) {
        if (target.getBoundingClientRect().top <= readingLine) chapter = target;
      }
      setActive(previous => (previous === chapter ? previous : chapter));
    };
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      layoutDirty = true;
      if (headingCount === 2) dirty = true;
      schedule();
    });
    for (const node of [canvas, scroll, content, toolbar, dock]) if (node) resize?.observe(node);
    scroll.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", updateHeadings);
    setExpanded(false);
    measure();
    return () => {
      rowChanges.disconnect();
      replyChanges.disconnect();
      resize?.disconnect();
      scroll.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", updateHeadings);
      cancelAnimationFrame(frame);
      refreshActiveRef.current = null;
      scroller.current = null;
      setTopbarActionsHost(null);
    };
  }, [sessionId]);

  useLayoutEffect(() => {
    if (isPhone && expanded) {
      refreshActiveRef.current?.();
    }
  }, [isPhone, expanded]);

  if (isPhone) {
    const baseLevel = headings.length > 0 ? Math.min(...headings.map(item => item.level)) : 1;
    const outlineButton = headings.length > 0 ? (
      <Button
        aria-expanded={expanded}
        aria-haspopup="dialog"
        aria-label={translateUi("回复目录", "Response outline")}
        className="topbar-outline-trigger shrink-0"
        data-testid="phone-reply-outline-trigger"
        onClick={() => setExpanded(true)}
        size="icon-sm"
        title={translateUi("回复目录", "Response outline")}
        type="button"
        variant="ghost"
      >
        <ListTree aria-hidden="true" className="size-4" />
      </Button>
    ) : null;

    return (
      <>
        <div
          aria-hidden={!outlineButton || Boolean(topbarActionsHost) ? true : undefined}
          className="conversation-reply-outline conversation-reply-outline--phone"
          ref={layer}
        >
          {!topbarActionsHost ? outlineButton : null}
        </div>
        {topbarActionsHost && outlineButton ? createPortal(outlineButton, topbarActionsHost) : null}
        <MobileBottomSheet
          ariaLabel={translateUi("回复目录", "Response outline")}
          onOpenChange={setExpanded}
          open={expanded && headings.length > 0}
          title={translateUi("回复目录", "Response outline")}
        >
          <nav aria-label={translateUi("回复目录", "Response outline")}>
            <ol className="mobile-outline-sheet__list">
              {headings.map(({ target, title, level }, index) => (
                <li key={index} style={{ "--outline-depth": Math.min(level - baseLevel, 3) } as CSSProperties}>
                  <button
                    aria-current={target === (active ?? headings[0]?.target) ? "location" : undefined}
                    className="mobile-outline-sheet__item"
                    onClick={() => {
                      jumpToReplyHeading(target, scroller.current, jumpOffset.current);
                      setExpanded(false);
                    }}
                    type="button"
                  >
                    {title}
                  </button>
                </li>
              ))}
            </ol>
          </nav>
        </MobileBottomSheet>
      </>
    );
  }

  return <div className="conversation-reply-outline" ref={layer}>
    <ReplyOutline headings={headings} active={active} expanded={expanded} onExpandedChange={setExpanded}
      onJump={target => jumpToReplyHeading(target, scroller.current, jumpOffset.current)} outline={outline} button={button} />
  </div>;
}
