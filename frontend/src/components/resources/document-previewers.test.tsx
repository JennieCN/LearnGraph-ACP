import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BlobImage, ExcelWorkbookViewer, HtmlDocumentViewer, RtfDocumentViewer, TextDocumentViewer } from "./document-previewers";

/**
 * Regression guard for the PDF preview crash "Cannot convert object to
 * primitive value".
 *
 * A dynamic `import("...?url")` resolves to the module namespace object of the
 * Vite asset module (`{ default: "<url>" }`), not to a bare URL string. A
 * namespace object has a null prototype, so coercing it with `String(...)`
 * throws a TypeError before `GlobalWorkerOptions.workerSrc` is ever assigned
 * and every PDF preview fails to load. These tests therefore mock the `?url`
 * module exactly the way Vite shapes it and assert the worker source ends up as
 * the URL string.
 */

const workerSrcAssignments: unknown[] = [];
const passwordChallenge = vi.hoisted(() => ({ enabled: false, attempts: [] as string[] }));
const rangeCapture = vi.hoisted(() => ({
  transport: null as null | {
    requestDataRange: (begin: number, end: number) => void;
    received: Array<{ begin: number; length: number }>;
  },
}));
const pdfRenderMock = vi.hoisted(() => ({
  enabled: false,
  numPages: 3,
  pageWidth: 400,
  pageHeight: 600,
  populateTextLayer: false,
  renderCalls: [] as Array<{
    pageNumber: number;
    canvas: HTMLCanvasElement;
    transform?: number[];
    viewport: { width: number; height: number; scale: number };
  }>,
  cleanups: [] as number[],
}));

vi.mock("pdfjs-dist", () => {
  const GlobalWorkerOptions = {
    get workerSrc() {
      return "";
    },
    set workerSrc(value: unknown) {
      workerSrcAssignments.push(value);
    },
  };
  return {
    GlobalWorkerOptions,
    PasswordResponses: { INCORRECT_PASSWORD: 2 },
    PDFDataRangeTransport: class {
      length: number;
      received: Array<{ begin: number; length: number }> = [];
      constructor(length: number) {
        this.length = length;
      }
      onDataRange(begin: number, chunk: Uint8Array) {
        this.received.push({ begin, length: chunk.length });
      }
    },
    getDocument: (params?: { range?: { requestDataRange: (begin: number, end: number) => void; received: Array<{ begin: number; length: number }> } }) => {
      rangeCapture.transport = params?.range ?? null;
      const document = {
        numPages: pdfRenderMock.enabled ? pdfRenderMock.numPages : 3,
        getPage: async (pageNumber: number) => {
          if (!pdfRenderMock.enabled) {
            throw new Error("page rendering is out of scope for this test");
          }
          return {
            getViewport: ({ scale }: { scale: number }) => ({
              width: pdfRenderMock.pageWidth * scale,
              height: pdfRenderMock.pageHeight * scale,
              scale,
            }),
            render: (params: {
              canvas: HTMLCanvasElement;
              transform?: number[];
              viewport: { width: number; height: number; scale: number };
            }) => {
              pdfRenderMock.renderCalls.push({ pageNumber, ...params });
              return { promise: Promise.resolve(), cancel: vi.fn() };
            },
            streamTextContent: () =>
              new ReadableStream({
                start(controller) {
                  controller.close();
                },
              }),
            getAnnotations: async () => [],
            cleanup: () => {
              pdfRenderMock.cleanups.push(pageNumber);
            },
          };
        },
        destroy: async () => undefined,
      };
      if (!passwordChallenge.enabled) return { promise: Promise.resolve(document) };
      let resolveDocument!: (value: typeof document) => void;
      const task = {
        onPassword: undefined as undefined | ((submit: (password: string) => void, reason: number) => void),
        promise: new Promise<typeof document>((resolve) => { resolveDocument = resolve; }),
        destroy: async () => undefined,
      };
      const submit = (password: string) => {
        passwordChallenge.attempts.push(password);
        if (password === "correct") resolveDocument(document);
        else queueMicrotask(() => task.onPassword?.(submit, 2));
      };
      queueMicrotask(() => task.onPassword?.(submit, 1));
      return task;
    },
    TextLayer: class {
      private container?: HTMLElement;
      constructor(params?: { container?: HTMLElement }) {
        this.container = params?.container;
      }
      render() {
        if (pdfRenderMock.populateTextLayer && this.container) {
          const span = document.createElement("span");
          span.setAttribute("role", "presentation");
          span.textContent = "Transformer attention mechanism";
          this.container.appendChild(span);
        }
        return Promise.resolve();
      }
      cancel() {}
    },
  };
});

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({
  default: "/assets/pdf.worker.min-test.mjs",
}));

