import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { pdfInkStorageKey } from "@/components/resources/pdf-ink";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createUuid } from "@/lib/uuid";
import { useLatestCallback } from "@/hooks/use-latest-callback";
import { adaptivePollInterval } from "@/lib/network-quality";
import {
  ArrowLeft,
  Bookmark,
  BookOpenText,
  ChevronLeft,
  FileQuestion,
  ListTree,
  LoaderCircle,
  Maximize2,
  Menu,
  Minimize2,
  PanelLeft,
  PanelRight,
  Check,
  Copy,
  Paperclip,
  RefreshCw,
  Sparkles,
  Languages,
  GitBranch,
  X,
} from "lucide-react";
import { toast } from '@/lib/notifications';

import {
  cancelDocumentJob,
  createDocumentJob,
  getDocumentJob,
  listDocumentJobEvents,
  listDocumentRevisions,
  listFileChunks,
  listFiles,
  listAudioTranscriptions,
  retryDocumentJob,
  transcribeAudioFile,
} from "@/api/files";
import { listProviders } from "@/api/providers";
import { createSelectionMark, useReaderMarks, type ReaderMark } from "./reader-marks";
import { createReaderVocabularyMark, readerVocabularyContext } from "./reader-vocabulary";
import { resolveReaderMarkLink } from "./reader-mark-link";
import { ReaderMarksPanel } from "./reader-marks-panel";
import { ReaderNoteDialog, type ReaderNoteDraft } from "./reader-note-dialog";
import { PDF_POSITION_CHANGE_EVENT, type PdfOutlineEntry, type PdfPageRect } from "@/components/resources/document-previewers";
import { getMaterialReadingSummary, linkNodeResource, updateMaterialReadingState } from "@/api/node-resources";
import { getGraph, listGraphs } from "@/api/graphs";
import { ApiError } from "@/api/client";
import { createSession } from "@/api/sessions";
import { createConceptBranch, listDocumentConceptBranches } from "@/api/sessions";
import { workspaceQueryKey } from "@/lib/query-keys";
import { clearLastWorkspaceRouteIfMatches } from "@/lib/pwa-route-restore";
import { cacheCreatedSession } from "@/lib/session-queries";
import type { Session } from "@/types/sessions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DocumentChatPanel,
  type PendingDocumentSelection,
} from "@/features/resources/document-chat-panel";
import {
  FilePreviewContent,
} from "@/components/resources/file-preview-content";
import { ArchivePreview } from "@/features/chat/session-file-preview";
import { DocumentImageViewer } from "@/components/resources/document-image-viewer";
import { AudioTranscriptPanel } from "@/components/resources/audio-transcript-panel";
import { requiresLearningIndex, resolveFilePreviewKind } from "@/lib/file-preview";
import {
  fileQuestionSuggestions,
  fileViewerLabel,
  resolveFileCapabilities,
} from "@/lib/file-capabilities";
import {
  isRealtimeTranscriptionModel,
  providerCapabilityString,
} from "@/lib/model-choices";
import { ConceptBranchWorkspace } from "@/features/resources/concept-branch-workspace";
import { workspaceContextBridge } from "@/features/chat/workspace-context-bridge";
import { FileSessionPicker } from "./file-session-picker";
import { cn } from "@/lib/utils";
import { useEscapeKey } from "@/lib/list-selection";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import {
  getMobileParentTabPath,
  isPhoneViewport,
  markMobileBackNavigation,
  useIsPhoneViewport,
} from "@/lib/mobile-shell";
import {
  MOBILE_SELECTION_CLEAR_SUSPEND_MS,
  MobileReaderSelectionBar,
  useMobileReaderSelection,
} from "./mobile-reader-selection-bar";
import { englishReadingQuestion, isEnglishReadingSelection, type EnglishReadingAction } from "./english-reading";
import type {
  DocumentJobEvent,
  DocumentJobStatus,
  DocumentQueryHit,
  FileTextChunk,
} from "@/types/files";
import "./document-learning.css";


export const PDF_PAGE_STORAGE_KEY = "learngraph:pdf-reading-pages";
const PDF_PAGE_STORAGE_MAX_ENTRIES = 50;

type CachedPdfPageEntry = {
  page: number;
  fraction?: number;
  updatedAt: number;
};

function normalizePdfPageFraction(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const clamped = Math.max(0, Math.min(0.9999, value));
  return Math.round(clamped * 10_000) / 10_000;
}

