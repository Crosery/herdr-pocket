/**
 * Pure-TypeScript offline Mermaid parser & vector SVG renderer for Herdr Pocket Mobile.
 *
 * Zero React Native or WebView runtime dependencies:
 * - Renders `flowchart`/`graph`, `sequenceDiagram`, and `stateDiagram`/`stateDiagram-v2`
 *   to self-contained, theme-synced vector SVG strings for `react-native-svg` (`SvgXml`).
 * - Renders other recognized Mermaid diagram families (`classDiagram`, `erDiagram`, `gantt`,
 *   `pie`, `mindmap`, `timeline`, `gitGraph`, etc.) as clean structured summary cards with
 *   instant source toggle.
 * - Strictly escapes all text & rejects unsafe/malformed partial streaming lines so callers
 *   can hold the previous valid diagram without flicker or XSS risk.
 * - Bounded LRU cache (`MOBILE_MERMAID_CACHE_MAX`) keyed by `(dark, normalizedSource)`.
 */

export const MOBILE_MERMAID_CACHE_MAX = 64;
export const MOBILE_MERMAID_MAX_SOURCE_CHARS = 32_000;

export interface MobileMermaidPalette {
  dark: boolean;
  surface: string;
  surface2: string;
  border: string;
  ink: string;
  muted: string;
  accent: string;
  accentSoft: string;
  edgeLabelBg: string;
}

export type MobileMermaidRenderResult =
  | {
      kind: "svg";
      svg: string;
      width: number;
      height: number;
      diagramLabel: string;
      nodeCount: number;
      edgeCount: number;
    }
  | {
      kind: "structured";
      diagramLabel: string;
      lines: string[];
    }
  | {
      kind: "invalid";
      reason: string;
    };

export function isMermaidFenceInfo(info?: string | null): boolean {
  if (!info) return false;
  return info.trim().split(/\s+/)[0]?.toLowerCase() === "mermaid";
}

export function normalizeMobileMermaidSource(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

export function escapeSvgXml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function estimateTextPx(text: string, fontSize = 12): number {
  let width = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    // CJK / full-width glyphs take ~1em; Latin/digits take ~0.58em.
    width += code > 0x2e7f ? fontSize * 1.02 : fontSize * 0.6;
  }
  return Math.ceil(width);
}

function truncateLabel(text: string, maxChars = 34): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

/** Rejects clearly unclosed quotes / brackets / dangling pipes on a streaming Mermaid line. */
function hasUnclosedStreamingToken(line: string): boolean {
  let inDouble = false;
  let sqDepth = 0;
  let parenDepth = 0;
  let curlyDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"' && line[i - 1] !== "\\") {
      inDouble = !inDouble;
      continue;
    }
    if (inDouble) continue;
    if (ch === "[") sqDepth += 1;
    else if (ch === "]") sqDepth -= 1;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "{") curlyDepth += 1;
    else if (ch === "}") curlyDepth -= 1;
  }
  if (inDouble || sqDepth !== 0 || parenDepth !== 0 || curlyDepth !== 0) return true;
  // Unclosed edge label pipe like `A -->|label` or dangling edge operator `A -->` / `A <-->`
  if (/(?:<-->|<==>|-->|---|-\.->|==>|->>|-->>)\s*(?:\|[^|]*)?$/.test(line.trim())) {
    return true;
  }
  return false;
}

