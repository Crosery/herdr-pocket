import {
  computeTurnDiffSummaryFromTools,
  type TurnDiffSummary,
  type TurnDiffToolInput,
  type TurnFileChangeKind,
} from "@herdr-pocket/protocol";
import type { Row } from "./chatFold.ts";

function collectMobileRowTools(row: Row, out: TurnDiffToolInput[]): void {
  if (row.type === "tool") {
    out.push({
      id: row.id,
      name: row.call.name,
      input: row.call.input,
      isError: Boolean(row.result?.is_error),
      resultOutput: row.result?.output,
    });
  } else if (row.type === "tools") {
    for (const item of row.items) {
      out.push({
        id: item.call.id,
        name: item.call.name,
        input: item.call.input,
        isError: Boolean(item.result?.is_error),
        resultOutput: item.result?.output,
      });
    }
  }
}

/**
 * Computes zero-RPC per-turn diff summaries directly from folded mobile `Row[]`,
 * keyed by the final visible reply row id (`assistant`, `tools`, or `tool`) in
 * each turn so the capsule badge sits neatly next to the reply metadata.
 */
export function computeMobileTurnDiffByAnchorRow(rows: readonly Row[]): Map<string, TurnDiffSummary> {
  const out = new Map<string, TurnDiffSummary>();
  let activeTurnId = "__preamble__";
  let anchorRowId: string | null = null;
  let tools: TurnDiffToolInput[] = [];

  const flush = () => {
    if (tools.length === 0 || !anchorRowId) {
      tools = [];
      anchorRowId = null;
      return;
    }
    const summary = computeTurnDiffSummaryFromTools(activeTurnId, tools);
    if (summary.hasChanges) {
      out.set(anchorRowId, summary);
    }
    tools = [];
    anchorRowId = null;
  };

  for (const row of rows) {
    if (row.type === "user" || row.type === "peer") {
      flush();
      activeTurnId = row.id;
      continue;
    }
    collectMobileRowTools(row, tools);
    if (row.type === "assistant" || row.type === "tools" || row.type === "tool") {
      anchorRowId = row.id;
    }
  }
  flush();
  return out;
}

export function mobileChangeKindLabel(kind: TurnFileChangeKind): string {
  if (kind === "added") return "新增";
  if (kind === "deleted") return "删除";
  return "修改";
}
