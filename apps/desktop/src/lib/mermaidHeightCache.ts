/**
 * Bounded LRU cache for rendered Mermaid stage heights + diagram type labels.
 * Decoupled from the heavy SVG string cache so remounting or theme-switching
 * diagrams reserve their exact rendered height on Frame 0 without jumping.
 */

export const MERMAID_HEIGHT_CACHE_MAX = 256;

const DIAGRAM_TYPE_LABELS: Readonly<Record<string, string>> = {
  flowchart: "流程图",
  "flowchart-v2": "流程图",
  "flowchart-elk": "流程图",
  graph: "流程图",
  sequence: "时序图",
  sequencediagram: "时序图",
  class: "类图",
  classdiagram: "类图",
  state: "状态图",
  statediagram: "状态图",
  "statediagram-v2": "状态图",
  er: "实体关系图",
  erdiagram: "实体关系图",
  gantt: "甘特图",
  pie: "饼图",
  mindmap: "思维导图",
  timeline: "时间线",
  gitgraph: "Git 分支图",
  journey: "用户旅程图",
  quadrantchart: "四象限图",
  requirement: "需求图",
  c4: "架构图",
  sankey: "桑基图",
  xychart: "坐标图",
  block: "块图",
  packet: "数据包图",
  kanban: "看板图",
  architecture: "架构图",
  radar: "雷达图",
  treemap: "树图",
};

/** Returns a concise Chinese label for a Mermaid diagram type identifier. */
export function formatMermaidDiagramLabel(diagramType: string | undefined | null): string {
  if (!diagramType) return "图表";
  const key = diagramType.trim().toLowerCase();
  return DIAGRAM_TYPE_LABELS[key] ?? DIAGRAM_TYPE_LABELS[key.replace(/[-_](?:v\d+|beta|elk)$/, "")] ?? "图表";
}

const renderedHeightCache = new Map<string, number>();

export function getCachedMermaidRenderedHeight(normalizedSource: string): number {
  if (!normalizedSource) return 0;
  const hit = renderedHeightCache.get(normalizedSource);
  if (hit === undefined) return 0;
  renderedHeightCache.delete(normalizedSource);
  renderedHeightCache.set(normalizedSource, hit);
  return hit;
}

export function setCachedMermaidRenderedHeight(normalizedSource: string, heightPx: number): number {
  if (!normalizedSource || !Number.isFinite(heightPx) || heightPx <= 0) return 0;
  const rounded = Math.ceil(heightPx);
  renderedHeightCache.delete(normalizedSource);
  renderedHeightCache.set(normalizedSource, rounded);
  while (renderedHeightCache.size > MERMAID_HEIGHT_CACHE_MAX) {
    const oldest = renderedHeightCache.keys().next().value;
    if (oldest === undefined) break;
    renderedHeightCache.delete(oldest);
  }
  return rounded;
}

export function clearMermaidRenderedHeightCache(): void {
  renderedHeightCache.clear();
}
