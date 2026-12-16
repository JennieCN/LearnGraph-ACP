import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeActiveSwipeRow, MobileSwipeRow } from "./mobile-swipe-row";

function touch(
  type: "touchstart" | "touchmove" | "touchend",
  target: Element,
  clientX: number,
  clientY: number,
  identifier = 1,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const list = type === "touchend" ? [] : [{ identifier, clientX, clientY }];
  Object.defineProperty(event, "touches", { value: list });
  target.dispatchEvent(event);
}

afterEach(() => {
  closeActiveSwipeRow();
  vi.restoreAllMocks();
});

describe("MobileSwipeRow", () => {
  it("passes children straight through on desktop viewports", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: false,
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }) as unknown as MediaQueryList,
    );
    render(
      <MobileSwipeRow
        actions={[{ key: "del", label: "删除", tone: "danger", onClick: vi.fn() }]}
      >
        <div data-testid="row-inner">桌面行</div>
      </MobileSwipeRow>,
    );
    expect(screen.getByTestId("row-inner")).toBeInTheDocument();
    expect(document.querySelector(".mobile-swipe-row")).toBeNull();
  });

  it("reveals action buttons on left swipe, enforces single-row mutual exclusion, and executes action", () => {
    const onPin = vi.fn();
    const onDelete = vi.fn();
    const onRowClick = vi.fn();

    render(
      <div>
        <MobileSwipeRow
          actions={[
            { key: "pin", label: "置顶", tone: "primary", onClick: onPin },
            { key: "del", label: "删除", tone: "danger", onClick: onDelete },
          ]}
          forceMobile
        >
          <button onClick={onRowClick} type="button">
            会话 A
          </button>
        </MobileSwipeRow>
        <MobileSwipeRow
          actions={[{ key: "del2", label: "删除B", tone: "danger", onClick: vi.fn() }]}
          forceMobile
        >
          <button type="button">会话 B</button>
        </MobileSwipeRow>
      </div>,
    );

    const rows = document.querySelectorAll(".mobile-swipe-row");
    const rowA = rows[0]!;
    const rowB = rows[1]!;
    const contentA = rowA.querySelector(".mobile-swipe-row__content")!;
    const contentB = rowB.querySelector(".mobile-swipe-row__content")!;

    // Diagonal vertical-ish gesture (slope < 1.8) does NOT open
    act(() => {
      touch("touchstart", contentA, 200, 100);
      touch("touchmove", contentA, 170, 130);
      touch("touchend", contentA, 170, 130);
    });
    expect(rowA).toHaveAttribute("data-swipe-open", "false");

    // Clean horizontal left swipe opens row A
    act(() => {
      touch("touchstart", contentA, 260, 100);
      touch("touchmove", contentA, 140, 102);
      touch("touchend", contentA, 140, 102);
    });
    expect(rowA).toHaveAttribute("data-swipe-open", "true");

    // Swiping row B automatically closes row A (mutual exclusion)
    act(() => {
      touch("touchstart", contentB, 260, 180);
      touch("touchmove", contentB, 160, 181);
      touch("touchend", contentB, 160, 181);
    });
    expect(rowA).toHaveAttribute("data-swipe-open", "false");
    expect(rowB).toHaveAttribute("data-swipe-open", "true");

    // Re-open row A and tap Pin action
    act(() => {
      touch("touchstart", contentA, 260, 100);
      touch("touchmove", contentA, 140, 101);
      touch("touchend", contentA, 140, 101);
    });
    fireEvent.click(screen.getByRole("button", { name: "置顶" }));
    expect(onPin).toHaveBeenCalledTimes(1);
    expect(rowA).toHaveAttribute("data-swipe-open", "false");
  });
});
