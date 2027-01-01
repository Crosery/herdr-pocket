import { classifyMinimalTraceAction } from "@herdr-pocket/protocol";
import type { Row } from "./chatFold";

export interface MobileTraceChip {
  key: string;
  label: string;
  kind: "file" | "cmd";
}

const MAX_MOBILE_CHIP_CHARS = 20;

function readStringProp(input: unknown, keys: readonly string[]): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const rec = input as Record<string, unknown>;
  for (const k of keys) {
    const val = rec[k];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function fileBasename(rawPath: string): string {
  const clean = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function compactChipLabel(raw: string): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > MAX_MOBILE_CHIP_CHARS
    ? `${clean.slice(0, MAX_MOBILE_CHIP_CHARS - 1)}…`
    : clean;
}

function extractCommandChipLabel(input: unknown): string {
  const raw = typeof input === "string" ? input : readStringProp(input, ["command", "CommandLine", "cmd", "script"]);
  const first = raw
    .replace(/^\s*(?:cd\s+[^\s;&|]+(?:\s*&&\s*|\s*;\s*))+/i, "")
    .replace(/^echo\s+["']?[^"';&|]*["']?\s*;\s*/i, "")
    .split(/\r?\n|&&|\|\||;|\|/)[0]
    ?.replace(/\s+/g, " ")
    .trim();
  if (!first) return "";
  const unwrapped =
    (first.startsWith('"') && first.endsWith('"')) || (first.startsWith("'") && first.endsWith("'"))
      ? first.slice(1, -1).trim()
      : first;
  return compactChipLabel(unwrapped);
}

/**
 * Extracts up to `maxChips` compact file/command chips for mobile's elevated trace card.
 * Prefers edited/read filenames first, filling remaining slots with concise command heads.
 */
export function extractMobileTraceChips(
  tools: ReadonlyArray<Extract<Row, { type: "tool" }>>,
  maxChips = 2,
): MobileTraceChip[] {
  if (maxChips <= 0 || tools.length === 0) return [];
  const seen = new Set<string>();
  const fileChips: MobileTraceChip[] = [];
  const cmdChips: MobileTraceChip[] = [];

  for (const t of tools) {
    const action = classifyMinimalTraceAction(t.call.name);
    if (action === "edit" || action === "read") {
      const fp = readStringProp(t.call.input, ["file_path", "path", "Path", "TargetFile", "filename"]);
      if (fp) {
        const label = compactChipLabel(fileBasename(fp));
        const norm = `f:${label.toLowerCase()}`;
        if (label && !seen.has(norm)) {
          seen.add(norm);
          fileChips.push({ key: `${t.id}:${norm}`, label, kind: "file" });
        }
      }
      continue;
    }
    if (action === "shell") {
      const label = extractCommandChipLabel(t.call.input);
      const norm = `c:${label.toLowerCase()}`;
      if (label && !seen.has(norm)) {
        seen.add(norm);
        cmdChips.push({ key: `${t.id}:${norm}`, label, kind: "cmd" });
      }
    }
  }

  return [...fileChips, ...cmdChips].slice(0, maxChips);
}

export function formatMobileTraceDuration(
  tools: ReadonlyArray<Extract<Row, { type: "tool" }>>,
  fallbackEndTs?: number,
): string {
  let minTs = 0;
  let maxTs = typeof fallbackEndTs === "number" && fallbackEndTs > 0 ? fallbackEndTs : 0;
  for (const t of tools) {
    const cTs = t.call.ts;
    const rTs = t.result?.ts;
    if (typeof cTs === "number" && cTs > 0) {
      if (minTs === 0 || cTs < minTs) minTs = cTs;
      if (cTs > maxTs) maxTs = cTs;
    }
    if (typeof rTs === "number" && rTs > 0) {
      if (minTs === 0 || rTs < minTs) minTs = rTs;
      if (rTs > maxTs) maxTs = rTs;
    }
  }
  if (minTs <= 0 || maxTs <= minTs) return "";
  const sec = Math.floor((maxTs - minTs) / 1000);
  if (sec < 1) return "";
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins} 分 ${remSec} 秒` : `${mins} 分`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} 时 ${remMin} 分` : `${hrs} 时`;
}

export function resolveMobileGroupTitle(opts: {
  runningCount: number;
  isThinkingLive: boolean;
  toolCount: number;
  thoughtCount: number;
  noteCount: number;
  settledSummary: string;
  thoughtPreview?: string;
}): string {
  if (opts.runningCount > 0) {
    return opts.toolCount > 1 ? `执行中 · ${opts.toolCount} 步` : "执行中…";
  }
  if (opts.isThinkingLive) {
    return opts.toolCount > 0 ? `思考中… · ${opts.toolCount} 步` : "思考中…";
  }
  if (opts.toolCount > 0) return opts.settledSummary;
  if (opts.thoughtCount === 1 && opts.noteCount === 0) {
    return opts.thoughtPreview ? `思考过程 · ${opts.thoughtPreview}` : "思考过程";
  }
  if (opts.thoughtCount > 1) return `思考与分析（${opts.thoughtCount} 段）`;
  return opts.noteCount > 0 ? `状态与记录（${opts.noteCount} 条）` : "思考过程";
}