/** Strips Mermaid ER crow's-foot relationship arrows (`||--o{`, `}o--||`) before brace balance checks. */
const ER_RELATION_CONNECTOR_RE = /(?:\|\||\|o|o\||\}\||\}o|\|\{|o\{)(?:--|\.\.)(?:\|\||\|o|o\||\}\||\}o|\|\{|o\{)/g;

/** Rejects unbalanced quotes/brackets across a whole multi-line diagram or dangling tail operators. */
function hasUnclosedWholeDiagramTokens(bodyLines: string[]): boolean {
  let sqDepth = 0;
  let parenDepth = 0;
  let curlyDepth = 0;
  let lastNonEmpty = "";

  for (const raw of bodyLines) {
    const line = raw.replace(/%%.*$/, "").replace(ER_RELATION_CONNECTOR_RE, " ");
    const trimmed = line.trim();
    if (!trimmed) continue;
    lastNonEmpty = trimmed;

    let inDouble = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"' && line[i - 1] !== "\\") {
        inDouble = !inDouble;
        continue;
      }
      if (inDouble) continue;
      if (ch === "[") sqDepth += 1;
      else if (ch === "]") sqDepth -= 1;
      else if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
      else if (ch === "{") curlyDepth += 1;
      else if (ch === "}") curlyDepth -= 1;
      if (sqDepth < 0 || parenDepth < 0 || curlyDepth < 0) return true;
    }
    if (inDouble) return true;
  }

  if (sqDepth !== 0 || parenDepth !== 0 || curlyDepth !== 0) return true;
  if (/(?:<-->|<==>|-->|---|-\.->|==>|->>|-->>)\s*(?:\|[^|]*)?$/.test(lastNonEmpty)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 1. Flowchart / Graph offline parser & SVG builder
// ---------------------------------------------------------------------------

interface FlowNode {
  id: string;
  label: string;
  shape: "rect" | "round" | "diamond" | "cylinder";
  subgraphId?: string;
}

interface FlowEdge {
  from: string;
  to: string;
  label: string;
  dashed: boolean;
  bidirectional: boolean;
}

interface FlowSubgraph {
  id: string;
  label: string;
}

function parseNodeToken(rawToken: string): { id: string; label?: string; shape: FlowNode["shape"] } | null {
  const tok = rawToken.trim();
  if (!tok) return null;

  // Cylinder: ID[("Label")] or ID[(Label)]
  const cyl = /^([A-Za-z0-9_.-]+)\s*\[\(\s*"?([^"]*?)"?\s*\)\]$/.exec(tok);
  if (cyl) return { id: cyl[1]!, label: cyl[2]!, shape: "cylinder" };

  // Stadium / Round: ID(("Label")) or ID(["Label"]) or ID("Label") or ID(Label)
  const round = /^([A-Za-z0-9_.-]+)\s*\(\[?\(?\s*"?([^"]*?)"?\s*\)?\]?\)$/.exec(tok);
  if (round) return { id: round[1]!, label: round[2]!, shape: "round" };

  // Diamond: ID{"Label"} or ID{Label}
  const dia = /^([A-Za-z0-9_.-]+)\s*\{\s*"?([^"]*?)"?\s*\}$/.exec(tok);
  if (dia) return { id: dia[1]!, label: dia[2]!, shape: "diamond" };

  // Rectangle: ID["Label"] or ID[Label]
  const rect = /^([A-Za-z0-9_.-]+)\s*\[\s*"?([^"]*?)"?\s*\]$/.exec(tok);
  if (rect) return { id: rect[1]!, label: rect[2]!, shape: "rect" };

  // Bare identifier
  const bare = /^([A-Za-z0-9_.-]+)$/.exec(tok);
  if (bare) return { id: bare[1]!, shape: "rect" };

  return null;
}

interface ParsedFlowChainEdge {
  lhs: string;
  rhs: string;
  label: string;
  dashed: boolean;
  bidirectional: boolean;
}

const EDGE_OP_PREFIXES = ["<-->", "<==>", "-.->", "-->", "==>", "---", "-.-"] as const;

/**
 * Splits single or chained flowchart edge statements such as:
 * - `A[Start] --> B[Mid] --> C[End]`
 * - `A -->|x| B -->|y| C`
 * - `A -- "label" --> B --> C`
 * strictly outside quotes, brackets, parentheses, and braces.
 */
