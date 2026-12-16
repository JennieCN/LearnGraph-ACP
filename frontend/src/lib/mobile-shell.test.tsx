import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyPullDamping,
  consumeEdgeBackGestureCompleted,
  readDrawerProgress,
  setDrawerLayerOpen,
  setDrawerProgress,
  shouldIgnoreDrawerSwipe,
  useMobileDrawerDrag,
  useMobilePullToRefresh,
  type DrawerSide,
} from "./mobile-shell";

type TouchLike = { identifier: number; clientX: number; clientY: number };

function touch(
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  target: EventTarget,
  touches: TouchLike[],
  changedTouches: TouchLike[] = touches,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: touches });
  Object.defineProperty(event, "changedTouches", { value: changedTouches });
  target.dispatchEvent(event);
  return event;
}

function makeElement(
  tag: string,
  parent: Element,
  props: Record<string, string> = {},
) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    element.setAttribute(name, value);
  }
  parent.appendChild(element);
  return element;
}

function defineBox(
  element: HTMLElement,
  geometry: { clientWidth: number; scrollWidth: number; width?: number },
) {
  Object.defineProperty(element, "clientWidth", {
    configurable: true,
    value: geometry.clientWidth,
  });
  Object.defineProperty(element, "scrollWidth", {
    configurable: true,
    value: geometry.scrollWidth,
  });
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ width: geometry.width ?? geometry.clientWidth }) as DOMRect,
  });
}

function dispatchTransformTransitionEnd(element: HTMLElement) {
  const ev = new Event("transitionend", { bubbles: true });
  Object.defineProperty(ev, "propertyName", { value: "transform" });
  element.dispatchEvent(ev);
}

function mockPhoneMatchMedia(isPhone: boolean) {
  return vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(max-width: 767px)" ? isPhone : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }) as unknown as MediaQueryList,
  );
}

function resetShellState() {
  document.documentElement.removeAttribute("data-drawer-dragging");
  document.documentElement.removeAttribute("data-edge-back-dragging");
  document.documentElement.removeAttribute("data-mobile-sheet-open");
  document.documentElement.classList.remove("has-mobile-drawer");
  setDrawerLayerOpen("left", false);
  setDrawerLayerOpen("right", false);
  document.documentElement.style.removeProperty("--lg-left-drawer-progress");
  document.documentElement.style.removeProperty("--lg-right-drawer-progress");
  consumeEdgeBackGestureCompleted();
}

afterEach(() => {
  resetShellState();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shouldIgnoreDrawerSwipe 不判定条件", () => {
  it("普通文本区域允许抽屉手势", () => {
    const host = makeElement("div", document.body);
    const paragraph = makeElement("p", host, { "data-drawer-swipe": "allow" });
    expect(shouldIgnoreDrawerSwipe(paragraph)).toBe(false);
  });

  it("表格内不唤起侧栏（即使没有横向溢出）", () => {
    const wrapper = makeElement("div", document.body, {
      "data-streamdown": "table-wrapper",
    });
    const table = makeElement("table", wrapper);
    const cell = makeElement("td", makeElement("tr", makeElement("tbody", table)));
    expect(shouldIgnoreDrawerSwipe(cell)).toBe(true);
  });

  it("横向可滚动容器内不唤起侧栏", () => {
    const host = makeElement("div", document.body);
    const scroller = makeElement("div", host, { style: "overflow-x: auto" });
    defineBox(scroller, { clientWidth: 200, scrollWidth: 640 });
    expect(shouldIgnoreDrawerSwipe(makeElement("span", scroller))).toBe(true);
  });

  it("表单控件与 MobileSwipeRow 内不唤起侧栏", () => {
    const host = makeElement("div", document.body);
    expect(shouldIgnoreDrawerSwipe(makeElement("input", host))).toBe(true);
    const swipeRow = makeElement("div", host, { "data-mobile-swipe-row": "true" });
    expect(shouldIgnoreDrawerSwipe(makeElement("button", swipeRow))).toBe(true);
  });
});