const { PdfDocumentViewer } = await import("./document-previewers");

function pdfBlob() {
  return {
    arrayBuffer: async () => new ArrayBuffer(16),
  } as unknown as Blob;
}

describe("PdfDocumentViewer worker bootstrap", () => {
  beforeEach(() => {
    passwordChallenge.enabled = false;
    passwordChallenge.attempts = [];
    rangeCapture.transport = null;
    pdfRenderMock.enabled = false;
    pdfRenderMock.numPages = 3;
    pdfRenderMock.renderCalls = [];
    pdfRenderMock.cleanups = [];
  });
  it("assigns the ?url default export as the worker source", async () => {
    workerSrcAssignments.length = 0;

    render(
      <PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />,
    );

    await waitFor(() => {
      expect(workerSrcAssignments).toContain("/assets/pdf.worker.min-test.mjs");
    });
    // The URL must be the raw string; coercing the module namespace instead
    // yields "[object Object]" (or throws for a real namespace object).
    for (const assigned of workerSrcAssignments) {
      expect(typeof assigned).toBe("string");
    }
  });

  it("loads the document without a viewer-level error", async () => {
    render(
      <PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />,
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/PDF 第 1 页/u)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Cannot convert object to primitive value/u)).toBeNull();
  });

  it("allows retrying an incorrect document password", async () => {
    passwordChallenge.enabled = true;
    render(<PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />);
    fireEvent.change(await screen.findByLabelText("PDF 打开密码"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "打开 PDF" }));
    await screen.findByText("密码不正确，请重试。");
    fireEvent.change(screen.getByLabelText("PDF 打开密码"), { target: { value: "correct" } });
    fireEvent.click(screen.getByRole("button", { name: "打开 PDF" }));
    await screen.findByLabelText(/PDF 第 1 页/u);
    expect(passwordChallenge.attempts).toEqual(["wrong", "correct"]);
  });

  it("clamps range requests to file size and delivers segments larger than 8 MB", async () => {
    const read = vi.fn(async (begin: number, end: number) => new Uint8Array(end - begin));
    const fileSize = 10 * 1024 * 1024 + 512;
    render(
      <PdfDocumentViewer
        source={{ size: fileSize, read }}
        pageNumber={1}
        scale={1}
        theme="paper"
      />,
    );

    await waitFor(() => {
      expect(rangeCapture.transport).not.toBeNull();
    });
    rangeCapture.transport!.requestDataRange(0, fileSize + 4096);
    await waitFor(() => {
      expect(rangeCapture.transport!.received).toEqual([{ begin: 0, length: fileSize }]);
    });
    expect(read).toHaveBeenCalledWith(0, fileSize, expect.any(AbortSignal));
  });
});