function parseChainedFlowEdges(line: string): ParsedFlowChainEdge[] | null {
  const segments: string[] = [];
  const ops: Array<{ label: string; dashed: boolean; bidirectional: boolean }> = [];

  let segStart = 0;
  let inDouble = false;
  let sq = 0;
  let paren = 0;
  let curly = 0;
  let i = 0;
  const n = line.length;

  while (i < n) {
    const ch = line[i]!;
    if (inDouble) {
      if (ch === '"' && line[i - 1] !== "\\") inDouble = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "[") {
      sq += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      sq = Math.max(0, sq - 1);
      i += 1;
      continue;
    }
    if (ch === "(") {
      paren += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      i += 1;
      continue;
    }
    if (ch === "{") {
      curly += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      curly = Math.max(0, curly - 1);
      i += 1;
      continue;
    }

    if (sq === 0 && paren === 0 && curly === 0) {
      // Match inline text edge: `-- "text" -->` or `-- text -->`
      if (line.startsWith("-- ", i)) {
        const arrowIdx = line.indexOf(" -->", i + 3);
        if (arrowIdx > i + 3) {
          const lhsPart = line.slice(segStart, i).trim();
          const labelRaw = line.slice(i + 3, arrowIdx).trim().replace(/^"(.*)"$/, "$1");
          if (lhsPart) {
            segments.push(lhsPart);
            ops.push({ label: labelRaw, dashed: false, bidirectional: false });
            i = arrowIdx + 4;
            while (i < n && /\s/.test(line[i]!)) i += 1;
            segStart = i;
            continue;
          }
        }
      }

      // Match standard edge operators (`<-->`, `-.->`, `-->`, `==>`, `---`, `-.-`)
      let matchedOp: string | null = null;
      for (const op of EDGE_OP_PREFIXES) {
        if (line.startsWith(op, i)) {
          matchedOp = op;
          break;
        }
      }
      if (matchedOp) {
        const lhsPart = line.slice(segStart, i).trim();
        if (!lhsPart) return null;
        let cursor = i + matchedOp.length;
        while (cursor < n && /\s/.test(line[cursor]!)) cursor += 1;
        let label = "";
        if (cursor < n && line[cursor] === "|") {
          const closePipe = line.indexOf("|", cursor + 1);
          if (closePipe < 0) return null;
          label = line.slice(cursor + 1, closePipe).trim().replace(/^"(.*)"$/, "$1");
          cursor = closePipe + 1;
          while (cursor < n && /\s/.test(line[cursor]!)) cursor += 1;
        }
        segments.push(lhsPart);
        ops.push({
          label,
          dashed: matchedOp.includes("."),
          bidirectional: matchedOp.startsWith("<"),
        });
        i = cursor;
        segStart = i;
        continue;
      }
    }
    i += 1;
  }

  if (ops.length === 0) return null;
  const tail = line.slice(segStart).trim();
  if (!tail) return null;
  segments.push(tail);

  const edges: ParsedFlowChainEdge[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    edges.push({
      lhs: segments[idx]!,
      rhs: segments[idx + 1]!,
      label: ops[idx]!.label,
      dashed: ops[idx]!.dashed,
      bidirectional: ops[idx]!.bidirectional,
    });
  }
  return edges;
}

