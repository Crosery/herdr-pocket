import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { measureHostStage } from "./hostStages.ts";

/** Existing ceiling for the small local login metadata used by quota discovery. */
export const MAX_AUTH_FILE_BYTES = 256 * 1024;

/** Size and read the same descriptor, not two potentially different files.
 * A replacement, truncation or growth must not turn a tiny auth probe into
 * a synchronous full-file read. Reject unreadable input as before. */
function readBounded(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > MAX_AUTH_FILE_BYTES) return null;
    const data = Buffer.alloc(st.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const read = readSync(fd, data, offset, data.length - offset, null);
      if (!read) break;
      offset += read;
    }
    return offset === st.size ? data.toString("utf8", 0, offset) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* no credential paths in logs */ }
  }
}

export function readNonEmptySmallFile(filePath: string): string | null {
  return measureHostStage("usageRead", () => readBounded(filePath)?.trim() || null);
}

export function readSmallJsonFile(filePath: string): Record<string, unknown> | null {
  return measureHostStage("usageRead", () => {
    const raw = readBounded(filePath);
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      return data && typeof data === "object" && !Array.isArray(data) ? data : null;
    } catch { return null; }
  });
}
