import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

import {
  listAudioTranscriptions,
  listDocumentConceptBranches,
  listDocumentRevisions,
  listFileChunks,
  listFiles,
} from "@/api/files";
import {
  listFileParserCapabilities,
  listFiles as listLibraryFiles,
  listSourceRecords,
} from "@/api";
import { listProviders } from "@/api/providers";
import { renderWithProviders } from "@/test/render";
import type { FileRecord, FileTextChunk } from "@/types/files";
import type { TextSelectionHandler } from "@/components/resources/document-previewers";
import { DocumentLearningPage } from "./document-learning-page";
import type { PendingDocumentSelection } from "./document-chat-panel";
import { SourcesPage } from "./resource-pages";
import { readerMarksKey } from "./reader-marks";
import { MOBILE_SELECTION_DEBOUNCE_MS } from "./mobile-reader-selection-bar";

vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    listFiles: vi.fn(async () => [] as FileRecord[]),
    getFileStorageSummary: vi.fn(async () => ({ total_bytes: 512_000, file_count: 1 })),
    listSourceRecords: vi.fn(async () => []),
    listFileParserCapabilities: vi.fn(async () => []),
    listFileReferences: vi.fn(async () => []),
  };
});

vi.mock("@/api/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/files")>()),
  listFiles: vi.fn(async () => [] as FileRecord[]),
  listFileChunks: vi.fn(async () => [] as FileTextChunk[]),
  listDocumentRevisions: vi.fn(async () => []),
  listDocumentConceptBranches: vi.fn(async () => []),
  listAudioTranscriptions: vi.fn(async () => []),
}));

vi.mock("@/api/providers", () => ({ listProviders: vi.fn(async () => []) }));
vi.mock("@/api/node-resources", () => ({
  getMaterialReadingSummary: vi.fn(async () => ({
    state: { last_location: {}, visited_locations: [] },
  })),
  updateMaterialReadingState: vi.fn(async () => undefined),
  linkNodeResource: vi.fn(),
}));
vi.mock("@/hooks/use-file-stream-url", () => ({
  useFileStreamUrl: () => ({ source: "blob:preview", failed: false, loading: false }),
}));
vi.mock("@/components/resources/file-preview-content", () => ({
  FilePreviewContent: ({
    onTextSelection,
    pdfPage,
    audioDetails,
  }: {
    onTextSelection?: TextSelectionHandler;
    pdfPage?: number;
    audioDetails?: ReactNode;
  }) => (
    <div
      data-pdf-page={pdfPage}
      data-reader-page={pdfPage}
      data-testid="pdf-preview"
      onMouseUp={() =>
        onTextSelection?.(
          "Attention is all you need",
          {
            page: pdfPage ?? 1,
            bounding_rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.04 }],
          },
          new DOMRect(40, 120, 180, 22),
        )
      }
    >
      <p>Attention is all you need</p>
      {audioDetails}
    </div>
  ),
}));
vi.mock("./document-chat-panel", () => ({
  DocumentChatPanel: ({
    selection,
    questionSeed,
  }: {
    selection: PendingDocumentSelection | null;
    questionSeed?: { text: string };
  }) => (
    <div
      data-selection-text={selection?.selected_text ?? ""}
      data-testid="document-chat"
    >
      {selection?.selected_text}
      {questionSeed ? <span data-testid="question-seed">{questionSeed.text}</span> : null}
    </div>
  ),
}));

const pdfFile: FileRecord = {
  id: "file-pdf-1",
  workspace_id: "ws-1",
  original_name: "transformer.pdf",
  created_at: new Date(Date.UTC(2026, 11, 1, 9, 0)).toISOString(),
  mime_type: "application/pdf",
  size_bytes: 512_000,
  sha256: "abc123",
  storage_status: "stored",
  parse_status: "indexed",
  parse_capability: "full",
  parser_name: "pdf",
  parser_version: "1",
};

const chunkOnlyFile: FileRecord = {
  id: "file-raw-1",
  workspace_id: "ws-1",
  original_name: "lecture-notes.bin",
  created_at: new Date(Date.UTC(2026, 11, 2, 9, 0)).toISOString(),
  mime_type: "application/octet-stream",
  size_bytes: 4096,
  sha256: "def456",
  storage_status: "stored",
  parse_status: "indexed",
  parse_capability: "full",
  parser_name: "text",
  parser_version: "1",
};

