import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreamUI } from "./stream-ui";

const graph = { protocol: "suip/0.1", component: "graph", block_id: "canvas-regression", revision: 0, state: "streaming", props: { title: "架构图", description: "参考说明", background: "warm" }, nodes: [], edges: [] };
const updated = { ...graph, revision: 1, state: "completed", nodes: [{ id: "root", label: "数据分析" }, { id: "branch", label: "分支" }], edges: [{ id: "edge", source: "root", target: "branch" }] };
const open = () => userEvent.setup().click(screen.getByRole("button", { name: "放大预览 架构图" }));

describe("inline graph and expanded workspace", () => {
  afterEach(() => {
    Reflect.deleteProperty(document, "fullscreenElement");
    Reflect.deleteProperty(document, "exitFullscreen");
  });

  it("opens only the graph and retains node, camera and workspace state on exit and streaming updates", async () => {
    let current: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => current });
    const exit = vi.fn(async () => { current = null; document.dispatchEvent(new Event("fullscreenchange")); });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
    const { container, rerender } = render(<StreamUI data={graph} partId="graph-native-fullscreen" />);
    const workspace = container.querySelector(".visualization-frame__workspace");
    const request = vi.fn(async () => { current = workspace; document.dispatchEvent(new Event("fullscreenchange")); });
    Object.defineProperty(workspace, "requestFullscreen", { value: request });
    expect(screen.queryByLabelText("查找节点")).toBeNull();
    expect(screen.queryByText("参考说明")).toBeNull();
    await open();
    expect(request).toHaveBeenCalledOnce();
    expect(current).toBe(workspace);
    fireEvent.change(screen.getByLabelText("图谱缩放"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("画布底色"), { target: { value: "dark" } });
    rerender(<StreamUI data={updated} partId="graph-native-fullscreen" />);
    expect(screen.getByRole("button", { name: "数据分析" })).toBeInTheDocument();
    expect(container.querySelector("[data-background]")).toHaveAttribute("data-background", "dark");
    expect(screen.getByLabelText("图谱缩放")).toHaveValue("2");
    await userEvent.setup().click(screen.getByRole("button", { name: "退出 架构图 放大预览" }));
    expect(exit).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("查找节点")).toBeNull();
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toContain("scale(2)");
    await open();
    current = null;
    fireEvent(document, new Event("fullscreenchange"));
    expect(screen.queryByLabelText("图谱缩放")).toBeNull();
  });

  it("falls back to the in-page workspace if native fullscreen is refused", async () => {
    const { container } = render(<StreamUI data={updated} partId="graph-fullscreen-denied" />);
    const workspace = container.querySelector(".visualization-frame__workspace");
    const request = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(workspace, "requestFullscreen", { value: request });
    await open();
    expect(request).toHaveBeenCalledOnce();
    expect(workspace).toHaveClass("fullscreen-preview--expanded");
    expect(await screen.findByLabelText("图谱缩放")).toBeEnabled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("图谱缩放")).toBeNull();
  });

  it("keeps the generated background and autosizes the inline graph before and after generation", async () => {
    const { container, rerender } = render(<StreamUI data={graph} partId="graph-geometry" />);
    expect(container.querySelector("[data-background]")).toHaveAttribute("data-background", "warm");
    expect(screen.getByText("正在生成节点…")).toBeInTheDocument();
    rerender(<StreamUI data={updated} partId="graph-geometry" />);
    expect(container.querySelector(".stream-ui__graph")?.getAttribute("style")).toContain("--graph-height: 76px");
    await open();
    fireEvent.change(screen.getByLabelText("画布布局"), { target: { value: "mindmap" } });
    expect(container.querySelector("[data-layout]")).toHaveAttribute("data-layout", "mindmap");
    expect(container.querySelector('[data-graph-node="root"]')).toHaveAttribute("data-root", "true");
    fireEvent.click(screen.getByRole("button", { name: /自动布局/ }));
    expect(screen.getByLabelText("图谱缩放")).toHaveValue("1");
  });

  it("pans on fullscreen two-finger wheel, zooms on ctrl/meta wheel, guards drawer swipe, and defaults to hand-pan over nodes", async () => {
    const { container } = render(<StreamUI data={updated} partId="graph-pan-and-quick-actions" />);
    const scrollHost = container.querySelector(".stream-ui__graph-scroll")!;
    expect(scrollHost).toHaveAttribute("data-drawer-swipe", "ignore");
    expect(scrollHost).toHaveAttribute("data-ios-scroll-guard", "ignore");

    // Inline quick actions exist and can expand to fullscreen
    expect(screen.getByRole("button", { name: "适应画布" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "全屏查看" }));
    expect(await screen.findByLabelText("图谱缩放")).toBeInTheDocument();

    const svg = container.querySelector('.stream-ui__graph svg[role="group"]') as SVGSVGElement;
    // Plain wheel in fullscreen pans by (-deltaX, -deltaY) without zooming
    const panWheel = new WheelEvent("wheel", { deltaX: 25, deltaY: -40, cancelable: true });
    act(() => {
      svg.dispatchEvent(panWheel);
    });
    expect(panWheel.defaultPrevented).toBe(true);
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toBe("translate(-25 40) scale(1)");

    // Ctrl+wheel zooms instead of panning
    const zoomWheel = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
    act(() => {
      svg.dispatchEvent(zoomWheel);
    });
    expect(zoomWheel.defaultPrevented).toBe(true);
    const zoomedTransform = container.querySelector("[data-graph-camera]")?.getAttribute("transform") ?? "";
    expect(Number(zoomedTransform.match(/scale\(([^)]+)/)?.[1])).toBeGreaterThan(1);

    // Safari gesture events are prevented
    const gestureStart = new Event("gesturestart", { cancelable: true });
    svg.dispatchEvent(gestureStart);
    expect(gestureStart.defaultPrevented).toBe(true);

    // Default hand-browse mode drags the canvas when starting on a node instead of dragging the node away
    fireEvent.click(screen.getByRole("button", { name: /自动布局/ }));
    expect(container.querySelector(".stream-ui__graph")).toHaveAttribute("data-drag-mode", "pan");
    const nodeEl = container.querySelector('[data-graph-node="root"]')!;
    const initialNodeTransform = nodeEl.getAttribute("transform");
    svg.setPointerCapture = vi.fn();
    fireEvent.pointerDown(nodeEl, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(svg, { button: 0, pointerId: 1, clientX: 145, clientY: 130 });
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toBe("translate(45 30) scale(1)");
    fireEvent.pointerUp(svg, { button: 0, pointerId: 1, clientX: 145, clientY: 130 });
    expect(nodeEl.getAttribute("transform")).toBe(initialNodeTransform);
    expect(container.querySelector("[data-graph-camera]")?.getAttribute("transform")).toBe("translate(45 30) scale(1)");
  });
});
