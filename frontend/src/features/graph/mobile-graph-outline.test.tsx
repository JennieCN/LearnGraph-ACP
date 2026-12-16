import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KnowledgeNode } from "@/components/graph/knowledge-graph";
import { TooltipProvider } from "@/components/ui/tooltip";
import { workspaceQueryKey } from "@/lib/query-keys";
import { createTestQueryClient } from "@/test/render";
import type { Graph } from "@/types/graphs";
import { GRAPH_SELECTED_NODE_STORAGE_KEY, GraphWorkspacePage } from "./graph-pages";
import {
  MobileGraphNodeSheet,
  MobileGraphOutline,
  type MobileGraphNodeStatusView,
} from "./mobile-graph-outline";

const capturedGraphProps = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "test-workspace", username: "tester", effectivePermissions: [] }),
}));

vi.mock("@/api/node-resources", () => ({
  listNodeResources: () =>
    Promise.resolve({
      items: [
        {
          id: "res-1",
          title: "OS 导论讲义.pdf",
          resource_type: "document",
          source_url: null,
          summary: "核心概念讲义",
        },
      ],
      progress: null,
    }),
}));

vi.mock("@/components/graph/knowledge-graph", () => ({
  KnowledgeGraph: (props: Record<string, unknown>) => {
    capturedGraphProps.current = props;
    const nodes = (props.nodes ?? []) as KnowledgeNode[];
    const onSelect = props.onSelect as
      | ((node: KnowledgeNode["data"] & { id: string }) => void)
      | undefined;
    return (
      <div
        data-mobile-minimal={props.mobileMinimal ? "true" : "false"}
        data-testid="mock-knowledge-graph"
      >
        {nodes.map((node) => (
          <button
            key={node.id}
            onClick={() => onSelect?.({ ...node.data, id: node.id })}
            type="button"
          >
            画布节点:{node.data.label}
          </button>
        ))}
      </div>
    );
  },
}));

const originalMatchMedia = window.matchMedia;

function setPhoneViewport(isPhone: boolean) {
  Object.defineProperty(window, "matchMedia", {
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

afterEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: originalMatchMedia,
  });
  window.localStorage.removeItem("learngraph:mobile-graph-view-mode");
  window.localStorage.removeItem(GRAPH_SELECTED_NODE_STORAGE_KEY);
  capturedGraphProps.current = null;
});

const sampleGraph: Graph = {
  id: "graph-os",
  workspace_id: "test-workspace",
  goal_id: "goal-os",
  title: "操作系统原理",
  status: "published",
  revision: 2,
  nodes: [
    {
      id: "root",
      graph_id: "graph-os",
      label: "操作系统原理",
      node_type: "root",
      description: "操作系统核心知识体系",
      mastery_stars: 0,
      target_weight: 50,
      retrieval_state: "unverified",
      evidence_state: "none",
      attention_state: "normal",
    },
    {
      id: "ch-1",
      graph_id: "graph-os",
      label: "第1章 进程与线程",
      node_type: "concept",
      description: "进程控制块与上下文切换",
      mastery_stars: 5,
      target_weight: 80,
      retrieval_state: "fresh",
      evidence_state: "robust",
      attention_state: "mastered",
    },
    {
      id: "n-1-1",
      graph_id: "graph-os",
      label: "进程状态转换",
      node_type: "principle",
      description: "就绪、运行、阻塞三态模型",
      mastery_stars: 2,
      target_weight: 70,
      retrieval_state: "unverified",
      evidence_state: "single",
      attention_state: "normal",
    },
    {
      id: "n-1-1-1",
      graph_id: "graph-os",
      label: "上下文切换开销",
      node_type: "concept",
      description: "寄存器保存与 TLB 刷新代价",
      mastery_stars: 0,
      target_weight: 60,
      retrieval_state: "unverified",
      evidence_state: "none",
      attention_state: "normal",
    },
    {
      id: "ch-2",
      graph_id: "graph-os",
      label: "第2章 内存管理",
      node_type: "concept",
      description: "虚拟内存与页表机制",
      mastery_stars: 0,
      target_weight: 85,
      retrieval_state: "unverified",
      evidence_state: "none",
      attention_state: "normal",
    },
    {
      id: "n-2-1",
      graph_id: "graph-os",
      label: "多级页表",
      node_type: "method",
      description: "按需分配页表目录节省内存",
      mastery_stars: 0,
      target_weight: 75,
      retrieval_state: "unverified",
      evidence_state: "none",
      attention_state: "normal",
    },
  ],
  edges: [
    { id: "e-root-1", source_node_id: "root", target_node_id: "ch-1", relation: "contains" },
    { id: "e-root-2", source_node_id: "root", target_node_id: "ch-2", relation: "contains" },
    { id: "e-1-1", source_node_id: "ch-1", target_node_id: "n-1-1", relation: "contains" },
    { id: "e-1-1-1", source_node_id: "n-1-1", target_node_id: "n-1-1-1", relation: "contains" },
    { id: "e-2-1", source_node_id: "ch-2", target_node_id: "n-2-1", relation: "contains" },
    { id: "e-pre", source_node_id: "ch-1", target_node_id: "n-2-1", relation: "prerequisite" },
  ],
} as Graph;