const sampleChunks: FileTextChunk[] = [
  {
    id: "chunk-1",
    file_id: "file-raw-1",
    document_revision_id: "rev-1",
    ordinal: 1,
    locator: "第 1 段",
    locator_json: { page: 1 },
    section_path: ["第一章 导论"],
    content: "Self-attention relates different positions of a single sequence.",
    content_hash: "h1",
  },
];

const pdfChunks: FileTextChunk[] = [
  {
    id: "pdf-chunk-1",
    file_id: "file-pdf-1",
    document_revision_id: "rev-pdf-1",
    ordinal: 1,
    locator: "第 1 页",
    locator_json: { page: 1 },
    section_path: ["Abstract"],
    content: "Attention is all you need for sequence transduction.",
    content_hash: "hp1",
  },
];

function mockViewport(isPhone: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("max-width: 767px") ? isPhone : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{`${loc.pathname}${loc.search}`}</div>;
}

describe("Phase 2C mobile document reader & unified Sources routing", () => {
  beforeEach(() => {
    localStorage.clear();
    mockViewport(true);
    vi.mocked(listFiles).mockResolvedValue([pdfFile, chunkOnlyFile]);
    vi.mocked(listLibraryFiles).mockResolvedValue([pdfFile, chunkOnlyFile]);
    vi.mocked(listSourceRecords).mockResolvedValue([]);
    vi.mocked(listFileParserCapabilities).mockResolvedValue([]);
    vi.mocked(listFileChunks).mockResolvedValue(pdfChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([
      {
        id: "rev-pdf-1",
        file_id: "file-pdf-1",
        revision_no: 1,
        parser_name: "pdf",
        parser_version: "1",
        source_sha256: "abc123",
        created_at: new Date().toISOString(),
      },
    ]);
    vi.mocked(listProviders).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    window.getSelection()?.removeAllRanges();
  });

  it("routes phone clicks in SourcesPage directly to /w/:workspaceId/documents/:fileId without inline FileWorkspace", async () => {
    vi.mocked(listLibraryFiles).mockResolvedValue([pdfFile]);

    renderWithProviders(
      <Routes>
        <Route
          element={
            <>
              <SourcesPage />
              <LocationProbe />
            </>
          }
          path="/w/:workspaceId/sources"
        />
        <Route
          element={
            <>
              <DocumentLearningPage />
              <LocationProbe />
            </>
          }
          path="/w/:workspaceId/documents/:fileId"
        />
      </Routes>,
      { initialEntries: ["/w/ws-1/sources"] },
    );

    const fileLabel = await screen.findByText("transformer.pdf");
    const fileBtn = fileLabel.closest("button")!;
    // Phone Sources header should not show the legacy hamburger nav button.
    expect(screen.queryByRole("button", { name: "打开导航菜单" })).not.toBeInTheDocument();
    // Primary scrollable container is marked for mobile tab scroll restoration.
    expect(document.querySelector('[data-mobile-primary-scroll="sources"]')).toHaveClass("file-library-results");

    fireEvent.click(fileBtn);

    await waitFor(() => {
      expect(screen.getByTestId("location-probe").textContent).toMatch(
        /^\/w\/ws-1\/documents\/file-pdf-1/,
      );
    });
    // Ensure fromLibrary does NOT encode preview=file-pdf-1 so returning lands cleanly on list.
    expect(screen.getByTestId("location-probe").textContent).not.toContain("preview=");
    expect(screen.queryByRole("complementary", { name: "快速预览" })).not.toBeInTheDocument();
  });

  it("renders single-back header, continuous PDF reader, modal outline sheet, and non-modal 45%/85% AI companion sheet on phone", async () => {
    const { container } = renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws-1/documents/file-pdf-1"] },
    );

    await screen.findByRole("heading", { name: "transformer.pdf" });

    // No duplicate hamburger + back button on phone.
    expect(screen.queryByRole("button", { name: "打开导航" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "返回资料库" })).toBeInTheDocument();

    // No mutually-exclusive tab bar on phone.
    expect(screen.queryByRole("tablist", { name: "学习面板切换" })).not.toBeInTheDocument();

    // PDF stays mounted continuously.
    expect(screen.getByTestId("pdf-preview")).toBeInTheDocument();

    const pageRoot = container.querySelector(".document-learning-page");
    expect(pageRoot).toHaveAttribute("data-mobile-reader", "true");
    expect(pageRoot).toHaveAttribute("data-mobile-ai-sheet", "closed");

    // Open Outline Sheet (modal=true) and select a chunk -> auto closes sheet.
    const bottomBar = screen.getByRole("navigation", { name: "阅读操作栏" });
    fireEvent.click(within(bottomBar).getByRole("button", { name: /目录\/定位/ }));
    const outlineDialog = await screen.findByRole("dialog", { name: "目录与定位" });
    expect(outlineDialog.closest(".mobile-bottom-sheet-root")).toHaveAttribute("data-modal", "true");

    fireEvent.click(within(outlineDialog).getByRole("button", { name: /Abstract/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "目录与定位" })).not.toBeInTheDocument();
    });

    // Open AI Companion Sheet -> non-modal at 45% (snap index 0).
    fireEvent.click(within(bottomBar).getByRole("button", { name: /问 AI/ }));
    const aiDialog = await screen.findByRole("dialog", { name: "AI 伴读" });
    const sheetRoot = aiDialog.closest(".mobile-bottom-sheet-root");
    expect(sheetRoot).toHaveAttribute("data-modal", "false");
    expect(sheetRoot).toHaveAttribute("data-snap-index", "0");
    expect(aiDialog).toHaveStyle({
      height: "calc(var(--visual-viewport-height, 100dvh) * 0.45)",
    });
    expect(pageRoot).toHaveAttribute("data-mobile-ai-sheet", "half");
    // Upper PDF stays mounted & visible alongside half-screen AI Sheet.
    expect(screen.getByTestId("pdf-preview")).toBeInTheDocument();

    // Expand to 85% snap point.
    fireEvent.click(within(aiDialog).getByRole("button", { name: "展开至高屏" }));
    expect(sheetRoot).toHaveAttribute("data-snap-index", "1");
    expect(aiDialog).toHaveStyle({
      height: "calc(var(--visual-viewport-height, 100dvh) * 0.85)",
    });
    expect(pageRoot).toHaveAttribute("data-mobile-ai-sheet", "full");

    // Close AI sheet -> back to full-screen reading.
    fireEvent.click(within(aiDialog).getByRole("button", { name: "关闭 AI 伴读" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "AI 伴读" })).not.toBeInTheDocument();
    });
    expect(pageRoot).toHaveAttribute("data-mobile-ai-sheet", "closed");
  });

  it("shows fixed bottom selection bar via debounced selectionchange on ChunkText without dismissing on scroll, and hands off quote to half-screen AI Sheet", async () => {
    vi.mocked(listFileChunks).mockResolvedValue(sampleChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([
      {
        id: "rev-1",
        file_id: "file-raw-1",
        revision_no: 1,
        parser_name: "text",
        parser_version: "1",
        source_sha256: "def456",
        created_at: new Date().toISOString(),
      },
    ]);

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws-1/documents/file-raw-1"] },
    );

    const chunkTextNode = (
      await screen.findByText(/Self-attention relates different positions/i)
    ).firstChild!;

    vi.useFakeTimers();

    const range = document.createRange();
    range.setStart(chunkTextNode, 0);
    range.setEnd(chunkTextNode, 14); // "Self-attention"
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });

    // Debounced: not shown immediately before 120ms.
    expect(document.querySelector('[data-mobile-selection-bar="true"]')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(MOBILE_SELECTION_DEBOUNCE_MS + 10);
    });

    const bar = document.querySelector<HTMLElement>('[data-mobile-selection-bar="true"]');
    expect(bar).toBeInTheDocument();
    // Desktop floating bubble must NOT render on phone.
    expect(document.querySelector(".document-reader-selection-toolbar")).not.toBeInTheDocument();

    // Minor scroll must NOT dismiss the bottom selection bar.
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(document.querySelector('[data-mobile-selection-bar="true"]')).toBeInTheDocument();

    // Tap "总结" -> opens non-modal 45% AI Sheet with quote + summary seed.
    fireEvent.click(within(bar!).getByRole("button", { name: "总结" }));

    vi.useRealTimers();

    const aiDialog = await screen.findByRole("dialog", { name: "AI 伴读" });
    expect(aiDialog.closest(".mobile-bottom-sheet-root")).toHaveAttribute("data-modal", "false");
    expect(within(aiDialog).getByTestId("document-chat")).toHaveAttribute(
      "data-selection-text",
      "Self-attention",
    );
    expect(within(aiDialog).getByTestId("question-seed").textContent).toContain("总结");
    expect(document.querySelector('[data-mobile-selection-bar="true"]')).not.toBeInTheDocument();
  });

  it("supports highlighting PDF selection from the mobile bottom selection bar", async () => {
    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws-1/documents/file-pdf-1"] },
    );

    const pdf = await screen.findByTestId("pdf-preview");
    fireEvent.mouseUp(pdf);

    const bar = document.querySelector<HTMLElement>('[data-mobile-selection-bar="true"]');
    expect(bar).toBeInTheDocument();
    expect(document.querySelector(".document-reader-selection-toolbar")).not.toBeInTheDocument();

    fireEvent.click(within(bar!).getByRole("button", { name: "高亮" }));

    await waitFor(() => {
      expect(document.querySelector('[data-mobile-selection-bar="true"]')).not.toBeInTheDocument();
    });
    const saved = JSON.parse(localStorage.getItem(readerMarksKey("ws-1", "file-pdf-1")) ?? "[]");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      kind: "highlight",
      text: "Attention is all you need",
      page: 1,
    });
  });

  it("keeps bottom selection bar mounted and executes action when touchstart triggers iOS selectionchange clear before click", async () => {
    vi.mocked(listFileChunks).mockResolvedValue(sampleChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([
      {
        id: "rev-1",
        file_id: "file-raw-1",
        revision_no: 1,
        parser_name: "text",
        parser_version: "1",
        source_sha256: "def456",
        created_at: new Date().toISOString(),
      },
    ]);

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws-1/documents/file-raw-1"] },
    );

    const chunkTextNode = (
      await screen.findByText(/Self-attention relates different positions/i)
    ).firstChild!;

    vi.useFakeTimers();

    const range = document.createRange();
    range.setStart(chunkTextNode, 0);
    range.setEnd(chunkTextNode, 14); // "Self-attention"
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(MOBILE_SELECTION_DEBOUNCE_MS + 10);
    });

    const bar = document.querySelector<HTMLElement>('[data-mobile-selection-bar="true"]');
    expect(bar).toBeInTheDocument();
    const explainButton = within(bar!).getByRole("button", { name: "解释" });

    // Simulate iOS WebKit: finger touches button -> selection is immediately cleared ->
    // selectionchange fires and debounce elapses BEFORE touchend/click fires.
    act(() => {
      fireEvent.touchStart(explainButton);
      fireEvent.pointerDown(explainButton);
      selection.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(MOBILE_SELECTION_DEBOUNCE_MS + 80);
    });

    // Bar must still be mounted (protected by 400ms clear guard) so click succeeds.
    expect(document.querySelector('[data-mobile-selection-bar="true"]')).toBeInTheDocument();

    fireEvent.click(explainButton);
    vi.useRealTimers();

    const aiDialog = await screen.findByRole("dialog", { name: "AI 伴读" });
    expect(within(aiDialog).getByTestId("document-chat")).toHaveAttribute(
      "data-selection-text",
      "Self-attention",
    );
    expect(within(aiDialog).getByTestId("question-seed").textContent).toContain("解释");
  });

  it("keeps desktop floating toolbar and layout intact at >= 768px", async () => {
    mockViewport(false);
    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws-1/documents/file-pdf-1"] },
    );

    const pdf = await screen.findByTestId("pdf-preview");
    expect(screen.queryByRole("navigation", { name: "阅读操作栏" })).not.toBeInTheDocument();

    fireEvent.mouseUp(pdf);
    expect(document.querySelector(".document-reader-selection-toolbar")).toBeInTheDocument();
    expect(document.querySelector('[data-mobile-selection-bar="true"]')).not.toBeInTheDocument();
  });
});
