import type { ConvEvent } from "./eventOrder.ts";

/** Maximum line count per side for exact LCS diff before falling back to linear multiset diff. */
export const TURN_DIFF_EXACT_LCS_LINE_LIMIT = 400;
/** Maximum preview snippet lines stored per file inside a turn diff summary. */
export const TURN_DIFF_MAX_SNIPPET_LINES_PER_FILE = 80;
/** Maximum preview character length per snippet line to avoid giant minified blobs stalling UI layout. */
export const TURN_DIFF_MAX_LINE_CHARS = 320;
/** Unicode minus sign used consistently across Desktop and Mobile `+N −M` badges. */
export const TURN_DIFF_MINUS_SIGN = "\u2212";

export type TurnFileChangeKind = "added" | "modified" | "deleted";

export interface TurnDiffSnippetLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
}

export interface TurnFileDiffStat {
  path: string;
  displayName: string;
  kind: TurnFileChangeKind;
  added: number;
  deleted: number;
  hunks: TurnDiffSnippetLine[];
  truncatedLines: number;
}

export interface TurnDiffSummary {
  turnId: string;
  fileCount: number;
  added: number;
  deleted: number;
  files: TurnFileDiffStat[];
  hasChanges: boolean;
}

export interface TurnDiffToolInput {
  id?: string;
  name: string;
  input: unknown;
  isError?: boolean;
  resultOutput?: string;
}

export interface TurnDiffComputeOptions {
  includeErrored?: boolean;
  maxSnippetLinesPerFile?: number;
}

const EDIT_TOOL_NAMES = new Set([
  "edit",
  "edit_file",
  "edit_files",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "str_replace",
  "str_replace_editor",
  "notebook_edit",
]);

const WRITE_TOOL_NAMES = new Set([
  "write",
  "write_file",
  "writefile",
  "write_to_file",
  "create_file",
  "save_file",
]);

const PATCH_TOOL_NAMES = new Set([
  "apply_patch",
  "apply_diff",
  "patch_file",
  "patch",
]);

const DELETE_TOOL_NAMES = new Set([
  "delete_file",
  "remove_file",
]);

function normalizeToolName(raw: string): string {
  const trimmed = (raw || "").trim().toLowerCase();
  if (!trimmed) return "";
  const colonIdx = trimmed.lastIndexOf(":");
  const slashIdx = trimmed.lastIndexOf("/");
  const dunderIdx = trimmed.lastIndexOf("__");
  const cut = Math.max(colonIdx, slashIdx, dunderIdx >= 0 ? dunderIdx + 1 : -1);
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

function unwrapJsonRecord(val: unknown): Record<string, unknown> | null {
  let cur: unknown = val;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "{" && t[0] !== '"')) return null;
    try {
      cur = JSON.parse(t) as unknown;
    } catch {
      return null;
    }
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : null;
}

function unwrapJsonArray(val: unknown): unknown[] | null {
  let cur: unknown = val;
  for (let depth = 0; depth < 3 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "[" && t[0] !== '"')) return null;
    try {
      cur = JSON.parse(t) as unknown;
    } catch {
      return null;
    }
  }
  return Array.isArray(cur) ? cur : null;
}

function normalizeFilePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let p = raw.trim().replace(/^["']|["']$/g, "");
  if (!p) return "";
  p = p.replace(/\\/g, "/");
  if (p.startsWith("a/") || p.startsWith("b/")) p = p.slice(2);
  while (p.startsWith("./")) p = p.slice(2);
  return p.trim();
}

function basenameOf(filePath: string): string {
  const parts = filePath.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1]! : filePath;
}