describe("手机端（< 768px）关闭抽屉拖拽 + 平板端收紧抽屉手势", () => {
  function renderHarness() {
    const commits: Array<{ side: DrawerSide; open: boolean }> = [];
    function Harness() {
      useMobileDrawerDrag({
        leftAvailable: true,
        onCommit: (side, open) => commits.push({ side, open }),
        rightAvailable: true,
      });
      return (
        <>
          <div className="mobile-nav-drawer" data-drawer-surface="nav" />
          <div className="context-rail" data-drawer-swipe="ignore" />
          <div data-drawer-swipe="allow" data-testid="canvas">
            <p data-testid="text">正文</p>
          </div>
        </>
      );
    }
    const view = render(<Harness />);
    const leftDrawer = view.container.querySelector<HTMLElement>(".mobile-nav-drawer")!;
    const rightDrawer = view.container.querySelector<HTMLElement>(".context-rail")!;
    defineBox(leftDrawer, { clientWidth: 300, scrollWidth: 300 });
    defineBox(rightDrawer, { clientWidth: 400, scrollWidth: 400 });
    return { commits, leftDrawer, view };
  }

  it("手机端（< 768px）彻底禁用左/右抽屉拖拽", () => {
    mockPhoneMatchMedia(true);
    const { commits, view } = renderHarness();
    const text = view.getByTestId("text");

    act(() => {
      touch("touchstart", text, [{ identifier: 1, clientX: 12, clientY: 300 }]);
      touch("touchmove", text, [{ identifier: 1, clientX: 220, clientY: 300 }]);
      touch("touchend", text, [], [{ identifier: 1, clientX: 220, clientY: 300 }]);
    });

    expect(document.documentElement.hasAttribute("data-drawer-dragging")).toBe(false);
    expect(readDrawerProgress("left")).toBe(0);
    expect(commits).toEqual([]);
  });

  it("平板端要求左缘起手、LOCK_SLOPE >= 1.8，并等待 transitionend 提交状态", () => {
    mockPhoneMatchMedia(false);
    const { commits, leftDrawer, view } = renderHarness();
    const text = view.getByTestId("text");

    // 屏幕中部起手（startX > 28）不再拉出左抽屉
    act(() => {
      touch("touchstart", text, [{ identifier: 2, clientX: 80, clientY: 300 }]);
      touch("touchmove", text, [{ identifier: 2, clientX: 260, clientY: 300 }]);
      touch("touchend", text, [], [{ identifier: 2, clientX: 260, clientY: 300 }]);
    });
    expect(readDrawerProgress("left")).toBe(0);
    expect(commits).toEqual([]);

    // 左缘起手但斜率 < 1.8（如 dx=30, dy=20 -> slope 1.5）不触发
    act(() => {
      touch("touchstart", text, [{ identifier: 3, clientX: 14, clientY: 300 }]);
      touch("touchmove", text, [{ identifier: 3, clientX: 44, clientY: 320 }]);
      touch("touchend", text, [], [{ identifier: 3, clientX: 44, clientY: 320 }]);
    });
    expect(readDrawerProgress("left")).toBe(0);

    // 左缘起手 + 水平滑动超过一半 -> transitionend 后提交 open=true
    act(() => {
      touch("touchstart", text, [{ identifier: 4, clientX: 16, clientY: 300 }]);
      touch("touchmove", text, [{ identifier: 4, clientX: 210, clientY: 302 }]);
    });
    expect(readDrawerProgress("left")).toBeCloseTo(194 / 300, 3);
    act(() => {
      touch("touchend", text, [], [{ identifier: 4, clientX: 210, clientY: 302 }]);
    });
    expect(readDrawerProgress("left")).toBe(1);
    expect(commits).toEqual([]);

    act(() => {
      dispatchTransformTransitionEnd(leftDrawer);
    });
    expect(commits).toEqual([{ side: "left", open: true }]);
  });
});

