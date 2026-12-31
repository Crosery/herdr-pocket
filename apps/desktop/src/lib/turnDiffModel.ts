import {
  computeTurnDiffSummaryFromTools,
  type TurnDiffSummary,
  type TurnDiffToolInput,
  type TurnFileChangeKind,
} from "@herdr-pocket/protocol";
import type { ChatRow } from "./chatFold";

function collectToolsFromRow(row: ChatRow, out: TurnDiffToolInput[]): void {
  if (row.kind === "tool") {
    out.push({
      id: row.step.id,
      name: row.step.name,
      input: row.step.input,
      isError: row.step.isError,
      resultOutput: row.step.result?.output,
    });
  } else if (row.kind === "activity_group") {
    for (const step of row.tools) {
      out.push({
        id: step.id,
        name: step.name,
        input: step.input,
        isError: step.isError,
        resultOutput: step.result?.output,
      });
    }
  }
}

/**
 * Computes per-turn diff summaries directly from folded desktop `ChatRow[]` with
 * zero additional RPCs. Keyed by each turn's `user` (or `peer`) row id.
 */
export function computeDesktopTurnDiffMap(rows: readonly ChatRow[]): Map<string, TurnDiffSummary> {
  const out = new Map<string, TurnDiffSummary>();
  let activeTurnId = "__preamble__";
  let tools: TurnDiffToolInput[] = [];

  const flush = () => {
    if (tools.length === 0) return;
    const summary = computeTurnDiffSummaryFromTools(activeTurnId, tools);
    if (summary.hasChanges) {
      out.set(activeTurnId, summary);
    }
    tools = [];
  };

  for (const row of rows) {
    if (row.kind === "user" || row.kind === "peer") {
      flush();
      activeTurnId = row.id;
      continue;
    }
    collectToolsFromRow(row, tools);
  }
  flush();
  return out;
}

/**
 * Maps each turn's diff summary onto the final visible reply row (`assistant`,
 * `activity_group`, or `tool`) of that turn so inline badges appear cleanly at
 * the end of each reply without extra layout shifts.
 */
export function computeDesktopTurnDiffByAnchorRow(rows: readonly ChatRow[]): Map<string, TurnDiffSummary> {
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
    if (row.kind === "user" || row.kind === "peer") {
      flush();
      activeTurnId = row.id;
      continue;
    }
    collectToolsFromRow(row, tools);
    if (row.kind === "assistant" || row.kind === "activity_group" || row.kind === "tool") {
      anchorRowId = row.id;
    }
  }
  flush();
  return out;
}

export function desktopChangeKindLabel(kind: TurnFileChangeKind): string {
  if (kind === "added") return "新增";
  if (kind === "deleted") return "删除";
  return "修改";
}