function buildSampleWorkbench() {
  const workbenchNodes: KnowledgeNode[] = sampleGraph.nodes.map((node) => ({
    id: node.id,
    type: "knowledge",
    position: { x: 0, y: 0 },
    data: {
      label: node.label,
      description: node.description,
      stars: node.mastery_stars,
      nodeType: node.node_type,
      root: node.node_type === "root",
    },
  }));
  const workbenchEdges = sampleGraph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source_node_id,
    target: edge.target_node_id,
    data: { relation: edge.relation },
  }));
  const statusViews = new Map<string, MobileGraphNodeStatusView>([
    ["root", { id: "root", typeId: "root", statusId: "unlearned", statusLabel: "未学习", blockedByPrerequisite: false }],
    ["ch-1", { id: "ch-1", typeId: "concept", statusId: "mastered", statusLabel: "已掌握", blockedByPrerequisite: false }],
    ["n-1-1", { id: "n-1-1", typeId: "principle", statusId: "learning", statusLabel: "学习中", blockedByPrerequisite: false }],
    ["n-1-1-1", { id: "n-1-1-1", typeId: "concept", statusId: "unlearned", statusLabel: "未学习", blockedByPrerequisite: false }],
    ["ch-2", { id: "ch-2", typeId: "concept", statusId: "unlearned", statusLabel: "未学习", blockedByPrerequisite: false }],
    ["n-2-1", { id: "n-2-1", typeId: "method", statusId: "unlearned", statusLabel: "未学习", blockedByPrerequisite: false }],
  ]);
  return { workbenchNodes, workbenchEdges, statusViews };
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{`${loc.pathname}${loc.search}`}</div>;
}

