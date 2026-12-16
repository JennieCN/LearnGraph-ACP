import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  memo,
  useEffect,
  useId,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, Maximize2, Minimize2, Minus, Plus, ZoomIn } from "lucide-react";
import { createPortal } from "react-dom";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  TextLayer,
} from "pdfjs-dist";
import type { Cell, Workbook, Worksheet } from "exceljs";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ImageLightbox } from "@/components/chat/image-lightbox";
import { InlineImageViewer } from "@/components/resources/inline-image-viewer";
import { relativeHtmlResources } from "@/lib/sandboxed-html-preview";
import type { HeightMode } from "@/lib/artifact-frame-size";
import { SandboxedHtmlFrame } from "./sandboxed-html-frame";
import { useDocumentText } from "./use-document-text";
import { bindPdfTextDrag } from "./pdf-text-selection";
import { PdfInkLayer } from "./pdf-ink-layer";
import type { PdfInkController } from "./pdf-ink";
import { LazyStreamdown } from "@/components/ai-elements/lazy-streamdown";
import { readDocumentBytes, readDocumentText } from "@/lib/document-text";
import { delimitedTextSeparator } from "@/lib/file-preview";
import { isPhoneViewport, useIsPhoneViewport } from "@/lib/mobile-shell";
import { PREVIEW_RANGE_BYTES, type SeekableFile } from "@/lib/seekable-file";

type PdfJsModule = typeof import("pdfjs-dist");
type PdfTextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;

// F1-2: pdfjs-dist + its worker are heavy; load them only when a PDF viewer
// actually renders. The worker URL is a separate ?url import resolved by Vite.
let pdfjsPromise: Promise<PdfJsModule> | undefined;

/**
 * Vite's `?url` module carries the asset URL as its default export, while a
 * dynamic `import()` always yields that module's namespace object — never a
 * bare string. A namespace object has a null prototype, so `String(namespace)`
 * throws `TypeError: Cannot convert object to primitive value`; the default
 * export is the only valid source of the URL.
 */
function assetUrl(module: string | { default: string }) {
  return typeof module === "string" ? module : module.default;
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ])
      .then(([pdfjs, workerModule]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = assetUrl(workerModule);
        return pdfjs;
      })
      .catch((reason: unknown) => {
        // Never cache a rejected load: a transient failure would otherwise
        // keep every later PDF preview broken until a full page reload.
        pdfjsPromise = undefined;
        throw reason;
      });
  }
  return pdfjsPromise;
}


export type DocumentLocatorHint = Record<string, unknown>;

export type TextSelectionHandler = (
  text: string,
  locatorHint?: DocumentLocatorHint,
  firstLineRect?: DOMRect,
) => void;

export type EmbeddedImageHandler = (image: { blob: Blob; filename: string; locator: DocumentLocatorHint }) => void;

export type PdfBackgroundTheme = "paper" | "warm" | "night";

export interface PdfPageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfOutlineEntry {
  title: string;
  depth: number;
  page: number;
  rect?: PdfPageRect;
}

type PdfDestination = string | unknown[];

async function resolvePdfPage(pdf: PDFDocumentProxy, destination: PdfDestination) {
  const target = (typeof destination === "string" ? await pdf.getDestination(destination) : destination)?.[0];
  const index = typeof target === "number" ? target :
    target && typeof target === "object" && "num" in target && "gen" in target &&
    typeof target.num === "number" && typeof target.gen === "number"
      ? await pdf.getPageIndex({ num: target.num, gen: target.gen }) : -1;
  return Number.isInteger(index) && index >= 0 && index < pdf.numPages ? index + 1 : undefined;
}

async function readPdfOutline(pdf: PDFDocumentProxy, signal: AbortSignal) {
  const result: PdfOutlineEntry[] = [];
  const pendingCoords: Array<{ entry: PdfOutlineEntry; index: number; mode: string; x: unknown; top: number }> = [];
  type OutlineItem = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];
  async function visit(items: OutlineItem[], depth: number): Promise<void> {
    for (const item of items) {
      if (signal.aborted) return;
      try {
        const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
        const target = dest?.[0];
        const index = typeof target === "number" ? target : target ? await pdf.getPageIndex(target) : -1;
        if (index >= 0 && index < pdf.numPages) {
          const entry: PdfOutlineEntry = { title: item.title, depth, page: index + 1 };
          const mode = dest?.[1]?.name;
          const top = mode === "XYZ" ? dest?.[3] : mode === "FitH" || mode === "FitBH" ? dest?.[2] : null;
          if (typeof top === "number" && Number.isFinite(top) && typeof mode === "string") {
            pendingCoords.push({ entry, index, mode, x: dest?.[2], top });
          }
          result.push(entry);
        }
      } catch {
        // A malformed destination must not hide the rest of the outline.
      }
      await visit(item.items ?? [], depth + 1);
    }
  }
  await visit(await pdf.getOutline() ?? [], 0);
  if (pendingCoords.length > 0 && !signal.aborted) {
    const pageCache = new Map<number, PDFPageProxy>();
    const uniquePages = Array.from(new Set(pendingCoords.map((item) => item.index + 1)));
    const BATCH = 8;
    for (let i = 0; i < uniquePages.length; i += BATCH) {
      if (signal.aborted) break;
      await Promise.all(
        uniquePages.slice(i, i + BATCH).map(async (pageNum) => {
          try {
            pageCache.set(pageNum, await pdf.getPage(pageNum));
          } catch {
            // Ignore unreachable page metadata.
          }
        }),
      );
    }
    for (const item of pendingCoords) {
      const page = pageCache.get(item.index + 1);
      if (!page) continue;
      const viewport = page.getViewport({ scale: 1 });
      const [left, vertical] = viewport.convertToViewportPoint(
        item.mode === "XYZ" && typeof item.x === "number" ? item.x : page.view[0],
        item.top,
      );
      item.entry.rect = {
        x: Math.max(0, Math.min(1, left / viewport.width)),
        y: Math.max(0, Math.min(1, vertical / viewport.height)),
        width: 0,
        height: 0,
      };
    }
  }
  return result;
}


export const PDF_POSITION_CHANGE_EVENT = "learngraph:pdf-position-change";

function clampPdfPageFraction(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(0.9999, value));
}

export interface PdfDocumentViewerProps {
  blob?: Blob;
  source?: SeekableFile;
  pageNumber: number;
  initialPageFraction?: number;
  scale: number;
  fitToWidth?: boolean;
  onEffectiveScaleChange?: (effectiveScale: number) => void;
  theme: PdfBackgroundTheme;
  highlights?: readonly PdfPageRect[];
  continuous?: boolean;
  highlightsByPage?: Readonly<Record<number, readonly PdfPageRect[]>>;
  onVisiblePageChange?: (page: number, pageFraction?: number) => void;
  jumpTo?: { rect?: PdfPageRect; fraction?: number };
  onDocument?: (pages: number) => void;
  onOutline?: (entries: PdfOutlineEntry[]) => void;
  thumbnailHost?: HTMLElement | null;
  onThumbnailSelect?: (page: number) => void;
  onTextSelection?: TextSelectionHandler;
  disableInternalSelectionChange?: boolean;
  ink?: PdfInkController;
}


export interface WordDocumentViewerProps {
  blob: Blob;
  onEmbeddedImage?: EmbeddedImageHandler;
  onTextSelection?: TextSelectionHandler;
}

export interface PowerPointViewerProps {
  blob: Blob;
  onEmbeddedImage?: EmbeddedImageHandler;
  onTextSelection?: TextSelectionHandler;
}


export interface ExcelWorkbookViewerProps {
  blob: Blob;
  filename?: string;
  mimeType?: string;
  onTextSelection?: TextSelectionHandler;
  rowsPerPage?: number;
  columnsPerPage?: number;
}


function selectionWithin(container: HTMLElement) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return "";
  return selection.toString().trim();
}


function reportSelection(
  container: HTMLElement,
  onTextSelection?: TextSelectionHandler,
  locatorHint?: DocumentLocatorHint,
) {
  const text = selectionWithin(container);
  if (!text) return;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
  const rects = range?.getClientRects
    ? Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
    : [];
  const firstLineRect = rects[0];
  if (typeof locatorHint?.page === "number" && firstLineRect) {
    const page = container.getBoundingClientRect();
    if (page.width > 0 && page.height > 0) {
      locatorHint = {
        ...locatorHint,
        bounding_rects: rects.slice(0, 200).map((rect) => ({
          x: (rect.left - page.left) / page.width,
          y: (rect.top - page.top) / page.height,
          width: rect.width / page.width,
          height: rect.height / page.height,
        })),
      };
    }
  }
  onTextSelection?.(text, locatorHint, firstLineRect);
}


