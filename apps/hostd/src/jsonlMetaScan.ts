/**
 * Bounded JSONL transcript metadata scanner (model + thinkingLevel) with
 * tail-first hot path and bounded backward + head fallback for long sessions
 * (e.g. OMP sessions where `thinking_level_change` is emitted once at session start).
 */
import { readSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { extractModelExplicitEffort, stripModelEffortSuffix } from "@herdr-pocket/protocol";

/** Default 64 KiB hot-path tail window matching `UnifloAdapter`'s fast tail scan. */
export const DEFAULT_TRANSCRIPT_TAIL_BYTES = 64 * 1024;
/** 128 KiB block read size matching `codexTurnReader`'s sequential I/O stride. */
export const TRANSCRIPT_BLOCK_BYTES = 128 * 1024;
/** Maximum backward scan budget (4 MiB) so huge logs never stall hostd. */
export const JSONL_BACKWARD_MAX_BYTES = 4 * 1024 * 1024;
/** Head window (64 KiB) checked if backward budget did not reach byte 0. */
export const JSONL_HEAD_SCAN_BYTES = 64 * 1024;
/** Per-line size ceiling matching `MAX_FULL_TRANSCRIPT_LINE_BYTES` (4 MiB). */
const MAX_SCAN_LINE_BYTES = 4 * 1024 * 1024;
const MAX_OVERSIZED_TAIL_LOOKBACK_STEPS = 16;
const REUSABLE_SYNC_TAIL_BUF = Buffer.allocUnsafe(DEFAULT_TRANSCRIPT_TAIL_BYTES);

export interface TailSliceResult {
  text: string;
  /** Exact file byte offset of the earliest complete line included in `text`. */
  parsedStartOffset: number;
}

export function lineMayContainMeta(raw: string): boolean {
  return (
    raw.includes('"model"') ||
    raw.includes('"modelId"') ||
    raw.includes('"requestedModel"') ||
    raw.includes('"thinking') ||
    raw.includes('"effort"') ||
    raw.includes('"perTurnEffort"') ||
    raw.includes('"reasoning_effort"')
  );
}

export function extractMetaFromParsedJsonlObject(
  obj: Record<string, any>,
  needModel: boolean,
  needThinking: boolean,
): { model?: string; thinkingLevel?: string } {
  const isMainApiRequest =
    obj.type === "api-request" &&
    (obj.querySource === undefined || obj.querySource === "repl_main_thread") &&
    obj.params &&
    typeof obj.params === "object";

  let thinkingLevel: string | undefined;
  if (needThinking) {
    let t: string | undefined;
    if (obj.type === "thinking_level_change") {
      t =
        typeof obj.thinkingLevel === "string"
          ? obj.thinkingLevel
          : typeof obj.level === "string"
            ? obj.level
            : undefined;
    } else if (isMainApiRequest && typeof obj.params.output_config?.effort === "string") {
      t = obj.params.output_config.effort;
    } else if (obj.thinkingMetadata && typeof obj.thinkingMetadata === "object") {
      if (obj.thinkingMetadata.disabled === true) {
        t = "off";
      } else if (typeof obj.thinkingMetadata.level === "string") {
        t = obj.thinkingMetadata.level;
      } else if (typeof obj.thinkingMetadata.effort === "string") {
        t = obj.thinkingMetadata.effort;
      }
    } else if (typeof obj.perTurnEffort === "string") {
      t = obj.perTurnEffort;
    } else if (typeof obj.effort === "string") {
      t = obj.effort;
    } else if ((obj.type === "turn_context" || obj.type === "turn_start") && obj.payload && typeof obj.payload === "object") {
      t =
        (typeof obj.payload.reasoning_effort === "string" && obj.payload.reasoning_effort) ||
        (typeof obj.payload.effort === "string" && obj.payload.effort) ||
        (typeof obj.payload.collaboration_mode?.settings?.reasoning_effort === "string" &&
          obj.payload.collaboration_mode.settings.reasoning_effort) ||
        undefined;
    } else if (typeof obj.reasoning_effort === "string") {
      t = obj.reasoning_effort;
    } else if (typeof obj.payload?.reasoning_effort === "string") {
      t = obj.payload.reasoning_effort;
    }
    if (t && t.trim()) thinkingLevel = t.trim().toLowerCase();
  }

  let model: string | undefined;
  if (needModel) {
    let m: string | undefined;
    if (obj.type === "model_change") {
      if (typeof obj.model === "string" && obj.model.trim() && obj.model.trim() !== "<synthetic>") {
        m = obj.model.trim();
      } else if (typeof obj.modelId === "string" && obj.modelId.trim() && obj.modelId.trim() !== "<synthetic>") {
        const mid = obj.modelId.trim();
        const prov = typeof obj.provider === "string" ? obj.provider.trim() : "";
        m = prov && !mid.startsWith(`${prov}/`) ? `${prov}/${mid}` : mid;
      }
    } else if (
      isMainApiRequest &&
      typeof obj.params.model === "string" &&
      obj.params.model.trim() &&
      obj.params.model.trim() !== "<synthetic>"
    ) {
      m = obj.params.model.trim();
    } else if (typeof obj.requestedModel === "string" && obj.requestedModel.trim() && obj.requestedModel.trim() !== "<synthetic>") {
      m = obj.requestedModel.trim();
    } else if (typeof obj.message?.model === "string" && obj.message.model.trim() && obj.message.model.trim() !== "<synthetic>") {
      m = obj.message.model.trim();
    } else if ((obj.type === "turn_context" || obj.type === "turn_start") && obj.payload && typeof obj.payload === "object") {
      const pm =
        (typeof obj.payload.model === "string" && obj.payload.model) ||
        (typeof obj.payload.collaboration_mode?.settings?.model === "string" && obj.payload.collaboration_mode.settings.model) ||
        "";
      if (pm.trim() && pm.trim() !== "<synthetic>") m = pm.trim();
    } else if (typeof obj.model === "string" && obj.model.trim() && obj.model.trim() !== "<synthetic>") {
      m = obj.model.trim();
    }
    if (m) {
      const clean = stripModelEffortSuffix(m);
      const explicitEffort = extractModelExplicitEffort(m);
      if (clean) {
        model = clean;
        if (thinkingLevel === undefined && needThinking && explicitEffort) thinkingLevel = explicitEffort;
      }
    }
  }

  return { model, thinkingLevel };
}

export function readCompleteTailSliceSync(fd: number, size: number, maxBytes: number): TailSliceResult {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = len <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(len);
  const bytesRead = readSync(fd, buf, 0, len, start);
  const view = buf.subarray(0, bytesRead);
  if (start === 0) return { text: view.toString("utf8"), parsedStartOffset: 0 };
  const nl = view.indexOf(0x0a);
  if (nl >= 0) {
    return { text: view.subarray(nl + 1).toString("utf8"), parsedStartOffset: start + nl + 1 };
  }

  // EB-20: final line exceeds `maxBytes` (>64 KiB) — walk backward to find the previous newline
  // and read a complete preceding slice so model, thinkingLevel, and queuedItems are preserved.
  let scanEnd = start;
  for (let step = 0; step < MAX_OVERSIZED_TAIL_LOOKBACK_STEPS && scanEnd > 0; step += 1) {
    const chunkStart = Math.max(0, scanEnd - maxBytes);
    const chunkLen = scanEnd - chunkStart;
    const chunkBuf = chunkLen <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(chunkLen);
    const got = readSync(fd, chunkBuf, 0, chunkLen, chunkStart);
    if (got <= 0) break;
    const lastNl = chunkBuf.lastIndexOf(0x0a, got - 1);
    if (lastNl >= 0) {
      const prevEnd = chunkStart + lastNl + 1;
      const winStart = Math.max(0, prevEnd - maxBytes);
      const winLen = prevEnd - winStart;
      const winBuf = winLen <= REUSABLE_SYNC_TAIL_BUF.length ? REUSABLE_SYNC_TAIL_BUF : Buffer.allocUnsafe(winLen);
      const winRead = readSync(fd, winBuf, 0, winLen, winStart);
      const winView = winBuf.subarray(0, winRead);
      if (winStart === 0) return { text: winView.toString("utf8"), parsedStartOffset: 0 };
      const firstNl = winView.indexOf(0x0a);
      if (firstNl >= 0) {
        return { text: winView.subarray(firstNl + 1).toString("utf8"), parsedStartOffset: winStart + firstNl + 1 };
      }
      return { text: "", parsedStartOffset: prevEnd };
    }
    scanEnd = chunkStart;
  }
  return { text: "", parsedStartOffset: scanEnd };
}

export async function readCompleteTailSliceAsync(
  fh: FileHandle,
  size: number,
  maxBytes: number,
): Promise<TailSliceResult> {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  const { bytesRead } = await fh.read(buf, 0, len, start);
  const view = buf.subarray(0, bytesRead);
  if (start === 0) return { text: view.toString("utf8"), parsedStartOffset: 0 };
  const nl = view.indexOf(0x0a);
  if (nl >= 0) {
    return { text: view.subarray(nl + 1).toString("utf8"), parsedStartOffset: start + nl + 1 };
  }

  let scanEnd = start;
  for (let step = 0; step < MAX_OVERSIZED_TAIL_LOOKBACK_STEPS && scanEnd > 0; step += 1) {
    const chunkStart = Math.max(0, scanEnd - maxBytes);
    const chunkLen = scanEnd - chunkStart;
    const chunkBuf = Buffer.allocUnsafe(chunkLen);
    const { bytesRead: got } = await fh.read(chunkBuf, 0, chunkLen, chunkStart);
    if (got <= 0) break;
    const lastNl = chunkBuf.lastIndexOf(0x0a, got - 1);
    if (lastNl >= 0) {
      const prevEnd = chunkStart + lastNl + 1;
      const winStart = Math.max(0, prevEnd - maxBytes);
      const winLen = prevEnd - winStart;
      const winBuf = Buffer.allocUnsafe(winLen);
      const { bytesRead: winRead } = await fh.read(winBuf, 0, winLen, winStart);
      const winView = winBuf.subarray(0, winRead);
      if (winStart === 0) return { text: winView.toString("utf8"), parsedStartOffset: 0 };
      const firstNl = winView.indexOf(0x0a);
      if (firstNl >= 0) {
        return { text: winView.subarray(firstNl + 1).toString("utf8"), parsedStartOffset: winStart + firstNl + 1 };
      }
      return { text: "", parsedStartOffset: prevEnd };
    }
    scanEnd = chunkStart;
  }
  return { text: "", parsedStartOffset: scanEnd };
}

function createBackwardMetaScanner(needModel: boolean, needThinking: boolean) {
  let model: string | undefined;
  let thinkingLevel: string | undefined;
  let wantModel = needModel;
  let wantThinking = needThinking;
  const parts: Buffer[] = [];
  let length = 0;

  const consumeLine = (line: Buffer | null): boolean => {
    if (!line || line.length === 0) return false;
    const raw = line.toString("utf8").trim();
    if (!raw || raw.charCodeAt(0) !== 123 /* '{' */ || !lineMayContainMeta(raw)) return false;
    let obj: Record<string, any>;
    try {
      obj = JSON.parse(raw) as Record<string, any>;
    } catch {
      return false;
    }
    if (!obj || typeof obj !== "object") return false;
    const got = extractMetaFromParsedJsonlObject(obj, wantModel, wantThinking);
    if (wantModel && got.model !== undefined) {
      model = got.model;
      wantModel = false;
    }
    if (wantThinking && got.thinkingLevel !== undefined) {
      thinkingLevel = got.thinkingLevel;
      wantThinking = false;
    }
    return !wantModel && !wantThinking;
  };

  return {
    feed(block: Buffer, isFileStart: boolean): boolean {
      let end = block.length;
      while (end > 0) {
        const nl = block.lastIndexOf(0x0a, end - 1);
        const fragment = block.subarray(nl + 1, end);
        length += fragment.length;
        if (nl < 0 && !isFileStart) {
          if (length <= MAX_SCAN_LINE_BYTES) parts.push(Buffer.from(fragment));
          else parts.length = 0;
          break;
        }
        const line =
          length > MAX_SCAN_LINE_BYTES
            ? null
            : parts.length
              ? Buffer.concat([fragment, ...parts.reverse()], length)
              : fragment;
        length = 0;
        parts.length = 0;
        end = nl;
        if (consumeLine(line)) return true;
      }
      return !wantModel && !wantThinking;
    },
    resetCarry(): void {
      parts.length = 0;
      length = 0;
    },
    done(): boolean {
      return !wantModel && !wantThinking;
    },
    result(): { model?: string; thinkingLevel?: string } {
      return {
        ...(model !== undefined ? { model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      };
    },
  };
}

/**
 * Bounded backward chunk scan + 64 KiB head pass invoked ONLY when the fast tail pass
 * did not cover the whole file AND `model` or `thinkingLevel` is still missing.
 */
export function scanMissingJsonlMetaSync(
  fd: number,
  size: number,
  parsedStartOffset: number,
  needModel: boolean,
  needThinking: boolean,
): { model?: string; thinkingLevel?: string } {
  if ((!needModel && !needThinking) || size <= 0) return {};
  const scanner = createBackwardMetaScanner(needModel, needThinking);
  const startEnd = Math.min(size, Math.max(0, parsedStartOffset));
  const scanFloor = Math.max(0, startEnd - JSONL_BACKWARD_MAX_BYTES);

  if (startEnd > scanFloor) {
    const buf = Buffer.allocUnsafe(Math.min(TRANSCRIPT_BLOCK_BYTES, startEnd - scanFloor));
    let pos = startEnd;
    while (pos > scanFloor) {
      const count = Math.min(pos - scanFloor, buf.length);
      pos -= count;
      const got = readSync(fd, buf, 0, count, pos);
      if (got <= 0) break;
      if (scanner.feed(buf.subarray(0, got), pos === 0)) return scanner.result();
    }
  }

  if (!scanner.done() && scanFloor > 0) {
    scanner.resetCarry();
    const headLen = Math.min(size, JSONL_HEAD_SCAN_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const got = readSync(fd, headBuf, 0, headLen, 0);
    if (got > 0) {
      let slice = headBuf.subarray(0, got);
      if (got < size) {
        const lastNl = slice.lastIndexOf(0x0a);
        slice = lastNl >= 0 ? slice.subarray(0, lastNl) : slice.subarray(0, 0);
      }
      if (slice.length > 0) scanner.feed(slice, true);
    }
  }

  return scanner.result();
}

/** Async counterpart to `scanMissingJsonlMetaSync` for `UnifloAdapter`'s background metadata refresh. */
export async function scanMissingJsonlMetaAsync(
  fh: FileHandle,
  size: number,
  parsedStartOffset: number,
  needModel: boolean,
  needThinking: boolean,
): Promise<{ model?: string; thinkingLevel?: string }> {
  if ((!needModel && !needThinking) || size <= 0) return {};
  const scanner = createBackwardMetaScanner(needModel, needThinking);
  const startEnd = Math.min(size, Math.max(0, parsedStartOffset));
  const scanFloor = Math.max(0, startEnd - JSONL_BACKWARD_MAX_BYTES);

  if (startEnd > scanFloor) {
    const buf = Buffer.allocUnsafe(Math.min(TRANSCRIPT_BLOCK_BYTES, startEnd - scanFloor));
    let pos = startEnd;
    while (pos > scanFloor) {
      const count = Math.min(pos - scanFloor, buf.length);
      pos -= count;
      const { bytesRead } = await fh.read(buf, 0, count, pos);
      if (bytesRead <= 0) break;
      if (scanner.feed(buf.subarray(0, bytesRead), pos === 0)) return scanner.result();
    }
  }

  if (!scanner.done() && scanFloor > 0) {
    scanner.resetCarry();
    const headLen = Math.min(size, JSONL_HEAD_SCAN_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead } = await fh.read(headBuf, 0, headLen, 0);
    if (bytesRead > 0) {
      let slice = headBuf.subarray(0, bytesRead);
      if (bytesRead < size) {
        const lastNl = slice.lastIndexOf(0x0a);
        slice = lastNl >= 0 ? slice.subarray(0, lastNl) : slice.subarray(0, 0);
      }
      if (slice.length > 0) scanner.feed(slice, true);
    }
  }

  return scanner.result();
}