describe("MobileGraphOutline 单元交互", () => {
  it("支持章节与多层子树折叠/展开以及全部收起展开", () => {
    const { workbenchNodes, workbenchEdges, statusViews } = buildSampleWorkbench();
    const onSelectNode = vi.fn();
    const onStudyNode = vi.fn();

    render(
      <MobileGraphOutline
        currentLearningId="n-1-1"
        graph={sampleGraph}
        nodeStatusViews={statusViews}
        onSelectNode={onSelectNode}
        onStudyNode={onStudyNode}
        workbenchEdges={workbenchEdges}
        workbenchNodes={workbenchNodes}
      />,
    );

    // 顶部掌握进度概览（5 个非根节点，1 个已掌握 = 20%）
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
    // 章节与子节点默认展开可见
    expect(screen.getByText("第1章 进程与线程")).toBeInTheDocument();
    expect(screen.getByText("进程状态转换")).toBeInTheDocument();
    expect(screen.getByText("上下文切换开销")).toBeInTheDocument();
    expect(screen.getByText("多级页表")).toBeInTheDocument();

    // 折叠嵌套子树 n-1-1
    fireEvent.click(screen.getByRole("button", { name: "折叠「进程状态转换」子节点" }));
    expect(screen.queryByText("上下文切换开销")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "展开「进程状态转换」子节点" }));
    expect(screen.getByText("上下文切换开销")).toBeInTheDocument();

    // 折叠主干章节 ch-1
    const ch1Toggle = screen.getByRole("button", {
      expanded: true,
      name: /第1章 进程与线程/,
    });
    expect(ch1Toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(ch1Toggle);
    expect(ch1Toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("进程状态转换")).not.toBeInTheDocument();

    // 重新展开
    fireEvent.click(ch1Toggle);
    expect(screen.getByText("进程状态转换")).toBeInTheDocument();

    // 全部收起 / 全部展开
    fireEvent.click(screen.getByRole("button", { name: "全部收起" }));
    expect(screen.queryByText("进程状态转换")).not.toBeInTheDocument();
    expect(screen.queryByText("多级页表")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByText("多级页表")).toBeInTheDocument();

    // 右侧快捷学习按钮不触发详情选中
    fireEvent.click(screen.getByRole("button", { name: "学习「进程状态转换」" }));
    expect(onStudyNode).toHaveBeenCalledWith(expect.objectContaining({ id: "n-1-1" }));
    expect(onSelectNode).not.toHaveBeenCalled();
  });

  it("支持状态快速筛选胶囊（全部 / 待学 / 学习中 / 已掌握）与关键词过滤", () => {
    const { workbenchNodes, workbenchEdges, statusViews } = buildSampleWorkbench();

    render(
      <MobileGraphOutline
        graph={sampleGraph}
        nodeStatusViews={statusViews}
        onSelectNode={vi.fn()}
        onStudyNode={vi.fn()}
        workbenchEdges={workbenchEdges}
        workbenchNodes={workbenchNodes}
      />,
    );

    const filterGroup = screen.getByRole("group", { name: "按掌握状态筛选" });

    // 筛选「已掌握」：仅保留第1章
    fireEvent.click(within(filterGroup).getByRole("button", { name: /已掌握/ }));
    expect(screen.getByText("第1章 进程与线程")).toBeInTheDocument();
    expect(screen.queryByText("第2章 内存管理")).not.toBeInTheDocument();
    expect(screen.queryByText("多级页表")).not.toBeInTheDocument();

    // 筛选「学习中」：显示包含学习中子节点的第1章与进程状态转换
    fireEvent.click(within(filterGroup).getByRole("button", { name: /学习中/ }));
    expect(screen.getByText("进程状态转换")).toBeInTheDocument();
    expect(screen.queryByText("多级页表")).not.toBeInTheDocument();

    // 筛选「待学」
    fireEvent.click(within(filterGroup).getByRole("button", { name: /待学/ }));
    expect(screen.getByText("多级页表")).toBeInTheDocument();
    expect(screen.getByText("上下文切换开销")).toBeInTheDocument();

    // 回到全部 + 搜索无匹配展示空态并可一键重置
    fireEvent.click(within(filterGroup).getByRole("button", { name: /全部/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索大纲知识点" }), {
      target: { value: "不存在的概念" },
    });
    expect(screen.getByText("没有匹配的知识点")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
    expect(screen.getByText("多级页表")).toBeInTheDocument();
  });

  it("节点详情 MobileBottomSheet 展示简介、前置依赖与三大底部按钮", () => {
    const queryClient = createTestQueryClient();
    const targetNode = sampleGraph.nodes.find((n) => n.id === "n-2-1")!;
    const prereqNode = sampleGraph.nodes.find((n) => n.id === "ch-1")!;
    const onStudy = vi.fn();
    const onAskAI = vi.fn();
    const onPractice = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <MobileGraphNodeSheet
            levelLabel="L2"
            node={targetNode}
            onAskAI={onAskAI}
            onOpenChange={onOpenChange}
            onPractice={onPractice}
            onStudy={onStudy}
            open
            relations={{
              upstream: [{ node: prereqNode, relation: "prerequisite" }],
              downstream: [],
              related: [],
            }}
            statusView={{
              id: "n-2-1",
              typeId: "method",
              statusId: "unlearned",
              statusLabel: "未学习",
              blockedByPrerequisite: false,
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("多级页表")).toBeInTheDocument();
    expect(within(dialog).getByText("按需分配页表目录节省内存")).toBeInTheDocument();
    expect(within(dialog).getByText("第1章 进程与线程")).toBeInTheDocument();
    expect(within(dialog).getByText("已满足")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "继续学习" }));
    expect(onStudy).toHaveBeenCalledWith(targetNode);

    fireEvent.click(within(dialog).getByRole("button", { name: "问 AI" }));
    expect(onAskAI).toHaveBeenCalledWith(targetNode);

    fireEvent.click(within(dialog).getByRole("button", { name: "去练习" }));
    expect(onPractice).toHaveBeenCalledWith(targetNode);
  });
});