describe("真·整页跟手左缘右滑返回", () => {
  it("拖拽期间整页 .workspace-main 跟手 translate3d，达阈值滑出后 transitionend 再触发 onEdgeBack 并打跳过动画标记", () => {
    mockPhoneMatchMedia(true);
    const onEdgeBack = vi.fn();

    function EdgeBackHarness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack,
      });
      return (
        <>
          <div className="mobile-edge-back-scrim" />
          <main className="workspace-main" data-testid="page-main">
            <div
              className="react-flow"
              data-testid="graph-canvas"
              style={{ touchAction: "none" }}
            />
          </main>
        </>
      );
    }

    const view = render(<EdgeBackHarness />);
    const main = view.getByTestId("page-main");
    const canvas = view.getByTestId("graph-canvas");
    defineBox(main, { clientWidth: 390, scrollWidth: 390, width: 390 });

    act(() => {
      touch("touchstart", canvas, [{ identifier: 11, clientX: 12, clientY: 220 }]);
      touch("touchmove", canvas, [{ identifier: 11, clientX: 180, clientY: 224 }]);
    });

    // 整页容器实时跟手右移 168px
    expect(document.documentElement.getAttribute("data-edge-back-dragging")).toBe("true");
    expect(main.style.transform).toBe("translate3d(168px, 0, 0)");

    // 松手（168 > 390 * 0.34 = 132.6）-> 先滑出到 390px，尚未提交路由返回
    act(() => {
      touch("touchend", canvas, [], [{ identifier: 11, clientX: 180, clientY: 224 }]);
    });
    expect(main.style.transform).toBe("translate3d(390px, 0, 0)");
    expect(onEdgeBack).not.toHaveBeenCalled();

    // transitionend 触发后清理样式、打标记、再提交路由返回
    act(() => {
      dispatchTransformTransitionEnd(main);
    });
    expect(onEdgeBack).toHaveBeenCalledTimes(1);
    expect(consumeEdgeBackGestureCompleted()).toBe(true);
    expect(document.documentElement.hasAttribute("data-edge-back-dragging")).toBe(false);
    expect(main.style.transform).toBe("");
  });

  it("未达阈值（缓慢小幅滑动）松手后弹回 0，不触发 onEdgeBack", () => {
    vi.useFakeTimers();
    mockPhoneMatchMedia(true);
    const onEdgeBack = vi.fn();

    function EdgeBackHarness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack,
      });
      return <main className="workspace-main" data-testid="page-main" />;
    }

    const view = render(<EdgeBackHarness />);
    const main = view.getByTestId("page-main");
    defineBox(main, { clientWidth: 400, scrollWidth: 400, width: 400 });

    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    act(() => {
      touch("touchstart", main, [{ identifier: 20, clientX: 10, clientY: 200 }]);
      now = 1400;
      touch("touchmove", main, [{ identifier: 20, clientX: 70, clientY: 202 }]);
      now = 1500;
      touch("touchend", main, [], [{ identifier: 20, clientX: 70, clientY: 202 }]);
    });

    expect(main.style.transform).toBe("translate3d(0px, 0, 0)");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(onEdgeBack).not.toHaveBeenCalled();
    expect(document.documentElement.hasAttribute("data-edge-back-dragging")).toBe(false);
  });

  it("快速右甩（dx > 40 && vx > 0.35 px/ms）即可触发返回", () => {
    mockPhoneMatchMedia(true);
    const onEdgeBack = vi.fn();

    function EdgeBackHarness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack,
      });
      return <main className="workspace-main" data-testid="page-main" />;
    }

    const view = render(<EdgeBackHarness />);
    const main = view.getByTestId("page-main");
    defineBox(main, { clientWidth: 400, scrollWidth: 400, width: 400 });

    let now = 2000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    act(() => {
      touch("touchstart", main, [{ identifier: 21, clientX: 10, clientY: 200 }]);
      now = 2040;
      // dx = 60 in 40ms -> vx = 1.5 px/ms (> 0.35), dx > 40
      touch("touchmove", main, [{ identifier: 21, clientX: 70, clientY: 201 }]);
      touch("touchend", main, [], [{ identifier: 21, clientX: 70, clientY: 201 }]);
    });

    act(() => {
      dispatchTransformTransitionEnd(main);
    });
    expect(onEdgeBack).toHaveBeenCalledTimes(1);
  });

  it("Modal Bottom Sheet 打开时保护，不触发边缘返回", () => {
    mockPhoneMatchMedia(true);
    const onEdgeBack = vi.fn();
    function Harness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack,
      });
      return <main className="workspace-main" data-testid="page-main" />;
    }
    const view = render(<Harness />);
    const main = view.getByTestId("page-main");
    document.documentElement.setAttribute("data-mobile-sheet-open", "true");

    act(() => {
      touch("touchstart", main, [{ identifier: 22, clientX: 10, clientY: 200 }]);
      touch("touchmove", main, [{ identifier: 22, clientX: 220, clientY: 200 }]);
      touch("touchend", main, [], [{ identifier: 22, clientX: 220, clientY: 200 }]);
    });
    expect(onEdgeBack).not.toHaveBeenCalled();
  });

  it("普通中部纵滑绝不注册全局 passive:false touchmove，仅左缘起手按需挂载并在纵滑/松手后立即解绑", () => {
    mockPhoneMatchMedia(true);
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    function Harness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack: vi.fn(),
      });
      return <main className="workspace-main" data-testid="page-main" />;
    }

    const view = render(<Harness />);
    const main = view.getByTestId("page-main");

    // Mount 时不常驻 touchmove
    expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(0);

    // 屏幕中部起手（clientX = 180 > 28）：不挂 touchmove，保证 WebKit 异步合成滚动
    act(() => {
      touch("touchstart", main, [{ identifier: 51, clientX: 180, clientY: 400 }]);
      touch("touchmove", main, [{ identifier: 51, clientX: 180, clientY: 220 }]);
      touch("touchend", main, [], [{ identifier: 51, clientX: 180, clientY: 220 }]);
    });
    expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(0);

    // 左缘起手（clientX = 12 <= 28）但转为纵向滑动：挂载后立刻在轴向判死时解绑
    act(() => {
      touch("touchstart", main, [{ identifier: 52, clientX: 12, clientY: 400 }]);
    });
    expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(1);
    act(() => {
      touch("touchmove", main, [{ identifier: 52, clientX: 14, clientY: 360 }]);
    });
    expect(removeSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(1);
    act(() => {
      touch("touchend", main, [], [{ identifier: 52, clientX: 14, clientY: 360 }]);
    });
  });

  it("存在非折叠文本选区时，左缘 <= 28px touchstart 直接放行，不注册非被动 touchmove 也不触发右滑返回", () => {
    mockPhoneMatchMedia(true);
    const onEdgeBack = vi.fn();
    const addSpy = vi.spyOn(window, "addEventListener");

    function SelectionHarness() {
      useMobileDrawerDrag({
        leftAvailable: false,
        rightAvailable: false,
        onCommit: vi.fn(),
        edgeBackEnabled: true,
        onEdgeBack,
      });
      return (
        <main className="workspace-main" data-testid="page-main">
          <p data-testid="selectable-text">可选中的聊天正文内容</p>
        </main>
      );
    }

    const view = render(<SelectionHarness />);
    const main = view.getByTestId("page-main");
    const paragraph = view.getByTestId("selectable-text");
    defineBox(main, { clientWidth: 390, scrollWidth: 390, width: 390 });

    const selection = window.getSelection()!;
    selection.selectAllChildren(paragraph);
    expect(selection.isCollapsed).toBe(false);

    try {
      act(() => {
        touch("touchstart", paragraph, [{ identifier: 61, clientX: 10, clientY: 220 }]);
        touch("touchmove", paragraph, [{ identifier: 61, clientX: 200, clientY: 222 }]);
        touch("touchend", paragraph, [], [{ identifier: 61, clientX: 200, clientY: 222 }]);
      });

      // 不注册非被动 touchmove，也不平移整页或触发返回
      expect(addSpy.mock.calls.filter(([type]) => type === "touchmove")).toHaveLength(0);
      expect(document.documentElement.hasAttribute("data-edge-back-dragging")).toBe(false);
      expect(main.style.transform).toBe("");
      expect(onEdgeBack).not.toHaveBeenCalled();
    } finally {
      selection.removeAllRanges();
    }
  });
});