describe("document text readers", () => {
  it("finishes loading an empty text file", async () => {
    render(<TextDocumentViewer blob={new Blob([])} filename="empty.txt" />);
    await screen.findByText("此文件为空。");
    expect(screen.queryByRole("status")).toBeNull();
  });
  it("shows Markdown through the existing renderer and retains source mode", async () => {
    render(<TextDocumentViewer blob={new Blob(["# Reader heading\n\n**bold**"])} filename="readme.md" />);
    await screen.findByRole("heading", { name: "Reader heading" });
    fireEvent.click(screen.getByRole("button", { name: "源码" }));
    expect(document.querySelector("pre")?.textContent).toContain("# Reader heading");
  });
  it("finishes loading empty HTML with the existing explicit empty-state error", async () => {
    render(<HtmlDocumentViewer blob={new Blob([])} filename="empty.html" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("HTML 文件为空，无法预览。");
    expect(screen.queryByTitle("预览 empty.html")).not.toBeInTheDocument();
    expect(screen.queryByText("正在读取 HTML…")).toBeNull();
    expect(screen.getByText("内联脚本在隔离沙箱中运行；网络已启用，宿主页面访问已禁用")).toBeInTheDocument();
  });

  it("keeps nonempty HTML in a script-only iframe without host-origin or top-navigation access", async () => {
    render(<HtmlDocumentViewer blob={new Blob(["<p>Controlled HTML fixture</p>"])} filename="isolated.html" />);
    const frame = await screen.findByTitle("预览 isolated.html");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("hides the inner HTML header when hideHeader is enabled", async () => {
    render(<HtmlDocumentViewer blob={new Blob(["<p>ok</p>"])} filename="inline.html" hideHeader />);
    expect(await screen.findByTitle("预览 inline.html")).toHaveAttribute("sandbox", "allow-scripts");
    expect(screen.queryByRole("group", { name: "HTML 查看模式" })).toBeNull();
    expect(screen.queryByText("内联脚本在隔离沙箱中运行；网络已启用，宿主页面访问已禁用")).toBeNull();
  });

  it("enables adaptive height measurement and removes fixed 36rem min-height when autoHeight is enabled", async () => {
    const blob = new Blob(["<style>body{min-height:100vh}</style><p>ok</p>"]);
    const { rerender } = render(
      <HtmlDocumentViewer
        autoHeight
        blob={blob}
        filename="adaptive.html"
        hideHeader
        initialHeight={280}
      />,
    );
    const frame = await screen.findByTitle("预览 adaptive.html");
    expect(frame).not.toHaveClass("min-h-[36rem]");
    expect(frame.style.height).toBe("280px");
    expect(frame.getAttribute("srcdoc")).toContain("lg.artifact-size");
    expect(frame.getAttribute("srcdoc")).toContain("data-lg-auto-size");

    rerender(
      <HtmlDocumentViewer
        autoHeight
        blob={blob}
        expanded
        filename="adaptive.html"
        hideHeader
        initialHeight={280}
      />,
    );
    const expandedFrame = await screen.findByTitle("预览 adaptive.html");
    expect(expandedFrame.style.height).toBe("");
    expect(expandedFrame).toHaveClass("flex-1");
  });

  it("supports compact workspace toolbar with fit-width, original-size, and fullscreen without weakening sandbox", async () => {
    render(
      <HtmlDocumentViewer
        blob={new Blob(["<h1>https://example.com/long-url</h1>"])}
        compactHeader
        filename="note.html"
      />,
    );
    const frame = await screen.findByTitle("预览 note.html");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(screen.queryByText("note.html")).toBeNull();
    expect(screen.queryByText(/内联脚本在隔离沙箱中运行/)).toBeNull();
    expect(screen.getByRole("button", { name: "视图缩放：适应宽度" })).toBeInTheDocument();
    expect(frame.closest("[data-html-scale]")).toHaveAttribute("data-html-scale", "fit");
  });

  it("uses the workbook grid for quoted CSV fields, line breaks and literal formulas", async () => {
    const csv = 'name,note,value\r\n"A,B","two\nlines","=1+1"\r\n"say ""hi""",end,42';
    render(<ExcelWorkbookViewer blob={new Blob([csv], { type: "text/csv" })} filename="data.csv" />);
    await screen.findByText("A,B", {}, { timeout: 5000 });
    expect(screen.getByText("two lines")).toBeInTheDocument();
    expect(screen.getByText("=1+1")).toBeInTheDocument();
    expect(screen.getByText('say "hi"')).toBeInTheDocument();
  });

  it("renders RTF formatting inside the shared sandbox instead of showing control words", async () => {
    const rtf = '{\\rtf1\\ansi Hello \\b bold\\b0\\par}';
    render(<RtfDocumentViewer blob={new Blob([rtf], { type: "application/rtf" })} filename="notes.rtf" />);
    const frame = await screen.findByTitle("预览 notes.rtf", {}, { timeout: 5000 });
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("bold");
    expect(frame.getAttribute("srcdoc")).not.toContain("\\rtf1");
  });
});

const pngBlob = () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });

describe("BlobImage · 资料库图片预览的缩放入口", () => {
  beforeEach(() => {
    // jsdom 不实现 objectURL，而预览靠它把 blob 变成 <img src>。
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: vi.fn(() => "blob:mock-image"),
      });
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    }
  });

  it("zoomable：点击图片进入共享灯箱，可继续放大/重置", async () => {
    render(<BlobImage alt="结构图.png" blob={pngBlob()} zoomable />);

    const trigger = await screen.findByRole("button", { name: "放大预览 结构图.png" });
    expect(trigger).toHaveTextContent("点击放大");

    fireEvent.click(trigger);

    // 复用共享灯箱：工具条就是聊天里那一套，不是另写一份。
    const zoomIn = await screen.findByRole("button", { name: "放大图片" });
    expect(screen.getByLabelText("当前缩放 100%")).toBeInTheDocument();

    fireEvent.click(zoomIn);
    expect(screen.getByLabelText("当前缩放 125%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重置缩放" })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "重置缩放" }));
    expect(screen.getByLabelText("当前缩放 100%")).toBeInTheDocument();
  });

  it("默认不开缩放：没有放大入口，其它预览调用点行为不变", async () => {
    render(<BlobImage alt="结构图.png" blob={pngBlob()} />);

    const img = await screen.findByAltText("结构图.png");
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("decoding", "async");
    expect(screen.queryByRole("button", { name: /放大预览/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "放大图片" })).toBeNull();
  });
});