function extractToolFilePath(rec: Record<string, unknown>): string {
  const candidates = [
    rec.file_path,
    rec.filePath,
    rec.path,
    rec.TargetFile,
    rec.target_file,
    rec.targetFile,
    rec.filename,
    rec.file,
    rec.notebook_path,
  ];
  for (const c of candidates) {
    const norm = normalizeFilePath(c);
    if (norm) return norm;
  }
  return "";
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function clipLine(line: string): string {
  return line.length > TURN_DIFF_MAX_LINE_CHARS
    ? `${line.slice(0, TURN_DIFF_MAX_LINE_CHARS - 1)}\u2026`
    : line;
}

interface LineDiffResult {
  added: number;
  deleted: number;
  ops: TurnDiffSnippetLine[];
}

/**
 * Computes line-level additions and deletions between `oldText` and `newText`.
 * Uses exact LCS DP within `TURN_DIFF_EXACT_LCS_LINE_LIMIT` and falls back to
 * O(N + M) prefix/suffix-trimmed multiset counting for huge edits so UI renders
 * stay strictly non-blocking.
 */
export function computeLineDiffStats(oldText: string, newText: string): LineDiffResult {
  if (oldText === newText) return { added: 0, deleted: 0, ops: [] };
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);

  if (oldLines.length === 0) {
    return {
      added: newLines.length,
      deleted: 0,
      ops: newLines.map((line) => ({ kind: "add" as const, text: clipLine(line) })),
    };
  }
  if (newLines.length === 0) {
    return {
      added: 0,
      deleted: oldLines.length,
      ops: oldLines.map((line) => ({ kind: "del" as const, text: clipLine(line) })),
    };
  }

  // Trim matching prefix and suffix in O(min(N, M)) before diffing the inner slice.
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const a = oldLines.slice(prefix, oldEnd);
  const b = newLines.slice(prefix, newEnd);
  if (a.length === 0 && b.length === 0) {
    return { added: 0, deleted: 0, ops: [] };
  }

  if (a.length === 0) {
    return {
      added: b.length,
      deleted: 0,
      ops: b.map((line) => ({ kind: "add" as const, text: clipLine(line) })),
    };
  }
  if (b.length === 0) {
    return {
      added: 0,
      deleted: a.length,
      ops: a.map((line) => ({ kind: "del" as const, text: clipLine(line) })),
    };
  }

  if (a.length <= TURN_DIFF_EXACT_LCS_LINE_LIMIT && b.length <= TURN_DIFF_EXACT_LCS_LINE_LIMIT) {
    const m = a.length;
    const n = b.length;
    const stride = n + 1;
    const dp = new Uint16Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    const ops: TurnDiffSnippetLine[] = [];
    let added = 0;
    let deleted = 0;
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ kind: "ctx", text: clipLine(a[i]!) });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: "del", text: clipLine(a[i]!) });
        deleted += 1;
        i += 1;
      } else {
        ops.push({ kind: "add", text: clipLine(b[j]!) });
        added += 1;
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", text: clipLine(a[i]!) });
      deleted += 1;
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "add", text: clipLine(b[j]!) });
      added += 1;
      j += 1;
    }
    return { added, deleted, ops };
  }

  // Linear fallback for large blocks: count unmatched lines by frequency map.
  const freq = new Map<string, number>();
  for (const line of a) freq.set(line, (freq.get(line) ?? 0) + 1);
  let shared = 0;
  for (const line of b) {
    const count = freq.get(line) ?? 0;
    if (count > 0) {
      shared += 1;
      freq.set(line, count - 1);
    }
  }
  const deleted = a.length - shared;
  const added = b.length - shared;
  const ops: TurnDiffSnippetLine[] = [];
  for (const line of a.slice(0, 20)) ops.push({ kind: "del", text: clipLine(line) });
  for (const line of b.slice(0, 20)) ops.push({ kind: "add", text: clipLine(line) });
  return { added, deleted, ops };
}

interface FileDelta {
  path: string;
  kind: TurnFileChangeKind;
  added: number;
  deleted: number;
  hunks: TurnDiffSnippetLine[];
}