function renderFlowchartOffline(
  lines: string[],
  headerLine: string,
  palette: MobileMermaidPalette,
): MobileMermaidRenderResult {
  const dirMatch = /^(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)\b/i.exec(headerLine);
  const direction = (dirMatch?.[1] ?? "TD").toUpperCase();
  const horizontal = direction === "LR" || direction === "RL";

  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const subgraphs = new Map<string, FlowSubgraph>();
  const subgraphStack: string[] = [];

  const upsertNode = (parsed: { id: string; label?: string; shape: FlowNode["shape"] }) => {
    const existing = nodes.get(parsed.id);
    const activeSub = subgraphStack[subgraphStack.length - 1];
    if (existing) {
      if (parsed.label && existing.label === existing.id) {
        existing.label = parsed.label;
      }
      if (parsed.shape !== "rect" && existing.shape === "rect") {
        existing.shape = parsed.shape;
      }
      if (!existing.subgraphId && activeSub) {
        existing.subgraphId = activeSub;
      }
      return;
    }
    nodes.set(parsed.id, {
      id: parsed.id,
      label: parsed.label ?? parsed.id,
      shape: parsed.shape,
      subgraphId: activeSub,
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, "").trim().replace(/;+$/, "").trim();
    if (!line) continue;
    if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;
    if (hasUnclosedStreamingToken(line)) {
      return { kind: "invalid", reason: "unclosed_flow_line" };
    }

    const subMatch = /^subgraph\s+([A-Za-z0-9_.-]+)(?:\s*\[\s*"?([^"\]]*?)"?\s*\])?(?:\s+"([^"]*)")?$/i.exec(line);
    if (subMatch) {
      const subId = subMatch[1]!;
      const subLabel = subMatch[2] || subMatch[3] || subId;
      subgraphs.set(subId, { id: subId, label: subLabel });
      subgraphStack.push(subId);
      continue;
    }
    if (/^subgraph\s+"([^"]+)"$/i.test(line)) {
      const m = /^subgraph\s+"([^"]+)"$/i.exec(line)!;
      const subId = `sg_${subgraphs.size + 1}`;
      subgraphs.set(subId, { id: subId, label: m[1]! });
      subgraphStack.push(subId);
      continue;
    }
    if (/^end$/i.test(line)) {
      if (subgraphStack.length === 0) {
        return { kind: "invalid", reason: "unmatched_end" };
      }
      subgraphStack.pop();
      continue;
    }

    // Parse single or chained edges (`A --> B`, `A[Start] --> B[Mid] --> C[End]`, `A -->|x| B -->|y| C`)
    const chained = parseChainedFlowEdges(line);
    if (chained) {
      for (const step of chained) {
        const lhs = parseNodeToken(step.lhs);
        const rhs = parseNodeToken(step.rhs);
        if (!lhs || !rhs) return { kind: "invalid", reason: "invalid_edge_endpoint" };
        upsertNode(lhs);
        upsertNode(rhs);
        edges.push({
          from: lhs.id,
          to: rhs.id,
          label: step.label,
          dashed: step.dashed,
          bidirectional: step.bidirectional,
        });
      }
      continue;
    }

    const solo = parseNodeToken(line);
    if (solo) {
      upsertNode(solo);
      continue;
    }

    return { kind: "invalid", reason: "unrecognized_flow_statement" };
  }

  if (subgraphStack.length > 0) {
    return { kind: "invalid", reason: "unclosed_subgraph" };
  }
  if (nodes.size === 0) {
    return { kind: "invalid", reason: "empty_flowchart" };
  }

  // Topological layer assignment (cycle-safe)
  const nodeIds = Array.from(nodes.keys());
  const layer = new Map<string, number>();
  for (const id of nodeIds) layer.set(id, 0);
  for (let pass = 0; pass < nodeIds.length; pass += 1) {
    let changed = false;
    for (const edge of edges) {
      if (edge.from === edge.to) continue;
      const fromL = layer.get(edge.from) ?? 0;
      const toL = layer.get(edge.to) ?? 0;
      if (toL <= fromL && fromL + 1 < nodeIds.length) {
        layer.set(edge.to, fromL + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const buckets = new Map<number, FlowNode[]>();
  let maxLayer = 0;
  for (const id of nodeIds) {
    const l = layer.get(id) ?? 0;
    if (l > maxLayer) maxLayer = l;
    const list = buckets.get(l) ?? [];
    list.push(nodes.get(id)!);
    buckets.set(l, list);
  }

  const nodeW = new Map<string, number>();
  const nodeH = 42;
  for (const node of nodes.values()) {
    const textW = estimateTextPx(truncateLabel(node.label, 26), 12);
    nodeW.set(node.id, Math.max(96, Math.min(220, textW + 28)));
  }

  const padX = 24;
  const padY = 26;
  const gapMain = 64;
  const gapCross = 24;
  const coords = new Map<string, { x: number; y: number; w: number; h: number }>();

  let totalW = padX * 2;
  let totalH = padY * 2;

  if (horizontal) {
    let cursorX = padX;
    for (let l = 0; l <= maxLayer; l += 1) {
      const col = buckets.get(l) ?? [];
      if (col.length === 0) continue;
      const colW = col.reduce((m, n) => Math.max(m, nodeW.get(n.id)!), 96);
      let cursorY = padY;
      for (const n of col) {
        const w = nodeW.get(n.id)!;
        coords.set(n.id, { x: cursorX + (colW - w) / 2, y: cursorY, w, h: nodeH });
        cursorY += nodeH + gapCross;
      }
      totalH = Math.max(totalH, cursorY - gapCross + padY);
      cursorX += colW + gapMain;
    }
    totalW = Math.max(260, cursorX - gapMain + padX);
  } else {
    let cursorY = padY;
    for (let l = 0; l <= maxLayer; l += 1) {
      const row = buckets.get(l) ?? [];
      if (row.length === 0) continue;
      const rowW = row.reduce((sum, n) => sum + nodeW.get(n.id)!, 0) + (row.length - 1) * gapCross;
      totalW = Math.max(totalW, rowW + padX * 2);
      cursorY += nodeH + gapMain;
    }
    totalW = Math.max(260, totalW);
    cursorY = padY;
    for (let l = 0; l <= maxLayer; l += 1) {
      const row = buckets.get(l) ?? [];
      if (row.length === 0) continue;
      const rowW = row.reduce((sum, n) => sum + nodeW.get(n.id)!, 0) + (row.length - 1) * gapCross;
      let cursorX = (totalW - rowW) / 2;
      for (const n of row) {
        const w = nodeW.get(n.id)!;
        coords.set(n.id, { x: cursorX, y: cursorY, w, h: nodeH });
        cursorX += w + gapCross;
      }
      cursorY += nodeH + gapMain;
    }
    totalH = Math.max(120, cursorY - gapMain + padY);
  }

  const parts: string[] = [];

  // Subgraph boxes behind nodes
  for (const sg of subgraphs.values()) {
    const members = Array.from(nodes.values())
      .filter((n) => n.subgraphId === sg.id)
      .map((n) => coords.get(n.id))
      .filter((c): c is { x: number; y: number; w: number; h: number } => Boolean(c));
    if (members.length === 0) continue;
    const minX = Math.min(...members.map((m) => m.x)) - 12;
    const minY = Math.min(...members.map((m) => m.y)) - 22;
    const maxX = Math.max(...members.map((m) => m.x + m.w)) + 12;
    const maxY = Math.max(...members.map((m) => m.y + m.h)) + 10;
    parts.push(
      `<rect x="${Math.max(4, minX)}" y="${Math.max(4, minY)}" width="${maxX - Math.max(4, minX)}" height="${maxY - Math.max(4, minY)}" rx="10" fill="${palette.surface}" stroke="${palette.border}" stroke-dasharray="4 3"/>`,
      `<text x="${Math.max(12, minX + 8)}" y="${Math.max(16, minY + 14)}" font-size="10.5" font-weight="700" fill="${palette.muted}">${escapeSvgXml(truncateLabel(sg.label, 24))}</text>`,
    );
  }

  // Edges
  for (const edge of edges) {
    const a = coords.get(edge.from);
    const b = coords.get(edge.to);
    if (!a || !b) continue;
    const x1 = horizontal ? a.x + a.w : a.x + a.w / 2;
    const y1 = horizontal ? a.y + a.h / 2 : a.y + a.h;
    const x2 = horizontal ? b.x : b.x + b.w / 2;
    const y2 = horizontal ? b.y + b.h / 2 : b.y;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    const pathD = horizontal
      ? `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`
      : `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
    const dash = edge.dashed ? ' stroke-dasharray="5 4"' : "";
    const startMarker = edge.bidirectional ? ' marker-start="url(#hpArrStart)"' : "";
    parts.push(
      `<path d="${pathD}" fill="none" stroke="${palette.accent}" stroke-width="1.6"${dash}${startMarker} marker-end="url(#hpArrEnd)"/>`,
    );
    if (edge.label) {
      const short = truncateLabel(edge.label, 18);
      const lw = Math.max(36, estimateTextPx(short, 10) + 12);
      parts.push(
        `<rect x="${midX - lw / 2}" y="${midY - 9}" width="${lw}" height="18" rx="5" fill="${palette.edgeLabelBg}" stroke="${palette.border}"/>`,
        `<text x="${midX}" y="${midY + 3.5}" text-anchor="middle" font-size="10" fill="${palette.muted}">${escapeSvgXml(short)}</text>`,
      );
    }
  }

  // Nodes
  for (const node of nodes.values()) {
    const box = coords.get(node.id)!;
    const rx = node.shape === "round" || node.shape === "cylinder" ? 18 : node.shape === "diamond" ? 4 : 9;
    const fill = node.shape === "diamond" ? palette.accentSoft : palette.surface2;
    const stroke = node.shape === "diamond" ? palette.accent : palette.border;
    parts.push(
      `<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="1.2"/>`,
      `<text x="${box.x + box.w / 2}" y="${box.y + box.h / 2 + 4}" text-anchor="middle" font-size="12" font-weight="600" fill="${palette.ink}">${escapeSvgXml(truncateLabel(node.label, 24))}</text>`,
    );
  }

  const width = Math.ceil(totalW);
  const height = Math.ceil(totalH);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `<defs>`,
    `<marker id="hpArrEnd" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${palette.accent}"/></marker>`,
    `<marker id="hpArrStart" viewBox="0 0 10 10" refX="1.5" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 9 1.5 L 1.5 5 L 9 8.5 z" fill="${palette.accent}"/></marker>`,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.surface}"/>`,
    ...parts,
    `</svg>`,
  ].join("");

  return {
    kind: "svg",
    svg,
    width,
    height,
    diagramLabel: "流程图",
    nodeCount: nodes.size,
    edgeCount: edges.length,
  };
}

// ---------------------------------------------------------------------------
// 2. Sequence Diagram offline parser & SVG builder
// ---------------------------------------------------------------------------

interface SeqMessage {
  from: string;
  to: string;
  text: string;
  dashed: boolean;
}

function renderSequenceOffline(lines: string[], palette: MobileMermaidPalette): MobileMermaidRenderResult {
  const actors = new Map<string, string>();
  const messages: SeqMessage[] = [];

  const ensureActor = (id: string, label?: string) => {
    const cleanId = id.trim();
    if (!cleanId) return;
    if (!actors.has(cleanId)) {
      actors.set(cleanId, (label ?? cleanId).trim());
    } else if (label && actors.get(cleanId) === cleanId) {
      actors.set(cleanId, label.trim());
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, "").trim();
    if (!line) continue;
    if (/^(?:autonumber|activate|deactivate|loop|alt|else|opt|par|and|critical|break|rect|end)\b/i.test(line)) {
      continue;
    }
    if (hasUnclosedStreamingToken(line)) {
      return { kind: "invalid", reason: "unclosed_seq_line" };
    }

    const part = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (part) {
      ensureActor(part[1]!, part[2]);
      continue;
    }
    const note = /^Note\s+(?:over|left of|right of)\s+([^:]+):\s*(.*)$/i.exec(line);
    if (note) {
      const target = note[1]!.split(",")[0]!.trim();
      ensureActor(target);
      messages.push({ from: target, to: target, text: note[2]!.trim(), dashed: true });
      continue;
    }
    const msg = /^([A-Za-z0-9_.-]+?)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (msg) {
      ensureActor(msg[1]!);
      ensureActor(msg[3]!);
      messages.push({
        from: msg[1]!,
        to: msg[3]!,
        text: msg[4]!.trim(),
        dashed: msg[2]!.startsWith("--"),
      });
      continue;
    }
    return { kind: "invalid", reason: "unrecognized_seq_statement" };
  }

  const actorIds = Array.from(actors.keys());
  if (actorIds.length === 0) {
    return { kind: "invalid", reason: "empty_sequence" };
  }

  const colGap = 154;
  const padX = 28;
  const headerY = 18;
  const headerH = 34;
  const rowStep = 44;
  const width = Math.max(280, padX * 2 + Math.max(1, actorIds.length - 1) * colGap + 120);
  const lifelineTop = headerY + headerH;
  const lifelineBottom = lifelineTop + Math.max(1, messages.length) * rowStep + 26;
  const height = lifelineBottom + 18;

  const xByActor = new Map<string, number>();
  actorIds.forEach((id, idx) => {
    xByActor.set(id, padX + 60 + idx * colGap);
  });

  const parts: string[] = [];
  // Lifelines + headers
  for (const id of actorIds) {
    const cx = xByActor.get(id)!;
    const label = truncateLabel(actors.get(id) ?? id, 16);
    const boxW = Math.max(88, Math.min(136, estimateTextPx(label, 12) + 22));
    parts.push(
      `<line x1="${cx}" y1="${lifelineTop}" x2="${cx}" y2="${lifelineBottom}" stroke="${palette.border}" stroke-dasharray="4 4"/>`,
      `<rect x="${cx - boxW / 2}" y="${headerY}" width="${boxW}" height="${headerH}" rx="8" fill="${palette.surface2}" stroke="${palette.border}"/>`,
      `<text x="${cx}" y="${headerY + 21}" text-anchor="middle" font-size="12" font-weight="600" fill="${palette.ink}">${escapeSvgXml(label)}</text>`,
    );
  }

  // Messages
  messages.forEach((m, idx) => {
    const y = lifelineTop + 28 + idx * rowStep;
    const x1 = xByActor.get(m.from)!;
    const x2 = xByActor.get(m.to)!;
    const short = truncateLabel(m.text, 28);
    if (m.from === m.to) {
      const lw = Math.max(76, estimateTextPx(short, 10.5) + 16);
      parts.push(
        `<rect x="${x1 - lw / 2}" y="${y - 12}" width="${lw}" height="22" rx="6" fill="${palette.accentSoft}" stroke="${palette.accent}"/>`,
        `<text x="${x1}" y="${y + 3}" text-anchor="middle" font-size="10.5" fill="${palette.ink}">${escapeSvgXml(short)}</text>`,
      );
      return;
    }
    const dash = m.dashed ? ' stroke-dasharray="5 4"' : "";
    parts.push(
      `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${palette.accent}" stroke-width="1.6"${dash} marker-end="url(#hpSeqArr)"/>`,
      `<text x="${(x1 + x2) / 2}" y="${y - 7}" text-anchor="middle" font-size="11" fill="${palette.muted}">${escapeSvgXml(short)}</text>`,
    );
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `<defs><marker id="hpSeqArr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${palette.accent}"/></marker></defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.surface}"/>`,
    ...parts,
    `</svg>`,
  ].join("");

  return {
    kind: "svg",
    svg,
    width,
    height,
    diagramLabel: "时序图",
    nodeCount: actorIds.length,
    edgeCount: messages.length,
  };
}

// ---------------------------------------------------------------------------
// 3. State Diagram offline parser (reuses flowchart layout cleanly)
// ---------------------------------------------------------------------------

function renderStateDiagramOffline(lines: string[], palette: MobileMermaidPalette): MobileMermaidRenderResult {
  const flowLines: string[] = [];
  let startCount = 0;
  for (const rawLine of lines) {
    const line = rawLine.replace(/%%.*$/, "").trim();
    if (!line) continue;
    if (hasUnclosedStreamingToken(line)) {
      return { kind: "invalid", reason: "unclosed_state_line" };
    }
    const trans = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.*))?$/.exec(line);
    if (trans) {
      const from = trans[1] === "[*]" ? `Start_${++startCount}((开始))` : trans[1]!;
      const to = trans[2] === "[*]" ? `End_${++startCount}((结束))` : trans[2]!;
      const label = (trans[3] ?? "").trim();
      flowLines.push(label ? `${from} -->|"${label.replace(/"/g, "'")}"| ${to}` : `${from} --> ${to}`);
      continue;
    }
    const alias = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
    if (alias) {
      flowLines.push(`${alias[2]}("${alias[1]}")`);
      continue;
    }
  }
  const rendered = renderFlowchartOffline(flowLines, "flowchart TD", palette);
  if (rendered.kind === "svg") {
    return { ...rendered, diagramLabel: "状态图" };
  }
  return rendered;
}

// ---------------------------------------------------------------------------
// 4. Structured fallback for other valid Mermaid diagram families
// ---------------------------------------------------------------------------

const OTHER_MERMAID_HEADERS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /^classDiagram\b/i, label: "类图" },
  { re: /^erDiagram\b/i, label: "实体关系图" },
  { re: /^gantt\b/i, label: "甘特图" },
  { re: /^pie\b/i, label: "饼图" },
  { re: /^mindmap\b/i, label: "思维导图" },
  { re: /^timeline\b/i, label: "时间线" },
  { re: /^gitGraph\b/i, label: "Git 分支图" },
  { re: /^journey\b/i, label: "用户旅程图" },
  { re: /^quadrantChart\b/i, label: "四象限图" },
  { re: /^requirementDiagram\b/i, label: "需求图" },
  { re: /^C4(?:Context|Container|Component|Dynamic|Deployment)\b/i, label: "架构图" },
  { re: /^sankey-beta\b/i, label: "桑基图" },
  { re: /^xychart-beta\b/i, label: "坐标图" },
  { re: /^block-beta\b/i, label: "块图" },
  { re: /^kanban\b/i, label: "看板图" },
  { re: /^architecture-beta\b/i, label: "架构图" },
];

