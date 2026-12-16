import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileBottomSheet } from "./mobile-bottom-sheet";

function makeTouch(
  type: "touchstart" | "touchmove" | "touchend",
  target: Element,
  clientY: number,
  identifier = 1,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const list = type === "touchend" ? [] : [{ identifier, clientX: 160, clientY }];
  Object.defineProperty(event, "touches", { value: list });
  target.dispatchEvent(event);
}

afterEach(() => {
  document.documentElement.removeAttribute("data-mobile-sheet-open");
  document.documentElement.classList.remove("has-mobile-sheet-open");
  vi.restoreAllMocks();
});

describe("MobileBottomSheet", () => {
  it("renders modal sheet with backdrop, title, footer, and closes on backdrop click or Escape", () => {
    const onOpenChange = vi.fn();
    render(
      <MobileBottomSheet
        footer={<button type="button">保存</button>}
        onOpenChange={onOpenChange}
        open
        title="详情面板"
      >
        <p>正文内容</p>
      </MobileBottomSheet>,
    );

    expect(screen.getByRole("dialog", { name: "详情面板" })).toBeInTheDocument();
    expect(screen.getByText("正文内容")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument();
    expect(document.querySelector(".mobile-bottom-sheet__backdrop")).toBeInTheDocument();
    expect(document.documentElement.getAttribute("data-mobile-sheet-open")).toBe("true");

    fireEvent.click(document.querySelector(".mobile-bottom-sheet__backdrop")!);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    onOpenChange.mockClear();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("supports non-modal mode (modal=false) with no blocking backdrop so background stays interactive", () => {
    const onPdfClick = vi.fn();
    render(
      <>
        <button onClick={onPdfClick} type="button">
          PDF 划词区
        </button>
        <MobileBottomSheet
          modal={false}
          onOpenChange={vi.fn()}
          open
          snapPoints={[0.45, 0.85]}
          title="AI 伴读"
        >
          <p>提问区</p>
        </MobileBottomSheet>
      </>,
    );

    expect(document.querySelector(".mobile-bottom-sheet__backdrop")).toBeNull();
    expect(document.querySelector(".mobile-bottom-sheet-root")).toHaveAttribute("data-modal", "false");
    expect(document.documentElement.hasAttribute("data-mobile-sheet-open")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "PDF 划词区" }));
    expect(onPdfClick).toHaveBeenCalledTimes(1);
  });

  it("switches snapPoints via upward/downward drag flick and dismisses from lowest snap", () => {
    const onOpenChange = vi.fn();
    const onSnapChange = vi.fn();
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });

    render(
      <MobileBottomSheet
        initialSnapIndex={0}
        onOpenChange={onOpenChange}
        onSnapChange={onSnapChange}
        open
        snapPoints={[0.45, 0.85]}
        title="上下文"
      >
        <p>内容</p>
      </MobileBottomSheet>,
    );

    const handle = document.querySelector(".mobile-bottom-sheet__handle-area")!;
    expect(document.querySelector(".mobile-bottom-sheet-root")).toHaveAttribute("data-snap-index", "0");

    // Fast flick UP -> snaps from index 0 to index 1
    act(() => {
      makeTouch("touchstart", handle, 450);
      now = 1040;
      makeTouch("touchmove", handle, 360);
      makeTouch("touchend", handle, 360);
    });
    expect(onSnapChange).toHaveBeenCalledWith(1);
    expect(document.querySelector(".mobile-bottom-sheet-root")).toHaveAttribute("data-snap-index", "1");

    // Fast flick DOWN -> snaps back to index 0
    act(() => {
      now = 1200;
      makeTouch("touchstart", handle, 140);
      now = 1240;
      makeTouch("touchmove", handle, 230);
      makeTouch("touchend", handle, 230);
    });
    expect(onSnapChange).toHaveBeenCalledWith(0);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Fast flick DOWN from lowest snap -> dismisses sheet
    act(() => {
      now = 1500;
      makeTouch("touchstart", handle, 450);
      now = 1540;
      makeTouch("touchmove", handle, 540);
      makeTouch("touchend", handle, 540);
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