function ViewerState({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return (
    <div
      className={
        error
          ? "grid min-h-[32rem] place-items-center p-8 text-center text-sm text-destructive"
          : "grid min-h-[32rem] place-items-center p-8 text-sm text-muted-foreground"
      }
      role={error ? "alert" : "status"}
    >
      <div className="flex max-w-md items-center gap-2">
        {!error ? <LoaderCircle className="size-4 animate-spin" /> : null}
        <span>{children}</span>
      </div>
    </div>
  );
}


export const PdfDocumentViewer = memo(function PdfDocumentViewer({
  blob,
  source,
  pageNumber,
  initialPageFraction,
  scale,
  fitToWidth = false,
  onEffectiveScaleChange,
  theme,
  highlights,
  continuous,
  highlightsByPage,
  onVisiblePageChange,
  jumpTo,
  onDocument,
  onOutline,
  thumbnailHost,
  onThumbnailSelect,
  onTextSelection,
  disableInternalSelectionChange,
  ink,
}: PdfDocumentViewerProps) {
  useUiLocale();
  const onDocumentRef = useRef(onDocument);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [loadError, setLoadError] = useState("");
  const [passwordRequest, setPasswordRequest] = useState<{ submit: (password: string) => void; incorrect: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const passwordInputId = useId();

  useEffect(() => {
    onDocumentRef.current = onDocument;
  }, [onDocument]);

  useEffect(() => {
    let cancelled = false;
    let loadedDocument: PDFDocumentProxy | null = null;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    setPdf(null);
    setLoadError("");
    setPasswordRequest(null);
    setPassword("");

    const rangeController = new AbortController();
    void Promise.all([loadPdfjs(), source ? Promise.resolve(null) : readDocumentBytes(blob!)])
      .then(([pdfjs, data]) => {
        if (cancelled) return null;
        if (source) {
          const file = source;
          class RangeTransport extends pdfjs.PDFDataRangeTransport {
            constructor() { super(file.size, null, true); }
            requestDataRange(begin: number, end: number) {
              const clampedEnd = Math.min(end, file.size);
              if (begin >= clampedEnd) {
                if (!rangeController.signal.aborted) this.onDataRange(begin, new Uint8Array(0));
                return;
              }
              void file.read(begin, clampedEnd, rangeController.signal).then(
                (bytes) => { if (!rangeController.signal.aborted) this.onDataRange(begin, bytes); },
                (reason: unknown) => {
                  if (!cancelled && !rangeController.signal.aborted) {
                    setLoadError(reason instanceof Error ? reason.message : "PDF 分段读取失败");
                    void loadingTask?.destroy();
                  }
                },
              );
            }
            abort() { rangeController.abort(); }
          }
          loadingTask = pdfjs.getDocument({ range: new RangeTransport(), rangeChunkSize: PREVIEW_RANGE_BYTES, disableStream: true, disableAutoFetch: true });
        } else {
          loadingTask = pdfjs.getDocument({ data: new Uint8Array(data!) });
        }
        loadingTask.onPassword = (submit: (password: string) => void, reason: number) => {
          if (!cancelled) {
            setPassword("");
            setPasswordRequest({ submit, incorrect: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD });
          }
        };
        return loadingTask.promise;
      })
      .then((document) => {
        if (!document) return;
        if (cancelled) {
          void document.destroy();
          return;
        }
        loadedDocument = document;
        setPdf(document);
        onDocumentRef.current?.(document.numPages);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLoadError((previous) => previous || (reason instanceof Error ? reason.message : "PDF 加载失败"));
        }
      });

    return () => {
      cancelled = true;
      rangeController.abort();
      if (loadedDocument) {
        void loadedDocument.destroy();
      } else {
        void loadingTask?.destroy();
      }
    };
  }, [blob, source]);

  useEffect(() => {
    if (!pdf || !onOutline) return;
    const controller = new AbortController();
    void readPdfOutline(pdf, controller.signal).then((entries) => {
      if (!controller.signal.aborted) onOutline(entries);
    }).catch(() => {
      if (!controller.signal.aborted) onOutline([]);
    });
    return () => controller.abort();
  }, [onOutline, pdf]);

  if (passwordRequest) return (
    <form className="mx-auto flex min-h-[24rem] max-w-sm flex-col justify-center gap-3 p-6" onSubmit={(event) => {
      event.preventDefault();
      const request = passwordRequest;
      setPasswordRequest(null);
      setPassword("");
      request.submit(password);
    }}>
      <label htmlFor={passwordInputId} className="text-sm font-medium">{translateUi("此 PDF 需要打开密码", "This PDF requires a password")}</label>
      <Input id={passwordInputId} aria-label={translateUi("PDF 打开密码", "PDF password")} autoComplete="off" autoFocus className="h-9" onChange={(event) => setPassword(event.target.value)} type="password" value={password} />
      {passwordRequest.incorrect ? <p className="text-sm text-destructive" role="alert">{translateUi("密码不正确，请重试。", "Incorrect password. Please retry.")}</p> : null}
      <Button disabled={!password} type="submit">{translateUi("打开 PDF", "Open PDF")}</Button>
    </form>
  );
  if (loadError) return <ViewerState error>{loadError}</ViewerState>;
  if (!pdf) return <ViewerState>{translateUi("正在读取 PDF 原始文件...", "Loading original PDF…")}</ViewerState>;

  const page = Math.min(pdf.numPages, Math.max(1, pageNumber));
  if (continuous) {
    return <>
      <ContinuousPdfPages pdf={pdf} pageNumber={page} initialPageFraction={initialPageFraction} scale={scale} fitToWidth={fitToWidth}
        onEffectiveScaleChange={onEffectiveScaleChange} theme={theme} highlightsByPage={highlightsByPage}
        jumpTo={jumpTo} onVisiblePageChange={onVisiblePageChange} onTextSelection={onTextSelection}
        disableInternalSelectionChange={disableInternalSelectionChange} ink={ink} />
      {thumbnailHost && onThumbnailSelect ? createPortal(
        <nav aria-label={translateUi("PDF 页面缩略图", "PDF page thumbnails")} className="grid grid-cols-2 gap-2 py-2">
          {Array.from({ length: pdf.numPages }, (_, index) => (
            <PdfThumbnail key={index} pdf={pdf} page={index + 1} current={index + 1 === page} onSelect={onThumbnailSelect} />
          ))}
        </nav>, thumbnailHost,
      ) : null}
    </>;
  }
  return (
    <div className="document-pdf-surface" data-theme={theme}>
      <PdfPage pdf={pdf} pageNumber={page} scale={scale} highlights={highlightsByPage?.[page] ?? highlights} jumpTo={jumpTo} onTextSelection={onTextSelection} disableInternalSelectionChange={disableInternalSelectionChange} ink={ink} />
    </div>
  );
});

const PdfThumbnail = memo(function PdfThumbnail({ pdf, page, current, onSelect }: {
  pdf: PDFDocumentProxy;
  page: number;
  current: boolean;
  onSelect: (page: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof IntersectionObserver === "undefined") return;
    let active = true;
    let task: ReturnType<PDFPageProxy["render"]> | undefined;
    let hasPixels = false;
    let inView = false;
    const clearPixels = () => {
      task?.cancel();
      task = undefined;
      hasPixels = false;
      canvas.width = 0;
      canvas.height = 0;
    };
    const renderThumbnail = () => {
      if (!active || hasPixels || document.hidden || document.visibilityState === "hidden") return;
      void pdf.getPage(page).then(async (sourcePage) => {
        if (!active || document.hidden || document.visibilityState === "hidden") return;
        const base = sourcePage.getViewport({ scale: 1 });
        const viewport = sourcePage.getViewport({ scale: Math.min(128 / base.width, 180 / base.height) });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        task = sourcePage.render({ canvas, viewport });
        await task.promise;
        if (active) hasPixels = true;
      }).catch(() => undefined);
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry) return;
      inView = entry.isIntersecting;
      if (inView) {
        renderThumbnail();
      } else if (hasPixels) {
        clearPixels();
      }
    }, { rootMargin: "200px 0px" });
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") {
        clearPixels();
      } else if (inView) {
        renderThumbnail();
      }
    };
    const onPageHide = () => {
      clearPixels();
    };
    const onPageShow = () => {
      if (!document.hidden && document.visibilityState !== "hidden" && inView) {
        renderThumbnail();
      }
    };
    observer.observe(canvas);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      active = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      clearPixels();
    };
  }, [pdf, page]);
  return <button type="button" aria-label={"转到第 " + page + " 页"} aria-current={current ? "page" : undefined}
    className="grid min-w-0 justify-items-center gap-1 rounded border p-1 text-xs hover:bg-muted aria-[current=page]:border-primary" onClick={() => onSelect(page)}>
    <canvas ref={canvasRef} aria-hidden="true" className="h-24 w-full bg-white object-contain" />
    <span>{page}</span>
  </button>;
});

