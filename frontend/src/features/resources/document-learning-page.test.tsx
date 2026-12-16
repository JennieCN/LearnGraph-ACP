import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

import { listAudioTranscriptions, listDocumentConceptBranches, listDocumentRevisions, listFileChunks, listFiles, transcribeAudioFile } from "@/api/files";
import { listGoals } from "@/api/goals";
import { listProviders } from "@/api/providers";
import { createTestQueryClient, renderWithProviders } from "@/test/render";
import { workspaceQueryKey } from "@/lib/query-keys";
import { readLastWorkspaceRoute, saveLastWorkspaceRoute } from "@/lib/pwa-route-restore";
import type { FileRecord } from "@/types/files";
import { audioStudyFile, audioStudyProvider, audioStudyTranscript } from "@/test/fixtures/audio-study";
import { englishReadingChunks, englishReadingFile, englishReadingRevision } from "@/test/fixtures/english-reading";

import { DocumentLearningPage, PDF_PAGE_STORAGE_KEY } from "./document-learning-page";
import type { PendingDocumentSelection } from "./document-chat-panel";
import { PDF_POSITION_CHANGE_EVENT, type TextSelectionHandler } from "@/components/resources/document-previewers";
import { readerMarksKey, type ReaderMark } from "./reader-marks";
import { readerVocabularyNotes } from "@/test/fixtures/reader-vocabulary";
import { getGraph, listGraphs } from "@/api/graphs";
import { getMaterialReadingSummary, linkNodeResource } from "@/api/node-resources";

const previewCallbacks = vi.hoisted(() => ({
  pageCount: undefined as ((count: number) => void) | undefined,
  visiblePageChange: undefined as ((page: number, fraction?: number) => void) | undefined,
}));

vi.mock("@/api/files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/files")>()),
  listFiles: vi.fn(async () => [] as FileRecord[]),
  listFileChunks: vi.fn(async () => []),
  listDocumentRevisions: vi.fn(async () => []),
  listDocumentConceptBranches: vi.fn(async () => []),
  listAudioTranscriptions: vi.fn(async () => []),
  transcribeAudioFile: vi.fn(),
}));
vi.mock("@/api/goals", () => ({ listGoals: vi.fn(async () => []) }));
vi.mock("@/api/providers", () => ({ listProviders: vi.fn(async () => []) }));
vi.mock("@/api/graphs", () => ({ listGraphs: vi.fn(async () => []), getGraph: vi.fn() }));
vi.mock("@/api/node-resources", () => ({
  getMaterialReadingSummary: vi.fn(async () => ({ state: { last_location: {}, visited_locations: [] } })),
  updateMaterialReadingState: vi.fn(async () => undefined),
  linkNodeResource: vi.fn(),
}));
vi.mock("@/components/resources/file-preview-content", () => ({
  FilePreviewContent: ({
    onTextSelection,
    audioDetails,
    pdfPage,
    pdfJumpTo,
    onPdfPageCountChange,
    onPdfVisiblePageChange,
  }: {
    onTextSelection?: TextSelectionHandler;
    audioDetails?: ReactNode;
    pdfPage?: number;
    pdfJumpTo?: { rect?: { y: number }; fraction?: number };
    onPdfPageCountChange?: (count: number) => void;
    onPdfVisiblePageChange?: (page: number, fraction?: number) => void;
  }) => {
    previewCallbacks.pageCount = onPdfPageCountChange;
    previewCallbacks.visiblePageChange = onPdfVisiblePageChange;
    return (
    <div data-testid="pdf-preview" data-reader-page={pdfPage} data-jump-y={pdfJumpTo?.rect?.y} data-jump-fraction={pdfJumpTo?.fraction} onMouseUp={(event) => onTextSelection?.(event.currentTarget.dataset.selection || "Enterprise data analysis", { page: Number(event.currentTarget.dataset.page || 2), bounding_rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.03 }] }, new DOMRect(20, 80, 120, 20))}>{audioDetails}</div>
    );
  },
}));
vi.mock("@/hooks/use-file-stream-url", () => ({
  useFileStreamUrl: () => ({ source: "blob:preview", failed: false, loading: false }),
}));
// 对话区有自己的测试；这里只验证工作台按能力装配了哪些区域。
vi.mock("./document-chat-panel", () => ({
  DocumentChatPanel: ({ suggestions, selection, additionalSelections, questionSeed }: { suggestions?: string[]; selection: PendingDocumentSelection | null; additionalSelections?: PendingDocumentSelection[]; questionSeed?: { text: string; insertMode?: string } }) => (
    <div data-testid="document-chat" data-suggestions={suggestions?.join("|") ?? ""} data-selection-page={String(selection?.locator.page ?? "")} data-selection-chunk={selection?.chunk_id ?? ""} data-selection-revision={selection?.document_revision_id ?? ""} data-additional-selections={additionalSelections?.map(item => item.selected_text).join("|") ?? ""} data-seed-mode={questionSeed?.insertMode ?? ""}>
      {selection?.selected_text}{questionSeed ? <span data-testid="question-seed">{questionSeed.text}</span> : null}
    </div>
  ),
}));

