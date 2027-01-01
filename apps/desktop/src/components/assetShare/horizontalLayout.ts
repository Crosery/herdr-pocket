/**
 * Deterministic Left-to-Right horizontal tree layout engine for the Asset Share canvas.
 *
 * Places each depth level into a clean horizontal column connected by smooth cubic
 * Bézier SVG curves — keeping the canvas airy, legible, and free of overlap.
 */
import type { AssetTreeNodeData } from "./caslAbility";

export interface PositionedTreeNode {
  readonly node: AssetTreeNodeData;
  readonly depth: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly parentUri: string | null;
}

export interface PositionedTreeEdge {
  readonly fromUri: string;
  readonly toUri: string;
  readonly pathD: string;
}

export interface HorizontalTreeLayout {
  readonly nodes: readonly PositionedTreeNode[];
  readonly edges: readonly PositionedTreeEdge[];
  readonly width: number;
  readonly height: number;
}

export const H_TREE_NODE_WIDTH = 148;
export const H_TREE_NODE_HEIGHT = 42;
export const H_TREE_COL_GAP = 36;
export const H_TREE_ROW_GAP = 14;
export const H_TREE_PAD_X = 12;
export const H_TREE_PAD_Y = 16;

/**
 * Computes non-overlapping horizontal coordinates for visible tree nodes.
 * Uses leaf-slot vertical centering so every parent sits cleanly midway between its children.
 */
export function computeHorizontalTreeLayout(
  roots: readonly AssetTreeNodeData[],
  collapsedUris: ReadonlySet<string>,
): HorizontalTreeLayout {
  const nodes: PositionedTreeNode[] = [];
  const edges: PositionedTreeEdge[] = [];
  const posByUri = new Map<string, PositionedTreeNode>();

  let nextLeafRow = 0;
  let maxDepth = 0;

  const place = (node: AssetTreeNodeData, depth: number, parentUri: string | null): number => {
    maxDepth = Math.max(maxDepth, depth);
    const visibleChildren = collapsedUris.has(node.uri) ? [] : node.children;
    let centerY: number;

    if (visibleChildren.length === 0) {
      centerY = H_TREE_PAD_Y + nextLeafRow * (H_TREE_NODE_HEIGHT + H_TREE_ROW_GAP) + H_TREE_NODE_HEIGHT / 2;
      nextLeafRow += 1;
    } else {
      const childCenters = visibleChildren.map((child) => place(child, depth + 1, node.uri));
      centerY = (childCenters[0]! + childCenters[childCenters.length - 1]!) / 2;
    }

    const x = H_TREE_PAD_X + depth * (H_TREE_NODE_WIDTH + H_TREE_COL_GAP);
    const y = centerY - H_TREE_NODE_HEIGHT / 2;
    const item: PositionedTreeNode = {
      node,
      depth,
      x,
      y,
      width: H_TREE_NODE_WIDTH,
      height: H_TREE_NODE_HEIGHT,
      parentUri,
    };
    nodes.push(item);
    posByUri.set(node.uri, item);
    return centerY;
  };

  for (const root of roots) {
    place(root, 0, null);
  }

  for (const item of nodes) {
    if (!item.parentUri) continue;
    const parent = posByUri.get(item.parentUri);
    if (!parent) continue;
    const x1 = parent.x + parent.width;
    const y1 = parent.y + parent.height / 2;
    const x2 = item.x;
    const y2 = item.y + item.height / 2;
    const cx = (x1 + x2) / 2;
    edges.push({
      fromUri: parent.node.uri,
      toUri: item.node.uri,
      pathD: `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`,
    });
  }

  const width = H_TREE_PAD_X * 2 + (maxDepth + 1) * H_TREE_NODE_WIDTH + maxDepth * H_TREE_COL_GAP;
  const rows = Math.max(1, nextLeafRow);
  const height = H_TREE_PAD_Y * 2 + rows * H_TREE_NODE_HEIGHT + (rows - 1) * H_TREE_ROW_GAP;

  return { nodes, edges, width, height };
}
