import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Edge } from "@xyflow/react";
import {
  BadgeCheck,
  BookOpen,
  ChevronRight,
  CircleDot,
  Crosshair,
  Focus,
  GraduationCap,
  Info,
  ListTree,
  Lock,
  MessageSquareText,
  Network,
  Search,
  Sparkles,
  X,
} from "lucide-react";

import { listNodeResources } from "@/api/node-resources";
import { buildKnowledgeTreeHierarchy } from "@/components/graph/knowledge-graph-layout";
import type { KnowledgeNode } from "@/components/graph/knowledge-graph";
import {
  NODE_STATUS_PROFILES,
  isPrerequisiteSatisfied,
  masteryLevelLabel,
  resolveLearningStatus,
  resolveNodeTypeProfile,
  type NodeLearningStatusId,
  type NodeTypeId,
} from "@/components/graph/node-presentation";
import { MobileBottomSheet } from "@/components/shared/mobile-bottom-sheet";
import { Button } from "@/components/ui/button";
import { tx as translateUi, useI18n as useUiLocale } from "@/lib/i18n";
import { haptic } from "@/lib/native-bridge";
import { cn } from "@/lib/utils";
import type { Graph, GraphNode } from "@/types/graphs";
import { NodeProgressBreakdownCard, NodeResourcesPanel } from "./node-resources-panel";
import "./mobile-graph-outline.css";

export type MobileGraphViewMode = "outline" | "canvas";
export type MobileOutlineFilter = "all" | "unlearned" | "learning" | "mastered";

export type MobileGraphNodeStatusView = {
  id: string;
  typeId: NodeTypeId;
  statusId: NodeLearningStatusId;
  statusLabel: string;
  blockedByPrerequisite: boolean;
};

export type MobileGraphNodeRelation = {
  node: GraphNode;
  relation: string;
};

export function matchesMobileOutlineFilter(
  statusId: NodeLearningStatusId,
  filter: MobileOutlineFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "unlearned") return statusId === "unlearned" || statusId === "locked";
  if (filter === "learning") return statusId === "learning" || statusId === "due";
  return statusId === "mastered";
}

function quickStudyLabel(statusId: NodeLearningStatusId): string {
  if (statusId === "learning") return translateUi("继续", "Continue");
  if (statusId === "mastered" || statusId === "due") return translateUi("复习", "Review");
  return translateUi("学习", "Learn");
}

function relationLabel(relation: string): string {
  switch (relation) {
    case "prerequisite":
      return translateUi("前置依赖", "Prerequisite");
    case "contains":
      return translateUi("层级包含", "Contains");
    case "related":
      return translateUi("横向关联", "Related");
    case "contrast":
      return translateUi("对比", "Contrast");
    case "application":
      return translateUi("应用", "Apply");
    default:
      return relation;
  }
}

export function MobileGraphViewToggle({
  value,
  onChange,
  className,
}: {
  value: MobileGraphViewMode;
  onChange: (mode: MobileGraphViewMode) => void;
  className?: string;
}) {
  useUiLocale();
  const handleSelect = (mode: MobileGraphViewMode) => {
    if (mode === value) return;
    haptic(1);
    onChange(mode);
  };
  return (
    <div
      aria-label={translateUi("图谱视图模式", "Graph view mode")}
      className={cn("mobile-graph-segment", className)}
      role="tablist"
    >
      <button
        aria-selected={value === "outline"}
        className={cn("mobile-graph-segment__btn", value === "outline" && "is-active")}
        onClick={() => handleSelect("outline")}
        role="tab"
        type="button"
      >
        <ListTree aria-hidden="true" className="size-3.5" />
        <span>{translateUi("大纲", "Outline")}</span>
      </button>
      <button
        aria-selected={value === "canvas"}
        className={cn("mobile-graph-segment__btn", value === "canvas" && "is-active")}
        onClick={() => handleSelect("canvas")}
        role="tab"
        type="button"
      >
        <Network aria-hidden="true" className="size-3.5" />
        <span>{translateUi("画布", "Canvas")}</span>
      </button>
    </div>
  );
}