const imageFile: FileRecord = {
  id: "file-image",
  workspace_id: "ws",
  original_name: "image (44).png",
  created_at: new Date(Date.UTC(2026, 10, 25, 7, 7)).toISOString(),
  mime_type: "image/png",
  size_bytes: 232_346,
  sha256: "x",
  storage_status: "stored",
  parse_status: "pending",
  parse_capability: "attachment_only",
  parser_name: null,
  parser_version: null,
};

function renderLearningPage() {
  return renderWithProviders(
    <Routes>
      <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
    </Routes>,
    { initialEntries: ["/w/ws/documents/file-image"] },
  );
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(PDF_PAGE_STORAGE_KEY);
  vi.clearAllMocks();
});

describe("document learning workbench", () => {
  it("does not verify a mark against stale cached file metadata while refetching", async () => {
    const mark = readerVocabularyNotes[1];
    localStorage.setItem(readerMarksKey("preview", englishReadingFile.id), JSON.stringify([mark]));
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(workspaceQueryKey("preview", "files"), [englishReadingFile]);
    let complete!: (files: FileRecord[]) => void;
    vi.mocked(listFiles).mockImplementationOnce(() => new Promise<FileRecord[]>(resolve => { complete = resolve; }));
    vi.mocked(listFileChunks).mockResolvedValue(englishReadingChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([englishReadingRevision]);
    vi.mocked(listProviders).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, { queryClient, initialEntries: [`/w/preview/documents/english-reading?mark=${mark.id}`] });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    await act(async () => { previewCallbacks.pageCount?.(2); await Promise.resolve(); });
    expect(screen.getByTestId("pdf-preview")).toHaveAttribute("data-reader-page", "1");
    await act(async () => { complete([{ ...englishReadingFile, sha256: "changed-source" }]); });
    await screen.findByText("词句来源版本暂不可核对，请在原文中手动定位。");
    expect(screen.getByTestId("pdf-preview")).toHaveAttribute("data-reader-page", "1");
  });

  it.each(["valid", "stale", "user-navigation"])("handles a local vocabulary mark deep-link: %s", async (state) => {
    const mark = readerVocabularyNotes[1];
    const key = readerMarksKey("preview", englishReadingFile.id);
    const original = JSON.stringify([mark]);
    localStorage.setItem(key, original);
    vi.mocked(listFiles).mockResolvedValue([{ ...englishReadingFile, ...(state === "stale" ? { sha256: "changed-source" } : {}) }]);
    vi.mocked(listFileChunks).mockResolvedValue(englishReadingChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([englishReadingRevision]);
    vi.mocked(listProviders).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, { initialEntries: [`/w/preview/documents/english-reading?mark=${mark.id}`] });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    if (state === "user-navigation") fireEvent.pointerDown(screen.getByTestId("pdf-preview"));
    act(() => previewCallbacks.pageCount?.(2));
    if (state === "valid") {
      await waitFor(() => expect(screen.getByTestId("pdf-preview")).toHaveAttribute("data-reader-page", "2"));
      expect(screen.getByTestId("pdf-preview")).toHaveAttribute("data-jump-y", "0.3");
    } else {
      if (state === "stale") await screen.findByText("词句来源版本暂不可核对，请在原文中手动定位。");
      expect(screen.getByTestId("pdf-preview")).toHaveAttribute("data-reader-page", "1");
      expect(screen.getByTestId("pdf-preview")).not.toHaveAttribute("data-jump-y");
    }
    expect(localStorage.getItem(key)).toBe(original);
    expect(transcribeAudioFile).not.toHaveBeenCalled();
    localStorage.removeItem(key);
  });

  it.each([false, true])("links vocabulary explicitly and navigates only on source-practice confirmation (%s)", async (practice) => {
    const key = readerMarksKey("preview", englishReadingFile.id);
    const original = JSON.stringify([readerVocabularyNotes[0]]);
    localStorage.setItem(key, original);
    vi.mocked(listFiles).mockResolvedValue([englishReadingFile]);
    vi.mocked(listGraphs).mockResolvedValue([{ id: "english-graph", title: "English graph" }] as Awaited<ReturnType<typeof listGraphs>>);
    vi.mocked(getGraph).mockResolvedValue({ nodes: [{ id: "english-node", label: "Reading in context" }] } as Awaited<ReturnType<typeof getGraph>>);
    vi.mocked(linkNodeResource).mockRejectedValueOnce(new Error("Link failed"));
    function Destination() { return <div data-testid="practice-location">{useLocation().search}</div>; }
    renderWithProviders(<Routes>
      <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      <Route element={<Destination />} path="/w/:workspaceId/practice" />
    </Routes>, { initialEntries: ["/w/preview/documents/english-reading"] });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    fireEvent.click(screen.getByRole("button", { name: "显示目录" }));
    fireEvent.click(screen.getByRole("button", { name: "关联批注到学习图谱" }));
    expect(linkNodeResource).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "关联并去原文练习" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(linkNodeResource).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关联批注到学习图谱" }));
    await screen.findByRole("option", { name: "English graph" });
    fireEvent.change(screen.getByLabelText("学习图谱"), { target: { value: "english-graph" } });
    await screen.findByRole("option", { name: "Reading in context" });
    fireEvent.change(screen.getByLabelText("图谱节点"), { target: { value: "english-node" } });
    fireEvent.click(screen.getByRole("button", { name: practice ? "关联并去原文练习" : "确认关联", exact: true }));
    await screen.findByRole("alert");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("practice-location")).not.toBeInTheDocument();
    expect(localStorage.getItem(key)).toBe(original);
    vi.mocked(linkNodeResource).mockResolvedValueOnce({} as Awaited<ReturnType<typeof linkNodeResource>>);
    fireEvent.click(screen.getByRole("button", { name: practice ? "关联并去原文练习" : "确认关联", exact: true }));
    if (practice) {
      const location = new URLSearchParams((await screen.findByTestId("practice-location")).textContent!);
      expect(Object.fromEntries(location)).toEqual({ tab: "free", node: "english-node", material: "1", file: englishReadingFile.id });
    } else {
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(screen.queryByTestId("practice-location")).not.toBeInTheDocument();
    }
    expect(linkNodeResource).toHaveBeenLastCalledWith("english-graph", "english-node", expect.objectContaining({ file_id: englishReadingFile.id, source: "user", status: "confirmed" }));
    expect(localStorage.getItem(key)).toBe(original);
    localStorage.removeItem(key);
  });

  it("saves a contextual vocabulary note only on confirmation, retains legacy marks, and returns from self-review to its source", async () => {
    const key = readerMarksKey("preview", englishReadingFile.id);
    const legacy: ReaderMark = { id: "legacy-bookmark", page: 2, kind: "bookmark", text: "Existing bookmark", rects: [] };
    localStorage.setItem(key, JSON.stringify([legacy]));
    vi.mocked(listFiles).mockResolvedValue([englishReadingFile]);
    vi.mocked(listFileChunks).mockResolvedValue(englishReadingChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([englishReadingRevision]);
    vi.mocked(listProviders).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, { initialEntries: ["/w/preview/documents/english-reading"] });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    const preview = screen.getByTestId("pdf-preview");
    preview.dataset.selection = "bank";
    preview.dataset.page = "1";
    fireEvent.mouseUp(preview);
    await userEvent.click(screen.getByRole("button", { name: "英语精读" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "记词句笔记" }));
    expect(localStorage.getItem(key)).toBe(JSON.stringify([legacy]));
    expect(screen.getByRole("button", { name: "保存词句" })).toBeDisabled();
    expect(within(screen.getByRole("dialog", { name: "添加词句笔记" })).getByText(englishReadingChunks[0].content)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("本句释义"), { target: { value: "本句中的银行" } });
    fireEvent.click(screen.getByRole("button", { name: "保存词句" }));
    const saved = JSON.parse(localStorage.getItem(key)!);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toEqual(legacy);
    expect(saved[1]).toMatchObject({ text: "bank", note: "本句中的银行", page: 1, vocabulary: { version: 1, context: englishReadingChunks[0].content, document_revision_id: englishReadingRevision.id, chunk_id: englishReadingChunks[0].id } });
    fireEvent.click(screen.getByRole("button", { name: "词句自测" }));
    fireEvent.click(screen.getByRole("button", { name: "定位原文", exact: true }));
    expect(screen.getByTestId("pdf-preview")).toBe(preview);
    expect(preview).toHaveAttribute("data-reader-page", "1");
    expect(preview).toHaveAttribute("data-jump-y", "0.2");
    expect(screen.getByTestId("document-chat")).toBeEmptyDOMElement();
    expect(transcribeAudioFile).not.toHaveBeenCalled();
  });

  it("reviews stored paper notes, returns to their original position, and toggles a single page bookmark", async () => {
    const fileId = "annotated-pdf";
    const note: ReaderMark = { id: "saved-note", page: 3, kind: "note", text: "Exact source", note: "Review the method", rects: [{ x: 0.1, y: 0.35, width: 0.6, height: 0.03 }] };
    const key = readerMarksKey("ws", fileId);
    localStorage.setItem(key, JSON.stringify([note]));
    vi.mocked(listFiles).mockResolvedValue([{ ...imageFile, id: fileId, original_name: "annotated.pdf", mime_type: "application/pdf", parse_capability: "indexed_qa" }]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listGoals).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);
    try {
      renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, { initialEntries: [`/w/ws/documents/${fileId}`] });
      await screen.findByRole("heading", { name: "annotated.pdf" });
      fireEvent.click(screen.getByRole("button", { name: "显示目录" }));
      const preview = screen.getByTestId("pdf-preview");
      fireEvent.click(screen.getByRole("button", { name: "定位第 3 页批注：Review the method" }));
      expect(screen.getByTestId("pdf-preview")).toBe(preview);
      expect(preview).toHaveAttribute("data-reader-page", "3");
      expect(preview).toHaveAttribute("data-jump-y", "0.35");
      expect(screen.getByRole("button", { name: "关联批注到学习图谱" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "编辑第 3 页批注" }));
      fireEvent.change(screen.getByLabelText("批注内容"), { target: { value: "Checked against original source" } });
      fireEvent.click(screen.getByRole("button", { name: "保存批注" }));
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...note, note: "Checked against original source" }]);
      fireEvent.click(screen.getByRole("button", { name: "添加本页书签" }));
      expect(screen.getByRole("button", { name: "移除本页书签" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "移除本页书签" }));
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(1);
      expect(screen.getByTestId("document-chat")).toBeEmptyDOMElement();
    } finally { localStorage.removeItem(key); }
  });

  it("prepares context-first English questions, promotes the current source, and preserves earlier references", async () => {
    vi.mocked(listFiles).mockResolvedValue([englishReadingFile]);
    vi.mocked(listFileChunks).mockResolvedValue(englishReadingChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([englishReadingRevision]);
    vi.mocked(listProviders).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, {
      initialEntries: ["/w/preview/documents/english-reading"],
    });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    const preview = screen.getByTestId("pdf-preview");
    const chat = screen.getByTestId("document-chat");
    preview.dataset.selection = "students";
    preview.dataset.page = "2";
    fireEvent.mouseUp(preview);
    fireEvent.click(screen.getByRole("button", { name: "询问 AI" }));
    expect(chat).toHaveTextContent("students");
    preview.dataset.selection = "bank";
    preview.dataset.page = "1";
    fireEvent.mouseUp(preview);
    const readingTrigger = screen.getByRole("button", { name: "英语精读" });
    await userEvent.click(readingTrigger);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(readingTrigger).toHaveFocus());
    await userEvent.click(readingTrigger);
    await userEvent.click(screen.getByRole("menuitem", { name: "语境释义" }));
    expect(screen.getByTestId("question-seed")).toHaveTextContent('"bank"');
    expect(screen.getByTestId("question-seed")).toHaveTextContent(englishReadingChunks[0].content);
    expect(chat).toHaveAttribute("data-selection-chunk", englishReadingChunks[0].id);
    expect(chat).toHaveAttribute("data-selection-revision", englishReadingRevision.id);
    expect(chat).toHaveAttribute("data-selection-page", "1");
    expect(chat).toHaveAttribute("data-additional-selections", "students");
    expect(chat).toHaveAttribute("data-seed-mode", "append");
    expect(screen.queryByRole("toolbar", { name: "划词操作" })).not.toBeInTheDocument();
  });

  it("keeps English actions out of Chinese selections and disables them before indexing", async () => {
    vi.mocked(listFiles).mockResolvedValue([englishReadingFile]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, {
      initialEntries: ["/w/preview/documents/english-reading"],
    });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    const preview = screen.getByTestId("pdf-preview");
    preview.dataset.selection = "这段中文仍然使用原有操作";
    fireEvent.mouseUp(preview);
    expect(screen.queryByRole("button", { name: "英语精读" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "询问 AI" })).toBeInTheDocument();
    preview.dataset.selection = "bank";
    fireEvent.mouseUp(preview);
    expect(screen.getByRole("button", { name: "英语精读" })).toBeDisabled();
    expect(screen.queryByTestId("question-seed")).not.toBeInTheDocument();
  });

  it("uses a chunk's revision for English reading when the revision list is unavailable", async () => {
    vi.mocked(listFiles).mockResolvedValue([englishReadingFile]);
    vi.mocked(listFileChunks).mockResolvedValue(englishReadingChunks);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, {
      initialEntries: ["/w/preview/documents/english-reading"],
    });
    await screen.findByRole("heading", { name: englishReadingFile.original_name });
    const preview = screen.getByTestId("pdf-preview");
    preview.dataset.selection = "bank";
    preview.dataset.page = "1";
    fireEvent.mouseUp(preview);
    await userEvent.click(screen.getByRole("button", { name: "英语精读" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "句子结构" }));
    expect(screen.getByTestId("document-chat")).toHaveAttribute("data-selection-revision", englishReadingRevision.id);
    expect(screen.getByTestId("question-seed")).toHaveTextContent("先提取主语");
  });

  it.each([false, true])("keeps saved audio transcripts readable without a stored ASR provider (realtime only: %s)", async (realtimeOnly) => {
    vi.mocked(listFiles).mockResolvedValue([audioStudyFile]);
    vi.mocked(listAudioTranscriptions).mockResolvedValue([audioStudyTranscript]);
    vi.mocked(listProviders).mockResolvedValue(realtimeOnly ? [{ ...audioStudyProvider, capabilities: { default_transcription_model_id: "gpt-4o-realtime-preview" } }] : []);
    renderWithProviders(<Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>, {
      initialEntries: [`/w/preview/documents/${audioStudyFile.id}`],
    });
    expect(await screen.findByText(/The library opens at nine/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新转写" })).toBeDisabled();
    await userEvent.click(screen.getByRole("tab", { name: "盲听", exact: true }));
    expect(screen.queryByText(/The library opens at nine/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "我的听写" }), { target: { value: "The library opens at night." } });
    fireEvent.click(screen.getByRole("button", { name: "核对文稿" }));
    expect(screen.getByText(/The library opens at nine/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "我的听写" })).toHaveValue("The library opens at night.");
    expect(transcribeAudioFile).not.toHaveBeenCalled();
  });

  it("keeps document-only concepts out of an image workbench", async () => {
    vi.mocked(listFiles).mockResolvedValue([imageFile]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listGoals).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);

    renderLearningPage();

    expect(await screen.findByRole("heading", { name: "image (44).png" })).toBeInTheDocument();
    // 图片没有文档版本、章节目录和定位，相关入口一律不渲染。
    expect(screen.queryByText(/尚未建立文档版本/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /显示目录/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /定位/ })).not.toBeInTheDocument();
    // 也不再把「发送给模型解析」和 Provider 技术说明摆在主界面上。
    expect(screen.queryByRole("button", { name: /发送给模型解析/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/识图 Provider/)).not.toBeInTheDocument();
    // 图片查看区提供轻量查看工具，对话区拿到针对图片的提问建议。
    expect(await screen.findByRole("toolbar", { name: "图片查看工具" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "适应窗口" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /图片/ })).toBeInTheDocument();
    expect(screen.getByTestId("document-chat")).toHaveAttribute("data-suggestions", "解释图中内容|分析图中的结构与关系|提取图中的文字");
  });

  it.each([true, false])("keeps PDF selections in the reader until explicitly attached (indexed: %s)", async (indexed) => {
    const pdfFile: FileRecord = {
      id: "file-pdf",
      workspace_id: "ws",
      original_name: "paper.pdf",
      created_at: new Date(Date.UTC(2026, 10, 25, 7, 7)).toISOString(),
      mime_type: "application/pdf",
      size_bytes: 512_000,
      sha256: "pdf",
      storage_status: "stored",
      parse_status: "indexed",
      parse_capability: "indexed_qa",
      parser_name: "pymupdf",
      parser_version: "1",
    };
    vi.mocked(listFiles).mockResolvedValue([pdfFile]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue(indexed ? [{ id: "revision-1" } as Awaited<ReturnType<typeof listDocumentRevisions>>[number]] : []);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listGoals).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: ["/w/ws/documents/file-pdf"] },
    );

    expect(await screen.findByRole("heading", { name: "paper.pdf" })).toBeInTheDocument();
    const preview = screen.getByTestId("pdf-preview");
    const chat = screen.getByTestId("document-chat");
    fireEvent.mouseUp(preview);
    expect(chat).toBeEmptyDOMElement();
    const writeText = vi.fn(async () => undefined);
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      fireEvent.click(screen.getByRole("button", { name: "复制" }));
      await screen.findByRole("button", { name: "已复制" });
      expect(writeText).toHaveBeenCalledWith("Enterprise data analysis");
      expect(chat).toBeEmptyDOMElement();
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    if (indexed) {
      await screen.findByText(/版本/);
      fireEvent.click(screen.getByRole("button", { name: "询问 AI" }));
      await waitFor(() => expect(chat).toHaveTextContent("Enterprise data analysis"));
      expect(chat).toHaveAttribute("data-selection-page", "2");
    }
    expect(screen.getByTestId("pdf-preview")).toBe(preview);
    expect(screen.queryByRole("button", { name: /证据/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /图谱/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看证据与图谱" })).not.toBeInTheDocument();
    expect(screen.queryByText("证据检索")).not.toBeInTheDocument();
    expect(screen.queryByText("从文档构建图谱")).not.toBeInTheDocument();
  });

  it("clears stale PWA remembered route and provides exit navigation when document is missing", async () => {
    saveLastWorkspaceRoute("ws", "/w/ws/documents/deleted-doc");
    vi.mocked(listFiles).mockResolvedValue([]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
        <Route element={<div data-testid="sources-page">Sources</div>} path="/w/:workspaceId/sources" />
      </Routes>,
      { initialEntries: ["/w/ws/documents/deleted-doc"] },
    );

    expect(await screen.findByText("文档不存在或无权访问。")).toBeInTheDocument();
    await waitFor(() => {
      expect(readLastWorkspaceRoute("ws")).toBeNull();
    });
    expect(screen.getByRole("button", { name: "打开菜单" })).toBeInTheDocument();
    const backButtons = screen.getAllByRole("button", { name: "返回资料库" });
    expect(backButtons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(backButtons[0]);
    expect(await screen.findByTestId("sources-page")).toBeInTheDocument();
  });

  it("initializes PDF page immediately from localStorage cache, keeps newer local page over older remote, and flushes on pagehide", async () => {
    const fileId = "cached-pdf";
    const localTime = Date.UTC(2026, 11, 16, 12, 0, 0);
    localStorage.setItem(
      PDF_PAGE_STORAGE_KEY,
      JSON.stringify({ [fileId]: { page: 7, updatedAt: localTime } }),
    );
    vi.mocked(listFiles).mockResolvedValue([
      {
        ...imageFile,
        id: fileId,
        original_name: "cached.pdf",
        mime_type: "application/pdf",
        parse_capability: "indexed_qa",
      },
    ]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);

    let resolveRemote!: (value: Awaited<ReturnType<typeof getMaterialReadingSummary>>) => void;
    vi.mocked(getMaterialReadingSummary).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRemote = resolve; }),
    );

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: [`/w/ws/documents/${fileId}`] },
    );

    // Even before remote reading summary resolves, the viewer opens directly on page 7 (no page-1 flash).
    const preview = await screen.findByTestId("pdf-preview");
    expect(preview).toHaveAttribute("data-reader-page", "7");

    // Older remote state (page 3) must NOT overwrite the newer local page 7.
    await act(async () => {
      resolveRemote({
        state: {
          resource_kind: "file",
          resource_id: fileId,
          last_location: { page: 3 },
          visited_locations: ["page:3"],
          visited_units: 1,
          total_units: 20,
          reading_progress: 0.15,
          last_read_at: new Date(localTime - 60_000).toISOString(),
        },
        linked_nodes: [],
        related_qa_count: 0,
      });
      await Promise.resolve();
    });
    expect(preview).toHaveAttribute("data-reader-page", "7");

    // Flipping to page 11 writes synchronously to localStorage and flushes on pagehide.
    act(() => {
      previewCallbacks.visiblePageChange?.(11);
    });
    expect(preview).toHaveAttribute("data-reader-page", "11");
    expect(JSON.parse(localStorage.getItem(PDF_PAGE_STORAGE_KEY)!)[fileId].page).toBe(11);

    // Remove and trigger pagehide -> immediate flush restores page 11 in localStorage.
    localStorage.removeItem(PDF_PAGE_STORAGE_KEY);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(JSON.parse(localStorage.getItem(PDF_PAGE_STORAGE_KEY)!)[fileId].page).toBe(11);
  });

  it("syncs remote PDF page when remote last_read_at is newer than local cache and enforces 50-doc LRU cap", async () => {
    const fileId = "remote-newer-pdf";
    const localTime = Date.UTC(2026, 11, 16, 10, 0, 0);
    const seed: Record<string, { page: number; updatedAt: number }> = {};
    for (let i = 1; i <= 50; i += 1) {
      seed[`old-doc-${i}`] = { page: i, updatedAt: localTime - 1000 * i };
    }
    seed[fileId] = { page: 4, updatedAt: localTime };
    localStorage.setItem(PDF_PAGE_STORAGE_KEY, JSON.stringify(seed));

    vi.mocked(listFiles).mockResolvedValue([
      {
        ...imageFile,
        id: fileId,
        original_name: "remote-newer.pdf",
        mime_type: "application/pdf",
        parse_capability: "indexed_qa",
      },
    ]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);
    vi.mocked(getMaterialReadingSummary).mockResolvedValueOnce({
      state: {
        resource_kind: "file",
        resource_id: fileId,
        last_location: { page: 14 },
        visited_locations: ["page:14"],
        visited_units: 1,
        total_units: 30,
        reading_progress: 0.45,
        last_read_at: new Date(localTime + 120_000).toISOString(),
      },
      linked_nodes: [],
      related_qa_count: 0,
    });

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: [`/w/ws/documents/${fileId}`] },
    );

    const preview = await screen.findByTestId("pdf-preview");
    await waitFor(() => expect(preview).toHaveAttribute("data-reader-page", "14"));
    const stored = JSON.parse(localStorage.getItem(PDF_PAGE_STORAGE_KEY)!) as Record<string, { page: number }>;
    expect(Object.keys(stored).length).toBeLessThanOrEqual(50);
    expect(stored[fileId]?.page).toBe(14);
    expect(stored["old-doc-1"]).toBeUndefined();
  });

  it("persists and restores { page, fraction } on cold start, scroll events, visibilitychange hidden, and supports legacy numeric entries", async () => {
    const fileId = "fraction-pdf";
    const localTime = Date.UTC(2026, 11, 16, 14, 0, 0);
    localStorage.setItem(
      PDF_PAGE_STORAGE_KEY,
      JSON.stringify({
        "legacy-numeric-doc": 6,
        [fileId]: { page: 5, fraction: 0.42, updatedAt: localTime },
      }),
    );
    vi.mocked(listFiles).mockResolvedValue([
      {
        ...imageFile,
        id: fileId,
        original_name: "fraction.pdf",
        mime_type: "application/pdf",
        parse_capability: "indexed_qa",
      },
    ]);
    vi.mocked(listFileChunks).mockResolvedValue([]);
    vi.mocked(listDocumentRevisions).mockResolvedValue([]);
    vi.mocked(listDocumentConceptBranches).mockResolvedValue([]);
    vi.mocked(listProviders).mockResolvedValue([]);

    renderWithProviders(
      <Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
      </Routes>,
      { initialEntries: [`/w/ws/documents/${fileId}`] },
    );

    const preview = await screen.findByTestId("pdf-preview");
    expect(preview).toHaveAttribute("data-reader-page", "5");
    expect(preview).toHaveAttribute("data-jump-fraction", "0.42");

    // Simulate scroll updating pageFraction within page 5 via PDF_POSITION_CHANGE_EVENT.
    act(() => {
      preview.dispatchEvent(
        new CustomEvent(PDF_POSITION_CHANGE_EVENT, {
          bubbles: true,
          detail: { page: 5, fraction: 0.67 },
        }),
      );
    });
    const afterScroll = JSON.parse(localStorage.getItem(PDF_PAGE_STORAGE_KEY)!) as Record<
      string,
      { page: number; fraction?: number }
    >;
    expect(afterScroll[fileId]).toMatchObject({ page: 5, fraction: 0.67 });
    // Legacy numeric entry was preserved and migrated cleanly.
    expect(afterScroll["legacy-numeric-doc"]?.page).toBe(6);

    // Flush on visibilitychange === "hidden" preserves exact { page, fraction }.
    localStorage.removeItem(PDF_PAGE_STORAGE_KEY);
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    } finally {
      if (originalHidden) Object.defineProperty(document, "hidden", originalHidden);
      else Reflect.deleteProperty(document, "hidden");
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility);
      else Reflect.deleteProperty(document, "visibilityState");
    }

    const flushed = JSON.parse(localStorage.getItem(PDF_PAGE_STORAGE_KEY)!) as Record<
      string,
      { page: number; fraction?: number }
    >;
    expect(flushed[fileId]).toMatchObject({ page: 5, fraction: 0.67 });
  });
});