function parsePatchTextDeltas(patchText: string, fallbackPath = ""): FileDelta[] {
  const lines = patchText.replace(/\r\n?/g, "\n").split("\n");
  const deltas: FileDelta[] = [];
  let current: FileDelta | null = null;

  const flush = () => {
    if (current && current.path && (current.added > 0 || current.deleted > 0 || current.kind === "added" || current.kind === "deleted")) {
      deltas.push(current);
    }
    current = null;
  };

  const openFile = (path: string, kind: TurnFileChangeKind = "modified"): FileDelta | null => {
    const norm = normalizeFilePath(path);
    if (!norm) return current;
    if (current && current.path === norm) return current;
    flush();
    return { path: norm, kind, added: 0, deleted: 0, hunks: [] };
  };

  let pendingOldPath = "";
  for (const rawLine of lines) {
    if (rawLine.startsWith("*** Begin Patch") || rawLine.startsWith("*** End Patch")) {
      flush();
      continue;
    }
    if (rawLine.startsWith("*** Update File:")) {
      current = openFile(rawLine.slice("*** Update File:".length), "modified");
      continue;
    }
    if (rawLine.startsWith("*** Add File:")) {
      current = openFile(rawLine.slice("*** Add File:".length), "added");
      continue;
    }
    if (rawLine.startsWith("*** Delete File:")) {
      current = openFile(rawLine.slice("*** Delete File:".length), "deleted");
      continue;
    }
    if (rawLine.startsWith("*** Move to:")) {
      const moved = normalizeFilePath(rawLine.slice("*** Move to:".length));
      if (current && moved) current.path = moved;
      continue;
    }
    if (rawLine.startsWith("diff --git ")) {
      flush();
      const parts = rawLine.split(/\s+/);
      const bPath = parts[3] ? normalizeFilePath(parts[3]) : "";
      if (bPath) current = openFile(bPath, "modified");
      continue;
    }
    if (rawLine.startsWith("--- ")) {
      pendingOldPath = rawLine.slice(4).split("\t")[0]!.trim();
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const newPath = rawLine.slice(4).split("\t")[0]!.trim();
      if (newPath === "/dev/null" && pendingOldPath && pendingOldPath !== "/dev/null") {
        current = openFile(pendingOldPath, "deleted");
      } else if (newPath && newPath !== "/dev/null") {
        current = openFile(newPath, pendingOldPath === "/dev/null" ? "added" : "modified");
      }
      pendingOldPath = "";
      continue;
    }
    if (rawLine.startsWith("@@")) {
      if (!current && fallbackPath) current = openFile(fallbackPath, "modified");
      if (current) current.hunks.push({ kind: "hunk", text: clipLine(rawLine) });
      continue;
    }
    if (rawLine.startsWith("\\ No newline at end of file")) continue;

    if (!current && fallbackPath && (rawLine.startsWith("+") || rawLine.startsWith("-"))) {
      current = openFile(fallbackPath, "modified");
    }
    if (!current) continue;

    if (rawLine.startsWith("+")) {
      current.added += 1;
      current.hunks.push({ kind: "add", text: clipLine(rawLine.slice(1)) });
    } else if (rawLine.startsWith("-")) {
      current.deleted += 1;
      current.hunks.push({ kind: "del", text: clipLine(rawLine.slice(1)) });
    } else if (rawLine.startsWith(" ")) {
      current.hunks.push({ kind: "ctx", text: clipLine(rawLine.slice(1)) });
    }
  }
  flush();
  return deltas;
}

