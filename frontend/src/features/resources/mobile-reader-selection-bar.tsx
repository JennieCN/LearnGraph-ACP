import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { BookOpenText, FileText, Highlighter, Sparkles, X } from "lucide-react";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import type { FileTextChunk } from "@/types/files";

export const MOBILE_SELECTION_DEBOUNCE_MS = 120;

export interface DetectedMobileSelection {
  text: string;
  locator: Record<string, unknown>;
  knownChunk?: FileTextChunk;
}

function asElement(node: Node | null): Element | null {
  if (!node) return null;
  if (node instanceof Element) return node;
  return node.parentElement;
}

function isNodeInside(container: HTMLElement, node: Node | null): boolean {
  if (!node) return false;
  return container.contains(node);
}

function extractNormalizedBoundingRects(range: Range, pageElement: Element) {
  const pageRect = pageElement.getBoundingClientRect();
  if (pageRect.width <= 0 || pageRect.height <= 0) return [];
  return Array.from(range.getClientRects())
    .filter((rect) => rect.width > 0 && rect.height > 0)
    .slice(0, 200)
    .map((rect) => ({
      x: (rect.left - pageRect.left) / pageRect.width,
      y: (rect.top - pageRect.top) / pageRect.height,
      width: rect.width / pageRect.width,
      height: rect.height / pageRect.height,
    }));
}

export function useMobileReaderSelection({
  enabled,
  containerRef,
  chunks,
  isPdf,
  currentPage,
  currentSelection,
  onSelect,
  onClear,
}: {
  enabled: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  chunks: FileTextChunk[];
  isPdf: boolean;
  currentPage: number;
  currentSelection: DetectedMobileSelection | null;
  onSelect: (selection: DetectedMobileSelection) => void;
  onClear: () => void;
}): void {
  const latestRef = useRef({
    chunks,
    isPdf,
    currentPage,
    currentSelection,
    onSelect,
    onClear,
  });
  useEffect(() => {
    latestRef.current = {
      chunks,
      isPdf,
      currentPage,
      currentSelection,
      onSelect,
      onClear,
    };
  });

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    let timer: number | undefined;

    const evaluate = () => {
      const container = containerRef.current;
      const {
        chunks: currentChunks,
        isPdf: pdfMode,
        currentPage: pageNumber,
        currentSelection: existing,
        onSelect: emitSelect,
        onClear: emitClear,
      } = latestRef.current;

      if (!container) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        emitClear();
        return;
      }

      const range = selection.getRangeAt(0);
      const anchorInside = isNodeInside(container, selection.anchorNode);
      const focusInside = isNodeInside(container, selection.focusNode);
      const commonInside = isNodeInside(container, range.commonAncestorContainer);
      if (!commonInside && !(anchorInside && focusInside)) {
        emitClear();
        return;
      }

      const text = selection.toString().trim();
      if (!text) {
        emitClear();
        return;
      }

      const startElement =
        asElement(range.startContainer) ?? asElement(selection.anchorNode);
      const chunkEl = startElement?.closest("[data-chunk-id]");
      if (chunkEl) {
        const chunkId = chunkEl.getAttribute("data-chunk-id");
        const matchedChunk = currentChunks.find((item) => item.id === chunkId);
        emitSelect({
          text,
          locator: matchedChunk?.locator_json ?? {},
          knownChunk: matchedChunk,
        });
        return;
      }

      // Preserve richer PDF locator (page + normalized bounding_rects) when already resolved.
      if (
        existing &&
        existing.text === text &&
        typeof existing.locator.page === "number" &&
        Array.isArray(existing.locator.bounding_rects) &&
        existing.locator.bounding_rects.length > 0
      ) {
        emitSelect(existing);
        return;
      }

      const pdfPageEl = startElement?.closest(
        ".document-pdf-page, [data-pdf-page], [data-reader-page]",
      );
      if (pdfMode || pdfPageEl) {
        const attrPage = Number(
          pdfPageEl?.getAttribute("data-pdf-page") ??
            pdfPageEl?.getAttribute("data-reader-page") ??
            "",
        );
        const resolvedPage =
          Number.isSafeInteger(attrPage) && attrPage > 0 ? attrPage : pageNumber;
        const boundingRects = pdfPageEl
          ? extractNormalizedBoundingRects(range, pdfPageEl)
          : [];
        emitSelect({
          text,
          locator: {
            page: resolvedPage,
            ...(boundingRects.length > 0
              ? { bounding_rects: boundingRects }
              : {}),
          },
        });
        return;
      }

      emitSelect({
        text,
        locator: existing?.text === text ? existing.locator : {},
        knownChunk: existing?.text === text ? existing.knownChunk : undefined,
      });
    };

    const handleSelectionChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(evaluate, MOBILE_SELECTION_DEBOUNCE_MS);
    };

    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [containerRef, enabled]);
}

export interface MobileReaderSelectionBarProps {
  open: boolean;
  selectedText: string;
  canHighlight: boolean;
  onAskAi: () => void;
  onExplain: () => void;
  onSummarize: () => void;
  onHighlight?: () => void;
  onCancel: () => void;
}

export function MobileReaderSelectionBar({
  open,
  selectedText,
  canHighlight,
  onAskAi,
  onExplain,
  onSummarize,
  onHighlight,
  onCancel,
}: MobileReaderSelectionBarProps) {
  useUiLocale();
  if (!open || !selectedText.trim() || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      aria-label={translateUi("划词操作", "Selected text actions")}
      className="document-mobile-selection-bar"
      data-ios-lock-touch="true"
      data-mobile-selection-bar="true"
      onMouseDown={(event) => event.preventDefault()}
      role="toolbar"
    >
      <div className="document-mobile-selection-bar__preview">
        <span className="truncate">“{selectedText}”</span>
      </div>
      <div className="document-mobile-selection-bar__actions">
        <Button
          className="shrink-0 rounded-full"
          onClick={onAskAi}
          size="sm"
          type="button"
          variant="default"
        >
          <Sparkles className="size-3.5" />
          {translateUi("问 AI", "Ask AI")}
        </Button>
        <Button
          className="shrink-0 rounded-full"
          onClick={onExplain}
          size="sm"
          type="button"
          variant="secondary"
        >
          <BookOpenText className="size-3.5" />
          {translateUi("解释", "Explain")}
        </Button>
        <Button
          className="shrink-0 rounded-full"
          onClick={onSummarize}
          size="sm"
          type="button"
          variant="secondary"
        >
          <FileText className="size-3.5" />
          {translateUi("总结", "Summarize")}
        </Button>
        {canHighlight && onHighlight ? (
          <Button
            className="shrink-0 rounded-full"
            onClick={onHighlight}
            size="sm"
            type="button"
            variant="secondary"
          >
            <Highlighter className="size-3.5" />
            {translateUi("高亮", "Highlight")}
          </Button>
        ) : null}
        <Button
          className="ml-auto shrink-0 rounded-full"
          onClick={onCancel}
          size="sm"
          type="button"
          variant="ghost"
        >
          <X className="size-3.5" />
          {translateUi("取消", "Cancel")}
        </Button>
      </div>
    </div>,
    document.fullscreenElement ?? document.body,
  );
}
