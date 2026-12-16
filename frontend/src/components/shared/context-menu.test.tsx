import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenuProvider, useContextMenu } from "./context-menu";
import type { ContextTarget } from "./context-actions";

function Objects({ action, primary }: { action: (kind: string) => void; primary: () => void }) {
  const menu = useContextMenu();
  const target = (kind: "file" | "project"): ContextTarget => ({ kind, id: kind, title: kind, actions: () => [
    { id: "open", label: `Open ${kind}`, run: () => action(kind) },
    { id: "move", label: "Move to", children: [{ id: "folder", label: "Folder", run: () => action("move") }] },
    { id: "delete", label: "Delete", destructive: true, run: () => action("delete") },
  ] });
  return <div {...menu.bind(target("project"))}>
    <button>Project</button>
    <article {...menu.bind(target("file"))}>
      <button onClick={primary}>File</button>
      <button {...menu.trigger(target("file"))}>More</button>
      <input aria-label="editable" />
      <p data-native-context-menu>Ordinary text</p>
      <div data-message-content><p>Assistant reply text</p></div>
      <div className="document-pdf-text-layer"><span>PDF text layer</span></div>
    </article>
  </div>;
}
function fixture() {
  const action = vi.fn();
  const primary = vi.fn();
  render(<ContextMenuProvider><Objects action={action} primary={primary} /></ContextMenuProvider>);
  return { action, primary, file: screen.getByRole("button", { name: "File" }) };
}
function touch(node: Element, type: string, options?: { x?: number; id?: number; primary?: boolean }) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: options?.x ?? 40, clientY: 45 });
  Object.defineProperties(event, { pointerType: { value: "touch" }, isPrimary: { value: options?.primary ?? true }, pointerId: { value: options?.id ?? 1 } });
  fireEvent(node, event);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-mobile-action-sheet-open");
});

describe("object context menu", () => {
  it("uses the same actions for context click, the more button and keyboard; the child wins (desktop)", () => {
    const { file, action } = fixture();
    expect(fireEvent.contextMenu(file, { clientX: 120, clientY: 140 })).toBe(false);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.queryByRole("menuitem", { name: "Open project" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open file" }));
    expect(action).toHaveBeenCalledWith("file");
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitem", { name: "Open file" })).toBeVisible();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.keyDown(file, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menuitem", { name: "Open file" })).toBeVisible();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Project" }));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "Open project" })).toBeVisible();
  });

  it("keeps native context menus for inputs, ordinary text, and active selections", () => {
    const { file } = fixture();
    expect(fireEvent.contextMenu(screen.getByRole("textbox"))).toBe(true);
    expect(fireEvent.contextMenu(screen.getByText("Ordinary text"))).toBe(true);
    const selection = document.getSelection()!;
    selection.selectAllChildren(file);
    try { expect(fireEvent.contextMenu(file)).toBe(true); } finally { selection.removeAllRanges(); }
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens the anchored popover on long press on desktop without activating the file", () => {
    vi.useFakeTimers();
    const { file, primary } = fixture();
    touch(file, "pointerdown");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole("menu")).toHaveClass("object-menu-popover");
    expect(document.querySelector(".object-menu-anchor")).toHaveStyle({ left: "40px", top: "45px" });
    touch(file, "pointerup");
    act(() => file.focus());
    fireEvent.click(file, { detail: 1 });
    expect(primary).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeVisible();
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(file, { detail: 1 });
    expect(primary).toHaveBeenCalledTimes(1);
  });

  it("renders native iOS Bottom Action Sheet on phone (< 768px) with cancel button, destructive separator, and submenu navigation", () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query === "(max-width: 767px)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const { action } = fixture();
    const more = screen.getByRole("button", { name: "More" });
    fireEvent.click(more);

    const menu = screen.getByRole("menu");
    expect(menu).toHaveClass("mobile-action-sheet");
    expect(document.querySelector(".mobile-action-sheet__backdrop")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();

    // Destructive item is separated and marked destructive
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" });
    expect(deleteItem).toHaveClass("mobile-action-sheet__item--destructive");
    expect(screen.getByRole("separator").nextElementSibling).toBe(deleteItem);

    // Submenu stays inside the Action Sheet
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to/ }));
    expect(screen.getByRole("menu")).toBe(menu);
    fireEvent.click(screen.getByRole("menuitem", { name: /返回/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Move to/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Folder" }));
    expect(action).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledWith("move");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // Cancel button closes the Action Sheet
    fireEvent.click(more);
    expect(screen.getByRole("menu")).toHaveClass("mobile-action-sheet");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps desktop menu open during internal scrolling and closes when the view scrolls", () => {
    const { file } = fixture();
    const more = screen.getByRole("button", { name: "More" });
    fireEvent.click(more);
    fireEvent.scroll(screen.getByRole("menu"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.scroll(file.parentElement!);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(more);
    fireEvent.click(more);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it.each(["move", "scroll", "cancel", "multitouch", "drag", "tap"])("cancels long press on %s", (kind) => {
    vi.useFakeTimers();
    const { file } = fixture();
    touch(file, "pointerdown");
    if (kind === "move") touch(file, "pointermove", { x: 60 });
    if (kind === "scroll") fireEvent.scroll(file);
    if (kind === "cancel") touch(file, "pointercancel");
    if (kind === "multitouch") touch(file, "pointerdown", { id: 2, primary: false });
    if (kind === "drag") fireEvent.dragStart(file);
    if (kind === "tap") touch(file, "pointerup");
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("tolerates minor finger jitter up to 12px and cancels past 12px or while panning", () => {
    vi.useFakeTimers();
    const { file } = fixture();

    // 8px jitter is within 12px tolerance -> long press succeeds
    touch(file, "pointerdown", { x: 40 });
    touch(file, "pointermove", { x: 48 });
    act(() => vi.advanceTimersByTime(520));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // 14px movement exceeds 12px tolerance -> cancels
    touch(file, "pointerdown", { x: 40 });
    touch(file, "pointermove", { x: 54 });
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // Ancestor canvas panning -> cancels
    file.parentElement!.setAttribute("data-panning", "true");
    touch(file, "pointerdown", { x: 40 });
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    file.parentElement!.removeAttribute("data-panning");
  });

  it("cancels pending long-press menu immediately when selectionchange yields a non-collapsed selection", () => {
    vi.useFakeTimers();
    const { file } = fixture();
    const selection = document.getSelection()!;
    selection.removeAllRanges();

    touch(file, "pointerdown", { x: 40 });
    act(() => vi.advanceTimersByTime(200));

    // Simulate iOS native selection appearing mid-long-press
    selection.selectAllChildren(screen.getByText("Ordinary text"));
    try {
      act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      act(() => vi.advanceTimersByTime(400));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      selection.removeAllRanges();
    }
  });

  it("yields touch long-press and contextmenu inside [data-native-context-menu], [data-message-content], and .document-pdf-text-layer", () => {
    vi.useFakeTimers();
    fixture();

    for (const text of ["Ordinary text", "Assistant reply text", "PDF text layer"]) {
      const node = screen.getByText(text);
      expect(fireEvent.contextMenu(node)).toBe(true);
      touch(node, "pointerdown", { x: 40 });
      act(() => vi.advanceTimersByTime(600));
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    }
  });
});