interface OutlineTreeItemProps {
  nodeId: string;
  depth: number;
  nodeById: ReadonlyMap<string, GraphNode>;
  childrenMap: ReadonlyMap<string, string[]>;
  nodeStatusViews: ReadonlyMap<string, MobileGraphNodeStatusView>;
  visibleSubtreeIds: ReadonlySet<string> | null;
  collapsedIds: ReadonlySet<string>;
  forceExpanded: boolean;
  currentLearningId?: string;
  selectedNodeId?: string;
  onToggleCollapse: (nodeId: string) => void;
  onSelectNode: (node: GraphNode) => void;
  onStudyNode: (node: GraphNode) => void;
}

function OutlineTreeItem({
  nodeId,
  depth,
  nodeById,
  childrenMap,
  nodeStatusViews,
  visibleSubtreeIds,
  collapsedIds,
  forceExpanded,
  currentLearningId,
  selectedNodeId,
  onToggleCollapse,
  onSelectNode,
  onStudyNode,
}: OutlineTreeItemProps) {
  const node = nodeById.get(nodeId);
  if (!node) return null;
  if (visibleSubtreeIds && !visibleSubtreeIds.has(nodeId)) return null;

  const rawChildIds = childrenMap.get(nodeId) ?? [];
  const visibleChildIds = visibleSubtreeIds
    ? rawChildIds.filter((id) => visibleSubtreeIds.has(id))
    : rawChildIds;
  const hasChildren = visibleChildIds.length > 0;
  const isExpanded = forceExpanded || !collapsedIds.has(nodeId);

  const view = nodeStatusViews.get(node.id);
  const statusId: NodeLearningStatusId = view?.statusId ?? "unlearned";
  const statusLabel = view?.statusLabel ?? NODE_STATUS_PROFILES[statusId].label;
  const typeProfile = resolveNodeTypeProfile(node.node_type, {
    root: node.node_type === "root",
  });
  const isCurrent = currentLearningId === node.id;
  const isSelected = selectedNodeId === node.id;

  return (
    <div className="mobile-outline-branch" data-depth={depth} data-node-id={node.id}>
      <div
        className={cn(
          "mobile-outline-node",
          isSelected && "is-selected",
          isCurrent && "is-current",
          statusId === "locked" && "is-locked",
        )}
        data-status={statusId}
      >
        {hasChildren ? (
          <button
            aria-expanded={isExpanded}
            aria-label={
              isExpanded
                ? translateUi(`折叠「${node.label}」子节点`, `Collapse children of ${node.label}`)
                : translateUi(`展开「${node.label}」子节点`, `Expand children of ${node.label}`)
            }
            className="mobile-outline-node__subtoggle"
            onClick={(event) => {
              event.stopPropagation();
              haptic(1);
              onToggleCollapse(node.id);
            }}
            type="button"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-4 transition-transform duration-150",
                isExpanded && "rotate-90",
              )}
            />
          </button>
        ) : null}

        <button
          className="mobile-outline-node__main"
          onClick={() => onSelectNode(node)}
          type="button"
        >
          <span className="mobile-outline-node__title-row">
            <span
              aria-hidden="true"
              className={cn("mobile-outline-dot", `is-${statusId}`)}
            />
            <span className="mobile-outline-node__label">{node.label}</span>
          </span>
          <span className="mobile-outline-node__meta">
            <span className={cn("mobile-outline-status-tag", `is-${statusId}`)}>
              {statusId === "locked" ? <Lock aria-hidden="true" className="size-2.5" /> : null}
              {statusLabel}
            </span>
            <span className="mobile-outline-node__type">{typeProfile.label}</span>
            {isCurrent ? (
              <span className="mobile-outline-node__current-badge">
                {translateUi("当前学习", "Current")}
              </span>
            ) : null}
            {node.has_learning_page ? (
              <Sparkles
                aria-label={translateUi("已生成交互页", "Interactive page ready")}
                className="size-3 text-emerald-600 dark:text-emerald-400"
              />
            ) : null}
          </span>
          {node.description ? (
            <p className="mobile-outline-node__summary">{node.description}</p>
          ) : null}
        </button>

        <button
          aria-label={translateUi(`学习「${node.label}」`, `Study ${node.label}`)}
          className="mobile-outline-node__study-btn"
          onClick={(event) => {
            event.stopPropagation();
            haptic(1);
            onStudyNode(node);
          }}
          type="button"
        >
          <span>{quickStudyLabel(statusId)}</span>
        </button>
      </div>

      {hasChildren && isExpanded ? (
        <div className="mobile-outline-branch__children">
          {visibleChildIds.map((childId) => (
            <OutlineTreeItem
              childrenMap={childrenMap}
              collapsedIds={collapsedIds}
              currentLearningId={currentLearningId}
              depth={Math.min(depth + 1, 5)}
              forceExpanded={forceExpanded}
              key={childId}
              nodeById={nodeById}
              nodeId={childId}
              nodeStatusViews={nodeStatusViews}
              onSelectNode={onSelectNode}
              onStudyNode={onStudyNode}
              onToggleCollapse={onToggleCollapse}
              selectedNodeId={selectedNodeId}
              visibleSubtreeIds={visibleSubtreeIds}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface MobileGraphOutlineProps {
  graph: Graph;
  workbenchNodes: KnowledgeNode[];
  workbenchEdges: Edge[];
  nodeStatusViews: ReadonlyMap<string, MobileGraphNodeStatusView>;
  currentLearningId?: string;
  selectedNodeId?: string;
  onSelectNode: (node: GraphNode) => void;
  onStudyNode: (node: GraphNode) => void;
  onReviewGraph?: () => void;
}

export function MobileGraphOutline({
  graph,
  workbenchNodes,
  workbenchEdges,
  nodeStatusViews,
  currentLearningId,
  selectedNodeId,
  onSelectNode,
  onStudyNode,
  onReviewGraph,
}: MobileGraphOutlineProps) {
  useUiLocale();
  const [filter, setFilter] = useState<MobileOutlineFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  const nodeById = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph.nodes],
  );

  const hierarchy = useMemo(
    () => buildKnowledgeTreeHierarchy(workbenchNodes, workbenchEdges),
    [workbenchEdges, workbenchNodes],
  );

  // Determine top-level chapter node IDs.
  const { rootNode, chapterIds } = useMemo(() => {
    const rootId = hierarchy.rootId;
    const candidateRoot = rootId ? nodeById.get(rootId) : undefined;
    const rootWorkbenchNode = rootId
      ? workbenchNodes.find((n) => n.id === rootId)
      : undefined;
    const isExplicitRoot = Boolean(
      candidateRoot &&
        (candidateRoot.node_type === "root" || rootWorkbenchNode?.data.root),
    );

    if (isExplicitRoot && rootId) {
      const directChildren = hierarchy.children.get(rootId) ?? [];
      const seen = new Set<string>([rootId, ...directChildren]);
      // Include any disconnected top-level nodes so nothing is silently hidden.
      const extraTopLevel = graph.nodes
        .filter(
          (node) =>
            !seen.has(node.id) &&
            !hierarchy.parentByChild.has(node.id) &&
            node.node_type !== "root",
        )
        .map((node) => node.id);
      return {
        rootNode: candidateRoot,
        chapterIds: [...directChildren, ...extraTopLevel],
      };
    }

    // Fallback for rootless forests: every parentless node is a chapter.
    const topLevel = graph.nodes
      .filter((node) => !hierarchy.parentByChild.has(node.id))
      .map((node) => node.id);
    return {
      rootNode: undefined,
      chapterIds: topLevel,
    };
  }, [graph.nodes, hierarchy, nodeById, workbenchNodes]);

  // Overall progress counts across non-root nodes.
  const stats = useMemo(() => {
    const countable = graph.nodes.filter((node) => node.node_type !== "root");
    let mastered = 0;
    let learning = 0;
    let unlearned = 0;
    for (const node of countable) {
      const statusId = nodeStatusViews.get(node.id)?.statusId ?? "unlearned";
      if (statusId === "mastered") mastered += 1;
      else if (statusId === "learning" || statusId === "due") learning += 1;
      else unlearned += 1;
    }
    const total = countable.length;
    const masteredPct = total > 0 ? Math.round((mastered / total) * 100) : 0;
    const activePct = total > 0 ? Math.round(((mastered + learning) / total) * 100) : 0;
    return { total, mastered, learning, unlearned, masteredPct, activePct };
  }, [graph.nodes, nodeStatusViews]);

  // Precompute subtree node lists and mastery stats per chapter.
  const chapterMeta = useMemo(() => {
    const map = new Map<
      string,
      { subtreeIds: string[]; mastered: number; total: number; percent: number }
    >();
    const collectSubtree = (startId: string): string[] => {
      const result: string[] = [];
      const stack = [startId];
      const visited = new Set<string>();
      while (stack.length) {
        const id = stack.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        result.push(id);
        const kids = hierarchy.children.get(id) ?? [];
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          stack.push(kids[i]!);
        }
      }
      return result;
    };

    for (const cid of chapterIds) {
      const subtreeIds = collectSubtree(cid);
      let mastered = 0;
      let total = 0;
      for (const id of subtreeIds) {
        const n = nodeById.get(id);
        if (!n || n.node_type === "root") continue;
        total += 1;
        if (nodeStatusViews.get(id)?.statusId === "mastered") {
          mastered += 1;
        }
      }
      const percent = total > 0 ? Math.round((mastered / total) * 100) : 0;
      map.set(cid, { subtreeIds, mastered, total, percent });
    }
    return map;
  }, [chapterIds, hierarchy.children, nodeById, nodeStatusViews]);

  // Filtering: keep any node that matches OR has a matching descendant.
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const isFiltering = filter !== "all" || normalizedQuery.length > 0;

  const visibleSubtreeIds = useMemo<Set<string> | null>(() => {
    if (!isFiltering) return null;
    const matched = new Set<string>();
    for (const node of graph.nodes) {
      if (node.node_type === "root") continue;
      const statusId = nodeStatusViews.get(node.id)?.statusId ?? "unlearned";
      const okStatus = matchesMobileOutlineFilter(statusId, filter);
      const okQuery =
        !normalizedQuery ||
        node.label.toLocaleLowerCase().includes(normalizedQuery) ||
        node.description.toLocaleLowerCase().includes(normalizedQuery);
      if (okStatus && okQuery) {
        matched.add(node.id);
      }
    }
    const visible = new Set<string>(matched);
    for (const id of matched) {
      let parent = hierarchy.parentByChild.get(id);
      while (parent) {
        visible.add(parent);
        parent = hierarchy.parentByChild.get(parent);
      }
    }
    return visible;
  }, [filter, graph.nodes, hierarchy.parentByChild, isFiltering, nodeStatusViews, normalizedQuery]);

  const visibleChapterIds = useMemo(
    () =>
      visibleSubtreeIds
        ? chapterIds.filter((id) => visibleSubtreeIds.has(id))
        : chapterIds,
    [chapterIds, visibleSubtreeIds],
  );

  const collapsibleChapterIds = useMemo(
    () => chapterIds.filter((id) => (hierarchy.children.get(id)?.length ?? 0) > 0),
    [chapterIds, hierarchy.children],
  );
  const allChaptersCollapsed =
    collapsibleChapterIds.length > 0 &&
    collapsibleChapterIds.every((id) => collapsedIds.has(id));

  const toggleCollapse = (nodeId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const toggleExpandAllChapters = () => {
    haptic(1);
    if (allChaptersCollapsed) {
      setCollapsedIds(new Set());
    } else {
      setCollapsedIds(new Set(collapsibleChapterIds));
    }
  };

  // Single-node graph (only root)
  if (chapterIds.length === 0 && rootNode) {
    return (
      <section aria-label={translateUi("图谱大纲视图", "Graph outline view")} className="mobile-outline">
        <div className="mobile-outline__empty" role="status">
          <CircleDot aria-hidden="true" className="size-6" />
          <strong>{translateUi("当前图谱只有根节点", "Only root node in this graph")}</strong>
          <p>{translateUi("继续学习或审核图谱修订，即可展开知识章节大纲。", "Continue studying or review revisions to expand chapters.")}</p>
          <div className="flex flex-wrap justify-center gap-2 pt-1">
            <Button onClick={() => onSelectNode(rootNode)} size="sm" variant="default">
              {translateUi("查看根节点", "Inspect root")}
            </Button>
            {onReviewGraph ? (
              <Button onClick={onReviewGraph} size="sm" variant="outline">
                {translateUi("审核图谱修订", "Review revisions")}
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  const filterPills: Array<{
    id: MobileOutlineFilter;
    label: string;
    count: number;
  }> = [
    { id: "all", label: translateUi("全部", "All"), count: stats.total },
    { id: "unlearned", label: translateUi("待学", "To learn"), count: stats.unlearned },
    { id: "learning", label: translateUi("学习中", "Learning"), count: stats.learning },
    { id: "mastered", label: translateUi("已掌握", "Mastered"), count: stats.mastered },
  ];

  return (
    <section
      aria-label={translateUi("图谱大纲视图", "Graph outline view")}
      className="mobile-outline"
      data-testid="mobile-graph-outline"
    >
      {/* Top Mastery Progress Overview */}
      <div className="mobile-outline__overview">
        <div className="mobile-outline__overview-top">
          <span className="mobile-outline__overview-title">
            {translateUi("掌握进度", "Mastery progress")}
          </span>
          <span className="mobile-outline__overview-pct">{stats.masteredPct}%</span>
        </div>
        <div
          aria-label={translateUi(
            `已掌握 ${stats.mastered} / ${stats.total} 个知识点`,
            `Mastered ${stats.mastered} of ${stats.total} topics`,
          )}
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={stats.masteredPct}
          className="mobile-outline__progress-track"
          role="progressbar"
        >
          <div
            className="mobile-outline__progress-learning"
            style={{ width: `${stats.activePct}%` }}
          />
          <div
            className="mobile-outline__progress-mastered"
            style={{ width: `${stats.masteredPct}%` }}
          />
        </div>
        <div className="mobile-outline__overview-meta">
          <div className="mobile-outline__overview-counts">
            <span>
              <i aria-hidden="true" className="mobile-outline-dot is-mastered" />
              {translateUi("已掌握", "Mastered")} {stats.mastered}/{stats.total}
            </span>
            {stats.learning > 0 ? (
              <span>
                <i aria-hidden="true" className="mobile-outline-dot is-learning" />
                {translateUi("学习中", "Learning")} {stats.learning}
              </span>
            ) : null}
          </div>
          {collapsibleChapterIds.length > 0 && !isFiltering ? (
            <button
              className="mobile-outline__expand-all"
              onClick={toggleExpandAllChapters}
              type="button"
            >
              {allChaptersCollapsed
                ? translateUi("全部展开", "Expand all")
                : translateUi("全部收起", "Collapse all")}
            </button>
          ) : null}
        </div>
      </div>

      {/* Quick Search */}
      <div className="mobile-outline__search-wrap">
        <Search aria-hidden="true" className="mobile-outline__search-icon" />
        <input
          aria-label={translateUi("搜索大纲知识点", "Search outline topics")}
          className="mobile-outline__search-input"
          onChange={(event) => setSearchQuery(event.target.value)}
          placeholder={translateUi("搜索知识点或关键词…", "Search topics…")}
          type="search"
          value={searchQuery}
        />
        {searchQuery ? (
          <button
            aria-label={translateUi("清除搜索", "Clear search")}
            className="mobile-outline__search-clear"
            onClick={() => setSearchQuery("")}
            type="button"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>

      {/* Status Quick Filter Pills */}
      <div
        aria-label={translateUi("按掌握状态筛选", "Filter by mastery status")}
        className="mobile-outline__filters"
        role="group"
      >
        {filterPills.map((pill) => {
          const active = filter === pill.id;
          return (
            <button
              aria-pressed={active}
              className={cn("mobile-outline__filter-pill", active && "is-active")}
              key={pill.id}
              onClick={() => {
                haptic(1);
                setFilter(pill.id);
              }}
              type="button"
            >
              <span>{pill.label}</span>
              <span className="mobile-outline__filter-count">{pill.count}</span>
            </button>
          );
        })}
      </div>

      {/* Collapsible Chapter Groups */}
      {visibleChapterIds.length > 0 ? (
        <div className="mobile-outline__chapters">
          {visibleChapterIds.map((chapterId) => {
            const chapter = nodeById.get(chapterId);
            if (!chapter) return null;
            const meta = chapterMeta.get(chapterId) ?? {
              subtreeIds: [chapterId],
              mastered: 0,
              total: 1,
              percent: 0,
            };
            const rawChildIds = hierarchy.children.get(chapterId) ?? [];
            const visibleChildIds = visibleSubtreeIds
              ? rawChildIds.filter((id) => visibleSubtreeIds.has(id))
              : rawChildIds;
            const hasChildren = rawChildIds.length > 0;
            const isExpanded = isFiltering || !collapsedIds.has(chapterId);
            const chapterView = nodeStatusViews.get(chapter.id);
            const statusId: NodeLearningStatusId = chapterView?.statusId ?? "unlearned";

            return (
              <article
                className={cn(
                  "mobile-outline-chapter",
                  selectedNodeId === chapter.id && "is-selected",
                )}
                data-chapter-id={chapter.id}
                key={chapter.id}
              >
                <div className="mobile-outline-chapter__header-row">
                  <button
                    aria-expanded={hasChildren ? isExpanded : undefined}
                    className="mobile-outline-chapter__toggle"
                    onClick={() => {
                      haptic(1);
                      if (hasChildren) {
                        toggleCollapse(chapter.id);
                      } else {
                        onSelectNode(chapter);
                      }
                    }}
                    type="button"
                  >
                    {hasChildren ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "mobile-outline-chapter__chevron",
                          isExpanded && "is-expanded",
                        )}
                      >
                        <ChevronRight className="size-4" />
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className={cn("mobile-outline-dot ml-1", `is-${statusId}`)}
                      />
                    )}
                    <span className="mobile-outline-chapter__title-col">
                      <span className="mobile-outline-chapter__title-line">
                        {hasChildren ? (
                          <span
                            aria-hidden="true"
                            className={cn("mobile-outline-dot", `is-${statusId}`)}
                          />
                        ) : null}
                        <span className="mobile-outline-chapter__title">{chapter.label}</span>
                      </span>
                      <span className="mobile-outline-chapter__progress-row">
                        <span className="mobile-outline-chapter__ratio">
                          {meta.mastered}/{meta.total} {translateUi("已掌握", "mastered")}
                        </span>
                        <span aria-hidden="true" className="mobile-outline-chapter__mini-bar">
                          <span
                            className="mobile-outline-chapter__mini-fill"
                            style={{ width: `${meta.percent}%` }}
                          />
                        </span>
                      </span>
                    </span>
                  </button>

                  <div className="mobile-outline-chapter__actions">
                    {hasChildren ? (
                      <button
                        aria-label={translateUi(
                          `查看「${chapter.label}」详情`,
                          `Inspect ${chapter.label}`,
                        )}
                        className="mobile-outline-chapter__info-btn"
                        onClick={() => onSelectNode(chapter)}
                        type="button"
                      >
                        <Info className="size-4" />
                      </button>
                    ) : null}
                    <button
                      aria-label={translateUi(`学习「${chapter.label}」`, `Study ${chapter.label}`)}
                      className="mobile-outline-node__study-btn"
                      onClick={(event) => {
                        event.stopPropagation();
                        haptic(1);
                        onStudyNode(chapter);
                      }}
                      type="button"
                    >
                      <span>{quickStudyLabel(statusId)}</span>
                    </button>
                  </div>
                </div>

                {hasChildren && isExpanded && visibleChildIds.length > 0 ? (
                  <div className="mobile-outline-chapter__children">
                    {visibleChildIds.map((childId) => (
                      <OutlineTreeItem
                        childrenMap={hierarchy.children}
                        collapsedIds={collapsedIds}
                        currentLearningId={currentLearningId}
                        depth={2}
                        forceExpanded={isFiltering}
                        key={childId}
                        nodeById={nodeById}
                        nodeId={childId}
                        nodeStatusViews={nodeStatusViews}
                        onSelectNode={onSelectNode}
                        onStudyNode={onStudyNode}
                        onToggleCollapse={toggleCollapse}
                        selectedNodeId={selectedNodeId}
                        visibleSubtreeIds={visibleSubtreeIds}
                      />
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : (
        <div className="mobile-outline__empty" role="status">
          <Search aria-hidden="true" className="size-5" />
          <strong>{translateUi("没有匹配的知识点", "No matching topics")}</strong>
          <p>{translateUi("试试切换状态筛选或清空搜索关键词。", "Try another filter or clear your search.")}</p>
          <Button
            onClick={() => {
              setFilter("all");
              setSearchQuery("");
            }}
            size="sm"
            variant="outline"
          >
            {translateUi("查看全部", "Show all")}
          </Button>
        </div>
      )}
    </section>
  );
}

/* -------------------------------------------------------------------------- *
 * Mobile Node Detail Bottom Sheet (shared by Outline & Mobile Canvas)
 * -------------------------------------------------------------------------- */

export interface MobileGraphNodeSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  node?: GraphNode;
  statusView?: MobileGraphNodeStatusView;
  levelLabel?: string;
  currentLearning?: boolean;
  relations: {
    upstream: MobileGraphNodeRelation[];
    downstream: MobileGraphNodeRelation[];
    related: MobileGraphNodeRelation[];
  };
  onStudy: (node: GraphNode) => void;
  onAskAI: (node: GraphNode) => void;
  onPractice: (node: GraphNode) => void;
  onSelectRelationNode?: (nodeId: string) => void;
  onLocateOnCanvas?: (nodeId: string) => void;
  onToggleMastery?: () => void;
  onToggleFocus?: () => void;
  focusBusy?: boolean;
}

export function MobileGraphNodeSheet({
  open,
  onOpenChange,
  node,
  statusView,
  levelLabel,
  currentLearning = false,
  relations,
  onStudy,
  onAskAI,
  onPractice,
  onSelectRelationNode,
  onLocateOnCanvas,
  onToggleMastery,
  onToggleFocus,
  focusBusy = false,
}: MobileGraphNodeSheetProps) {
  useUiLocale();

  const resourcesQuery = useQuery({
    queryKey: ["graph-node-resources", node?.graph_id, node?.id],
    enabled: Boolean(open && node?.graph_id && node?.id),
    queryFn: () => listNodeResources(node!.graph_id, node!.id),
    staleTime: 10_000,
  });

  if (!node) {
    return null;
  }

  const typeProfile = resolveNodeTypeProfile(node.node_type, {
    root: node.node_type === "root",
  });
  const learningStatus = resolveLearningStatus({
    stars: node.mastery_stars,
    retrievalState: node.retrieval_state,
    attentionState: node.attention_state,
    blockedByPrerequisite: Boolean(statusView?.blockedByPrerequisite),
  });
  const statusId = statusView?.statusId ?? learningStatus.id;
  const statusLabel = statusView?.statusLabel ?? learningStatus.label;

  const prerequisites = relations.upstream.filter(
    (entry) => entry.relation === "prerequisite",
  );
  const otherRelations = [
    ...relations.upstream.filter((entry) => entry.relation !== "prerequisite"),
    ...relations.downstream,
    ...relations.related,
  ];
  const linkedResources = resourcesQuery.data?.items ?? [];

  const footer = (
    <div className="mobile-node-sheet__footer-grid">
      <Button
        className="mobile-node-sheet__cta"
        onClick={() => {
          haptic(1);
          onOpenChange(false);
          onStudy(node);
        }}
        type="button"
      >
        <BookOpen className="size-4" />
        <span>{translateUi("继续学习", "Continue learning")}</span>
      </Button>
      <Button
        className="mobile-node-sheet__cta"
        onClick={() => {
          haptic(1);
          onOpenChange(false);
          onAskAI(node);
        }}
        type="button"
        variant="secondary"
      >
        <MessageSquareText className="size-4" />
        <span>{translateUi("问 AI", "Ask AI")}</span>
      </Button>
      <Button
        className="mobile-node-sheet__cta"
        onClick={() => {
          haptic(1);
          onOpenChange(false);
          onPractice(node);
        }}
        type="button"
        variant="outline"
      >
        <GraduationCap className="size-4" />
        <span>{translateUi("去练习", "Practice")}</span>
      </Button>
    </div>
  );

  return (
    <MobileBottomSheet
      ariaLabel={translateUi(`节点详情：${node.label}`, `Node detail: ${node.label}`)}
      footer={footer}
      headerRight={
        <span className={cn("mobile-outline-status-tag", `is-${statusId}`)}>
          {statusId === "locked" ? <Lock aria-hidden="true" className="size-2.5" /> : null}
          {statusLabel}
        </span>
      }
      initialSnapIndex={0}
      onOpenChange={onOpenChange}
      open={open}
      snapPoints={[0.66, 0.92]}
      title={node.label}
    >
      <div className="mobile-node-sheet__body" data-testid="mobile-node-detail-sheet">
        {/* Status & Meta Badges */}
        <div className="mobile-node-sheet__badges">
          <span className="mobile-node-sheet__chip">{typeProfile.label}</span>
          {levelLabel ? <span className="mobile-node-sheet__chip">{levelLabel}</span> : null}
          <span className="mobile-node-sheet__chip">
            {translateUi("掌握度", "Mastery")} · {masteryLevelLabel(node.mastery_stars)} (
            {Math.max(0, Math.round(node.mastery_stars))}/5)
          </span>
          {currentLearning ? (
            <span className="mobile-outline-node__current-badge">
              {translateUi("当前学习", "Current learning")}
            </span>
          ) : null}
          {node.has_learning_page ? (
            <span className="mobile-node-sheet__chip">
              <Sparkles aria-hidden="true" className="size-3" />
              {translateUi("已生成交互页", "Interactive page ready")}
            </span>
          ) : null}
        </div>

        {/* Description */}
        <section className="mobile-node-sheet__section">
          <h3 className="mobile-node-sheet__section-title">
            {translateUi("知识点简介", "Overview")}
          </h3>
          <p className="mobile-node-sheet__desc">
            {node.description || translateUi("尚未补充知识点说明。", "No description yet.")}
          </p>
        </section>

        {/* Prerequisites */}
        {prerequisites.length > 0 ? (
          <section className="mobile-node-sheet__section">
            <h3 className="mobile-node-sheet__section-title">
              {translateUi("前置依赖", "Prerequisites")} ({prerequisites.length})
            </h3>
            <div className="mobile-node-sheet__relations">
              {prerequisites.map((entry) => {
                const satisfied = isPrerequisiteSatisfied(entry.node);
                return (
                  <button
                    className="mobile-node-sheet__relation-btn"
                    key={`pre-${entry.node.id}`}
                    onClick={() => onSelectRelationNode?.(entry.node.id)}
                    type="button"
                  >
                    <span className="truncate font-medium">{entry.node.label}</span>
                    <span className="mobile-node-sheet__relation-meta">
                      <span
                        className={cn(
                          "mobile-outline-status-tag",
                          satisfied ? "is-mastered" : "is-due",
                        )}
                      >
                        {satisfied
                          ? translateUi("已满足", "Met")
                          : translateUi("建议先学", "Recommended first")}
                      </span>
                      <ChevronRight aria-hidden="true" className="size-3.5" />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Other Related Nodes */}
        {otherRelations.length > 0 ? (
          <section className="mobile-node-sheet__section">
            <h3 className="mobile-node-sheet__section-title">
              {translateUi("关联节点", "Related nodes")} ({otherRelations.length})
            </h3>
            <div className="mobile-node-sheet__relations">
              {otherRelations.slice(0, 8).map((entry) => (
                <button
                  className="mobile-node-sheet__relation-btn"
                  key={`rel-${entry.relation}-${entry.node.id}`}
                  onClick={() => onSelectRelationNode?.(entry.node.id)}
                  type="button"
                >
                  <span className="truncate">{entry.node.label}</span>
                  <span className="mobile-node-sheet__relation-meta">
                    <span>{relationLabel(entry.relation)}</span>
                    <ChevronRight aria-hidden="true" className="size-3.5" />
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {/* Linked Resources & Progress Breakdown */}
        <section className="mobile-node-sheet__section">
          <h3 className="mobile-node-sheet__section-title">
            {translateUi("关联资源", "Linked resources")}
            {linkedResources.length > 0 ? ` (${linkedResources.length})` : ""}
          </h3>
          <NodeProgressBreakdownCard progress={resourcesQuery.data?.progress} />
          <NodeResourcesPanel
            graphId={node.graph_id}
            nodeId={node.id}
            nodeLabel={node.label}
          />
        </section>

        {/* Secondary Quick Actions */}
        <div className="mobile-node-sheet__quick-bar">
          {onToggleMastery ? (
            <Button
              disabled={focusBusy}
              onClick={onToggleMastery}
              size="sm"
              type="button"
              variant={node.attention_state === "mastered" ? "secondary" : "outline"}
            >
              <BadgeCheck className="size-3.5" />
              {node.attention_state === "mastered"
                ? translateUi("取消已掌握", "Unmark mastered")
                : translateUi("标记已掌握", "Mark mastered")}
            </Button>
          ) : null}
          {onToggleFocus ? (
            <Button
              disabled={focusBusy}
              onClick={onToggleFocus}
              size="sm"
              type="button"
              variant={node.attention_state === "focused" ? "secondary" : "outline"}
            >
              <Focus className="size-3.5" />
              {node.attention_state === "focused"
                ? translateUi("取消重点", "Unfocus")
                : translateUi("设为重点", "Focus")}
            </Button>
          ) : null}
          {onLocateOnCanvas ? (
            <Button
              onClick={() => {
                onOpenChange(false);
                onLocateOnCanvas(node.id);
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <Crosshair className="size-3.5" />
              {translateUi("在画布中定位", "Locate on canvas")}
            </Button>
          ) : null}
        </div>
      </div>
    </MobileBottomSheet>
  );
}
