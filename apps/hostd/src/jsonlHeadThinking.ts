import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** Default byte budget scanned from the start of an OMP/Pi JSONL file for initial `thinking_level_change`. */
export const DEFAULT_JSONL_HEAD_THINKING_BYTES = 8 * 1024;

/**
 * Extracts the latest `thinking_level_change` entry from a UTF-8 JSONL head chunk.
 * Drops the final incomplete line when `truncated` is true.
 */
export function parseJsonlHeadThinkingText(text: string, truncated = false): string | undefined {
  if (!text) return undefined;
  let slice = text;
  if (truncated) {
    const lastNl = slice.lastIndexOf("\n");
    if (lastNl < 0) return undefined;
    slice = slice.slice(0, lastNl);
  }
  if (!slice.includes('"thinking_level_change"')) return undefined;
  let latest: string | undefined;
  const lines = slice.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim();
    if (!raw || !raw.startsWith("{") || !raw.includes('"thinking_level_change"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || obj.type !== "thinking_level_change") continue;
    const lvl =
      typeof obj.thinkingLevel === "string"
        ? obj.thinkingLevel
        : typeof obj.level === "string"
          ? obj.level
          : undefined;
    if (lvl && lvl.trim()) latest = lvl.trim().toLowerCase();
  }
  return latest;
}

/**
 * Reads the first `maxBytes` (default 8 KiB) from an already-open session JSONL file descriptor
 * to recover an initial `thinking_level_change` that fell outside a tail-only window.
 */
export function readJsonlHeadThinkingFromFd(
  fd: number,
  fileSize: number,
  maxBytes = DEFAULT_JSONL_HEAD_THINKING_BYTES,
): string | undefined {
  if (fileSize <= 0 || maxBytes <= 0) return undefined;
  const len = Math.min(fileSize, maxBytes);
  const buf = Buffer.allocUnsafe(len);
  const bytesRead = readSync(fd, buf, 0, len, 0);
  if (bytesRead <= 0) return undefined;
  return parseJsonlHeadThinkingText(buf.toString("utf8", 0, bytesRead), bytesRead < fileSize);
}

/**
 * Path-based wrapper around `readJsonlHeadThinkingFromFd`.
 */
export function readJsonlHeadThinking(
  filePath: string,
  maxBytes = DEFAULT_JSONL_HEAD_THINKING_BYTES,
): string | undefined {
  if (!filePath) return undefined;
  try {
    const fd = openSync(filePath, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size <= 0) return undefined;
      return readJsonlHeadThinkingFromFd(fd, st.size, maxBytes);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}