// ---------------------------------------------------------------------------
// Bounded LRU cache
// ---------------------------------------------------------------------------

const mobileMermaidCache = new Map<string, MobileMermaidRenderResult>();

function cacheGet(key: string): MobileMermaidRenderResult | undefined {
  const hit = mobileMermaidCache.get(key);
  if (!hit) return undefined;
  mobileMermaidCache.delete(key);
  mobileMermaidCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: MobileMermaidRenderResult): void {
  mobileMermaidCache.delete(key);
  mobileMermaidCache.set(key, value);
  if (mobileMermaidCache.size > MOBILE_MERMAID_CACHE_MAX) {
    const oldest = mobileMermaidCache.keys().next().value;
    if (oldest !== undefined) mobileMermaidCache.delete(oldest);
  }
}

export function clearMobileMermaidCacheForTest(): void {
  mobileMermaidCache.clear();
}

export function getMobileMermaidCacheStats(): { size: number; maxEntries: number } {
  return { size: mobileMermaidCache.size, maxEntries: MOBILE_MERMAID_CACHE_MAX };
}

/**
 * Offline, deterministic Mermaid renderer for Mobile.
 * Uses a bounded LRU cache keyed by `(dark, normalizedSource)`.
 */
export function renderMobileMermaidOffline(
  rawSource: string,
  palette: MobileMermaidPalette,
): MobileMermaidRenderResult {
  const normalized = normalizeMobileMermaidSource(rawSource);
  if (!normalized) return { kind: "invalid", reason: "empty" };
  if (normalized.length > MOBILE_MERMAID_MAX_SOURCE_CHARS) {
    return { kind: "invalid", reason: "too_large" };
  }

  const key = `${palette.dark ? "1" : "0"}\u0000${palette.accent}\u0000${normalized}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const rawLines = normalized
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("%%"));

  if (rawLines.length === 0) {
    return { kind: "invalid", reason: "empty" };
  }

  const header = rawLines[0]!;
  const body = rawLines.slice(1);
  let result: MobileMermaidRenderResult;

  if (/^(?:flowchart|graph)\b/i.test(header)) {
    result = renderFlowchartOffline(body, header, palette);
  } else if (/^sequenceDiagram\b/i.test(header)) {
    result = renderSequenceOffline(body, palette);
  } else if (/^stateDiagram(?:-v2)?\b/i.test(header)) {
    result = renderStateDiagramOffline(body, palette);
  } else {
    const known = OTHER_MERMAID_HEADERS.find((h) => h.re.test(header));
    if (known && body.length > 0 && !hasUnclosedWholeDiagramTokens(body)) {
      result = {
        kind: "structured",
        diagramLabel: known.label,
        lines: body.slice(0, 12),
      };
    } else {
      result = { kind: "invalid", reason: "unsupported_or_incomplete" };
    }
  }

  if (result.kind !== "invalid") {
    cacheSet(key, result);
  }
  return result;
}