describe("useMobilePullToRefresh 实体阻尼下拉刷新", () => {
  it("阻尼曲线单调递增且渐近受限于 maxPullPx", () => {
    expect(applyPullDamping(0, 100)).toBe(0);
    const d1 = applyPullDamping(60, 100);
    const d2 = applyPullDamping(200, 100);
    const d3 = applyPullDamping(600, 100);
    expect(d1).toBeGreaterThan(0);
    expect(d2).toBeGreaterThan(d1);
    expect(d3).toBeGreaterThan(d2);
    expect(d3).toBeLessThanOrEqual(100);
  });

  it("下拉时阻尼平移内容容器，达到阈值松手触发 onRefresh 并回弹", async () => {
    vi.useFakeTimers();
    const onRefresh = vi.fn().mockResolvedValue(undefined);

    function PullHarness() {
      const containerRef = useRef<HTMLDivElement>(null);
      const contentRef = useRef<HTMLDivElement>(null);
      const pull = useMobilePullToRefresh({
        containerRef,
        contentRef,
        enabled: true,
        onRefresh,
        forceEligible: true,
      });
      return (
        <div data-testid="scroller" ref={containerRef}>
          <div data-phase={pull.phase} data-testid="content" ref={contentRef} />
        </div>
      );
    }

    const view = render(<PullHarness />);
    const scroller = view.getByTestId("scroller");
    const content = view.getByTestId("content");

    act(() => {
      touch("touchstart", scroller, [{ identifier: 30, clientX: 160, clientY: 100 }]);
      touch("touchmove", scroller, [{ identifier: 30, clientX: 160, clientY: 280 }]);
    });

    expect(content.getAttribute("data-phase")).toBe("ready");
    expect(content.style.transform).toMatch(/^translate3d\(0, \d+px, 0\)$/);

    act(() => {
      touch("touchend", scroller, [], [{ identifier: 30, clientX: 160, clientY: 280 }]);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(content.getAttribute("data-phase")).toBe("refreshing");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(content.getAttribute("data-phase")).toBe("idle");
    expect(content.style.transform).toBe("");
  });
});

describe("抽屉展开标记（portal 弹层的 CSS 层级输入）", () => {
  it("登记展开的抽屉，两侧可同时存在，全部注销后移除标记", () => {
    expect(document.documentElement.hasAttribute("data-drawer-open")).toBe(false);
    act(() => setDrawerLayerOpen("left", true));
    expect(document.documentElement.getAttribute("data-drawer-open")).toBe("left");
    act(() => setDrawerLayerOpen("right", true));
    expect(document.documentElement.getAttribute("data-drawer-open")).toBe("left right");
    act(() => setDrawerLayerOpen("left", false));
    expect(document.documentElement.getAttribute("data-drawer-open")).toBe("right");
    act(() => setDrawerLayerOpen("right", false));
    expect(document.documentElement.hasAttribute("data-drawer-open")).toBe(false);
  });
});
