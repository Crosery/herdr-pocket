import type { SplitNode } from "../shell/splitTree.ts";

/** Only the first split separating the two unique leaves determines their relative side. */
export function peerPane(root: SplitNode | undefined, origin: string, sender: string) {
  if (!root || sender === origin) return;
  const hits: { key: string; id: string; path: Array<{ axis: string; index: number }> }[] = [];
  function visit(node: SplitNode, path: (typeof hits)[number]["path"]) {
    if (node.type === "split") node.children.forEach((c, index) => visit(c, [...path, { axis: node.axis, index }]));
    else if (node.content.kind === "agent" && [origin, sender].includes(node.content.agentKey))
      hits.push({ key: node.content.agentKey, id: node.id, path });
  }
  visit(root, []);
  if (hits.length !== 2) return;
  const from = hits.find((h) => h.key === origin),
    to = hits.find((h) => h.key === sender);
  if (!from || !to) return;
  const i = from.path.findIndex((part, i) => part.index !== to.path[i]?.index);
  if (i < 0) return;
  const before = to.path[i]!.index < from.path[i]!.index;
  return {
    id: to.id,
    origin: from.id,
    side: from.path[i]!.axis === "row" ? (before ? "左侧" : "右侧") : before ? "上方" : "下方",
  };
}