function ContinuousPdfPages({
  pdf,
  pageNumber,
  initialPageFraction,
  scale,
  fitToWidth,
  onEffectiveScaleChange,
  theme,
  highlightsByPage,
  jumpTo,
  onVisiblePageChange,
  onTextSelection,
  disableInternalSelectionChange,
  ink,
}: Pick<
  PdfDocumentViewerProps,
  | "pageNumber"
  | "initialPageFraction"
  | "scale"
  | "fitToWidth"
  | "onEffectiveScaleChange"
  | "theme"
  | "highlightsByPage"
  | "jumpTo"
  | "onVisiblePageChange"
  | "onTextSelection"
  | "disableInternalSelectionChange"
  | "ink"
> & { pdf: PDFDocumentProxy }) {
  useUiLocale();
  const isPhone = useIsPhoneViewport();
  const surface = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<Record<number, number>>({});
  const [naturalWidth, setNaturalWidth] = useState<number>(0);
  const [surfaceWidth, setSurfaceWidth] = useState<number>(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(720);
  const pan = useRef<{ pointer: number; x: number; y: number; left: number; top: number } | undefined>(undefined);
  const [internalJump, setInternalJump] = useState<{ page: number }>();
  const lastInternalJump = useRef<typeof internalJump>(undefined);
  const initialFraction = clampPdfPageFraction(initialPageFraction ?? (jumpTo?.rect ? undefined : jumpTo?.fraction));
  const visiblePage = useRef(pageNumber);
  const visibleFractionRef = useRef(initialFraction);
  const scrollTopRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const scrollDirectionRef = useRef<1 | -1>(1);
  const hasUserScrolledRef = useRef(false);
  const pendingRestoreRef = useRef<{ page: number; fraction: number } | null>({
    page: pageNumber,
    fraction: initialFraction,
  });
  const programmaticTargetTopRef = useRef<number | null>(null);
  const isHiddenRef = useRef(
    typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden"),
  );
  const backgroundAnchorRef = useRef<{ page: number; fraction: number } | null>(null);
  const foregroundSuppressUntilRef = useRef(0);
  const userInteractedSinceForegroundRef = useRef(true);
  const previous = useRef<{ offsets: number[]; page: number; jump: typeof jumpTo }>(undefined);
  useEffect(() => {
    if (!fitToWidth) {
      setNaturalWidth(0);
      return;
    }
    let cancelled = false;
    void pdf.getPage(Math.min(pdf.numPages, Math.max(1, pageNumber))).then((loaded) => {
      if (cancelled) return;
      const viewport = loaded.getViewport({ scale: 1 });
      if (viewport.width > 0) setNaturalWidth(viewport.width);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [fitToWidth, pageNumber, pdf]);
  const effectiveScale = useMemo(() => {
    if (!fitToWidth || surfaceWidth <= 0 || naturalWidth <= 0) return scale;
    const horizontalPadding = surfaceWidth < 640 ? 28 : 56;
    const available = Math.max(200, surfaceWidth - horizontalPadding);
    return Math.min(scale, Math.max(0.35, available / naturalWidth));
  }, [fitToWidth, naturalWidth, scale, surfaceWidth]);
  useEffect(() => {
    onEffectiveScaleChange?.(effectiveScale);
  }, [effectiveScale, onEffectiveScaleChange]);
  const offsets = useMemo(() => {
    const positions = [0];
    for (let page = 1; page <= pdf.numPages; page++) {
      positions.push(positions[page - 1] + (heights[page] ?? heights[1] ?? 820) * effectiveScale + 20);
    }
    return positions;
  }, [pdf, heights, effectiveScale]);
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const pageAt = (position: number, positions = offsets) => {
    let left = 0;
    let right = positions.length - 1;
    while (right - left > 1) {
      const middle = (left + right) >> 1;
      if (positions[middle] <= position) left = middle;
      else right = middle;
    }
    return left + 1;
  };
  const pageSpanAt = (positions: number[], page: number) => {
    const clampedPage = Math.min(positions.length - 1, Math.max(1, page));
    return Math.max(1, (positions[clampedPage] ?? 0) - (positions[clampedPage - 1] ?? 0) - 20);
  };
  const scrollTopFor = (positions: number[], page: number, fraction: number) => {
    const clampedPage = Math.min(positions.length - 1, Math.max(1, page));
    return (positions[clampedPage - 1] ?? 0) + clampPdfPageFraction(fraction) * pageSpanAt(positions, clampedPage);
  };
  const positionFromTop = (top: number, positions: number[]) => {
    const safeTop = Math.max(0, top);
    const page = pageAt(safeTop, positions);
    const span = pageSpanAt(positions, page);
    const fraction = clampPdfPageFraction((safeTop - (positions[page - 1] ?? 0)) / span);
    return { page, fraction };
  };
  const syncDomPosition = useCallback(
    (element: HTMLDivElement, page: number, fraction: number, emitEvent = false, flush = false) => {
      const normalized = clampPdfPageFraction(fraction);
      element.dataset.pdfPage = String(page);
      element.dataset.pdfPageFraction = String(normalized);
      if (emitEvent) {
        element.dispatchEvent(
          new CustomEvent(PDF_POSITION_CHANGE_EVENT, {
            bubbles: true,
            detail: { page, fraction: normalized, flush },
          }),
        );
      }
    },
    [],
  );
  useEffect(() => {
    let restoreFrame = 0;
    let restoreFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
    const captureBackgroundAnchor = () => {
      const element = surface.current;
      // If we already captured a clean anchor during this hidden cycle (e.g.
      // visibilitychange:hidden followed by pagehide), re-flush it without
      // re-sampling a potentially zeroed/shifted scrollTop.
      if (isHiddenRef.current && backgroundAnchorRef.current) {
        if (element) {
          syncDomPosition(
            element,
            backgroundAnchorRef.current.page,
            backgroundAnchorRef.current.fraction,
            true,
            true,
          );
        }
        return;
      }
      isHiddenRef.current = true;
      let anchor = {
        page: visiblePage.current,
        fraction: visibleFractionRef.current,
      };
      if (element) {
        if (!hasUserScrolledRef.current && pendingRestoreRef.current) {
          anchor = pendingRestoreRef.current;
        } else if (
          element.scrollTop > 0 ||
          (visiblePage.current === 1 && visibleFractionRef.current <= 0.02)
        ) {
          anchor = positionFromTop(element.scrollTop, offsetsRef.current);
        }
        visiblePage.current = anchor.page;
        visibleFractionRef.current = anchor.fraction;
        syncDomPosition(element, anchor.page, anchor.fraction, true, true);
      }
      backgroundAnchorRef.current = anchor;
    };
    const restoreForegroundAnchor = () => {
      isHiddenRef.current = false;
      userInteractedSinceForegroundRef.current = false;
      foregroundSuppressUntilRef.current = Date.now() + 600;
      const anchor = backgroundAnchorRef.current;
      const element = surface.current;
      if (!anchor || !element) return;
      const applyAnchor = () => {
        const currentElement = surface.current;
        const currentAnchor = backgroundAnchorRef.current;
        if (
          !currentElement ||
          !currentAnchor ||
          isHiddenRef.current ||
          userInteractedSinceForegroundRef.current
        ) {
          return;
        }
        const expectedTop = scrollTopFor(offsetsRef.current, currentAnchor.page, currentAnchor.fraction);
        if (Math.abs(currentElement.scrollTop - expectedTop) > 2) {
          programmaticTargetTopRef.current = expectedTop;
          currentElement.scrollTop = expectedTop;
          scrollTopRef.current = expectedTop;
          setScrollTop(expectedTop);
        }
        syncDomPosition(currentElement, currentAnchor.page, currentAnchor.fraction, false);
      };
      applyAnchor();
      cancelAnimationFrame(restoreFrame);
      restoreFrame = requestAnimationFrame(applyAnchor);
      if (restoreFollowUpTimer !== null) {
        clearTimeout(restoreFollowUpTimer);
      }
      restoreFollowUpTimer = setTimeout(() => {
        restoreFollowUpTimer = null;
        applyAnchor();
      }, 150);
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") {
        captureBackgroundAnchor();
      } else {
        restoreForegroundAnchor();
      }
    };
    const onPageHide = () => {
      captureBackgroundAnchor();
    };
    const onPageShow = () => {
      if (!document.hidden && document.visibilityState !== "hidden") {
        restoreForegroundAnchor();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      cancelAnimationFrame(restoreFrame);
      if (restoreFollowUpTimer !== null) {
        clearTimeout(restoreFollowUpTimer);
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [syncDomPosition]);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const measure = () => {
      if (element.clientHeight > 0) setHeight(element.clientHeight);
      if (element.clientWidth > 0) setSurfaceWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    const last = previous.current;
    previous.current = { offsets, page: pageNumber, jump: jumpTo };
    const hasNewJump = Boolean(jumpTo && jumpTo !== last?.jump);
    const explicitJump =
      hasNewJump &&
      (jumpTo?.rect !== undefined ||
        (jumpTo?.fraction !== undefined && !hasUserScrolledRef.current));
    const linkedPage = internalJump !== lastInternalJump.current ? internalJump?.page : undefined;
    lastInternalJump.current = internalJump;
    const pageChangedExternally = Boolean(
      last && pageNumber !== last.page && pageNumber !== visiblePage.current,
    );
    const requested = !last || pageChangedExternally || explicitJump || Boolean(linkedPage);
    if (requested) {
      const target = linkedPage ?? pageNumber;
      const targetFraction = linkedPage
        ? 0
        : explicitJump && jumpTo?.rect !== undefined
          ? clampPdfPageFraction(jumpTo.rect.y)
          : !last || (hasNewJump && jumpTo?.fraction !== undefined)
            ? clampPdfPageFraction(jumpTo?.fraction ?? initialPageFraction ?? 0)
            : 0;
      const nextTop = scrollTopFor(offsets, target, targetFraction);
      programmaticTargetTopRef.current = nextTop;
      element.scrollTop = nextTop;
      scrollTopRef.current = nextTop;
      lastScrollTopRef.current = nextTop;
      visiblePage.current = target;
      visibleFractionRef.current = targetFraction;
      if (!last || (!hasUserScrolledRef.current && (pageChangedExternally || explicitJump))) {
        pendingRestoreRef.current = { page: target, fraction: targetFraction };
      } else {
        pendingRestoreRef.current = null;
      }
      backgroundAnchorRef.current = null;
      syncDomPosition(element, target, targetFraction, false);
      if (linkedPage) onVisiblePageChange?.(target, 0);
      setScrollTop(nextTop);
    } else if (offsets !== last.offsets) {
      let anchor: { page: number; fraction: number };
      if (!hasUserScrolledRef.current && pendingRestoreRef.current) {
        anchor = pendingRestoreRef.current;
      } else if (
        backgroundAnchorRef.current &&
        (isHiddenRef.current ||
          !userInteractedSinceForegroundRef.current ||
          (element.scrollTop === 0 &&
            (backgroundAnchorRef.current.page > 1 || backgroundAnchorRef.current.fraction > 0.02)))
      ) {
        anchor = backgroundAnchorRef.current;
      } else {
        const liveTop = element.scrollTop;
        if (
          liveTop === 0 &&
          scrollTopRef.current > 0 &&
          (visiblePage.current > 1 || visibleFractionRef.current > 0.02) &&
          (isHiddenRef.current || Date.now() < foregroundSuppressUntilRef.current)
        ) {
          anchor = {
            page: visiblePage.current,
            fraction: visibleFractionRef.current,
          };
        } else {
          anchor = positionFromTop(liveTop, last.offsets);
        }
      }
      const nextTop = scrollTopFor(offsets, anchor.page, anchor.fraction);
      programmaticTargetTopRef.current = nextTop;
      element.scrollTop = nextTop;
      scrollTopRef.current = nextTop;
      lastScrollTopRef.current = nextTop;
      visiblePage.current = anchor.page;
      visibleFractionRef.current = anchor.fraction;
      syncDomPosition(element, anchor.page, anchor.fraction, false);
      setScrollTop(nextTop);
    }
  }, [offsets, pageNumber, initialPageFraction, jumpTo, internalJump, onVisiblePageChange, syncDomPosition]);
  const followLink = useCallback((page: number) => setInternalJump({ page }), []);
  const onPageSize = useCallback((page: number, naturalHeight: number) => {
    setHeights((current) => current[page] === naturalHeight ? current : { ...current, [page]: naturalHeight });
  }, []);
  const scrollFrameRef = useRef<number>(0);
  useEffect(() => () => cancelAnimationFrame(scrollFrameRef.current), []);
  const visibleFirst = pageAt(scrollTop);
  const visibleLast = pageAt(scrollTop + height);
  // Phone viewports tighten continuous pre-rendering to visible pages + at most
  // 1 adjacent page in the scroll direction to keep active GPU memory within 15–30 MB.
  const first = isPhone
    ? (scrollDirectionRef.current < 0 ? Math.max(1, visibleFirst - 1) : visibleFirst)
    : Math.max(1, visibleFirst - 1);
  const last = isPhone
    ? (scrollDirectionRef.current >= 0 ? Math.min(pdf.numPages, visibleLast + 1) : visibleLast)
    : Math.min(pdf.numPages, visibleLast + 1);
  return (
    <div ref={surface} className="document-pdf-surface document-pdf-surface--continuous" data-theme={theme} data-tool={ink?.tool}
      onTouchStart={() => {
        userInteractedSinceForegroundRef.current = true;
        foregroundSuppressUntilRef.current = 0;
      }}
      onWheel={() => {
        userInteractedSinceForegroundRef.current = true;
        foregroundSuppressUntilRef.current = 0;
      }}
      onPointerDownCapture={event => {
        userInteractedSinceForegroundRef.current = true;
        foregroundSuppressUntilRef.current = 0;
        if (ink?.tool !== "hand" || event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.stopPropagation();
        const element = event.currentTarget;
        element.focus({ preventScroll: true });
        element.setPointerCapture(event.pointerId);
        pan.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
        element.dataset.panning = "true";
      }}
      onPointerMove={event => {
        const current = pan.current;
        if (!current || current.pointer !== event.pointerId) return;
        event.preventDefault();
        event.currentTarget.scrollLeft = current.left + current.x - event.clientX;
        event.currentTarget.scrollTop = current.top + current.y - event.clientY;
      }}
      onPointerUp={event => {
        if (pan.current?.pointer !== event.pointerId) return;
        pan.current = undefined;
        delete event.currentTarget.dataset.panning;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onLostPointerCapture={event => { pan.current = undefined; delete event.currentTarget.dataset.panning; }}
      onPointerCancel={event => { pan.current = undefined; delete event.currentTarget.dataset.panning; }}
      tabIndex={0} aria-label={translateUi("PDF 阅读区", "PDF reader")} onScroll={(event) => {
        const element = event.currentTarget;
        const top = element.scrollTop;
        const hiddenNow =
          isHiddenRef.current ||
          (typeof document !== "undefined" &&
            (document.hidden || document.visibilityState === "hidden"));
        if (hiddenNow) return;
        if (programmaticTargetTopRef.current !== null) {
          if (Math.abs(top - programmaticTargetTopRef.current) <= 2) {
            programmaticTargetTopRef.current = null;
            return;
          }
          programmaticTargetTopRef.current = null;
        }
        if (
          Date.now() < foregroundSuppressUntilRef.current &&
          !userInteractedSinceForegroundRef.current &&
          (backgroundAnchorRef.current || visiblePage.current > 1 || visibleFractionRef.current > 0.02)
        ) {
          const anchor = backgroundAnchorRef.current ?? {
            page: visiblePage.current,
            fraction: visibleFractionRef.current,
          };
          const restoredTop = scrollTopFor(offsets, anchor.page, anchor.fraction);
          if (Math.abs(top - restoredTop) > 2) {
            programmaticTargetTopRef.current = restoredTop;
            element.scrollTop = restoredTop;
            scrollTopRef.current = restoredTop;
            return;
          }
        }
        if (
          !hasUserScrolledRef.current &&
          pendingRestoreRef.current &&
          (pendingRestoreRef.current.page > 1 || pendingRestoreRef.current.fraction > 0.02) &&
          top === 0
        ) {
          const restoredTop = scrollTopFor(
            offsets,
            pendingRestoreRef.current.page,
            pendingRestoreRef.current.fraction,
          );
          programmaticTargetTopRef.current = restoredTop;
          element.scrollTop = restoredTop;
          scrollTopRef.current = restoredTop;
          return;
        }
        hasUserScrolledRef.current = true;
        pendingRestoreRef.current = null;
        backgroundAnchorRef.current = null;
        if (top !== lastScrollTopRef.current) {
          scrollDirectionRef.current = top >= lastScrollTopRef.current ? 1 : -1;
          lastScrollTopRef.current = top;
        }
        scrollTopRef.current = top;
        const raw = positionFromTop(top, offsets);
        const displayPage = pageAt(top + Math.min(48, height / 4));
        const displayFraction = displayPage === raw.page ? raw.fraction : 0;
        visibleFractionRef.current = displayFraction;
        const pageChanged = displayPage !== visiblePage.current;
        if (pageChanged) {
          visiblePage.current = displayPage;
        }
        syncDomPosition(element, displayPage, displayFraction, pageChanged);
        if (pageChanged) {
          onVisiblePageChange?.(displayPage, displayFraction);
        }
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = requestAnimationFrame(() => {
          setScrollTop(top);
          if (surface.current) {
            syncDomPosition(surface.current, visiblePage.current, visibleFractionRef.current, true);
          }
        });
      }}>
      <div className="relative min-w-full" style={{ height: offsets[pdf.numPages] + Math.max(0, height - 48) }}>
        {Array.from({ length: last - first + 1 }, (_, index) => {
          const page = first + index;
          return (
            <div key={page} className="absolute inset-x-0" style={{ top: offsets[page - 1] }}>
              <PdfPage pdf={pdf} pageNumber={page} scale={effectiveScale} highlights={highlightsByPage?.[page]} onPageSize={onPageSize} onTextSelection={onTextSelection} disableInternalSelectionChange={disableInternalSelectionChange} onFollowLink={followLink} ink={ink} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

const PdfPage = memo(function PdfPage({ pdf, pageNumber, scale, highlights, jumpTo, onTextSelection, disableInternalSelectionChange, onPageSize, onFollowLink, ink }: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  highlights?: PdfDocumentViewerProps["highlights"];
  jumpTo?: PdfDocumentViewerProps["jumpTo"];
  onTextSelection?: TextSelectionHandler;
  disableInternalSelectionChange?: boolean;
  onPageSize?: (page: number, height: number) => void;
  onFollowLink?: (page: number) => void;
  ink?: PdfInkController;
}) {
  useUiLocale();
  const isPhone = useIsPhoneViewport();
  const skipInternalSelection = disableInternalSelectionChange ?? isPhone;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const renderedPageRef = useRef<{ pdf: PDFDocumentProxy; pageNumber: number } | null>(null);
  const [pageError, setPageError] = useState("");
  const [rendered, setRendered] = useState(false);
  const [pageHidden, setPageHidden] = useState(
    () => typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden"),
  );
  const [links, setLinks] = useState<Array<{ id: string; rect: PdfPageRect; destination: PdfDestination }>>([]);
  const rendering = !rendered;

  // Release GPU IOSurface backing store immediately when backgrounded/pagehide,
  // preserving outer pageElement box dimensions to avoid scroll position jumps,
  // and seamlessly redraw when returning to foreground.
  useEffect(() => {
    const releaseCanvas = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      renderedPageRef.current = null;
      setPageHidden(true);
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") {
        releaseCanvas();
      } else {
        setPageHidden(false);
      }
    };
    const onPageHide = () => {
      releaseCanvas();
    };
    const onPageShow = () => {
      if (!document.hidden && document.visibilityState !== "hidden") {
        setPageHidden(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  // Zero the canvas backing store synchronously when unmounting or switching page/document.
  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [pdf, pageNumber]);

  useEffect(() => {
    const layer = textLayerRef.current;
    const page = pageRef.current;
    if (!layer || !page || !rendered || !onTextSelection || skipInternalSelection) return;

    let pointerDown = false;
    let frame = 0;
    let previous: { start: Node; end: Node; from: number; to: number } | undefined;
    const report = () => {
      cancelAnimationFrame(frame);
      if (pointerDown) return;
      frame = requestAnimationFrame(() => {
        const selection = document.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
        if (!range || range.collapsed || !layer.contains(range.commonAncestorContainer)) {
          previous = undefined;
          return;
        }
        const { startContainer: start, endContainer: end, startOffset: from, endOffset: to } = range;
        if (previous?.start === start && previous.end === end && previous.from === from && previous.to === to) return;
        previous = { start, end, from, to };
        reportSelection(page, onTextSelection, { page: pageNumber });
      });
    };
    const start = () => {
      pointerDown = true;
      previous = undefined;
    };
    const finish = () => {
      if (!pointerDown) return;
      pointerDown = false;
      report();
    };
    layer.addEventListener("pointerdown", start);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    document.addEventListener("selectionchange", report);
    const unbindDrag = bindPdfTextDrag(layer);
    return () => {
      unbindDrag();
      cancelAnimationFrame(frame);
      layer.removeEventListener("pointerdown", start);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      document.removeEventListener("selectionchange", report);
    };
  }, [onTextSelection, pageNumber, rendered, skipInternalSelection]);

  const hasFollowLink = Boolean(onFollowLink);

  useEffect(() => {
    const canvas = canvasRef.current;
    const pageElement = pageRef.current;
    const textContainer = textLayerRef.current;
    if (!pdf || !canvas || !pageElement || !textContainer || pageHidden) return;

    let cancelled = false;
    let page: PDFPageProxy | null = null;
    let renderTask: ReturnType<PDFPageProxy["render"]> | null = null;
    let textLayer: TextLayer | null = null;
    let offscreenCanvas: HTMLCanvasElement | null = null;
    const releaseOffscreenCanvas = () => {
      if (offscreenCanvas) {
        offscreenCanvas.width = 0;
        offscreenCanvas.height = 0;
        offscreenCanvas = null;
      }
    };
    const effectivePage = pageNumber;
    const samePageRescale =
      renderedPageRef.current?.pdf === pdf &&
      renderedPageRef.current?.pageNumber === effectivePage;

    setPageError("");
    if (!samePageRescale) {
      renderedPageRef.current = null;
      setRendered(false);
      setLinks([]);
      textContainer.replaceChildren();
    }

    void loadPdfjs()
      .then(async (pdfjs) => {
        if (cancelled) return;
        const loadedPage = await pdf.getPage(effectivePage);
        if (cancelled) return;
        page = loadedPage;
        const viewport = loadedPage.getViewport({ scale });
        onPageSize?.(pageNumber, viewport.height / scale);
        const outputScale = Math.min(window.devicePixelRatio || 1, isPhoneViewport() ? 1.75 : 2);
        const context = canvas.getContext("2d", { alpha: false });
        if (!context) throw new Error("浏览器无法创建 PDF Canvas");

        pageElement.style.width = `${viewport.width}px`;
        pageElement.style.height = `${viewport.height}px`;
        pageElement.style.setProperty("--total-scale-factor", String(viewport.scale));

        // When rescaling an already-rendered page, render into an offscreen canvas first so the
        // existing page stays visible without flashing a loading spinner.
        const targetCanvas = samePageRescale ? document.createElement("canvas") : canvas;
        if (samePageRescale) {
          offscreenCanvas = targetCanvas;
        }
        try {
          const targetContext = samePageRescale
            ? targetCanvas.getContext("2d", { alpha: false })
            : context;
          if (!targetContext) throw new Error("浏览器无法创建 PDF Canvas");

          const targetWidth = Math.max(1, Math.floor(viewport.width * outputScale));
          const targetHeight = Math.max(1, Math.floor(viewport.height * outputScale));
          targetCanvas.width = targetWidth;
          targetCanvas.height = targetHeight;
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;

          const task = loadedPage.render({
            canvas: targetCanvas,
            canvasContext: targetContext,
            transform:
              outputScale === 1
                ? undefined
                : [outputScale, 0, 0, outputScale, 0, 0],
            viewport,
          });
          renderTask = task;

          // Extract link annotations on initial page load using the same loadedPage instance.
          const annotationsPromise = !samePageRescale && hasFollowLink
            ? loadedPage.getAnnotations({ intent: "display" }).then((annotations) => {
                if (cancelled) return;
                const baseViewport = loadedPage.getViewport({ scale: 1 });
                setLinks(annotations.flatMap((annotation) => {
                  const destination: unknown = annotation.dest;
                  if (annotation.subtype !== "Link" || !Array.isArray(annotation.rect) ||
                      (typeof destination !== "string" && !Array.isArray(destination))) return [];
                  const [left, top, right, bottom] = baseViewport.convertToViewportRectangle(annotation.rect);
                  if (![left, top, right, bottom].every(Number.isFinite)) return [];
                  return [{ id: String(annotation.id), destination, rect: {
                    x: Math.min(left, right) / baseViewport.width, y: Math.min(top, bottom) / baseViewport.height,
                    width: Math.abs(right - left) / baseViewport.width, height: Math.abs(bottom - top) / baseViewport.height,
                  } }];
                }));
              }).catch(() => undefined)
            : Promise.resolve();

          // PDF.js measures its text in a separate canvas. Give both layers the
          // same language so the app locale cannot change their fallback fonts.
          const textHost = samePageRescale ? document.createElement("div") : textContainer;
          const textContentSource = loadedPage.streamTextContent({ includeMarkedContent: true })
            .pipeThrough(new TransformStream<PdfTextContent, PdfTextContent>({
              transform(content, stream) {
                const lang = content.lang || "und";
                textContainer.lang = lang;
                stream.enqueue({ ...content, lang });
              },
            }));
          textLayer = new pdfjs.TextLayer({
            container: textHost,
            textContentSource,
            viewport,
          });
          await Promise.all([task.promise, textLayer.render(), annotationsPromise]);
          if (cancelled) return;
          if (samePageRescale) {
            canvas.width = targetWidth;
            canvas.height = targetHeight;
            context.drawImage(targetCanvas, 0, 0);
            textContainer.replaceChildren(...Array.from(textHost.childNodes));
          }
        } finally {
          releaseOffscreenCanvas();
        }
      })
      .then(() => {
        if (!cancelled) {
          renderedPageRef.current = { pdf, pageNumber: effectivePage };
          setRendered(true);
        }
      })
      .catch((reason: unknown) => {
        if (
          cancelled ||
          (reason instanceof Error &&
            ["AbortException", "RenderingCancelledException"].includes(reason.name))
        ) {
          return;
        }

        setPageError(reason instanceof Error ? reason.message : "PDF 页面渲染失败");
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      page?.cleanup();
      releaseOffscreenCanvas();
    };
  }, [hasFollowLink, onPageSize, pageHidden, pageNumber, pdf, scale]);

  useEffect(() => {
    if (!jumpTo || rendering || !pdf || pageError) return;
    const frame = requestAnimationFrame(() => {
      pageRef.current?.querySelector("[data-pdf-jump]")?.scrollIntoView?.({ block: "center", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpTo, rendering, pdf, pageError]);

  return (
    <div>
      <div
        aria-label={`PDF 第 ${pageNumber} 页`}
        className="document-pdf-page"
        data-pdf-page={pageNumber}
        ref={pageRef}
      >
        <canvas aria-hidden="true" ref={canvasRef} />
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          {highlights?.map((rect, index) => (
            <div key={index} className="absolute bg-amber-400/35" style={{ left: rect.x * 100 + "%", top: rect.y * 100 + "%", width: rect.width * 100 + "%", height: rect.height * 100 + "%" }} />
          ))}
          {jumpTo ? <div data-pdf-jump className="absolute" style={{ left: (jumpTo.rect?.x ?? 0) * 100 + "%", top: (jumpTo.rect?.y ?? jumpTo.fraction ?? 0) * 100 + "%" }} /> : null}
        </div>
        <div className="document-pdf-text-layer" ref={textLayerRef} />
        {ink && !rendering && !pageError ? <PdfInkLayer key={`${ink.tool}:${scale}`} ink={ink} page={pageNumber} scale={scale} /> : null}
        {onFollowLink && !rendering && links.map(({ id, destination, rect }) => {
          const isOversizedOnPhone =
            isPhone &&
            (rect.width * rect.height > 0.06 || rect.height > 0.08 || rect.width > 0.45);
          if (isOversizedOnPhone) return null;
          return (
            <button
              key={id}
              type="button"
              aria-label={translateUi("跳转到文内引用", "Go to document reference")}
              title={translateUi("跳转到文内引用", "Go to document reference")}
              className="document-pdf-link-hotspot absolute z-[2] cursor-pointer select-text hover:bg-primary/10 focus-visible:outline focus-visible:outline-primary"
              style={{
                left: rect.x * 100 + "%",
                top: rect.y * 100 + "%",
                width: rect.width * 100 + "%",
                height: rect.height * 100 + "%",
                userSelect: "text",
                WebkitUserSelect: "text",
              }}
              onClick={() => void resolvePdfPage(pdf, destination).then((page) => {
                if (page !== undefined) onFollowLink(page);
              }).catch(() => undefined)}
            />
          );
        })}
        {rendering && !pageError ? (
          <div className="document-pdf-loading" role="status">
            <LoaderCircle className="size-4 animate-spin" />
            <span>{translateUi("正在渲染第", "Rendering page ")} {pageNumber} {translateUi("页", " page")}</span>
          </div>
        ) : null}
      </div>
      {pageError ? (
        <p className="document-viewer-error" role="alert">{pageError}</p>
      ) : null}
    </div>
  );
});


function sanitizeWordOutput(...roots: HTMLElement[]) {
  for (const root of roots) {
    root.querySelectorAll("script, iframe, object, embed").forEach((node) => node.remove());
    root.querySelectorAll<HTMLElement>("*").forEach((element) => {
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.name.toLowerCase().startsWith("on")) {
          element.removeAttribute(attribute.name);
        }
      }
    });
    root.querySelectorAll<HTMLElement>("[src], [href], [xlink\\:href]").forEach((element) => {
      for (const attributeName of ["src", "href", "xlink:href"]) {
        const value = element.getAttribute(attributeName)?.trim();
        if (
          value &&
          !value.startsWith("#") &&
          !value.startsWith("blob:") &&
          !value.startsWith("data:")
        ) {
          element.removeAttribute(attributeName);
        }
      }
    });
    root.querySelectorAll("style").forEach((style) => {
      style.textContent = (style.textContent ?? "")
        .replace(/@import\s+[^;]+;?/giu, "")
        .replace(/url\(\s*(['"]?)https?:[^)]+\)/giu, "none");
    });
    root.querySelectorAll<HTMLImageElement>("img").forEach((image) => {
      image.setAttribute("loading", "lazy");
      image.setAttribute("decoding", "async");
    });
  }
}


export function WordDocumentViewer({ blob, onEmbeddedImage, onTextSelection }: WordDocumentViewerProps) {
  useUiLocale();
  const bodyRef = useRef<HTMLDivElement>(null);
  const stylesRef = useRef<HTMLDivElement>(null);
  const renderGenerationRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [missingFonts, setMissingFonts] = useState<string[]>([]);

  useEffect(() => {
    const generation = renderGenerationRef.current + 1;
    renderGenerationRef.current = generation;
    const detachedBody = document.createElement("div");
    const detachedStyles = document.createElement("div");
    setLoading(true);
    setError("");
    bodyRef.current?.replaceChildren();
    stylesRef.current?.replaceChildren();

    void import("docx-preview")
      .then(async ({ renderAsync }) => {
        await renderAsync(blob, detachedBody, detachedStyles, {
          breakPages: true,
          debug: false,
          experimental: false,
          ignoreFonts: false,
          ignoreHeight: false,
          ignoreLastRenderedPageBreak: true,
          ignoreWidth: false,
          inWrapper: true,
          renderAltChunks: false,
          renderComments: true,
          renderEndnotes: true,
          renderFooters: true,
          renderFootnotes: true,
          renderHeaders: true,
          renderChanges: true,
          trimXmlDeclaration: true,
          useBase64URL: false,
        });
      })
      .then(() => {
        if (renderGenerationRef.current !== generation) return;
        sanitizeWordOutput(detachedBody, detachedStyles);
        bodyRef.current?.replaceChildren(...Array.from(detachedBody.childNodes));
        stylesRef.current?.replaceChildren(...Array.from(detachedStyles.childNodes));
        const declaredFonts = new Set<string>();
        const collectFontFamilies = (raw: string) => {
          raw.split(",").forEach((item) => {
            const normalized = item.trim().replace(/^['"]|['"]$/g, "");
            if (normalized && !["serif", "sans-serif", "monospace", "inherit", "initial", "unset"].includes(normalized.toLowerCase())) {
              declaredFonts.add(normalized);
            }
          });
        };
        stylesRef.current?.querySelectorAll("style").forEach((styleNode) => {
          const css = styleNode.textContent ?? "";
          for (const match of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
            if (match[1]) collectFontFamilies(match[1]);
          }
        });
        bodyRef.current?.querySelectorAll<HTMLElement>("[style*='font-family']").forEach((element) => {
          if (element.style.fontFamily) collectFontFamilies(element.style.fontFamily);
        });
        setMissingFonts(
          [...declaredFonts].filter((family) => !document.fonts.check(`12px "${family}"`)).slice(0, 8),
        );
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (renderGenerationRef.current !== generation) return;
        setLoading(false);
        setError(reason instanceof Error ? reason.message : "Word 文件渲染失败");
      });

    return () => {
      if (renderGenerationRef.current === generation) {
        renderGenerationRef.current += 1;
      }
    };
  }, [blob]);

  function preventExternalNavigation(event: ReactMouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a");
    const href = anchor?.getAttribute("href") ?? "";
    if (anchor && href && !href.startsWith("#")) {
      event.preventDefault();
      event.stopPropagation();
    }
    const image = target.closest<HTMLImageElement>("img");
    const source = image?.getAttribute("src") ?? image?.getAttribute("href");
    if (image && source && onEmbeddedImage) {
      event.preventDefault();
      const index = [...event.currentTarget.querySelectorAll("img")].indexOf(image);
      void fetch(source)
        .then((response) => response.blob())
        .then((imageBlob) => onEmbeddedImage({
          blob: imageBlob,
          filename: image.getAttribute("alt")?.trim() || "word-image.png",
          locator: { kind: "docx_image", index },
        }));
    }
  }

  return (
    <div className="document-word-viewer">
      {missingFonts.length ? (
        <div className="document-font-notice" role="status">
          源文件字体优先渲染；当前设备缺少 {missingFonts.join("、")}，浏览器已使用兼容字体替代。
        </div>
      ) : null}
      <div aria-hidden="true" className="document-word-styles" ref={stylesRef} />
      <div
        className="document-word-preview"
        onClickCapture={preventExternalNavigation}
        onMouseUp={(event) => reportSelection(event.currentTarget, onTextSelection)}
        ref={bodyRef}
      />
      {loading ? <ViewerState>{translateUi("正在本地渲染 Word 原始文件...", "Rendering original Word file locally…")}</ViewerState> : null}
      {error ? <ViewerState error>{error}</ViewerState> : null}
    </div>
  );
}


const PPT_RENDER_WIDTH = 960;
const PPT_MIN_ZOOM = 0.5;
const PPT_MAX_ZOOM = 3;

export function PowerPointViewer({ blob, onEmbeddedImage, onTextSelection }: PowerPointViewerProps) {
  useUiLocale();
  const containerRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const pendingAnchor = useRef<{ slide: Element; x: number; y: number; fractionX: number; fractionY: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(PPT_RENDER_WIDTH);
  const [zoom, setZoom] = useState(1);

  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const container = containerRef.current;
    if (!surface || !container) return;
    const measure = () => {
      const style = getComputedStyle(container);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) || 0;
      if (surface.clientWidth > padding) setWidth(surface.clientWidth - padding);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    const container = containerRef.current;
    if (!container) return;
    container.replaceChildren();
    setLoading(true);
    setError("");
    void Promise.all([import("pptx-preview"), readDocumentBytes(blob)])
      .then(async ([module, data]) => {
        if (cancelled) return;
        // Let the slide list determine its height. Passing height makes the library
        // create a second scroller that hides all but the first slide.
        const previewer = module.init(container, { width: PPT_RENDER_WIDTH, mode: "list" });
        destroy = () => previewer.destroy();
        await previewer.preview(data);
        container.querySelectorAll<HTMLImageElement>("img").forEach((image) => {
          image.setAttribute("loading", "lazy");
          image.setAttribute("decoding", "async");
        });
        if (!cancelled) setLoading(false);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLoading(false);
          setError(reason instanceof Error ? reason.message : "PowerPoint 文件渲染失败");
        }
      });
    return () => {
      cancelled = true;
      destroy?.();
      container.replaceChildren();
    };
  }, [blob]);

  const changeZoom = useCallback((factor: number, point?: { x: number; y: number }) => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const next = Math.min(PPT_MAX_ZOOM, Math.max(PPT_MIN_ZOOM, Math.round(zoom * factor * 100) / 100));
    if (next === zoom) return;
    const rect = surface.getBoundingClientRect();
    const { x, y } = point ?? { x: rect.left + surface.clientWidth / 2, y: rect.top + surface.clientHeight / 2 };
    const hit = document.elementFromPoint(x, y)?.closest(".pptx-preview-slide-wrapper");
    if (hit && surface.contains(hit)) {
      const slideRect = hit.getBoundingClientRect();
      pendingAnchor.current = { slide: hit, x, y, fractionX: (x - slideRect.left) / slideRect.width, fractionY: (y - slideRect.top) / slideRect.height };
    }
    setZoom(next);
  }, [zoom]);

  useLayoutEffect(() => {
    const anchor = pendingAnchor.current;
    pendingAnchor.current = null;
    if (!anchor?.slide.isConnected || !surfaceRef.current) return;
    const rect = anchor.slide.getBoundingClientRect();
    surfaceRef.current.scrollLeft += rect.left + rect.width * anchor.fractionX - anchor.x;
    surfaceRef.current.scrollTop += rect.top + rect.height * anchor.fractionY - anchor.y;
  }, [zoom]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || loading || error) return;
    const wheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      changeZoom(event.deltaY < 0 ? 1.1 : 1 / 1.1, { x: event.clientX, y: event.clientY });
    };
    surface.addEventListener("wheel", wheel, { passive: false });
    return () => surface.removeEventListener("wheel", wheel);
  }, [changeZoom, error, loading]);

  function handleClick(event: ReactMouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const image = target.closest("img");
    const source = image?.getAttribute("src");
    if (!image || !source || !onEmbeddedImage) return;
    event.preventDefault();
    const index = [...event.currentTarget.querySelectorAll("img, image")].indexOf(image);
    void fetch(source)
      .then((response) => response.blob())
      .then((imageBlob) => onEmbeddedImage({
        blob: imageBlob,
        filename: image.getAttribute("alt")?.trim() || "slide-image.png",
        locator: { kind: "pptx_image", index },
      }));
  }

  return (
    <div className="document-ppt-viewer">
      {!loading && !error ? (
        <div className="file-preview-toolbar document-ppt-toolbar" role="group" aria-label={translateUi("幻灯片缩放", "Slide zoom")} title={translateUi("Ctrl / ⌘ + 滚轮缩放", "Ctrl / ⌘ + scroll to zoom")}>
          <Button aria-label={translateUi("缩小幻灯片", "Zoom out slide")} disabled={zoom <= PPT_MIN_ZOOM} onClick={() => changeZoom(1 / 1.2)} size="icon-sm" variant="ghost"><Minus /></Button>
          <span className="min-w-10 text-center text-xs tabular-nums" aria-label={translateUi("当前缩放", "Current zoom")}>{Math.round(zoom * 100)}%</span>
          <Button aria-label={translateUi("放大幻灯片", "Zoom in slide")} disabled={zoom >= PPT_MAX_ZOOM} onClick={() => changeZoom(1.2)} size="icon-sm" variant="ghost"><Plus /></Button>
          <Button aria-pressed={zoom === 1} onClick={() => changeZoom(1 / zoom)} size="xs" variant={zoom === 1 ? "secondary" : "ghost"}>{translateUi("适应宽度", "Fit width")}</Button>
        </div>
      ) : null}
      <div className="document-ppt-surface" tabIndex={0} aria-label={translateUi("幻灯片阅读区", "Slide viewer")} ref={surfaceRef}>
        <div
          className="document-ppt-preview"
          onClickCapture={handleClick}
          onMouseUp={(event) => reportSelection(event.currentTarget, onTextSelection)}
          ref={containerRef}
          style={{ "--ppt-scale": width * zoom / PPT_RENDER_WIDTH } as React.CSSProperties}
        />
        {loading ? <ViewerState>{translateUi("正在本地渲染 PowerPoint 原始文件...", "Rendering original PowerPoint file locally…")}</ViewerState> : null}
        {error ? <ViewerState error>{error}</ViewerState> : null}
      </div>
    </div>
  );
}


interface SelectedCell {
  address: string;
  display: string;
  formula?: string;
}


interface RenderedMerge {
  sourceAddress: string;
  sourceRow: number;
  sourceColumn: number;
  rowSpan: number;
  colSpan: number;
}


interface SheetBounds {
  top: number;
  left: number;
  bottom: number;
  right: number;
}


function columnName(column: number) {
  let current = Math.max(1, Math.floor(column));
  let result = "";
  while (current > 0) {
    const remainder = (current - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    current = Math.floor((current - 1) / 26);
  }
  return result;
}


function decodeCellAddress(address: string) {
  const match = address.replaceAll("$", "").match(/^([A-Z]+)(\d+)$/iu);
  if (!match) return null;
  let column = 0;
  for (const character of match[1].toUpperCase()) {
    column = column * 26 + character.charCodeAt(0) - 64;
  }
  return { row: Number(match[2]), column };
}


function decodeMergeRange(value: string) {
  const [startValue, endValue = startValue] = value.split(":");
  const start = decodeCellAddress(startValue);
  const end = decodeCellAddress(endValue);
  if (!start || !end) return null;
  return {
    top: Math.min(start.row, end.row),
    left: Math.min(start.column, end.column),
    bottom: Math.max(start.row, end.row),
    right: Math.max(start.column, end.column),
  } satisfies SheetBounds;
}


function displayExcelValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (value instanceof Date) return value.toLocaleString();
  if (["string", "number", "boolean", "bigint"].includes(typeof value)) {
    return String(value);
  }
  if (typeof value !== "object") return "";

  const record = value as Record<string, unknown>;
  if ("result" in record) return displayExcelValue(record.result);
  if (Array.isArray(record.richText)) {
    return record.richText
      .map((part) =>
        typeof part === "object" && part !== null && "text" in part
          ? String(part.text)
          : "",
      )
      .join("");
  }
  if (typeof record.text === "string") return record.text;
  if (typeof record.error === "string") return record.error;
  return "";
}


function formattedCellValue(cell?: Cell) {
  if (!cell) return "";
  const value = displayExcelValue(cell.value);
  return value || cell.text || "";
}


function sheetBounds(worksheet?: Worksheet): SheetBounds {
  const dimensions = worksheet?.dimensions;
  return {
    top: dimensions?.top ?? 1,
    left: dimensions?.left ?? 1,
    bottom: dimensions?.bottom ?? 1,
    right: dimensions?.right ?? 1,
  };
}


function existingCell(worksheet: Worksheet, row: number, column: number) {
  return worksheet.findRow(row)?.findCell(column);
}


export function ExcelWorkbookViewer({
  blob,
  filename = "",
  mimeType = blob.type,
  onTextSelection,
  rowsPerPage = 80,
  columnsPerPage = 32,
}: ExcelWorkbookViewerProps) {
  useUiLocale();
  const [workbook, setWorkbook] = useState<Workbook | null>(null);
  const [activeSheet, setActiveSheet] = useState("");
  const [rowPage, setRowPage] = useState(0);
  const [columnPage, setColumnPage] = useState(0);
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [error, setError] = useState("");

  const effectiveRowsPerPage = Math.min(200, Math.max(10, Math.floor(rowsPerPage)));
  const effectiveColumnsPerPage = Math.min(64, Math.max(8, Math.floor(columnsPerPage)));

  useEffect(() => {
    let cancelled = false;
    setWorkbook(null);
    setError("");

    void readDocumentBytes(blob)
      .then(async (data) => {
        const { Workbook } = await import("exceljs");
        const parsedWorkbook = new Workbook();
        const separator = delimitedTextSeparator(filename, mimeType);
        if (separator) {
          const { dsvFormat } = await import("d3-dsv");
          const rows = dsvFormat(separator).parseRows(await readDocumentText(blob));
          const worksheet = parsedWorkbook.addWorksheet("数据");
          for (const row of rows) worksheet.addRow(row);
          return parsedWorkbook;
        }
        const signature = new Uint8Array(data, 0, Math.min(4, data.byteLength));
        if (
          signature.length < 4 ||
          signature[0] !== 0x50 ||
          signature[1] !== 0x4b ||
          signature[2] !== 0x03 ||
          signature[3] !== 0x04
        ) {
          throw new Error("仅支持读取原始 .xlsx 文件；旧版 .xls 需要在隔离转换服务中处理");
        }
        await parsedWorkbook.xlsx.load(data);
        return parsedWorkbook;
      })
      .then((parsedWorkbook) => {
        if (cancelled) return;
        setWorkbook(parsedWorkbook);
        const firstVisibleSheet = parsedWorkbook.worksheets.find(
          (sheet) => sheet.state === "visible",
        );
        setActiveSheet(firstVisibleSheet?.name ?? parsedWorkbook.worksheets[0]?.name ?? "");
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : "Excel 文件读取失败");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [blob, filename, mimeType]);

  useEffect(() => {
    setRowPage(0);
    setColumnPage(0);
    setSelectedCell(null);
  }, [activeSheet]);

  const visibleSheetNames = useMemo(() => {
    if (!workbook) return [];
    const visible = workbook.worksheets
      .filter((sheet) => sheet.state === "visible")
      .map((sheet) => sheet.name);
    return visible.length ? visible : workbook.worksheets.map((sheet) => sheet.name);
  }, [workbook]);
  const worksheet = workbook?.getWorksheet(activeSheet);
  const range = useMemo(() => sheetBounds(worksheet), [worksheet]);
  const totalRows = range.bottom - range.top + 1;
  const totalColumns = range.right - range.left + 1;
  const rowPageCount = Math.max(1, Math.ceil(totalRows / effectiveRowsPerPage));
  const columnPageCount = Math.max(1, Math.ceil(totalColumns / effectiveColumnsPerPage));
  const firstRow = range.top + rowPage * effectiveRowsPerPage;
  const lastRow = Math.min(range.bottom, firstRow + effectiveRowsPerPage - 1);
  const firstColumn = range.left + columnPage * effectiveColumnsPerPage;
  const lastColumn = Math.min(range.right, firstColumn + effectiveColumnsPerPage - 1);
  const rows = useMemo(
    () => Array.from({ length: lastRow - firstRow + 1 }, (_, index) => firstRow + index),
    [firstRow, lastRow],
  );
  const columns = useMemo(
    () =>
      Array.from(
        { length: lastColumn - firstColumn + 1 },
        (_, index) => firstColumn + index,
      ),
    [firstColumn, lastColumn],
  );
  const mergeCells = useMemo(() => {
    const cells = new Map<string, RenderedMerge | null>();
    for (const mergeValue of worksheet?.model.merges ?? []) {
      const merge = decodeMergeRange(mergeValue);
      if (!merge) continue;
      const startRow = Math.max(firstRow, merge.top);
      const endRow = Math.min(lastRow, merge.bottom);
      const startColumn = Math.max(firstColumn, merge.left);
      const endColumn = Math.min(lastColumn, merge.right);
      if (startRow > endRow || startColumn > endColumn) continue;
      const renderAddress = `${columnName(startColumn)}${startRow}`;
      cells.set(renderAddress, {
        sourceAddress: `${columnName(merge.left)}${merge.top}`,
        sourceRow: merge.top,
        sourceColumn: merge.left,
        rowSpan: endRow - startRow + 1,
        colSpan: endColumn - startColumn + 1,
      });
      for (let row = startRow; row <= endRow; row += 1) {
        for (let column = startColumn; column <= endColumn; column += 1) {
          const address = `${columnName(column)}${row}`;
          if (address !== renderAddress) cells.set(address, null);
        }
      }
    }
    return cells;
  }, [firstColumn, firstRow, lastColumn, lastRow, worksheet]);

  if (error) return <ViewerState error>{error}</ViewerState>;
  if (!workbook) return <ViewerState>{translateUi("正在读取 Excel 原始文件...", "Loading original Excel file…")}</ViewerState>;
  if (!worksheet || !activeSheet) {
    return <ViewerState error>{translateUi("工作簿中没有可读取的工作表", "No readable worksheets in this workbook")}</ViewerState>;
  }

  return (
    <div className="document-excel-viewer">
      <div className="document-excel-tabs" role="tablist" aria-label={translateUi("工作表", "Worksheet")}>
        {visibleSheetNames.map((sheetName) => (
          <button
            aria-selected={sheetName === activeSheet}
            className={sheetName === activeSheet ? "is-active" : undefined}
            key={sheetName}
            onClick={() => setActiveSheet(sheetName)}
            role="tab"
            title={sheetName}
            type="button"
          >
            {sheetName}
          </button>
        ))}
      </div>

      <div className="document-excel-formula" aria-live="polite">
        <span>{selectedCell?.address ?? "-"}</span>
        <code>{selectedCell?.formula ?? selectedCell?.display ?? ""}</code>
      </div>

      <div className="document-excel-pagination">
        <div>
          <Button
            aria-label={translateUi("上一组行", "Previous rows")}
            disabled={rowPage <= 0}
            onClick={() => setRowPage((current) => Math.max(0, current - 1))}
            size="icon-xs"
            title={translateUi("上一组行", "Previous rows")}
            variant="ghost"
          >
            <ChevronLeft />
          </Button>
          <span>{translateUi("行", " rows")} {firstRow}-{lastRow} / {range.bottom}</span>
          <Button
            aria-label={translateUi("下一组行", "Next rows")}
            disabled={rowPage >= rowPageCount - 1}
            onClick={() => setRowPage((current) => Math.min(rowPageCount - 1, current + 1))}
            size="icon-xs"
            title={translateUi("下一组行", "Next rows")}
            variant="ghost"
          >
            <ChevronRight />
          </Button>
        </div>
        <div>
          <Button
            aria-label={translateUi("上一组列", "Previous columns")}
            disabled={columnPage <= 0}
            onClick={() => setColumnPage((current) => Math.max(0, current - 1))}
            size="icon-xs"
            title={translateUi("上一组列", "Previous columns")}
            variant="ghost"
          >
            <ChevronLeft />
          </Button>
          <span>{translateUi("列", " columns")} {columnName(firstColumn)}-{columnName(lastColumn)} / {columnName(range.right)}</span>
          <Button
            aria-label={translateUi("下一组列", "Next columns")}
            disabled={columnPage >= columnPageCount - 1}
            onClick={() =>
              setColumnPage((current) => Math.min(columnPageCount - 1, current + 1))
            }
            size="icon-xs"
            title={translateUi("下一组列", "Next columns")}
            variant="ghost"
          >
            <ChevronRight />
          </Button>
        </div>
      </div>

      <div className="document-excel-grid" role="region" aria-label={`${activeSheet} 工作表`}>
        <table>
          <thead>
            <tr>
              <th aria-label={translateUi("行号", "Row number")} className="document-excel-corner" />
              {columns.map((column) => (
                <th key={column} scope="col">{columnName(column)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row}>
                <th scope="row">{row}</th>
                {columns.map((column) => {
                  const address = `${columnName(column)}${row}`;
                  const renderedMerge = mergeCells.get(address);
                  if (renderedMerge === null) return null;
                  const sourceAddress = renderedMerge?.sourceAddress ?? address;
                  const sourceRow = renderedMerge?.sourceRow ?? row;
                  const sourceColumn = renderedMerge?.sourceColumn ?? column;
                  const cell = existingCell(worksheet, sourceRow, sourceColumn);
                  const display = formattedCellValue(cell);
                  const formula = cell?.formula ? `=${cell.formula}` : undefined;
                  return (
                    <td
                      className={selectedCell?.address === sourceAddress ? "is-selected" : undefined}
                      colSpan={renderedMerge?.colSpan}
                      data-cell-address={sourceAddress}
                      key={address}
                      onClick={() => setSelectedCell({ address: sourceAddress, display, formula })}
                      onMouseUp={(event) =>
                        reportSelection(event.currentTarget, onTextSelection, {
                          sheet: activeSheet,
                          cell: sourceAddress,
                        })
                      }
                      rowSpan={renderedMerge?.rowSpan}
                      title={formula ? `${formula}\n${display}` : display}
                    >
                      <span>{display}</span>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}


/**
 * 图片原图预览。
 *
 * `zoomable` 打开时，点击图片进入**共享图片灯箱**（`@/components/chat/image-lightbox`）：
 * 滚轮/双指缩放、拖拽平移、双击还原。资料库里点开图片看的就是这一层，所以这里必须
 * 支持缩放——否则看清细节只剩"下载到本地再看"这一条路。灯箱由本组件自己承载（只有它
 * 手里有 objectURL），调用方只需多传一个布尔量。
 */
export function BlobImage({
  blob,
  url,
  alt,
  zoomable = false,
  interactive = false,
  isSvg = false,
}: {
  blob?: Blob;
  url?: string;
  alt: string;
  /** 允许点击放大（复用共享灯箱）。 */
  zoomable?: boolean;
  /** 直接在当前预览容器内支持滚轮缩放、拖拽平移与悬浮工具条。 */
  interactive?: boolean;
  isSvg?: boolean;
}) {
  useUiLocale();
  const [source, setSource] = useState("");
  const [zoomOpen, setZoomOpen] = useState(false);
  const [decodeError, setDecodeError] = useState(false);

  useEffect(() => {
    setDecodeError(false);
    if (url) { setSource(url); return; }
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setSource(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob, url]);

  if (!source) return <ViewerState>{translateUi("正在读取图片原始文件...", "Loading original image…")}</ViewerState>;
  if (interactive) {
    const svg = isSvg || blob?.type === "image/svg+xml" || /\.svgz?$/i.test(alt);
    return <InlineImageViewer alt={alt} isSvg={svg} src={source} />;
  }
  if (decodeError) return <ViewerState error>{translateUi("当前浏览器无法解码此图片格式，请下载后查看。", "This browser cannot decode this image format. Download it to view.")}</ViewerState>;
  const image = (
    <img
      alt={alt}
      className="document-blob-image"
      decoding="async"
      draggable={false}
      loading="lazy"
      onError={() => setDecodeError(true)}
      src={source}
    />
  );
  if (!zoomable) return image;
  return (
    <>
      <button
        aria-label={`放大预览 ${alt}`}
        className="document-blob-image__zoom"
        onClick={() => setZoomOpen(true)}
        type="button"
      >
        {image}
        <span aria-hidden="true" className="document-blob-image__zoom-hint">
          <ZoomIn className="size-3.5" />
          {translateUi("点击放大", "Click to enlarge")}
        </span>
      </button>
      <ImageLightbox
        alt={alt}
        dialogTitle={`图片预览 · ${alt}`}
        onOpenChange={setZoomOpen}
        open={zoomOpen}
        src={source}
      />
    </>
  );
}


/** RTF reuses the same isolated HTML surface after local document conversion. */
export function RtfDocumentViewer({ blob, filename }: { blob: Blob; filename: string }) {
  useUiLocale();
  const [result, setResult] = useState<{ blob: Blob; html?: string; error?: string }>();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  useEffect(() => {
    let cancelled = false;
    void Promise.all([import("rtf.js"), readDocumentBytes(blob)])
      .then(async ([{ RTFJS, EMFJS, WMFJS }, bytes]) => {
        RTFJS.loggingEnabled(false);
        EMFJS.loggingEnabled(false);
        WMFJS.loggingEnabled(false);
        const doc = new RTFJS.Document(bytes, {});
        const body = document.createElement("div");
        body.append(...await doc.render());
        sanitizeWordOutput(body);
        if (!cancelled) setResult({ blob, html: body.innerHTML });
      })
      .catch((reason: unknown) => {
        if (!cancelled) setResult({ blob, error: reason instanceof Error ? reason.message : "RTF 文件渲染失败" });
      });
    return () => { cancelled = true; };
  }, [blob]);
  const current = result?.blob === blob ? result : undefined;
  return (
    <div className="flex min-h-[36rem] flex-col">
      <div className="flex gap-2 border-b p-2" aria-label={translateUi("RTF 查看模式", "RTF view mode")}>
        <Button aria-pressed={mode === "preview"} onClick={() => setMode("preview")} size="sm" variant="ghost">{translateUi("阅读", "Read")}</Button>
        <Button aria-pressed={mode === "source"} onClick={() => setMode("source")} size="sm" variant="ghost">{translateUi("源码", "Source code")}</Button>
      </div>
      {mode === "source" ? <TextDocumentViewer blob={blob} filename={filename} /> : !current ? (
        <ViewerState>{translateUi("正在读取 RTF 原始文件…", "Loading original RTF…")}</ViewerState>
      ) : current.error ? <ViewerState error>{current.error}</ViewerState> : (
        <SandboxedHtmlFrame html={current.html ?? ""} title={translateUi("预览 {v0}", "Preview {v0}", { v0: String(filename) })} className="min-h-[36rem] w-full flex-1 border-0 bg-white p-4" />
      )}
    </div>
  );
}

export function HtmlDocumentViewer({
  blob,
  filename,
  hideHeader = false,
  compactHeader = false,
  autoHeight = false,
  heightMode = "auto",
  initialHeight = 320,
  maxHeight,
  expanded = false,
}: {
  blob: Blob;
  filename: string;
  hideHeader?: boolean;
  compactHeader?: boolean;
  autoHeight?: boolean;
  heightMode?: HeightMode;
  initialHeight?: number;
  maxHeight?: number;
  expanded?: boolean;
}) {
  useUiLocale();
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [viewScale, setViewScale] = useState<"fit" | "original">("fit");
  const [fullscreen, setFullscreen] = useState(false);
  const { text: sourceText, error, loading } = useDocumentText(blob);
  const missingResources = useMemo(() => relativeHtmlResources(sourceText), [sourceText]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [fullscreen]);

  const showCompact = compactHeader || fullscreen;
  const viewScaleLabel = viewScale === "fit" ? translateUi("适应宽度", "Fit width") : translateUi("原始尺寸", "Original size");

  return (
    <div
      className={
        fullscreen
          ? "fixed inset-0 z-50 flex h-dvh w-screen min-h-0 min-w-0 flex-col bg-background"
          : autoHeight
            ? expanded
              ? "flex min-h-0 min-w-0 flex-1 flex-col"
              : "flex min-h-0 min-w-0 flex-col"
            : compactHeader
              ? "flex h-full min-h-0 min-w-0 flex-1 flex-col"
              : "flex h-full min-h-[36rem] min-w-0 flex-col"
      }
      data-html-scale={viewScale}
    >
      {!hideHeader ? (
        showCompact ? (
          <div className="sticky top-0 z-10 flex h-9 shrink-0 items-center justify-between gap-2 border-b bg-background/95 px-3 backdrop-blur">
            <div className="flex min-w-0 items-center gap-3">
              {fullscreen ? (
                <span className="max-w-[40vw] truncate text-xs font-medium text-foreground" title={filename}>
                  {filename}
                </span>
              ) : null}
              <div className="flex items-center gap-1" role="group" aria-label={translateUi("HTML 查看模式", "HTML view mode")}>
                <button
                  aria-pressed={mode === "preview"}
                  className={`rounded-md px-2 py-1 text-xs transition-colors ${
                    mode === "preview"
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  onClick={() => setMode("preview")}
                  type="button"
                >
                  {translateUi("预览", "Preview")}
                </button>
                <button
                  aria-pressed={mode === "source"}
                  className={`rounded-md px-2 py-1 text-xs transition-colors ${
                    mode === "source"
                      ? "bg-muted font-medium text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                  onClick={() => setMode("source")}
                  type="button"
                >
                  {translateUi("源码", "Source code")}
                </button>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {mode === "preview" ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      aria-label={`视图缩放：${viewScaleLabel}`}
                      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                      type="button"
                    >
                      <span>{viewScaleLabel}</span>
                      <ChevronDown aria-hidden="true" className="size-3" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-36">
                    <DropdownMenuItem onSelect={() => setViewScale("fit")}>
                      <span className="flex-1">{translateUi("适应宽度", "Fit width")}</span>
                      {viewScale === "fit" ? <span aria-label={translateUi("已选", "Selected ")}>✓</span> : null}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setViewScale("original")}>
                      <span className="flex-1">{translateUi("原始尺寸", "Original size")}</span>
                      {viewScale === "original" ? <span aria-label={translateUi("已选", "Selected ")}>✓</span> : null}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setFullscreen((current) => !current)}>
                      <span className="flex-1">{fullscreen ? translateUi("退出全屏", "Exit fullscreen") : translateUi("全屏查看", "View fullscreen")}</span>
                      {fullscreen ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {fullscreen ? (
                <Button
                  aria-label={translateUi("退出全屏", "Exit fullscreen")}
                  onClick={() => setFullscreen(false)}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                >
                  <Minimize2 className="size-3.5" />
                </Button>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="sticky top-0 z-10 flex shrink-0 flex-wrap items-center gap-2 border-b bg-background/95 p-2 backdrop-blur">
            <div className="flex rounded-lg border p-0.5" role="group" aria-label={translateUi("HTML 查看模式", "HTML view mode")}>
              <button
                aria-pressed={mode === "preview"}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  mode === "preview"
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setMode("preview")}
                type="button"
              >
                {translateUi("预览", "Preview")}
              </button>
              <button
                aria-pressed={mode === "source"}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  mode === "source"
                    ? "bg-secondary text-secondary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => setMode("source")}
                type="button"
              >
                {translateUi("源码", "Source code")}
              </button>
            </div>
            <span className="truncate text-xs text-muted-foreground" title={filename}>
              {filename}
            </span>
            <span className="text-[10px] text-muted-foreground">
              {translateUi("内联脚本在隔离沙箱中运行；网络已启用，宿主页面访问已禁用", "Inline scripts run in an isolated sandbox with network access but no access to the host page")}
            </span>
          </div>
        )
      ) : null}
      {error ? (
        <p className="document-viewer-error p-4" role="alert">
          {error}
        </p>
      ) : null}
      {!error && loading ? (
        <ViewerState>{translateUi("正在读取 HTML…", "Loading HTML…")}</ViewerState>
      ) : null}
      {!loading && !error && missingResources.length ? <p className="border-b px-4 py-2 text-xs text-muted-foreground" role="status">{translateUi("此 HTML 引用了未随文件提供的资源：", "This HTML references missing resources: ")}{missingResources.slice(0, 3).join("、")}{translateUi("。请将资源内联，或通过完整网页产物打开。", ". Inline the resources or open the complete web artifact.")}</p> : null}
      {mode === "source" && !loading && !error ? (
        <pre className="m-0 min-h-0 flex-1 overflow-auto bg-muted/20 p-4 text-xs leading-5 text-foreground">
          <code>{sourceText}</code>
        </pre>
      ) : null}
      {mode === "preview" && !loading && !error && !sourceText.trim() ? (
        <p className="document-viewer-error p-4" role="alert">{translateUi("HTML 文件为空，无法预览。", "The HTML file is empty and cannot be previewed.")}</p>
      ) : null}
      {mode === "preview" && !loading && !error && sourceText.trim() ? (
        <div
          className={
            viewScale === "original"
              ? "flex min-h-0 min-w-0 flex-1 overflow-auto"
              : "flex min-h-0 min-w-0 flex-1 flex-col overflow-auto"
          }
        >
          <SandboxedHtmlFrame
            autoHeight={autoHeight && !fullscreen}
            className={
              viewScale === "original"
                ? "block h-full min-h-full w-[max(100%,960px)] shrink-0 border-0 bg-white"
                : autoHeight && !fullscreen
                  ? expanded
                    ? "block min-h-0 w-full flex-1 border-0 bg-white"
                    : "block w-full border-0 bg-white"
                  : compactHeader || fullscreen
                    ? "block h-full min-h-0 w-full flex-1 border-0 bg-white"
                    : "block min-h-[36rem] w-full flex-1 border-0 bg-white"
            }
            expanded={expanded || fullscreen}
            heightMode={heightMode}
            html={sourceText}
            initialHeight={initialHeight}
            maxHeight={maxHeight}
            network
            title={translateUi("预览 {v0}", "Preview {v0}", { v0: String(filename) })}
            wrapperClassName={
              viewScale === "original"
                ? "flex min-h-full min-w-[max(100%,960px)] flex-1 flex-col"
                : "flex min-h-0 min-w-0 flex-1 flex-col"
            }
          />
        </div>
      ) : null}
    </div>
  );
}


export function TextDocumentViewer({
  blob,
  filename,
}: {
  blob: Blob;
  filename: string;
}) {
  useUiLocale();
  const { text, error, loading } = useDocumentText(blob);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const markdown = /\.(md|markdown|mdx)$/i.test(filename);

  if (error) {
    return (
      <p className="document-viewer-error p-4" role="alert">
        {error}
      </p>
    );
  }
  if (loading) return <ViewerState>{translateUi("正在读取", "Loading ")} {filename}…</ViewerState>;
  if (!text) return <p className="p-6 text-sm text-muted-foreground">{translateUi("此文件为空。", "This file is empty.")}</p>;
  return (
    <div>
      {markdown ? (
        <div className="flex gap-2 border-b p-2" aria-label={translateUi("Markdown 查看模式", "Markdown view mode")}>
          <Button aria-pressed={mode === "preview"} onClick={() => setMode("preview")} size="sm" variant="ghost">{translateUi("阅读", "Read")}</Button>
          <Button aria-pressed={mode === "source"} onClick={() => setMode("source")} size="sm" variant="ghost">{translateUi("源码", "Source code")}</Button>
        </div>
      ) : null}
      {markdown && mode === "preview" ? (
        <div className="p-6"><LazyStreamdown>{text}</LazyStreamdown></div>
      ) : (
        <pre className="m-0 max-h-[calc(100svh-12rem)] overflow-auto bg-muted/20 p-4 text-xs leading-5">
          <code>{text}</code>
        </pre>
      )}
    </div>
  );
}