function extractDeltasFromTool(tool: TurnDiffToolInput): FileDelta[] {
  const normName = normalizeToolName(tool.name);
  if (!normName) return [];

  if (PATCH_TOOL_NAMES.has(normName)) {
    if (typeof tool.input === "string") {
      const rec = unwrapJsonRecord(tool.input);
      if (!rec) return parsePatchTextDeltas(tool.input);
      const patchText = [rec.patch, rec.input, rec.diff, rec.patch_text, rec.raw].find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      );
      return patchText ? parsePatchTextDeltas(patchText, extractToolFilePath(rec)) : [];
    }
    const rec = unwrapJsonRecord(tool.input);
    if (!rec) return [];
    const patchText = [rec.patch, rec.input, rec.diff, rec.patch_text, rec.raw].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    return patchText ? parsePatchTextDeltas(patchText, extractToolFilePath(rec)) : [];
  }

  const rec = unwrapJsonRecord(tool.input);
  if (!rec) return [];

  if (DELETE_TOOL_NAMES.has(normName)) {
    const path = extractToolFilePath(rec);
    if (!path) return [];
    const prevContent = typeof rec.old_content === "string" ? rec.old_content : "";
    const deletedLines = prevContent ? splitLines(prevContent) : [];
    return [{
      path,
      kind: "deleted",
      added: 0,
      deleted: deletedLines.length,
      hunks: deletedLines.map((line) => ({ kind: "del" as const, text: clipLine(line) })),
    }];
  }

  if (WRITE_TOOL_NAMES.has(normName)) {
    const path = extractToolFilePath(rec);
    if (!path) return [];
    const newContent = [rec.content, rec.CodeContent, rec.file_text, rec.text, rec.new_content].find(
      (v): v is string => typeof v === "string",
    );
    if (newContent === undefined) return [];
    const oldContent = [rec.old_content, rec.previous_content].find(
      (v): v is string => typeof v === "string",
    );
    if (oldContent !== undefined) {
      const diff = computeLineDiffStats(oldContent, newContent);
      return [{ path, kind: "modified", added: diff.added, deleted: diff.deleted, hunks: diff.ops }];
    }
    const newLines = splitLines(newContent);
    return [{
      path,
      kind: "added",
      added: newLines.length,
      deleted: 0,
      hunks: newLines.map((line) => ({ kind: "add" as const, text: clipLine(line) })),
    }];
  }

  if (EDIT_TOOL_NAMES.has(normName)) {
    // Support unified diff payload even when sent through edit_file / replace tools.
    if (typeof rec.patch === "string" || typeof rec.diff === "string") {
      const patchText = (typeof rec.patch === "string" ? rec.patch : rec.diff) as string;
      return parsePatchTextDeltas(patchText, extractToolFilePath(rec));
    }

    const basePath = extractToolFilePath(rec);
    const out: FileDelta[] = [];
    const pushPair = (path: string, oldVal: unknown, newVal: unknown) => {
      const effectivePath = normalizeFilePath(path) || basePath;
      if (!effectivePath) return;
      const oldStr = typeof oldVal === "string" ? oldVal : "";
      const newStr = typeof newVal === "string" ? newVal : "";
      if (!oldStr && !newStr) return;
      const diff = computeLineDiffStats(oldStr, newStr);
      if (diff.added === 0 && diff.deleted === 0) return;
      out.push({
        path: effectivePath,
        kind: "modified",
        added: diff.added,
        deleted: diff.deleted,
        hunks: diff.ops,
      });
    };

    if (typeof rec.old_string === "string" || typeof rec.new_string === "string") {
      pushPair(basePath, rec.old_string, rec.new_string);
    } else if (typeof rec.oldString === "string" || typeof rec.newString === "string") {
      pushPair(basePath, rec.oldString, rec.newString);
    } else if (typeof rec.old_text === "string" || typeof rec.new_text === "string") {
      pushPair(basePath, rec.old_text, rec.new_text);
    } else if (typeof rec.TargetContent === "string" || typeof rec.ReplacementContent === "string") {
      pushPair(basePath, rec.TargetContent, rec.ReplacementContent);
    } else if (typeof rec.old_str === "string" || typeof rec.new_str === "string") {
      pushPair(basePath, rec.old_str, rec.new_str);
    } else if (typeof rec.new_source === "string") {
      pushPair(basePath, rec.old_source ?? "", rec.new_source);
    }

    const editsArr = unwrapJsonArray(rec.edits) ?? unwrapJsonArray(rec.Edits);
    if (editsArr) {
      for (const item of editsArr) {
        const chunk = unwrapJsonRecord(item);
        if (!chunk) continue;
        const p = extractToolFilePath(chunk) || basePath;
        const oldVal = chunk.old_string ?? chunk.oldString ?? chunk.old_text ?? chunk.TargetContent ?? chunk.Target ?? "";
        const newVal = chunk.new_string ?? chunk.newString ?? chunk.new_text ?? chunk.ReplacementContent ?? chunk.Replacement ?? "";
        pushPair(p, oldVal, newVal);
      }
    }

    const chunksArr = unwrapJsonArray(rec.ReplacementChunks);
    if (chunksArr) {
      for (const item of chunksArr) {
        const chunk = unwrapJsonRecord(item);
        if (!chunk) continue;
        pushPair(basePath, chunk.TargetContent ?? "", chunk.ReplacementContent ?? "");
      }
    }

    const filesArr = unwrapJsonArray(rec.files);
    if (filesArr) {
      for (const item of filesArr) {
        const entry = unwrapJsonRecord(item);
        if (!entry) continue;
        out.push(...extractDeltasFromTool({ name: "edit_file", input: entry }));
      }
    }

    return out;
  }

  return [];
}

/**
 * Pure zero-RPC calculation of per-turn file diffs from tool invocations.
 * Aggregates multiple edits touching the same file within a single turn and
 * caps stored snippet lines per file for predictable UI memory usage.
 */
