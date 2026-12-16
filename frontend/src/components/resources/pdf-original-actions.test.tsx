import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PdfOriginalActions, PDF_ORIGINAL_BLOB_TTL_MS } from "./pdf-original-actions";
import { readPdfOriginal } from "./pdf-original";
import { PREVIEW_MAX_READ_BYTES, PREVIEW_RANGE_BYTES } from "@/lib/seekable-file";
import { toast } from "@/lib/notifications";

vi.mock("@/lib/notifications", () => ({ toast: { error: vi.fn() } }));
describe("explicit PDF original actions", () => {
  it("does not buffer a document until the user requests an original action", () => {
    const read = vi.fn();
    render(<PdfOriginalActions filename="demo.pdf" page={1} source={{ size: 100, read }} />);
    expect(read).not.toHaveBeenCalled();
  });
  it("reads exact bounded chunks and preserves PDF bytes", async () => {
    const source = { size: PREVIEW_RANGE_BYTES + 7, read: vi.fn(async (begin: number, end: number) => new Uint8Array(end - begin).fill(begin ? 2 : 1)) };
    const blob = await readPdfOriginal(source, new AbortController().signal);
    expect(blob.size).toBe(source.size);
    expect(blob.type).toBe("application/pdf");
    expect(source.read.mock.calls.map(([begin, end]) => [begin, end])).toEqual([[0, PREVIEW_RANGE_BYTES], [PREVIEW_RANGE_BYTES, PREVIEW_RANGE_BYTES + 7]]);
  });
  it("rejects oversized files without reading a single byte", async () => {
    const source = { size: PREVIEW_MAX_READ_BYTES + 1, read: vi.fn() };
    await expect(readPdfOriginal(source, new AbortController().signal)).rejects.toThrow("64 MB");
    expect(source.read).not.toHaveBeenCalled();
  });
  it("rejects incomplete ranges instead of opening a broken original", async () => {
    await expect(readPdfOriginal({ size: 20, read: async () => new Uint8Array(19) }, new AbortController().signal)).rejects.toThrow("分段不完整");
  });
  it("honors cancellation before any reads", async () => {
    const controller = new AbortController();
    controller.abort();
    const read = vi.fn();
    await expect(readPdfOriginal({ size: 20, read }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(read).not.toHaveBeenCalled();
  });
  it("reports blocked native-viewer popups without starting a download", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const read = vi.fn();
    render(<PdfOriginalActions filename="demo.pdf" page={1} source={{ size: 100, read }} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "PDF 原件操作" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "用浏览器打开原件" }));
    expect(read).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("阻止了新窗口"));
  });
  it("aborts an in-progress native open and closes only its pending blank popup on unmount", async () => {
    const popup = { opener: "original", close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    let signal: AbortSignal | undefined;
    const read = vi.fn((_start, _end, current: AbortSignal) => { signal = current; return new Promise<Uint8Array>(() => {}); });
    const view = render(<PdfOriginalActions filename="demo.pdf" page={1} source={{ size: 100, read }} />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "PDF 原件操作" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "用浏览器打开原件" }));
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(popup.opener).toBeNull();
    view.unmount();
    expect(signal?.aborted).toBe(true);
    expect(popup.close).toHaveBeenCalledOnce();
  });

  it("auto-revokes opened PDF blob URL after max TTL even if popup stays open", async () => {
    vi.useFakeTimers();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn(() => "blob:original-pdf-ttl");
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createSpy });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeSpy });
    try {
      const popup = { opener: "original", closed: false, close: vi.fn(), location: { replace: vi.fn() } };
      vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
      const read = vi.fn(async () => new Uint8Array(20));
      render(<PdfOriginalActions filename="demo.pdf" page={3} source={{ size: 20, read }} />);
      fireEvent.pointerDown(screen.getByRole("button", { name: "PDF 原件操作" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "用浏览器打开原件" }));
      await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith("blob:original-pdf-ttl#page=3"));
      expect(revokeSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(PDF_ORIGINAL_BLOB_TTL_MS);
      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith("blob:original-pdf-ttl");
      // Polling interval is cleared too — no further timers left.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
      vi.useRealTimers();
    }
  });

  it("clears polling interval and revokes PDF blob URL on pagehide", async () => {
    vi.useFakeTimers();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn(() => "blob:original-pdf-pagehide");
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createSpy });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeSpy });
    try {
      const popup = { opener: "original", closed: false, close: vi.fn(), location: { replace: vi.fn() } };
      vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
      const read = vi.fn(async () => new Uint8Array(20));
      render(<PdfOriginalActions filename="demo.pdf" page={2} source={{ size: 20, read }} />);
      fireEvent.pointerDown(screen.getByRole("button", { name: "PDF 原件操作" }), { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: "用浏览器打开原件" }));
      await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith("blob:original-pdf-pagehide#page=2"));

      window.dispatchEvent(new Event("pagehide"));
      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith("blob:original-pdf-pagehide");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
      vi.useRealTimers();
    }
  });
});