function readCachedPdfPageMap(): Record<string, CachedPdfPageEntry> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PDF_PAGE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, CachedPdfPageEntry> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id) continue;
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        result[id] = { page: value, updatedAt: 0 };
        continue;
      }
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const page = entry.page;
      const updatedAt = entry.updatedAt;
      const fraction = normalizePdfPageFraction(entry.fraction);
      if (
        typeof page === "number" &&
        Number.isSafeInteger(page) &&
        page > 0 &&
        typeof updatedAt === "number" &&
        Number.isFinite(updatedAt)
      ) {
        result[id] = {
          page,
          ...(fraction !== undefined ? { fraction } : {}),
          updatedAt,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function readCachedPdfPageEntry(fileId: string): CachedPdfPageEntry | null {
  if (!fileId) return null;
  const map = readCachedPdfPageMap();
  return map[fileId] ?? null;
}

function writeCachedPdfPageEntry(
  fileId: string,
  page: number,
  options?: number | { fraction?: number; updatedAt?: number },
): void {
  if (
    typeof window === "undefined" ||
    !fileId ||
    !Number.isSafeInteger(page) ||
    page <= 0
  ) {
    return;
  }
  const updatedAt =
    typeof options === "number"
      ? options
      : (options?.updatedAt ?? Date.now());
  const fraction =
    typeof options === "number"
      ? undefined
      : normalizePdfPageFraction(options?.fraction);
  try {
    const map = readCachedPdfPageMap();
    // Refresh LRU order by deleting and re-inserting at the end.
    delete map[fileId];
    map[fileId] = {
      page,
      ...(fraction !== undefined ? { fraction } : {}),
      updatedAt,
    };
    const keys = Object.keys(map);
    if (keys.length > PDF_PAGE_STORAGE_MAX_ENTRIES) {
      const overflow = keys.length - PDF_PAGE_STORAGE_MAX_ENTRIES;
      for (let index = 0; index < overflow; index += 1) {
        const oldestKey = keys[index];
        if (oldestKey) delete map[oldestKey];
      }
    }
    window.localStorage.setItem(PDF_PAGE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

async function sha256(value: string) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}


function pageForChunk(chunk?: FileTextChunk) {
  const page = chunk?.locator_json.page;
  return typeof page === "number" ? page : undefined;
}


function normalizedSelection(value: string) {
  return value.replace(/\s+/g, " ").trim();
}


function chunkOutlineLabel(chunk: FileTextChunk) {
  const section = chunk.section_path.at(-1)?.trim();
  if (section) return section;
  const content = normalizedSelection(chunk.content);
  return content || chunk.locator;
}


function overlapLength(haystack: string, needle: string) {
  if (!needle) return 0;
  if (haystack.includes(needle)) return needle.length;
  // Longest common substring length (dynamic programming).  Used only as a
  // fallback for cross-chunk selections, so the O(n*m) cost is acceptable on
  // the selection text against a single chunk's content.
  const n = haystack.length;
  const m = needle.length;
  let best = 0;
  let prev = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i += 1) {
    const curr = new Array(m + 1).fill(0);
    for (let j = 1; j <= m; j += 1) {
      if (haystack[i - 1] === needle[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      }
    }
    prev = curr;
  }
  return best;
}

function chunkForSelection(
  text: string,
  chunks: FileTextChunk[],
  page?: number,
) {
  const normalized = normalizedSelection(text);
  const candidates = page
    ? chunks.filter((chunk) => pageForChunk(chunk) === page)
    : chunks;
  if (page) {
    const matches = candidates.filter((chunk) => normalizedSelection(chunk.content).includes(normalized));
    return matches.length === 1 ? matches[0] : undefined;
  }
  const exact =
    candidates.find((chunk) => chunk.content.includes(text)) ??
    candidates.find((chunk) => normalizedSelection(chunk.content).includes(normalized)) ??
    chunks.find((chunk) => chunk.content.includes(text)) ??
    chunks.find((chunk) => normalizedSelection(chunk.content).includes(normalized));
  if (exact) return exact;
  // Cross-chunk / duplicate-text fallback: pick the chunk with the longest
  // overlap with the selection so we anchor on the best single match.  Returns
  // undefined when there is no overlap at all — the caller then degrades to
  // whole-file context with the selection attached as an unverified hint.
  const pool = candidates.length ? candidates : chunks;
  let bestChunk: FileTextChunk | undefined;
  let bestScore = 0;
  for (const chunk of pool) {
    const score = overlapLength(normalizedSelection(chunk.content), normalized);
    if (score > bestScore) {
      bestScore = score;
      bestChunk = chunk;
    }
  }
  return bestScore > 0 ? bestChunk : undefined;
}


const terminalDocumentJobStatuses = new Set<DocumentJobStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const retryableDocumentJobStatuses = new Set<DocumentJobStatus>([
  "failed",
  "cancelled",
  "interrupted",
]);


function isDocumentJobTerminal(status?: DocumentJobStatus) {
  return status !== undefined && terminalDocumentJobStatuses.has(status);
}


function documentJobStatusLabel(status: DocumentJobStatus) {
  switch (status) {
    case "queued":
      return translateUi("等待执行", "Waiting to run");
    case "running":
      return translateUi("处理中", "Processing");
    case "completed":
      return translateUi("已完成", "Completed");
    case "failed":
      return translateUi("失败", "Failed");
    case "cancelled":
      return translateUi("已取消", "Canceled");
    case "interrupted":
      return translateUi("已中断", "Interrupted");
  }
}


function documentJobEventSummary(event: DocumentJobEvent) {
  const stage = typeof event.payload.stage === "string" ? event.payload.stage : undefined;
  const progress = typeof event.payload.progress === "number" ? event.payload.progress : undefined;
  const errorCode = typeof event.payload.error_code === "string" ? event.payload.error_code : undefined;
  const fields = [stage, progress === undefined ? undefined : `${progress}%`, errorCode].filter(
    (value): value is string => Boolean(value),
  );
  return fields.length ? fields.join(" · ") : translateUi("已持久化", "Saved");
}


function formatEventTime(value: string) {
  const time = new Date(value);
  return Number.isNaN(time.valueOf())
    ? value
    : time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}


function formatFileSize(value: number) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}


function ChunkText({
  chunks,
  activeChunkId,
  onSelect,
}: {
  chunks: FileTextChunk[];
  activeChunkId?: string;
  onSelect: (chunk: FileTextChunk, text: string) => void;
}) {
  function capture(chunk: FileTextChunk, event: ReactMouseEvent<HTMLElement>) {
    const selection = window.getSelection()?.toString().trim() ?? "";
    if (selection && event.currentTarget.contains(window.getSelection()?.anchorNode ?? null)) {
      onSelect(chunk, selection);
    }
  }
  return (
    <div className="mx-auto max-w-3xl px-8 py-10 sm:px-12">
      {chunks.map((chunk) => (
        <article
          className={cn(
            "scroll-mt-24 border-l-2 border-transparent py-3 pl-5 text-[15px] leading-8 transition-colors",
            activeChunkId === chunk.id && "border-primary bg-primary/5",
          )}
          data-chunk-id={chunk.id}
          data-locator={chunk.locator}
          id={`chunk-${chunk.id}`}
          key={chunk.id}
          onMouseUp={(event) => capture(chunk, event)}
        >
          <div className="whitespace-pre-wrap">{chunk.content}</div>
        </article>
      ))}
    </div>
  );
}


export function DocumentLearningPage() {
  const { fileId, workspaceId } = useParams();
  return <DocumentLearningWorkspace key={JSON.stringify([workspaceId, fileId])} />;
}

interface ReaderSelection {
  text: string;
  locator: Record<string, unknown>;
  knownChunk?: FileTextChunk;
}

function ReaderGraphDialog({ fileId, workspaceId, mark, onClose }: {
  fileId: string;
  workspaceId: string;
  mark: ReaderMark;
  onClose: () => void;
}) {
  useUiLocale();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [graphId, setGraphId] = useState("");
  const [nodeId, setNodeId] = useState("");
  const graphs = useQuery({ queryKey: workspaceQueryKey(workspaceId, "graphs"), queryFn: listGraphs });
  const graph = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graph", graphId),
    queryFn: () => getGraph(graphId),
    enabled: Boolean(graphId),
  });
  const link = useMutation({
    mutationFn: (practice: boolean) => linkNodeResource(graphId, nodeId, {
      resource_kind: "file",
      file_id: fileId,
      locator: "page:" + mark.page,
      page_start: mark.page,
      page_end: mark.page,
      fragment_label: Array.from(mark.text || mark.note || translateUi("论文批注", "Paper annotations")).slice(0, 240).join(""),
      reason: Array.from(mark.note ?? "").slice(0, 500).join(""),
      source: "user",
      status: "confirmed",
    }).then(() => ({ practice, nodeId })),
    onSuccess: async ({ practice, nodeId: linkedNodeId }) => {
      await client.invalidateQueries({ queryKey: ["graph-node-resources", graphId, nodeId] });
      await client.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "material-reading-summary", fileId) });
      toast.success("已关联学习图谱");
      onClose();
      if (practice) {
        const query = new URLSearchParams({ tab: "free", node: linkedNodeId, material: "1", file: fileId });
        navigate(`/w/${workspaceId}/practice?${query}`);
      }
    },
  });
  const error = graphs.error ?? graph.error ?? link.error;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !link.isPending) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>关联到学习图谱</DialogTitle>
          <DialogDescription>{translateUi("第", "No. ")} {mark.page} 页 · {mark.note}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (graphId && nodeId && !link.isPending) link.mutate(false);
        }}>
          <label className="grid gap-1 text-sm">学习图谱
            <select className="rounded border bg-background p-2" value={graphId} disabled={link.isPending} onChange={(event) => {
              setGraphId(event.target.value);
              setNodeId("");
              link.reset();
            }}>
              <option value="">{graphs.isPending ? "正在加载图谱…" : "选择学习图谱"}</option>
              {graphs.data?.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">图谱节点
            <select className="rounded border bg-background p-2" value={nodeId} disabled={!graph.data || link.isPending} onChange={(event) => setNodeId(event.target.value)}>
              <option value="">{graphId && graph.isFetching ? "正在加载节点…" : "选择图谱节点"}</option>
              {graph.data?.nodes.map((node) => <option key={node.id} value={node.id}>{node.label}</option>)}
            </select>
          </label>
          {error ? <p role="alert" className="text-sm text-destructive">{error.message}</p> : null}
          <DialogFooter>
            {readerVocabularyContext(mark) ? (
              <Button data-reader-practice-handoff type="button" variant="outline" disabled={!graphId || !nodeId || link.isPending}
                onClick={() => link.mutate(true)}>
                {translateUi("关联并去原文练习", "Link and practice with source")}
              </Button>
            ) : null}
            <Button type="submit" disabled={!nodeId || link.isPending}>{link.isPending ? "正在关联…" : "确认关联"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DocumentLearningWorkspace() {
  useUiLocale();
  const isPhone = useIsPhoneViewport();
  const { fileId = "", workspaceId = "" } = useParams();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const readerMainRef = useRef<HTMLElement>(null);
  const activeChunkId = searchParams.get("chunk") ?? undefined;
  const citationLocator = searchParams.get("locator") ?? "";
  const requestedMark = searchParams.get("mark") ?? "";
  const handledMark = useRef("");
  const interruptedMark = useRef("");
  const [markNotice, setMarkNotice] = useState<string>();
  function interruptMarkNavigation() {
    if (requestedMark && handledMark.current !== requestedMark) interruptedMark.current = requestedMark;
  }
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const jobId = searchParams.get("job") ?? "";
  const chatSessionId = searchParams.get("chat") ?? "";
  // 阅读选区只是临时状态；只有用户明确点击“询问 AI”后才会成为对话引用。
  const [selected, setSelected] = useState<ReaderSelection | null>(null);
  const selectedSnapshotRef = useRef<ReaderSelection | null>(null);
  if (selected && selected.text.trim()) {
    selectedSnapshotRef.current = selected;
  }
  const [attachedSelections, setAttached] = useState<PendingDocumentSelection[]>([]);
  const [readerQuestionSeed, setReaderQuestionSeed] = useState<{ id: string; text: string; insertMode?: "append" }>();
  const [branchSelection, setBranchSelection] = useState<PendingDocumentSelection | null>(null);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const initialCachedPageRef = useRef<CachedPdfPageEntry | null | undefined>(undefined);
  if (initialCachedPageRef.current === undefined) {
    initialCachedPageRef.current = readCachedPdfPageEntry(fileId);
  }
  const [pageNumber, setPageNumber] = useState(() => initialCachedPageRef.current?.page ?? 1);
  const pageNumberRef = useRef(pageNumber);
  pageNumberRef.current = pageNumber;
  const initialPageFraction = normalizePdfPageFraction(initialCachedPageRef.current?.fraction) ?? 0;
  const pageFractionRef = useRef(initialPageFraction);
  const [restoreJumpTo, setRestoreJumpTo] = useState<{ fraction: number } | undefined>(() =>
    initialPageFraction > 0 ? { fraction: initialPageFraction } : undefined,
  );
  const { marks, saveMarks, highlightsByPage, toggleBookmark, saveNote } = useReaderMarks(workspaceId, fileId);
  const [jumpTo, setJumpTo] = useState<{ rect?: PdfPageRect; fraction?: number }>();
  const [noteDraft, setNoteDraft] = useState<ReaderNoteDraft>();
  const [graphMark, setGraphMark] = useState<ReaderMark>();
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [readingReady, setReadingReady] = useState(false);
  const pageChosen = useRef(false);
  const [visitedPages, setVisitedPages] = useState<string[]>([]);
  const [jobEventsExpanded, setJobEventsExpanded] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineSearch, setOutlineSearch] = useState("");
  const [pdfOutline, setPdfOutline] = useState<PdfOutlineEntry[]>([]);
  const [thumbnailsOpen, setThumbnailsOpen] = useState(false);
  const [thumbnailHost, setThumbnailHost] = useState<HTMLDivElement | null>(null);
  const initialPanel = searchParams.get("panel");
  const [desktopToolsOpen, setDesktopToolsOpen] = useState(initialPanel === "chat");
  const [mobilePane, setMobilePane] = useState<"outline" | "reader" | "chat">(initialPanel === "chat" ? "chat" : "reader");
  const [mobileOutlineSheetOpen, setMobileOutlineSheetOpen] = useState(false);
  const [mobileMarksSheetOpen, setMobileMarksSheetOpen] = useState(false);
  const [mobileAiSheetOpen, setMobileAiSheetOpen] = useState(initialPanel === "chat");
  const [mobileAiSnapIndex, setMobileAiSnapIndex] = useState(0);
  const [mobileSelectionActive, setMobileSelectionActive] = useState(false);
  const [selectionMenu, setSelectionMenu] = useState<DOMRect | null>(null);
  const selectionToolbar = useRef<HTMLDivElement>(null);
  const previewSource = searchParams.get("fromPreview");
  const workspacePrefix = `/w/${encodeURIComponent(workspaceId)}/`;
  const returnToPreview = previewSource?.startsWith(workspacePrefix) && !previewSource.includes("\\") ? previewSource : null;
  const returnToLibrary = () => {
    if (isPhoneViewport()) {
      markMobileBackNavigation();
      if (returnToPreview) {
        navigate(returnToPreview, { replace: true, preventScrollReset: true });
        return;
      }
      if (searchParams.has("fromLibrary")) {
        const fromLibraryParams = new URLSearchParams(searchParams.get("fromLibrary") ?? "");
        fromLibraryParams.delete("preview");
        const cleanSearch = fromLibraryParams.size ? `?${fromLibraryParams}` : "";
        navigate({ pathname: `${workspacePrefix}sources`, search: cleanSearch }, { replace: true, preventScrollReset: true });
        return;
      }
      navigate(getMobileParentTabPath(location.pathname) ?? `${workspacePrefix}sources`, { replace: true, preventScrollReset: true });
      return;
    }
    if (returnToPreview) navigate(returnToPreview, { replace: true, preventScrollReset: true });
    else navigate({ pathname: `${workspacePrefix}sources`, search: searchParams.get("fromLibrary") ?? "" }, { replace: searchParams.has("fromLibrary"), preventScrollReset: true });
  };
  useEscapeKey((Boolean(returnToPreview) || searchParams.has("fromLibrary")) && !selectionMenu, () => {
    if (document.fullscreenElement) return;
    if (isPhoneViewport()) {
      if (mobileOutlineSheetOpen) setMobileOutlineSheetOpen(false);
      else if (mobileMarksSheetOpen) setMobileMarksSheetOpen(false);
      else if (mobileAiSheetOpen) setMobileAiSheetOpen(false);
      else returnToLibrary();
      return;
    }
    if (desktopToolsOpen || mobilePane === "chat") {
      setDesktopToolsOpen(false);
      setMobilePane("reader");
    } else returnToLibrary();
  });
  useLayoutEffect(() => {
    const menu = selectionToolbar.current;
    if (isPhone || !selectionMenu || !menu) return;
    const padding = 8;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? window.innerWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    const above = selectionMenu.top - menu.offsetHeight - padding;
    const x = selectionMenu.left + (selectionMenu.width - menu.offsetWidth) / 2;
    const y = above >= top + padding ? above : selectionMenu.bottom + padding;
    menu.style.left = `${Math.max(left + padding, Math.min(x, right - menu.offsetWidth - padding))}px`;
    menu.style.top = `${Math.max(top + padding, Math.min(y, bottom - menu.offsetHeight - padding))}px`;
    const close = () => setSelectionMenu(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    const onPointerDown = (event: PointerEvent) => {
      const inReadingMenu = event.target instanceof Element && event.target.closest("[data-reader-english-menu]");
      if (!menu.contains(event.target as Node) && !inReadingMenu) close();
    };
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    viewport?.addEventListener("resize", close);
    return () => {
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
      viewport?.removeEventListener("resize", close);
    };
  }, [isPhone, selectionMenu]);
  const [embeddedImages, setEmbeddedImages] = useState<Array<{ id: string; blob: Blob; filename: string; locator: Record<string, unknown> }>>([]);
  const [dismissedBranches, setDismissedBranches] = useState<string[]>([]);
  const conceptBranchesKey = workspaceQueryKey(workspaceId, "sessions", "document-concept-branches", fileId);
  const savedBranches = useQuery({
    queryKey: conceptBranchesKey,
    queryFn: ({ signal }) => listDocumentConceptBranches(fileId, { signal }),
    enabled: Boolean(fileId),
  });
  const conceptBranches = (savedBranches.data ?? [])
    .map((branch) => branch.id)
    .filter((id) => !dismissedBranches.includes(id));

  function setActiveJobId(nextJobId: string) {
    const next = new URLSearchParams(searchParams);
    if (nextJobId) {
      next.set("job", nextJobId);
    } else {
      next.delete("job");
    }
    setSearchParams(next);
  }

  function setChatSessionId(nextSessionId: string) {
    const next = new URLSearchParams(searchParams);
    if (nextSessionId) {
      next.set("chat", nextSessionId);
    } else {
      next.delete("chat");
    }
    setSearchParams(next, { replace: true });
  }

  const files = useQuery({ queryKey: workspaceQueryKey(workspaceId, "files"), queryFn: () => listFiles() });
  const file = files.data?.find((item) => item.id === fileId);
  useEffect(() => {
    if (!workspaceId || !fileId) return;
    if (!files.isPending && !file) {
      clearLastWorkspaceRouteIfMatches(workspaceId, `/w/${workspaceId}/documents/${fileId}`);
    }
  }, [workspaceId, fileId, files.isPending, file]);
  const isPdf = Boolean(file && resolveFilePreviewKind(file.original_name, file.mime_type) === "pdf");
  const readingState = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "material-reading-summary", fileId),
    queryFn: () => getMaterialReadingSummary("file", fileId),
    enabled: isPdf,
    retry: false,
  });
  useEffect(() => {
    if (readingReady || (!readingState.isSuccess && !readingState.isError)) return;
    const state = readingState.data?.state;
    const savedPage = state?.last_location.page;
    const savedFraction = normalizePdfPageFraction(
      (state?.last_location as { fraction?: unknown } | undefined)?.fraction,
    );
    const remoteUpdatedAt = state?.last_read_at ? Date.parse(state.last_read_at) : Number.NaN;
    const localCached = initialCachedPageRef.current ?? null;
    const remoteIsNewer =
      !localCached ||
      (Number.isFinite(remoteUpdatedAt) && remoteUpdatedAt > localCached.updatedAt);
    if (
      !pageChosen.current &&
      !activeChunkId &&
      !citationLocator &&
      remoteIsNewer &&
      typeof savedPage === "number" &&
      Number.isSafeInteger(savedPage) &&
      savedPage > 0
    ) {
      setPageNumber(savedPage);
      pageFractionRef.current = savedFraction ?? 0;
      setRestoreJumpTo(
        savedFraction !== undefined && savedFraction > 0
          ? { fraction: savedFraction }
          : undefined,
      );
      writeCachedPdfPageEntry(fileId, savedPage, {
        fraction: savedFraction,
        updatedAt: Number.isFinite(remoteUpdatedAt) ? remoteUpdatedAt : Date.now(),
      });
    }
    setVisitedPages(state?.visited_locations ?? []);
    setReadingReady(true);
  }, [readingReady, readingState.isSuccess, readingState.isError, readingState.data, activeChunkId, citationLocator, fileId]);
  const changeReaderPage = useLatestCallback((page: number) => {
    pageChosen.current = true;
    pageFractionRef.current = 0;
    setRestoreJumpTo(undefined);
    setPageNumber(page);
    writeCachedPdfPageEntry(fileId, page, { fraction: 0 });
    setSelectionMenu(null);
    setJumpTo(undefined);
  });
  const handleVisiblePdfPageChange = useLatestCallback((page: number, fraction?: number) => {
    pageChosen.current = true;
    let resolvedFraction = normalizePdfPageFraction(fraction);
    if (resolvedFraction === undefined) {
      const surfaceEl = readerMainRef.current?.querySelector<HTMLElement>(
        ".document-pdf-surface--continuous",
      );
      if (surfaceEl && Number(surfaceEl.dataset.pdfPage) === page) {
        resolvedFraction = normalizePdfPageFraction(Number(surfaceEl.dataset.pdfPageFraction));
      }
    }
    const nextFraction = resolvedFraction ?? 0;
    pageFractionRef.current = nextFraction;
    setRestoreJumpTo(undefined);
    setPageNumber(page);
    writeCachedPdfPageEntry(fileId, page, { fraction: nextFraction });
    setSelectionMenu(null);
    setJumpTo(undefined);
  });
  useEffect(() => {
    if (!isPdf || !fileId) return;
    const readLivePosition = () => {
      let page = pageNumberRef.current;
      let fraction = pageFractionRef.current;
      const surfaceEl = readerMainRef.current?.querySelector<HTMLElement>(
        ".document-pdf-surface--continuous",
      );
      if (surfaceEl) {
        const domPage = Number(surfaceEl.dataset.pdfPage);
        const domFraction = normalizePdfPageFraction(Number(surfaceEl.dataset.pdfPageFraction));
        if (Number.isSafeInteger(domPage) && domPage > 0) {
          page = domPage;
          if (domFraction !== undefined) fraction = domFraction;
        }
      }
      return { page, fraction };
    };
    const flushPage = () => {
      if (!pageChosen.current && !readingReady && initialCachedPageRef.current === null) return;
      const { page, fraction } = readLivePosition();
      pageFractionRef.current = fraction;
      writeCachedPdfPageEntry(fileId, page, { fraction });
    };
    const onPositionChange = (event: Event) => {
      const main = readerMainRef.current;
      if (!main || !(event.target instanceof Node) || !main.contains(event.target)) return;
      const detail = (event as CustomEvent<{ page?: number; fraction?: number; flush?: boolean }>).detail;
      if (!detail || typeof detail.page !== "number" || !Number.isSafeInteger(detail.page) || detail.page <= 0) {
        return;
      }
      const nextFraction = normalizePdfPageFraction(detail.fraction) ?? 0;
      pageChosen.current = true;
      pageFractionRef.current = nextFraction;
      setRestoreJumpTo(undefined);
      writeCachedPdfPageEntry(fileId, detail.page, { fraction: nextFraction });
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") {
        flushPage();
      }
    };
    document.addEventListener(PDF_POSITION_CHANGE_EVENT, onPositionChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushPage);
    return () => {
      document.removeEventListener(PDF_POSITION_CHANGE_EVENT, onPositionChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushPage);
    };
  }, [fileId, isPdf, readingReady]);
  const chooseReaderPage = useLatestCallback((page: number) => {
    changeReaderPage(page);
    setMobilePane("reader");
    setMobileOutlineSheetOpen(false);
  });
  useEffect(() => {
    if (!fileId) return;
    const pending = workspaceContextBridge.consumePendingNavigation(fileId);
    const applyNavigation = (request: { page?: number; locator?: string }) => {
      const nextPage = request.page;
      if (typeof nextPage === "number" && Number.isSafeInteger(nextPage) && nextPage > 0) {
        chooseReaderPage(nextPage);
        setJumpTo(undefined);
      }
      setDesktopToolsOpen(false);
      setMobilePane("reader");
    };
    if (pending) applyNavigation(pending);
    return workspaceContextBridge.subscribeNavigateResource((request) => {
      if (request.fileId === fileId) applyNavigation(request);
    });
  }, [chooseReaderPage, fileId]);
  useEffect(() => {
    if (!isPdf || !readingReady || !pdfPageCount) return;
    if (pageNumber > pdfPageCount) {
      setPageNumber(pdfPageCount);
      pageFractionRef.current = 0;
      writeCachedPdfPageEntry(fileId, pdfPageCount, { fraction: 0 });
      return;
    }
    const unit = "page:" + pageNumber;
    const timer = window.setTimeout(() => {
      setVisitedPages((current) => current.includes(unit) ? current : [...current, unit]);
      void updateMaterialReadingState("file", fileId, {
        last_location: {
          page: pageNumber,
          total_pages: pdfPageCount,
          ...(pageFractionRef.current > 0 ? { fraction: pageFractionRef.current } : {}),
        },
        visited_unit: unit,
        total_units: pdfPageCount,
      }).catch(() => undefined);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [fileId, isPdf, pageNumber, pdfPageCount, readingReady]);
  const chunks = useQuery({
    queryKey: ["file-chunks", fileId],
    queryFn: () => listFileChunks(fileId),
    enabled: Boolean(fileId),
  });
  const revisions = useQuery({
    queryKey: ["document-revisions", fileId],
    queryFn: () => listDocumentRevisions(fileId),
    enabled: Boolean(fileId),
  });
  useEffect(() => {
    if (!requestedMark || handledMark.current === requestedMark || !file) return;
    if (!isPdf) {
      handledMark.current = requestedMark;
      setMarkNotice(translateUi("当前资料不支持 PDF 词句定位。", "This source does not support PDF vocabulary navigation."));
      return;
    }
    const metadataFailed = files.isError || revisions.isError;
    if (!metadataFailed && (!pdfPageCount || files.isFetching || revisions.isFetching)) {
      setMarkNotice(translateUi("正在核对词句原文…", "Checking the vocabulary source..."));
      return;
    }
    handledMark.current = requestedMark;
    if (interruptedMark.current === requestedMark || activeChunkId || citationLocator) {
      setMarkNotice(translateUi("已保留当前阅读位置，可在阅读标记中手动定位词句。", "Your current reading position was kept. Locate the note manually in reading marks."));
      return;
    }
    const result = metadataFailed ? { status: "unverified" as const } : resolveReaderMarkLink(file, marks, requestedMark, pdfPageCount, revisions.data ?? []);
    if (result.status !== "ready") {
      const notice = result.status === "unverified"
        ? translateUi("词句来源版本暂不可核对，请在原文中手动定位。", "The note's source revision cannot be verified. Locate it manually in the source.")
        : result.status === "out-of-range"
          ? translateUi("词句页码超出当前原文范围，未自动跳转。", "The saved page is outside the current source. No automatic jump was made.")
          : translateUi("词句标记不存在或无法唯一定位，未自动跳转。", "The note is missing or ambiguous. No automatic jump was made.");
      setMarkNotice(notice);
      return;
    }
    changeReaderPage(result.mark.page);
    setJumpTo(result.rect ? { rect: result.rect } : undefined);
    setMobilePane("reader");
    setDesktopToolsOpen(false);
    setMarkNotice(result.rect ? undefined : translateUi("已回到原文页；保存的坐标不可用。", "The source page is open; saved coordinates are unavailable."));
  }, [requestedMark, file, isPdf, pdfPageCount, files.isFetching, files.isError, revisions.isFetching, revisions.isError, revisions.data, marks, activeChunkId, citationLocator, changeReaderPage]);
  const providers = useQuery({ queryKey: ["providers"], queryFn: listProviders });
  const [previewError, setPreviewError] = useState<Error | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  useEffect(() => { setPreviewError(null); setPreviewAttempt(0); }, [fileId]);
  const job = useQuery({
    queryKey: ["document-job", jobId],
    queryFn: () => getDocumentJob(jobId),
    enabled: Boolean(jobId),
    refetchInterval: (state) =>
      adaptivePollInterval(
        isDocumentJobTerminal(state.state.data?.status)
          ? false
          : 800,
      ),
  });
  const jobEvents = useQuery({
    queryKey: ["document-job-events", jobId],
    queryFn: () => listDocumentJobEvents(jobId),
    enabled: Boolean(jobId && job.data?.file_id === fileId),
    refetchInterval: () => adaptivePollInterval(isDocumentJobTerminal(job.data?.status) ? false : 800),
  });
  const transcriptions = useQuery({
    queryKey: ["audio-transcriptions", fileId],
    queryFn: () => listAudioTranscriptions(fileId),
    enabled: Boolean(fileId && (file?.mime_type.startsWith("audio/") || /\.(mp3|m4a|wav|webm|ogg|flac|aac)$/iu.test(file?.original_name ?? ""))),
    refetchInterval: (query) =>
      adaptivePollInterval(["queued", "running"].includes(query.state.data?.[0]?.status ?? "") ? 1_000 : false),
  });
  const transcriptionProviders = (providers.data ?? []).filter((provider) =>
    provider.enabled &&
    provider.remote_capability &&
    provider.provider_type === "openai_compatible_transcription",
  );
  const storedTranscriptionProvider = transcriptionProviders.find((provider) => {
    const modelId = providerCapabilityString(
      provider,
      "default_transcription_model_id",
    );
    return Boolean(modelId && !isRealtimeTranscriptionModel(modelId));
  });
  const realtimeOnlyTranscription =
    transcriptionProviders.length > 0 && !storedTranscriptionProvider;

  useEffect(() => {
    if (!jobId || job.data?.status === undefined) return;
    setJobEventsExpanded(false);
  }, [job.data?.status, jobId]);

  useEffect(() => {
    if (job.data?.status !== "completed" || job.data.file_id !== fileId) return;
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") });
    void queryClient.invalidateQueries({ queryKey: ["file-chunks", fileId] });
    void queryClient.invalidateQueries({ queryKey: ["document-revisions", fileId] });
    void queryClient.invalidateQueries({ queryKey: ["document-job-events", jobId] });
    // Re-indexing invalidates the stored chunk_id anchor; clear the selection
    // so a stale chunk_id is never sent (the user must re-select for the new
    // revision, which now degrades gracefully instead of erroring).
    setSelected(null);
    setAttached([]);
    setBranchSelection(null);
    setSelectionMenu(null);
    setMobileSelectionActive(false);
  }, [workspaceId, fileId, job.data?.file_id, job.data?.status, jobId, queryClient]);

  const mobileSelection = useMobileReaderSelection({
    enabled: isPhone && Boolean(file),
    containerRef: readerMainRef,
    chunks: chunks.data ?? [],
    isPdf,
    currentPage: pageNumber,
    currentSelection: selected,
    onSelect: (detected) => {
      selectedSnapshotRef.current = detected;
      setSelected(detected);
      setSelectionCopied(false);
      setSelectionMenu(null);
      setMobileSelectionActive(true);
    },
    onClear: () => {
      setMobileSelectionActive(false);
    },
  });

  useEffect(() => {
    if (job.data?.status !== "completed" || job.data.file_id !== fileId) return;
    selectedSnapshotRef.current = null;
    mobileSelection.clearSnapshot();
  }, [fileId, job.data?.file_id, job.data?.status, mobileSelection]);

  const activeChunk = chunks.data?.find((item) => item.id === activeChunkId);
  useEffect(() => {
    const page = pageForChunk(activeChunk) ?? Number(citationLocator.match(/(?:第\s*(\d+)\s*页|\b(?:p(?:age)?)[.=: ]*\s*(\d+))/i)?.slice(1).find(Boolean));
    if (Number.isSafeInteger(page) && page > 0) {
      setPageNumber(page);
      pageFractionRef.current = 0;
      setRestoreJumpTo(undefined);
      if (isPdf) writeCachedPdfPageEntry(fileId, page, { fraction: 0 });
    }
    if (activeChunkId) {
      requestAnimationFrame(() =>
        document.getElementById(`chunk-${activeChunkId}`)?.scrollIntoView({ block: "center" }),
      );
    }
  }, [activeChunk, activeChunkId, citationLocator, fileId, isPdf]);

  function getActiveSelection(): ReaderSelection | null {
    return selected ?? selectedSnapshotRef.current ?? mobileSelection.getSnapshot();
  }

  function resolveSelection() {
    const activeSelection = getActiveSelection();
    if (!activeSelection || !file) return null;
    if (Array.from(activeSelection.text).length > 50_000) {
      toast.error("选区超过 50,000 字符，请缩小范围后再询问。");
      return null;
    }
    const page = typeof activeSelection.locator.page === "number" ? activeSelection.locator.page : undefined;
    const chunk = activeSelection.knownChunk ?? chunkForSelection(activeSelection.text, chunks.data ?? [], page);
    const revisionId = chunk?.document_revision_id ?? revisions.data?.[0]?.id;
    if (!revisionId) {
      toast.error("该选区还未关联到已索引的原文，请先建立索引。");
      return null;
    }
    const evidence: PendingDocumentSelection = {
      file_id: file.id,
      document_revision_id: revisionId,
      chunk_id: chunk?.id ?? null,
      locator: { ...chunk?.locator_json, ...activeSelection.locator },
      locator_label: chunk?.locator ?? (page ? "第 " + page + " 页" : ""),
      selected_text: activeSelection.text,
    };
    return { evidence, chunk };
  }

  const selectDocumentText = useLatestCallback((
    text: string,
    locatorHint?: Record<string, unknown>,
    firstLineRect?: DOMRect,
    knownChunk?: FileTextChunk,
  ) => {
    if (!text.trim()) return;
    const nextSelection = { text, locator: locatorHint ?? {}, knownChunk };
    selectedSnapshotRef.current = nextSelection;
    setSelected(nextSelection);
    setSelectionCopied(false);
    if (isPhoneViewport()) {
      setSelectionMenu(null);
      setMobileSelectionActive(true);
      return;
    }
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    setSelectionMenu(firstLineRect ?? range?.getBoundingClientRect?.() ?? null);
  });

  const addEmbeddedImage = useLatestCallback(
    (image: { blob: Blob; filename: string; locator: Record<string, unknown> }) =>
      setEmbeddedImages((current) => [...current, { id: createUuid(), ...image }]),
  );

  function cancelMobileSelection() {
    window.getSelection()?.removeAllRanges();
    selectedSnapshotRef.current = null;
    mobileSelection.clearSnapshot();
    setMobileSelectionActive(false);
    setSelected(null);
    setSelectionMenu(null);
  }

  function attachSelectionToChat(
    translate = false,
    englishAction?: EnglishReadingAction,
    customPrompt?: string,
  ) {
    const resolved = resolveSelection();
    if (!resolved) return;
    if (document.fullscreenElement?.matches('.file-preview-canvas[data-preview-kind="pdf"]')) void document.exitFullscreen?.().catch(() => toast.error(translateUi("无法退出全屏，请手动退出后查看对话", "Exit fullscreen manually to view the conversation.")));
    const evidence = resolved.evidence;
    if (customPrompt) {
      setReaderQuestionSeed({ id: createUuid(), text: customPrompt });
    } else if (translate) {
      setReaderQuestionSeed({ id: createUuid(), text: "请将所引用的论文原文翻译为中文，保留专业术语和原意。" });
    }
    if (englishAction) {
      const text = englishReadingQuestion(englishAction, evidence.selected_text, resolved.chunk?.content);
      if (!text) return;
      setReaderQuestionSeed({ id: createUuid(), text, insertMode: "append" });
    }
    const sameSelection = (item: PendingDocumentSelection) => item.locator.page === evidence.locator.page && item.chunk_id === evidence.chunk_id && item.selected_text === evidence.selected_text;
    setAttached((current) => englishAction
      ? [evidence, ...current.filter((item) => !sameSelection(item))]
      : current.some(sameSelection) ? current : [...current, evidence]);
    setSelectionMenu(null);
    setMobileSelectionActive(false);
    if (isPhoneViewport()) {
      window.getSelection()?.removeAllRanges();
      setMobileAiSnapIndex(0);
      setMobileAiSheetOpen(true);
    } else {
      setMobilePane("chat");
      setDesktopToolsOpen(true);
    }
  }

  async function copySelection() {
    const activeSelection = getActiveSelection();
    if (!activeSelection) return;
    try {
      await navigator.clipboard.writeText(activeSelection.text);
      setSelectionCopied(true);
    } catch {
      toast.error("复制失败，请使用 Ctrl+C 复制选中文字");
    }
  }

  function markSelection(kind: ReaderMark["kind"]) {
    const activeSelection = getActiveSelection();
    if (!activeSelection) return;
    const mark = createSelectionMark(kind, activeSelection.text, activeSelection.locator);
    if (!mark) return;
    if (kind === "note") {
      setNoteDraft({ mark, isNew: true });
      setSelectionMenu(null);
      setMobileSelectionActive(false);
    } else if (kind === "bookmark" ? toggleBookmark(mark.page, mark.text) : saveMarks(current => [...current, mark])) {
      setSelectionMenu(null);
      setMobileSelectionActive(false);
      if (isPhoneViewport()) {
        window.getSelection()?.removeAllRanges();
        if (kind === "highlight") toast.success(translateUi("已高亮选中内容", "Selection highlighted"));
      }
    }
  }

  function goToMark(mark: ReaderMark) {
    changeReaderPage(mark.page);
    setMobilePane("reader");
    setMobileMarksSheetOpen(false);
    setMobileOutlineSheetOpen(false);
    setJumpTo({ rect: mark.rects[0] });
  }

  function noteEnglishVocabulary() {
    if (!selected || !file) return;
    const resolved = resolveSelection();
    if (!resolved) return;
    const mark = createReaderVocabularyMark(selected.text, selected.locator, {
      content: resolved.chunk?.content,
      title: file.original_name,
      documentRevisionId: resolved.evidence.document_revision_id,
      chunkId: resolved.evidence.chunk_id,
    });
    if (!mark) return;
    setNoteDraft({ mark, isNew: true });
    setSelectionMenu(null);
  }

  async function openConceptBranch() {
    const resolved = resolveSelection();
    if (!resolved || !file) return;
    if (document.fullscreenElement?.matches('.file-preview-canvas[data-preview-kind="pdf"]')) await document.exitFullscreen?.();
    const { evidence: pendingSelection, chunk } = resolved;
    let parentSessionId = chatSessionId;
    if (!parentSessionId) {
      const created = await createSession({
        title: `阅读 ${file.original_name}`,
        memory_enabled: false,
      });
      parentSessionId = created.id;
      setChatSessionId(created.id);
    }
    const branch = await createConceptBranch(parentSessionId, {
      title: pendingSelection.selected_text.slice(0, 80),
      document_selection: {
        file_id: pendingSelection.file_id,
        document_revision_id: pendingSelection.document_revision_id,
        chunk_id: pendingSelection.chunk_id,
        locator: pendingSelection.locator,
        selected_text: pendingSelection.selected_text,
        selected_text_hash: await sha256(pendingSelection.selected_text),
      },
      selected_sentence: pendingSelection.selected_text,
      surrounding_text: chunk?.content.slice(0, 8_000) ?? "",
      source_title: file.original_name,
    });
    await queryClient.cancelQueries({ queryKey: conceptBranchesKey, exact: true });
    cacheCreatedSession(queryClient, workspaceId, branch);
    queryClient.setQueryData<Session[]>(conceptBranchesKey, (current) => [
      ...(current ?? []).filter((item) => item.id !== branch.id), branch,
    ]);
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "sessions") });
    setSelectionMenu(null);
    setBranchSelection(pendingSelection);
  }

  const transcription = useMutation({
    mutationFn: () => {
      if (!storedTranscriptionProvider) {
        throw new Error(
          realtimeOnlyTranscription
            ? "当前 ASR 模型仅支持实时听写。文件转写需在 Provider 管理中选择非 realtime 模型。"
            : "没有可用的文件转写 ASR Provider，请先在 Provider 管理中配置。",
        );
      }
      return transcribeAudioFile(fileId, {
        provider_id: storedTranscriptionProvider.id,
        model_id: providerCapabilityString(
          storedTranscriptionProvider,
          "default_transcription_model_id",
        ),
      });
    },
    onSuccess: () => {
      toast.success("音频转写已完成");
    },
    onError: (error) => {
      if (
        error instanceof ApiError &&
        error.code === "stored_transcription_model_required"
      ) {
        toast.error("当前 ASR 模型仅支持实时听写", {
          description: "请在 Provider 管理中选择支持文件转写的非 realtime 模型。",
        });
        return;
      }
      toast.error(error.message);
    },
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: ["audio-transcriptions", fileId],
      }),
  });

  const startJob = useMutation({
    mutationFn: () => createDocumentJob(fileId, `document-${createUuid()}`),
    onSuccess: (created) => {
      setActiveJobId(created.id);
      queryClient.setQueryData(["document-job", created.id], created);
      toast.success("文档处理任务已创建");
    },
    onError: (error) => toast.error(error.message),
  });
  const retryJob = useMutation({
    mutationFn: () => retryDocumentJob(jobId),
    onSuccess: (retried) => {
      setActiveJobId(retried.id);
      queryClient.setQueryData(["document-job", retried.id], retried);
      void queryClient.invalidateQueries({ queryKey: ["document-job-events", retried.id] });
      toast.success("已从失败阶段重新排队");
    },
    onError: (error) => toast.error(error.message),
  });
  const cancelJob = useMutation({
    mutationFn: () => cancelDocumentJob(jobId),
    onSuccess: (cancelled) => {
      setActiveJobId(cancelled.id);
      queryClient.setQueryData(["document-job", cancelled.id], cancelled);
      void queryClient.invalidateQueries({ queryKey: ["document-job-events", cancelled.id] });
      if (cancelled.status === "cancelled") {
        toast.success("文档处理任务已取消");
      } else {
        toast.message(`任务当前状态为${documentJobStatusLabel(cancelled.status)}`);
      }
    },
    onError: (error) => toast.error(error.message),
  });

  function focusHit(hit: DocumentQueryHit) {
    const next = new URLSearchParams(searchParams);
    next.set("chunk", hit.chunk_id);
    setSearchParams(next);
    const page = hit.locator_json.page;
    if (typeof page === "number") changeReaderPage(page);
    if (isPhoneViewport()) {
      setMobileOutlineSheetOpen(false);
      requestAnimationFrame(() =>
        document.getElementById(`chunk-${hit.chunk_id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }),
      );
    }
  }

  const fallbackHeader = (
    <header
      className="document-learning-header z-20 flex items-center gap-2 border-b bg-background/95 px-3 py-2.5 backdrop-blur sm:gap-3 sm:px-4 sm:py-3"
      style={{ paddingTop: "max(0.625rem, env(safe-area-inset-top, 0px))" }}
    >
      {!isPhone ? (
        <Button
          aria-label={translateUi("打开菜单", "Open menu")}
          className="hidden md:inline-flex lg:hidden"
          onClick={() => window.dispatchEvent(new CustomEvent("learngraph:open-mobile-nav"))}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <Menu className="size-4" />
        </Button>
      ) : null}
      <Button
        aria-label={returnToPreview ? translateUi("返回来源", "Back to source") : translateUi("返回资料库", "Back to library")}
        className={isPhone ? "document-learning-mobile-back gap-0.5 px-1.5" : "gap-1.5"}
        onClick={returnToLibrary}
        size="sm"
        type="button"
        variant="ghost"
      >
        {isPhone ? <ChevronLeft className="size-5" /> : <ArrowLeft className="size-4" />}
        <span>{isPhone ? translateUi("返回", "Back") : returnToPreview ? translateUi("返回来源", "Back to source") : translateUi("返回资料库", "Back to library")}</span>
      </Button>
    </header>
  );

  if (files.isPending || chunks.isPending) {
    return (
      <div className="document-learning-page bg-background">
        {fallbackHeader}
        <div className="grid flex-1 place-items-center">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      </div>
    );
  }
  if (!file) {
    return (
      <div className="document-learning-page bg-background">
        {fallbackHeader}
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
          <p className="text-sm text-muted-foreground">文档不存在或无权访问。</p>
          <Button onClick={returnToLibrary} size="sm" type="button" variant="outline">
            <ArrowLeft className="size-4" />
            {returnToPreview ? translateUi("返回来源", "Back to source") : translateUi("返回资料库", "Back to library")}
          </Button>
        </div>
      </div>
    );
  }

  const capabilities = resolveFileCapabilities(
    file.original_name,
    file.mime_type,
    file.parse_capability,
  );
  const previewKind = capabilities.previewKind;
  const isAudio = previewKind === "audio";
  const indexRequired = requiresLearningIndex(
    file.original_name,
    file.mime_type,
    file.parse_capability,
  );
  const hasOriginalPreview = capabilities.preview;
  const fileSizeLabel = formatFileSize(file.size_bytes);
  const surfaceLabel =
    capabilities.surface === "image"
      ? translateUi("图片", "Images")
      : capabilities.surface === "data"
        ? translateUi("表格", "Spreadsheet")
        : capabilities.surface === "media"
          ? "音视频"
          : capabilities.surface === "other"
            ? translateUi("文件", "File")
            : translateUi("文档", "Document");
  // 只有真正具备版本历史的文件才谈"版本"；图片等文件显示类型与体积。
  const headerMeta =
    capabilities.versionHistory && revisions.data?.[0]
      ? `版本 ${revisions.data[0].revision_no} · ${chunks.data?.length ?? 0} 个可定位内容块`
      : `${surfaceLabel} · ${fileSizeLabel}`;
  const documentJob = job.data;
  const jobBelongsToFile = !documentJob || documentJob.file_id === fileId;
  const jobIsActive = Boolean(
    documentJob && jobBelongsToFile && !isDocumentJobTerminal(documentJob.status),
  );
  const jobCanRetry = Boolean(
    documentJob &&
      jobBelongsToFile &&
      retryableDocumentJobStatuses.has(documentJob.status),
  );
  const originalUnavailable = Boolean(previewError);
  const searchTerm = normalizedSelection(outlineSearch).toLocaleLowerCase();
  const outlineChunks = (chunks.data ?? []).filter((chunk) => !searchTerm ||
    normalizedSelection([chunk.locator, ...chunk.section_path, chunk.content].join(" ")).toLocaleLowerCase().includes(searchTerm));

  const canHighlightSelected = Boolean(
    isPdf &&
      selected &&
      typeof selected.locator.page === "number" &&
      Array.isArray(selected.locator.bounding_rects) &&
      selected.locator.bounding_rects.length > 0,
  );
  const mobileAiSheetState =
    isPhone && mobileAiSheetOpen
      ? mobileAiSnapIndex === 0
        ? "half"
        : "full"
      : "closed";

  const outlineLocatorItems = (
    <>
      {isPdf && pdfPageCount > 0 ? (
        <div className="mb-3 space-y-1 text-xs text-muted-foreground">
          <div>{translateUi("第", "No. ")} {pageNumber} / {pdfPageCount} {translateUi("页", " page")}</div>
          <progress aria-label="论文阅读进度" className="h-1.5 w-full accent-primary" max={pdfPageCount} value={Math.min(visitedPages.length, pdfPageCount)} />
        </div>
      ) : null}
      {isPdf ? <>
        <Button size="xs" variant="ghost" aria-expanded={thumbnailsOpen} onClick={() => setThumbnailsOpen((open) => !open)}>页面缩略图</Button>
        {thumbnailsOpen ? <div ref={setThumbnailHost} /> : null}
      </> : null}
      {(chunks.data?.length ?? 0) > 0 ? (
        <input type="search" aria-label="搜索索引原文" placeholder="搜索索引原文" className="mb-2 w-full rounded border bg-background px-2 py-1.5 text-xs" value={outlineSearch} onChange={(event) => setOutlineSearch(event.target.value)} />
      ) : null}
      {searchTerm && outlineChunks.length === 0 ? <p role="status" className="p-2 text-xs text-muted-foreground">没有匹配内容</p> : null}
      {!searchTerm && pdfOutline.length > 0 ? (
        <nav aria-label="PDF 章节目录" className="mb-3 border-b pb-2">
          {pdfOutline.map((entry, index) => (
            <button type="button" key={index} title={entry.title} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted" onClick={() => {
              changeReaderPage(entry.page);
              setMobilePane("reader");
              setMobileOutlineSheetOpen(false);
              setJumpTo({ rect: entry.rect });
            }}>
              <span className="min-w-0 flex-1 truncate" style={{ paddingInlineStart: Math.min(entry.depth, 4) * 8 }}>{entry.title}</span>
              <span className="tabular-nums text-muted-foreground">{entry.page}</span>
            </button>
          ))}
        </nav>
      ) : null}
      <nav aria-label="文档内容定位" className="space-y-0.5">
        {outlineChunks.map((chunk) => (
          <button
            className={cn(
              "block w-full truncate rounded-md px-2 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
              activeChunkId === chunk.id && "bg-primary/10 text-primary",
            )}
            key={chunk.id}
            onClick={() => focusHit({
              rank: chunk.ordinal,
              score: 0,
              chunk_id: chunk.id,
              file_id: chunk.file_id,
              document_revision_id: chunk.document_revision_id,
              filename: file.original_name,
              locator: chunk.locator,
              locator_json: chunk.locator_json,
              section_path: chunk.section_path,
              quote: chunk.content,
              content_hash: chunk.content_hash,
            })}
            title={`${chunkOutlineLabel(chunk)} · ${chunk.locator}`}
            type="button"
          >
            <span className="mr-2 font-mono text-[10px]">{String(chunk.ordinal).padStart(2, "0")}</span>
            {chunkOutlineLabel(chunk)}
          </button>
        ))}
      </nav>
      {!chunks.data?.length && indexRequired ? (
        <p className="mt-3 text-[11px] leading-5 text-muted-foreground">
          原文件仍可预览；建立索引后这里会显示可验证定位。
        </p>
      ) : null}
    </>
  );

  const chatPanelElement = (
    <DocumentChatPanel
      compactHeader={isPhone}
      embeddedImages={embeddedImages}
      file={file}
      onRemoveEmbeddedImage={(id) => setEmbeddedImages((current) => current.filter((image) => image.id !== id))}
      onClearSelection={() => setAttached([])}
      onRemoveSelection={(selection) => setAttached((current) => current.filter((item) => item !== selection))}
      onLocateSelection={(selection) => {
        const page = selection.locator.page;
        if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1) return;
        const rects = selection.locator.bounding_rects;
        changeReaderPage(page);
        if (isPhoneViewport()) {
          setMobileAiSnapIndex(0);
        } else {
          setMobilePane("reader");
        }
        setJumpTo({ rect: Array.isArray(rects) ? rects[0] : undefined });
      }}
      onSessionChange={setChatSessionId}
      selection={attachedSelections[0] ?? null}
      additionalSelections={attachedSelections.slice(1)}
      questionSeed={readerQuestionSeed}
      sessionId={chatSessionId}
      suggestions={fileQuestionSuggestions(capabilities)}
      workspaceId={workspaceId}
    />
  );

  return (
    <div
      className="document-learning-page bg-background"
      data-mobile-ai-sheet={mobileAiSheetState}
      data-mobile-reader={isPhone ? "true" : undefined}
      data-mobile-selection-active={isPhone && mobileSelectionActive ? "true" : undefined}
      data-surface={capabilities.surface}
      onPointerDownCapture={interruptMarkNavigation}
      onWheelCapture={interruptMarkNavigation}
      onKeyDownCapture={interruptMarkNavigation}
    >
      <header
        className={cn(
          "document-learning-header z-20 flex items-center gap-2 border-b bg-background/95 px-3 py-2.5 backdrop-blur sm:gap-3 sm:px-4 sm:py-3",
          isPhone ? "flex-nowrap document-learning-header--phone" : "flex-wrap",
        )}
      >
        {!isPhone ? (
          <Button
            aria-label={translateUi("打开导航", "Open navigation")}
            className="hidden md:inline-flex lg:hidden"
            onClick={() => window.dispatchEvent(new CustomEvent("learngraph:open-mobile-nav"))}
            size="icon-sm"
            variant="ghost"
          >
            <Menu className="size-4" />
          </Button>
        ) : null}
        <Button
          aria-label={returnToPreview ? "返回来源" : "返回资料库"}
          className={isPhone ? "document-learning-mobile-back shrink-0 gap-0.5 px-1.5" : undefined}
          onClick={returnToLibrary}
          size={isPhone ? "sm" : "icon-sm"}
          variant="ghost"
        >
          {isPhone ? (
            <>
              <ChevronLeft className="size-5" />
              <span>{translateUi("返回", "Back")}</span>
            </>
          ) : (
            <ArrowLeft />
          )}
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">{file.original_name}</h1>
          {!isPhone ? (
            <p className="text-[11px] text-muted-foreground">{headerMeta}</p>
          ) : null}
        </div>
        <Button aria-label="添加到会话" title="添加到会话" onClick={() => setSessionPickerOpen(true)} size="icon-sm" variant="ghost"><Paperclip className="size-4" /></Button>
        {!isPhone && capabilities.outline ? (
          <Button
            aria-pressed={outlineOpen}
            className="doc-outline-toggle"
            onClick={() => setOutlineOpen((current) => !current)}
            size="sm"
            variant="ghost"
          >
            <PanelLeft className="size-3.5" />
            {outlineOpen ? "隐藏目录" : "显示目录"}
          </Button>
        ) : null}
        {!isPhone ? (
          <Button aria-pressed={desktopToolsOpen} className="doc-tools-toggle" onClick={() => {
            const open = !desktopToolsOpen;
            setDesktopToolsOpen(open);
            setMobilePane(open ? "chat" : "reader");
          }} size="sm" variant={desktopToolsOpen ? "secondary" : "default"}>
            <Sparkles className="size-3.5" />{desktopToolsOpen ? "收起对话" : translateUi("提问", "Ask")}
          </Button>
        ) : null}
        {!isPhone && (savedBranches.data?.length ?? 0) > conceptBranches.length ? (
          <Button onClick={() => setDismissedBranches((current) => current.filter((id) => !savedBranches.data?.some((branch) => branch.id === id)))} size="sm" variant="ghost">
            重新打开概念分支
          </Button>
        ) : null}
        {!isPhone && savedBranches.isError ? (
          <Button onClick={() => void savedBranches.refetch()} size="sm" variant="ghost">
            重试加载概念分支
          </Button>
        ) : null}
        {file.parse_status !== "indexed" && !jobId && indexRequired ? (
          <Button className="shrink-0" disabled={startJob.isPending} onClick={() => startJob.mutate()} size="sm">
            {startJob.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
            建立索引
          </Button>
        ) : null}
        {!isPhone && markNotice ? <p role="status" className="w-full break-words text-xs text-muted-foreground [overflow-wrap:anywhere]" data-reader-mark-notice>{markNotice}</p> : null}
      </header>
      {isPhone && markNotice ? (
        <p role="status" className="border-b bg-muted/25 px-3 py-1.5 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]" data-reader-mark-notice>{markNotice}</p>
      ) : null}

      {jobId && (!documentJob || jobIsActive) ? (
        <div className="border-b bg-muted/20 px-5 py-2">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2 text-xs">
            <span className="flex-1 font-medium">文档索引</span>
            {documentJob ? <Badge variant="outline">{documentJobStatusLabel(documentJob.status)}</Badge> : null}
            <Button
              aria-label="刷新文档处理任务状态和事件"
              disabled={job.isFetching || jobEvents.isFetching}
              onClick={() => {
                void job.refetch();
                void jobEvents.refetch();
              }}
              size="icon-xs"
              variant="ghost"
            >
              <RefreshCw className={job.isFetching || jobEvents.isFetching ? "size-3 animate-spin" : "size-3"} />
            </Button>
            {jobIsActive ? (
              <Button
                disabled={cancelJob.isPending}
                onClick={() => cancelJob.mutate()}
                size="xs"
                variant="outline"
              >
                {cancelJob.isPending ? <LoaderCircle className="size-3 animate-spin" /> : null}
                {translateUi("取消任务", "Cancel task")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {job.isError ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">无法读取索引进度</span>
            <span className="min-w-0 flex-1 text-muted-foreground">{job.error.message}</span>
            <Button disabled={job.isFetching} onClick={() => void job.refetch()} size="sm" variant="outline">重新读取</Button>
            <Button onClick={() => setActiveJobId("")} size="sm" variant="ghost">清除任务引用</Button>
          </div>
        </div>
      ) : null}

      {documentJob && !jobBelongsToFile ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">任务不属于当前文件</span>
            <span className="min-w-0 flex-1 text-muted-foreground">
              已阻止读取事件、取消和重试；请清除 URL 中的任务引用。
            </span>
            <Button onClick={() => setActiveJobId("")} size="sm" variant="outline">
              清除任务引用
            </Button>
          </div>
        </div>
      ) : null}

      {documentJob && jobIsActive ? (
        <div className="border-b bg-primary/5 px-5 py-2">
          <div className="mx-auto flex max-w-5xl items-center gap-3 text-xs">
            <span className="min-w-0 flex-1 truncate font-medium">正在建立索引</span>
            <span className="tabular-nums text-muted-foreground">{documentJob.progress}%</span>
          </div>
        </div>
      ) : null}
      {documentJob && jobCanRetry ? (
        <div className="border-b border-destructive/20 bg-destructive/5 px-5 py-3" role="alert">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-destructive">
              {documentJob.status === "cancelled" ? "索引已取消" : documentJob.status === "interrupted" ? "索引已中断" : "索引失败"}
            </span>
            <span className="min-w-0 flex-1 text-muted-foreground">
              {documentJob.error_code && documentJob.error_message
                ? `${documentJob.error_code} · ${documentJob.error_message}`
                : "可以重试建立索引。"}
            </span>
            <Button
              disabled={retryJob.isPending}
              onClick={() => retryJob.mutate()}
              size="sm"
              variant="outline"
            >
              {retryJob.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              {translateUi("重试", "Retry")}
            </Button>
          </div>
        </div>
      ) : null}
      {jobId && jobBelongsToFile && (jobIsActive || jobCanRetry) ? (
        <details
          className="border-b bg-background px-5 py-2"
          onToggle={(event) => setJobEventsExpanded(event.currentTarget.open)}
          open={jobEventsExpanded}
        >
          <summary className="mx-auto flex max-w-5xl cursor-pointer list-none items-center gap-2 text-xs font-medium">
            技术详情
            {documentJob ? <Badge variant="outline">{documentJobStatusLabel(documentJob.status)}</Badge> : null}
            <span className="font-mono text-[10px] text-muted-foreground">{jobEvents.data?.length ?? 0}</span>
          </summary>
          <div className="mx-auto mt-2 max-w-5xl divide-y rounded-md border text-[11px]">
            {jobEvents.isPending ? (
              <div className="flex items-center gap-2 p-3 text-muted-foreground"><LoaderCircle className="size-3 animate-spin" />读取服务端事件…</div>
            ) : null}
            {jobEvents.isError ? (
              <div className="flex flex-wrap items-center gap-2 p-3 text-destructive" role="alert">
                <span className="min-w-0 flex-1">无法读取索引日志：{jobEvents.error.message}</span>
                <Button disabled={jobEvents.isFetching} onClick={() => void jobEvents.refetch()} size="xs" variant="outline">重新读取</Button>
              </div>
            ) : null}
            {jobEvents.data?.map((event) => (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3" key={event.id}>
                <span className="w-8 font-mono text-muted-foreground">#{event.sequence}</span>
                <span className="min-w-28 font-medium">{event.event_type}</span>
                <span className="min-w-0 flex-1 text-muted-foreground">{documentJobEventSummary(event)}</span>
                <time className="font-mono text-[10px] text-muted-foreground" dateTime={event.created_at}>{formatEventTime(event.created_at)}</time>
              </div>
            ))}
            {jobEvents.isSuccess && !jobEvents.data.length ? (
              <p className="p-3 text-muted-foreground">服务端尚未写入事件。</p>
            ) : null}
          </div>
        </details>
      ) : null}

      <div
        className="document-learning-workspace"
        data-outline-open={capabilities.outline && outlineOpen}
        data-surface={capabilities.surface}
        data-tools-open={desktopToolsOpen}
      >
        {!isPhone ? (
          <div aria-label="学习面板切换" className="document-pane-tabs" role="tablist">
            {capabilities.outline ? (
              <Button
                aria-selected={mobilePane === "outline"}
                onClick={() => setMobilePane("outline")}
                role="tab"
                size="sm"
                variant={mobilePane === "outline" ? "secondary" : "ghost"}
              >
                <PanelLeft className="size-3.5" />定位
              </Button>
            ) : null}
            <Button
              aria-selected={mobilePane === "reader"}
              onClick={() => setMobilePane("reader")}
              role="tab"
              size="sm"
              variant={mobilePane === "reader" ? "secondary" : "ghost"}
            >
              <BookOpenText className="size-3.5" />{fileViewerLabel(capabilities)}
            </Button>
            <Button
              aria-selected={mobilePane === "chat"}
              onClick={() => setMobilePane("chat")}
              role="tab"
              size="sm"
              variant={mobilePane === "chat" ? "secondary" : "ghost"}
            >
              <PanelRight className="size-3.5" />{translateUi("对话", "Chat")}
            </Button>
          </div>
        ) : null}

        <div className="document-learning-body">
          {!isPhone && capabilities.outline ? (
            <aside
              className="document-learning-outline"
              data-open={outlineOpen}
              data-pane-active={mobilePane === "outline"}
            >
              <div className="document-learning-outline__scroll">
                <div className="mb-3 flex items-center gap-2 text-xs font-semibold"><BookOpenText className="size-4" />文档定位</div>
                {isPdf ? (
                  <div className="mb-3 border-b pb-2"><ReaderMarksPanel
                    key={fileId} sourceFile={file} marks={marks} currentPage={pageNumber} onNavigate={goToMark}
                    onToggleBookmark={() => toggleBookmark(pageNumber)}
                    onEditNote={mark => setNoteDraft({ mark, isNew: false })}
                    onLinkNote={setGraphMark}
                    onRemove={mark => saveMarks(current => current.filter(item => item.id !== mark.id))}
                  /></div>
                ) : null}
                {outlineLocatorItems}
              </div>
            </aside>
          ) : null}

          <main
            className="document-learning-main"
            data-pane-active={isPhone || mobilePane === "reader"}
            ref={readerMainRef}
          >
          {originalUnavailable ? (
            <div className="flex flex-wrap items-center gap-3 border-b border-destructive/20 bg-destructive/5 px-5 py-3 text-xs" role="alert">
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-destructive">原文件暂时无法加载</p>
                <p className="mt-0.5 truncate text-muted-foreground" title={previewError?.message}>
                  {chunks.data?.length ? "已切换到可定位的索引文本。" : previewError?.message}
                </p>
              </div>
              <Button onClick={() => { setPreviewError(null); setPreviewAttempt((value) => value + 1); }} size="sm" variant="outline">
                <RefreshCw className="size-3.5" />
                重试原文件
              </Button>
            </div>
          ) : null}
          {capabilities.imageTools && hasOriginalPreview ? (
            <DocumentImageViewer
              alt={file.original_name}
              className="document-learning-image"
              fileId={file.id}
              key={`${file.id}:${previewAttempt}`}
            />
          ) : previewKind === "archive" && hasOriginalPreview ? (
            <ArchivePreview
              key={`${file.id}:${previewAttempt}`}
              workspaceId={workspaceId ?? ""}
              file={{
                file_id: file.id,
                filename: file.original_name,
                mime_type: file.mime_type,
              }}
            />
          ) : hasOriginalPreview ? (
            <FilePreviewContent
              key={`${file.id}:${previewAttempt}`}
              fileId={file.id}
              pdfInkKey={isPdf ? pdfInkStorageKey(workspaceId, file.id) : undefined}
              fileSize={file.size_bytes}
              onPreviewError={setPreviewError}
              hideError
              audioDetails={isAudio ? (
                <AudioTranscriptPanel
                  key={file.id}
                  error={transcriptions.error}
                  loading={transcriptions.isPending}
                  onReload={() => void transcriptions.refetch()}
                  onTranscribe={() => transcription.mutate()}
                  providerState={providers.isPending ? "loading" : realtimeOnlyTranscription ? "realtime-only" : storedTranscriptionProvider ? "available" : "missing"}
                  record={transcriptions.data?.[0]}
                  retrying={transcriptions.isFetching}
                  transcribing={transcription.isPending}
                />
              ) : undefined}
              filename={file.original_name}
              mimeType={file.mime_type}
              onEmbeddedImage={addEmbeddedImage}
              onPdfPageChange={chooseReaderPage}
              onPdfVisiblePageChange={isPdf ? handleVisiblePdfPageChange : undefined}
              onPdfPageCountChange={setPdfPageCount}
              onPdfOutline={setPdfOutline}
              pdfThumbnailHost={thumbnailHost}
              onTextSelection={selectDocumentText}
              pdfPage={pageNumber}
              pdfHighlightsByPage={highlightsByPage}
              pdfJumpTo={jumpTo ?? restoreJumpTo}
            />
          ) : !hasOriginalPreview ? (
            <ChunkText
              activeChunkId={activeChunkId}
              chunks={chunks.data ?? []}
              onSelect={(chunk, text) => selectDocumentText(text, chunk.locator_json, undefined, chunk)}
            />
          ) : null}
          {originalUnavailable && hasOriginalPreview && chunks.data?.length ? (
            <ChunkText
              activeChunkId={activeChunkId}
              chunks={chunks.data}
              onSelect={(chunk, text) => selectDocumentText(text, chunk.locator_json, undefined, chunk)}
            />
          ) : null}
          {originalUnavailable && hasOriginalPreview && !chunks.data?.length ? (
            <div className="grid min-h-[28rem] place-items-center px-8 text-center text-sm text-muted-foreground">
              {indexRequired
                ? "原文件读取失败，且尚无可用的索引文本。请重试或重新建立索引。"
                : "原文件读取失败，请重试。"}
            </div>
          ) : null}
          {!chunks.data?.length && !hasOriginalPreview ? (
            <div className="grid min-h-[36rem] place-items-center p-8 text-center text-sm text-muted-foreground">
              <div>
                <FileQuestion className="mx-auto mb-3 size-7" />
                {indexRequired
                  ? "先建立索引，才能阅读可定位文本并进行文档问答。"
                  : "该文件暂不支持在学习页中预览。"}
              </div>
            </div>
          ) : null}
          </main>

          {!isPhone ? (
            <aside
              aria-label="文档学习对话"
              className="document-learning-chat-dock"
              data-open={desktopToolsOpen}
              data-pane-active={mobilePane === "chat"}
            >
              <div className="document-learning-chat-dock__inner">
                <div className="document-learning-chat-dock__chat">
                  {chatPanelElement}
                </div>
              </div>
            </aside>
          ) : null}
        </div>
      </div>

      {isPhone ? (
        <nav
          aria-label={translateUi("阅读操作栏", "Reader actions")}
          className="document-mobile-bottom-bar"
          data-ios-lock-touch="true"
        >
          <div className="document-mobile-bottom-bar__left">
            {capabilities.outline ? (
              <Button
                className="document-mobile-bottom-bar__action"
                onClick={() => setMobileOutlineSheetOpen(true)}
                size="sm"
                type="button"
                variant="ghost"
              >
                <ListTree className="size-4" />
                <span>{translateUi("目录/定位", "Outline")}</span>
              </Button>
            ) : null}
            {isPdf ? (
              <Button
                className="document-mobile-bottom-bar__action"
                onClick={() => setMobileMarksSheetOpen(true)}
                size="sm"
                type="button"
                variant="ghost"
              >
                <Bookmark className="size-4" />
                <span>
                  {translateUi("标记/摘录", "Marks")}
                  {marks.length > 0 ? ` (${marks.length})` : ""}
                </span>
              </Button>
            ) : null}
          </div>
          <Button
            aria-expanded={mobileAiSheetOpen}
            className="document-mobile-bottom-bar__ask rounded-full"
            onClick={() => {
              if (mobileAiSheetOpen) {
                setMobileAiSheetOpen(false);
              } else {
                setMobileAiSnapIndex(0);
                setMobileAiSheetOpen(true);
              }
            }}
            size="sm"
            type="button"
            variant="default"
          >
            <Sparkles className="size-4" />
            <span>{translateUi("问 AI", "Ask AI")}</span>
            {attachedSelections.length > 0 ? (
              <span className="document-mobile-bottom-bar__badge">
                {attachedSelections.length}
              </span>
            ) : null}
          </Button>
        </nav>
      ) : null}

      {isPhone && capabilities.outline ? (
        <MobileBottomSheet
          bodyClassName="document-mobile-sheet__body"
          className="document-mobile-outline-sheet"
          initialSnapIndex={0}
          modal
          onOpenChange={setMobileOutlineSheetOpen}
          open={mobileOutlineSheetOpen}
          snapPoints={[0.55, 0.88]}
          title={translateUi("目录与定位", "Outline & Locator")}
        >
          {outlineLocatorItems}
        </MobileBottomSheet>
      ) : null}

      {isPhone && isPdf ? (
        <MobileBottomSheet
          bodyClassName="document-mobile-sheet__body"
          className="document-mobile-marks-sheet"
          initialSnapIndex={0}
          modal
          onOpenChange={setMobileMarksSheetOpen}
          open={mobileMarksSheetOpen}
          snapPoints={[0.55, 0.88]}
          title={translateUi("标记与摘录", "Marks & Excerpts")}
        >
          <ReaderMarksPanel
            key={fileId}
            sourceFile={file}
            marks={marks}
            currentPage={pageNumber}
            onNavigate={goToMark}
            onToggleBookmark={() => toggleBookmark(pageNumber)}
            onEditNote={(mark) => {
              setMobileMarksSheetOpen(false);
              setNoteDraft({ mark, isNew: false });
            }}
            onLinkNote={(mark) => {
              setMobileMarksSheetOpen(false);
              setGraphMark(mark);
            }}
            onRemove={(mark) => saveMarks((current) => current.filter((item) => item.id !== mark.id))}
          />
        </MobileBottomSheet>
      ) : null}

      {isPhone ? (
        <MobileBottomSheet
          activeSnapIndex={mobileAiSnapIndex}
          ariaLabel={translateUi("AI 伴读", "AI companion")}
          bodyClassName="document-mobile-ai-sheet__body"
          className="document-mobile-ai-sheet"
          headerRight={
            <div className="flex items-center gap-1">
              <Button
                aria-label={
                  mobileAiSnapIndex === 0
                    ? translateUi("展开至高屏", "Expand to 85%")
                    : translateUi("收起至半屏", "Collapse to 45%")
                }
                onClick={() => setMobileAiSnapIndex((current) => (current === 0 ? 1 : 0))}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                {mobileAiSnapIndex === 0 ? (
                  <Maximize2 className="size-4" />
                ) : (
                  <Minimize2 className="size-4" />
                )}
              </Button>
              <Button
                aria-label={translateUi("关闭 AI 伴读", "Close AI companion")}
                onClick={() => setMobileAiSheetOpen(false)}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <X className="size-4" />
              </Button>
            </div>
          }
          initialSnapIndex={0}
          modal={false}
          onOpenChange={setMobileAiSheetOpen}
          onSnapChange={setMobileAiSnapIndex}
          open={mobileAiSheetOpen}
          snapPoints={[0.45, 0.85]}
          title={translateUi("AI 伴读", "AI Companion")}
        >
          {chatPanelElement}
        </MobileBottomSheet>
      ) : null}

      {isPhone && mobileSelectionActive && selected ? (
        <MobileReaderSelectionBar
          canHighlight={canHighlightSelected}
          onActionGuard={() => mobileSelection.suspendClear(MOBILE_SELECTION_CLEAR_SUSPEND_MS)}
          onAskAi={() => attachSelectionToChat()}
          onCancel={cancelMobileSelection}
          onExplain={() =>
            attachSelectionToChat(
              false,
              undefined,
              translateUi(
                "请结合原文解释这段选中内容的核心含义和背景。",
                "Explain the core meaning and context of this selected passage.",
              ),
            )
          }
          onHighlight={() => markSelection("highlight")}
          onSummarize={() =>
            attachSelectionToChat(
              false,
              undefined,
              translateUi(
                "请简明总结这段选中内容的要点。",
                "Summarize the key points of this selected passage concisely.",
              ),
            )
          }
          open
          selectedText={selected.text}
        />
      ) : null}

      {!isPhone && selectionMenu && selected ? createPortal(
        <div
          aria-label={translateUi("划词操作", "Selected text actions")}
          role="toolbar"
          className="document-reader-selection-toolbar"
          onMouseDown={(event) => event.preventDefault()}
          ref={selectionToolbar}
        >
          <Button
            onClick={() => attachSelectionToChat()}
            size="sm"
            variant="ghost"
          >
            询问 AI
          </Button>
          <Button onClick={() => void openConceptBranch().catch((error: Error) => toast.error(error.message))} size="sm" variant="ghost">
            单独解释
          </Button>
          <Button onClick={() => void copySelection()} size="sm" variant="ghost">
            {selectionCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {selectionCopied ? translateUi("已复制", "Copied") : translateUi("复制", "Copy")}
          </Button>
          {isEnglishReadingSelection(selected.text) ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button
                  aria-label={translateUi("英语精读", "English close reading")}
                  data-reader-english-trigger
                  disabled={!revisions.data?.length && !selected.knownChunk?.document_revision_id && !chunks.data?.some((chunk) => chunk.document_revision_id)}
                  size="icon-sm"
                  title={translateUi("英语精读（需要原文索引）", "English close reading (source index required)")}
                  variant="ghost"
                ><Languages /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                container={document.fullscreenElement as HTMLElement | null}
                className="z-[100] w-44"
                data-reader-english-menu
                onEscapeKeyDown={(event) => event.stopPropagation()}
              >
                <DropdownMenuItem onSelect={() => attachSelectionToChat(false, "meaning")}><BookOpenText />{translateUi("语境释义", "Meaning in context")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => attachSelectionToChat(false, "sentence")}><GitBranch />{translateUi("句子结构", "Sentence structure")}</DropdownMenuItem>
                {isPdf && Array.isArray(selected.locator.bounding_rects) && selected.locator.bounding_rects.length ? <DropdownMenuItem data-reader-vocabulary-create onSelect={noteEnglishVocabulary}><BookOpenText />{translateUi("记词句笔记", "Save vocabulary note")}</DropdownMenuItem> : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {isPdf && typeof selected.locator.page === "number" ? <>
            <Button size="sm" variant="ghost" onClick={() => attachSelectionToChat(true)}>{translateUi("翻译", "Translate")}</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("highlight")}>高亮</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("note")}>批注</Button>
            <Button size="sm" variant="ghost" onClick={() => markSelection("bookmark")}>书签</Button>
          </> : null}
        </div>
      , document.fullscreenElement ?? document.body) : null}
      <ReaderNoteDialog draft={noteDraft} onClose={() => setNoteDraft(undefined)}
        onSave={note => {
          if (!noteDraft || !saveNote(noteDraft.mark, note, noteDraft.isNew)) return false;
          if (readerVocabularyContext(noteDraft.mark)) {
            if (isPhoneViewport()) {
              setMobileMarksSheetOpen(true);
            } else {
              setOutlineOpen(true);
              setMobilePane("outline");
            }
          }
          return true;
        }} />
      {graphMark ? <ReaderGraphDialog fileId={fileId} workspaceId={workspaceId} mark={graphMark} onClose={() => setGraphMark(undefined)} /> : null}
      {sessionPickerOpen ? <FileSessionPicker workspaceId={workspaceId} onClose={() => setSessionPickerOpen(false)} onPick={(id) => {
        setChatSessionId(id);
        if (isPhoneViewport()) {
          setMobileAiSnapIndex(0);
          setMobileAiSheetOpen(true);
        } else {
          setDesktopToolsOpen(true);
          setMobilePane("chat");
        }
      }} /> : null}
      {conceptBranches.length ? (
        <ConceptBranchWorkspace
          branchIds={conceptBranches}
          file={file}
          onCloseBranch={(id) => setDismissedBranches((current) => [...current, id])}
          selection={branchSelection}
          workspaceId={workspaceId}
        />
      ) : null}
    </div>
  );
}