describe("PdfPage GPU memory cap, cleanup & background release", () => {
  const originalMatchMedia = window.matchMedia;
  const originalDprDescriptor = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
  const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden");
  const originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");

  function setPhoneViewport(isPhone: boolean) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string): MediaQueryList => ({
        matches: query.includes("max-width: 767px") ? isPhone : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
  }

  function setDocumentHidden(hidden: boolean) {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: hidden ? "hidden" : "visible",
    });
  }

  beforeEach(() => {
    pdfRenderMock.enabled = true;
    pdfRenderMock.numPages = 6;
    pdfRenderMock.pageWidth = 400;
    pdfRenderMock.pageHeight = 600;
    pdfRenderMock.populateTextLayer = false;
    pdfRenderMock.renderCalls = [];
    pdfRenderMock.cleanups = [];
    setDocumentHidden(false);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({ drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D,
    );
  });

  afterEach(() => {
    pdfRenderMock.enabled = false;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    if (originalDprDescriptor) {
      Object.defineProperty(window, "devicePixelRatio", originalDprDescriptor);
    }
    if (originalHiddenDescriptor) {
      Object.defineProperty(document, "hidden", originalHiddenDescriptor);
    } else {
      Reflect.deleteProperty(document, "hidden");
    }
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
    } else {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });

  it("caps outputScale at 1.75 on phone and 2 on desktop when DPR is 3", async () => {
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 3 });

    setPhoneViewport(true);
    const phoneView = render(
      <PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />,
    );
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));
    expect(pdfRenderMock.renderCalls[0]?.transform).toEqual([1.75, 0, 0, 1.75, 0, 0]);
    const phoneCanvas = phoneView.container.querySelector("canvas")!;
    expect(phoneCanvas.width).toBe(700);
    expect(phoneCanvas.height).toBe(1050);
    phoneView.unmount();

    // Unmount cleanup must zero the visible canvas backing store and call page.cleanup().
    expect(phoneCanvas.width).toBe(0);
    expect(phoneCanvas.height).toBe(0);
    expect(pdfRenderMock.cleanups).toContain(1);

    pdfRenderMock.renderCalls = [];
    setPhoneViewport(false);
    const desktopView = render(
      <PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />,
    );
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));
    expect(pdfRenderMock.renderCalls[0]?.transform).toEqual([2, 0, 0, 2, 0, 0]);
    const desktopCanvas = desktopView.container.querySelector("canvas")!;
    expect(desktopCanvas.width).toBe(800);
    expect(desktopCanvas.height).toBe(1200);
    desktopView.unmount();
  });

  it("zeros the offscreen canvas immediately after samePageRescale drawImage", async () => {
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    setPhoneViewport(false);
    const blob = pdfBlob();
    const view = render(
      <PdfDocumentViewer blob={blob} pageNumber={1} scale={1} theme="paper" />,
    );
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));
    const visibleCanvas = view.container.querySelector("canvas")!;
    expect(visibleCanvas.width).toBe(400);

    view.rerender(
      <PdfDocumentViewer blob={blob} pageNumber={1} scale={1.5} theme="paper" />,
    );
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(2));
    const offscreenCanvas = pdfRenderMock.renderCalls[1]!.canvas;
    expect(offscreenCanvas).not.toBe(visibleCanvas);
    await waitFor(() => {
      expect(visibleCanvas.width).toBe(600);
      expect(offscreenCanvas.width).toBe(0);
      expect(offscreenCanvas.height).toBe(0);
    });
    view.unmount();
  });

  it("releases canvas GPU pixels on visibilitychange hidden while preserving page height, and redraws on visible", async () => {
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    setPhoneViewport(true);
    const view = render(
      <PdfDocumentViewer blob={pdfBlob()} pageNumber={1} scale={1} theme="paper" />,
    );
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));
    const pageBox = screen.getByLabelText("PDF 第 1 页");
    const canvas = pageBox.querySelector("canvas")!;
    expect(canvas.width).toBe(400);
    expect(canvas.height).toBe(600);
    expect(pageBox.style.height).toBe("600px");

    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    // Page box retains its height so continuous scrolling does not jump.
    expect(pageBox.style.height).toBe("600px");

    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(2));
    expect(canvas.width).toBe(400);
    expect(canvas.height).toBe(600);
    view.unmount();
  });

  it("tightens phone continuous-scroll preload window to visible pages plus at most 1 adjacent page", async () => {
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1 });
    setPhoneViewport(true);
    const phoneView = render(
      <PdfDocumentViewer blob={pdfBlob()} continuous pageNumber={3} scale={1} theme="paper" />,
    );
    await waitFor(() => {
      expect(screen.getByLabelText("PDF 第 3 页")).toBeInTheDocument();
    });
    // Scrolling down (default) on phone: page 3 visible + at most 1 page below (page 4); page 2 is NOT pre-mounted.
    expect(screen.queryByLabelText("PDF 第 2 页")).toBeNull();
    expect(screen.getByLabelText("PDF 第 4 页")).toBeInTheDocument();
    phoneView.unmount();

    setPhoneViewport(false);
    const desktopView = render(
      <PdfDocumentViewer blob={pdfBlob()} continuous pageNumber={3} scale={1} theme="paper" />,
    );
    await waitFor(() => {
      expect(screen.getByLabelText("PDF 第 3 页")).toBeInTheDocument();
    });
    // Desktop still keeps 1 page buffer on both sides.
    expect(screen.getByLabelText("PDF 第 2 页")).toBeInTheDocument();
    expect(screen.getByLabelText("PDF 第 4 页")).toBeInTheDocument();
    desktopView.unmount();
  });

  it("sets data-pdf-page on PdfPage and suppresses internal selectionchange listener on phone viewports", async () => {
    pdfRenderMock.populateTextLayer = true;
    const onTextSelection = vi.fn();

    // Phone viewport: data-pdf-page is present, and internal selectionchange does NOT fire onTextSelection.
    setPhoneViewport(true);
    const phoneView = render(
      <PdfDocumentViewer
        blob={pdfBlob()}
        onTextSelection={onTextSelection}
        pageNumber={4}
        scale={1}
        theme="paper"
      />,
    );
    const phonePage = await screen.findByLabelText("PDF 第 4 页");
    expect(phonePage).toHaveAttribute("data-pdf-page", "4");
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));

    const phoneSpan = phonePage.querySelector<HTMLElement>(".document-pdf-text-layer span")!;
    expect(phoneSpan).toBeTruthy();
    const phoneRange = document.createRange();
    phoneRange.selectNodeContents(phoneSpan.firstChild!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(phoneRange);

    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(onTextSelection).not.toHaveBeenCalled();
    phoneView.unmount();
    selection.removeAllRanges();

    // Desktop viewport: internal selectionchange fires onTextSelection with page number.
    pdfRenderMock.renderCalls = [];
    setPhoneViewport(false);
    const desktopView = render(
      <PdfDocumentViewer
        blob={pdfBlob()}
        onTextSelection={onTextSelection}
        pageNumber={4}
        scale={1}
        theme="paper"
      />,
    );
    const desktopPage = await screen.findByLabelText("PDF 第 4 页");
    expect(desktopPage).toHaveAttribute("data-pdf-page", "4");
    await waitFor(() => expect(pdfRenderMock.renderCalls).toHaveLength(1));

    const desktopSpan = desktopPage.querySelector<HTMLElement>(".document-pdf-text-layer span")!;
    const desktopRange = document.createRange();
    desktopRange.selectNodeContents(desktopSpan.firstChild!);
    selection.removeAllRanges();
    selection.addRange(desktopRange);

    await act(async () => {
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(onTextSelection).toHaveBeenCalledWith(
      "Transformer attention mechanism",
      expect.objectContaining({ page: 4 }),
      undefined,
    );
    desktopView.unmount();
    selection.removeAllRanges();
  });

  it("never snaps scrollTop back to 0 or calls onVisiblePageChange(1) when offsets change after scrolling to page 5 or returning from background", async () => {
    pdfRenderMock.numPages = 8;
    pdfRenderMock.pageHeight = 600;
    setPhoneViewport(true);
    const onVisiblePageChange = vi.fn();
    const blob = pdfBlob();

    const view = render(
      <PdfDocumentViewer
        blob={blob}
        continuous
        fitToWidth
        onVisiblePageChange={onVisiblePageChange}
        pageNumber={1}
        scale={1}
        theme="paper"
      />,
    );

    const surface = (await screen.findByLabelText("PDF 阅读区")) as HTMLDivElement;
    // Wait for initial page 1 render (onPageSize sets height=600 -> each page offset step is 620px).
    await waitFor(() => expect(pdfRenderMock.renderCalls.length).toBeGreaterThanOrEqual(1));

    // Scroll to page 5 at 35% of page height: offset[4] = 4 * 620 = 2480; 0.35 * 600 = 210 -> 2690.
    // Intentionally trigger an offsets change (scale change / fitToWidth / onPageSize) immediately
    // even before any deferred rAF setScrollTop runs, verifying no stale scrollTop=0 closure snaps back.
    const page5Offset = 4 * 620;
    const expectedFraction = 0.35;
    const targetTop = page5Offset + expectedFraction * 600;
    onVisiblePageChange.mockClear();

    act(() => {
      surface.scrollTop = targetTop;
      fireEvent.scroll(surface);
    });
    expect(onVisiblePageChange).toHaveBeenCalledWith(5, expect.closeTo(expectedFraction, 2));
    onVisiblePageChange.mockClear();

    // Simulate scale/fitToWidth layout shift changing offsets while still on page 5.
    view.rerender(
      <PdfDocumentViewer
        blob={blob}
        continuous
        fitToWidth
        onVisiblePageChange={onVisiblePageChange}
        pageNumber={5}
        scale={1.5}
        theme="paper"
      />,
    );

    // At scale=1.5, each page step is 600*1.5 + 20 = 920px; page 5 top = 4*920 = 3680; 0.35*900 = 315 -> 3995.
    expect(surface.scrollTop).toBeGreaterThan(3600);
    expect(surface.scrollTop).toBeCloseTo(4 * 920 + expectedFraction * 900, 0);
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1, expect.anything());
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1);

    // Simulate background -> foreground redraw where WebKit fires a spurious scrollTop=0 event.
    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
      surface.scrollTop = 0;
      fireEvent.scroll(surface);
    });

    // Must restore page 5 position and never overwrite visible page with 1.
    expect(surface.scrollTop).toBeGreaterThan(3600);
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1, expect.anything());
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1);
    view.unmount();
  });

  it("restores cold-start pageNumber and initialPageFraction accurately across initial offsets changes", async () => {
    pdfRenderMock.numPages = 8;
    pdfRenderMock.pageHeight = 600;
    setPhoneViewport(true);
    const onVisiblePageChange = vi.fn();

    const view = render(
      <PdfDocumentViewer
        blob={pdfBlob()}
        continuous
        fitToWidth
        initialPageFraction={0.4}
        onVisiblePageChange={onVisiblePageChange}
        pageNumber={5}
        scale={1}
        theme="paper"
      />,
    );

    const surface = (await screen.findByLabelText("PDF 阅读区")) as HTMLDivElement;
    // Wait for page 5 to render and trigger onPageSize (changing heights from default 820 -> 600).
    await waitFor(() => {
      expect(screen.getByLabelText("PDF 第 5 页")).toHaveAttribute("data-pdf-page", "5");
    });
    await waitFor(() => {
      expect(pdfRenderMock.renderCalls.some((call) => call.pageNumber === 5)).toBe(true);
    });

    // Even after heights update from 820 -> 600 (offsets change), scrollTop must stay on page 5 at 40%
    // (offset[4] = 4 * 840 = 3360 before page 1 height is known, or exact fraction of page 5 height).
    expect(surface.scrollTop).toBeGreaterThan(2000);
    expect(surface.dataset.pdfPage).toBe("5");
    expect(Number(surface.dataset.pdfPageFraction)).toBeCloseTo(0.4, 2);
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1, expect.anything());
    expect(onVisiblePageChange).not.toHaveBeenCalledWith(1);
    view.unmount();
  });

  it("preserves page 1 mid-page fraction across hidden -> pagehide(scrollTop=0) -> visible without drift", async () => {
    pdfRenderMock.numPages = 5;
    pdfRenderMock.pageHeight = 800;
    setPhoneViewport(true);

    const view = render(
      <PdfDocumentViewer
        blob={pdfBlob()}
        continuous
        fitToWidth
        initialPageFraction={0.55}
        pageNumber={1}
        scale={1}
        theme="paper"
      />,
    );

    const surface = (await screen.findByLabelText("PDF 阅读区")) as HTMLDivElement;

    await waitFor(() => {
      expect(surface.dataset.pdfPage).toBe("1");
      expect(Number(surface.dataset.pdfPageFraction)).toBeCloseTo(0.55, 2);
    });

    const expectedBeforeHide = surface.scrollTop;
    expect(expectedBeforeHide).toBeGreaterThan(300);

    // Hide document, then simulate iOS resetting scrollTop to 0 before pagehide fires.
    act(() => {
      setDocumentHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    surface.scrollTop = 0;
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(Number(surface.dataset.pdfPageFraction)).toBeCloseTo(0.55, 2);

    // Return to foreground -> exact mid-page scrollTop is restored and synthetic drift scroll is rejected.
    act(() => {
      setDocumentHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(Math.abs(surface.scrollTop - expectedBeforeHide)).toBeLessThanOrEqual(2);

    surface.scrollTop = 0;
    fireEvent.scroll(surface);
    expect(Math.abs(surface.scrollTop - expectedBeforeHide)).toBeLessThanOrEqual(2);

    view.unmount();
  });
});