describe("GraphWorkspacePage 手机端 (< 768px) 集成行为", () => {
  it("手机端默认进入折叠大纲视图，支持大纲/画布一键切换并记住会话选择，点击节点弹出 BottomSheet", async () => {
    setPhoneViewport(true);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graph", sampleGraph.id), sampleGraph);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graphs"), [sampleGraph]);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "goals"), []);

    const events: Array<{ nodeId?: string; prompt?: string }> = [];
    const onProjectOpen = (event: Event) => {
      events.push((event as CustomEvent).detail);
    };
    window.addEventListener("learngraph:open-learning-project", onProjectOpen);

    try {
      const ui = render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/w/test-workspace/graphs/${sampleGraph.id}`]}>
              <Routes>
                <Route
                  element={
                    <>
                      <GraphWorkspacePage />
                      <LocationProbe />
                    </>
                  }
                  path="/w/:workspaceId/graphs/:graphId"
                />
                <Route element={<LocationProbe />} path="/w/:workspaceId/practice" />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );

      // 默认处于「大纲」模式，不挂载画布
      expect(await screen.findByTestId("mobile-graph-outline")).toBeInTheDocument();
      expect(screen.queryByTestId("mock-knowledge-graph")).not.toBeInTheDocument();
      const outlineTab = screen.getByRole("tab", { name: "大纲" });
      const canvasTab = screen.getByRole("tab", { name: "画布" });
      expect(outlineTab).toHaveAttribute("aria-selected", "true");
      expect(canvasTab).toHaveAttribute("aria-selected", "false");

      // 点击节点卡弹出 MobileBottomSheet，测试「问 AI」按钮
      fireEvent.click(screen.getByText("进程状态转换"));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("就绪、运行、阻塞三态模型")).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "问 AI" }));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ nodeId: "n-1-1" });
      expect(events[0]?.prompt).toContain("进程状态转换");

      // 一键切换到「画布」模式，并持久化到 localStorage（防 Jetsam 杀进程丢失）
      fireEvent.click(canvasTab);
      expect(screen.queryByTestId("mobile-graph-outline")).not.toBeInTheDocument();
      const mockCanvas = await screen.findByTestId("mock-knowledge-graph");
      expect(mockCanvas).toHaveAttribute("data-mobile-minimal", "true");
      expect(window.localStorage.getItem("learngraph:mobile-graph-view-mode")).toBe("canvas");
      expect(
        JSON.parse(window.localStorage.getItem(GRAPH_SELECTED_NODE_STORAGE_KEY) ?? "{}")[sampleGraph.id],
      ).toBe("n-1-1");

      // 画布模式点击节点依然通过 MobileBottomSheet 展示详情，点击「去练习」正确跳转
      fireEvent.click(screen.getByRole("button", { name: "画布节点:多级页表" }));
      const canvasDialog = await screen.findByRole("dialog");
      fireEvent.click(within(canvasDialog).getByRole("button", { name: "去练习" }));
      await waitFor(() =>
        expect(screen.getByTestId("location-probe").textContent).toBe(
          "/w/test-workspace/practice?tab=free&node=n-2-1",
        ),
      );
      ui.unmount();
    } finally {
      window.removeEventListener("learngraph:open-learning-project", onProjectOpen);
    }
  });

  it("手机端 /graphs 列表页隐藏桌面视图切换与多选按钮，点击图谱平滑进入详情", async () => {
    setPhoneViewport(true);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graphs"), [sampleGraph]);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "goals"), []);

    render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/w/test-workspace/graphs"]}>
            <Routes>
              <Route
                element={
                  <>
                    <GraphWorkspacePage />
                    <LocationProbe />
                  </>
                }
                path="/w/:workspaceId/graphs"
              />
              <Route element={<LocationProbe />} path="/w/:workspaceId/graphs/:graphId" />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("操作系统原理")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "卡片视图" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "列表视图" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "多选" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开「操作系统原理」" }));
    await waitFor(() =>
      expect(screen.getByTestId("location-probe").textContent).toContain(
        `/w/test-workspace/graphs/${sampleGraph.id}`,
      ),
    );
  });

  it("冷启动时从 localStorage 恢复 mobileViewMode 与按 graphId 保存的 selectedNodeId", async () => {
    setPhoneViewport(true);
    window.localStorage.setItem("learngraph:mobile-graph-view-mode", "canvas");
    window.localStorage.setItem(
      GRAPH_SELECTED_NODE_STORAGE_KEY,
      JSON.stringify({ [sampleGraph.id]: "n-2-1" }),
    );
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graph", sampleGraph.id), sampleGraph);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graphs"), [sampleGraph]);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "goals"), []);

    const ui = render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[`/w/test-workspace/graphs/${sampleGraph.id}`]}>
            <Routes>
              <Route element={<GraphWorkspacePage />} path="/w/:workspaceId/graphs/:graphId" />
            </Routes>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const mockCanvas = await screen.findByTestId("mock-knowledge-graph");
    expect(mockCanvas).toBeInTheDocument();
    expect(screen.queryByTestId("mobile-graph-outline")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(capturedGraphProps.current?.selectedId).toBe("n-2-1");
      expect(capturedGraphProps.current?.initialFocusId).toBe("n-2-1");
    });
    ui.unmount();
  });
});