export function computeTurnDiffSummaryFromTools(
  turnId: string,
  tools: readonly TurnDiffToolInput[],
  opts?: TurnDiffComputeOptions,
): TurnDiffSummary {
  const includeErrored = opts?.includeErrored === true;
  const maxSnippet =
    typeof opts?.maxSnippetLinesPerFile === "number" && opts.maxSnippetLinesPerFile > 0
      ? Math.floor(opts.maxSnippetLinesPerFile)
      : TURN_DIFF_MAX_SNIPPET_LINES_PER_FILE;

  const byFile = new Map<string, TurnFileDiffStat>();

  for (const tool of tools) {
    if (!includeErrored && tool.isError) continue;
    const deltas = extractDeltasFromTool(tool);
    for (const delta of deltas) {
      let existing = byFile.get(delta.path);
      if (!existing) {
        existing = {
          path: delta.path,
          displayName: basenameOf(delta.path),
          kind: delta.kind,
          added: 0,
          deleted: 0,
          hunks: [],
          truncatedLines: 0,
        };
        byFile.set(delta.path, existing);
      } else if (delta.kind === "deleted") {
        existing.kind = "deleted";
      } else if (existing.kind === "added" && delta.kind === "modified") {
        // Keep "added" when a file was created and subsequently edited in the same turn.
        existing.kind = "added";
      }

      existing.added += delta.added;
      existing.deleted += delta.deleted;

      if (delta.hunks.length > 0) {
        if (existing.hunks.length > 0 && existing.hunks.length < maxSnippet) {
          const last = existing.hunks[existing.hunks.length - 1];
          if (last?.kind !== "hunk") {
            existing.hunks.push({ kind: "hunk", text: "@@ ... @@" });
          }
        }
        const remaining = maxSnippet - existing.hunks.length;
        if (remaining > 0) {
          existing.hunks.push(...delta.hunks.slice(0, remaining));
          if (delta.hunks.length > remaining) {
            existing.truncatedLines += delta.hunks.length - remaining;
          }
        } else {
          existing.truncatedLines += delta.hunks.length;
        }
      }
    }
  }

  const files = [...byFile.values()].filter((f) => f.added > 0 || f.deleted > 0 || f.kind === "added" || f.kind === "deleted");
  let added = 0;
  let deleted = 0;
  for (const f of files) {
    added += f.added;
    deleted += f.deleted;
  }

  return {
    turnId,
    fileCount: files.length,
    added,
    deleted,
    files,
    hasChanges: files.length > 0,
  };
}

/**
 * Extracts per-turn diff summaries directly from a flat `ConvEvent[]` stream
 * with zero extra RPC calls. Keys the resulting map by each turn's `user_message`
 * event `id` (or `"__preamble__"` for leading tool calls before the first user turn).
 */
export function extractTurnDiffMapFromEvents(
  events: readonly ConvEvent[],
  opts?: TurnDiffComputeOptions,
): Map<string, TurnDiffSummary> {
  const resultByCallId = new Map<string, { isError: boolean; output: string }>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.call_id) {
      resultByCallId.set(ev.call_id, { isError: Boolean(ev.is_error), output: ev.output ?? "" });
    }
  }

  const out = new Map<string, TurnDiffSummary>();
  let currentTurnId = "__preamble__";
  let currentTools: TurnDiffToolInput[] = [];

  const flushTurn = () => {
    if (currentTools.length === 0) return;
    const summary = computeTurnDiffSummaryFromTools(currentTurnId, currentTools, opts);
    if (summary.hasChanges) {
      out.set(currentTurnId, summary);
    }
    currentTools = [];
  };

  for (const ev of events) {
    if (ev.kind === "user_message") {
      flushTurn();
      currentTurnId = ev.id;
      continue;
    }
    if (ev.kind === "tool_call") {
      const res = ev.call_id ? resultByCallId.get(ev.call_id) : undefined;
      currentTools.push({
        id: ev.id,
        name: ev.name,
        input: ev.input,
        isError: res?.isError ?? false,
        resultOutput: res?.output,
      });
    }
  }
  flushTurn();

  return out;
}

/** Formats a clean, no-emoji `+N −M · K 文件` capsule badge label. */
export function formatTurnDiffBadgeText(
  summary: Pick<TurnDiffSummary, "added" | "deleted" | "fileCount">,
): string {
  const statsParts: string[] = [];
  if (summary.added > 0 || summary.deleted === 0) {
    statsParts.push(`+${summary.added}`);
  }
  if (summary.deleted > 0) {
    statsParts.push(`${TURN_DIFF_MINUS_SIGN}${summary.deleted}`);
  }
  return `${statsParts.join(" ")} · ${summary.fileCount} 文件`;
}
