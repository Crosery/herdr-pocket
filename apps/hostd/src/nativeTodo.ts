import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, relative, sep } from "node:path";
import { markdownTasks } from "@herdr-pocket/protocol";
import type { ConvEvent } from "@herdr-pocket/protocol";

export { markdownTasks };

// User-owned harness state only. Never read cwd/task.md, another worker's todo file, or arbitrary paths.
const MAX_NATIVE_BYTES = 128 * 1024;
const MAX_CLAUDE_TASK_FILES = 96;
const CLAUDE_TASK_DIGEST_HEX_LEN = 16;

function isDeletedNativeTaskStatus(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const norm = v.trim().toLowerCase();
  return norm === "deleted" || norm === "delete" || norm === "removed";
}

function parseNumericOrder(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  return null;
}

function compareTaskFileNames(a: string, b: string): number {
  const an = parseNumericOrder(basename(a, ".json"));
  const bn = parseNumericOrder(basename(b, ".json"));
  if (an !== null && bn !== null && an !== bn) return an - bn;
  if (an !== null && bn === null) return -1;
  if (an === null && bn !== null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareParsedClaudeTasks(
  a: { row: Record<string, unknown>; fileName: string },
  b: { row: Record<string, unknown>; fileName: string },
): number {
  const aId = a.row.id ?? a.row.taskId;
  const bId = b.row.id ?? b.row.taskId;
  const aNum = parseNumericOrder(aId) ?? parseNumericOrder(basename(a.fileName, ".json"));
  const bNum = parseNumericOrder(bId) ?? parseNumericOrder(basename(b.fileName, ".json"));
  if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum;
  if (aNum !== null && bNum === null) return -1;
  if (aNum === null && bNum !== null) return 1;
  const aStr = String(aId ?? a.fileName);
  const bStr = String(bId ?? b.fileName);
  if (aStr !== bStr) return aStr < bStr ? -1 : 1;
  return a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0;
}

async function readNativeTodoFile(
  session: string,
  home: string,
  claude: boolean,
  id: string,
): Promise<ConvEvent | undefined> {
  const root = claude ? join(home, ".claude", "todos") : join(home, ".gemini", "antigravity-cli", "brain");
  const candidates = claude ? [id + "-agent-" + id + ".json", id + ".json"] : [join(id, "task.md")];
  for (const name of candidates) {
    const path = join(root, name);
    try {
      if ((await realpath(path)) !== resolve(await realpath(home), path.slice(resolve(home).length + 1))) continue;
      const st = await lstat(path);
      if (!st.isFile() || st.size > MAX_NATIVE_BYTES) continue;
      const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const snap = await fh.stat();
        if (!snap.isFile() || snap.ino !== st.ino || snap.dev !== st.dev || snap.size > MAX_NATIVE_BYTES) continue;
        const buf = Buffer.alloc(snap.size);
        let offset = 0;
        while (offset < snap.size) {
          const r = await fh.read(buf, offset, snap.size - offset, offset);
          if (!r.bytesRead) break;
          offset += r.bytesRead;
        }
        const after = await fh.stat();
        if (offset !== snap.size || after.size !== snap.size || after.mtimeMs !== snap.mtimeMs) continue;
        const raw = buf.toString("utf8"),
          rows = claude ? JSON.parse(raw) : markdownTasks(raw);
        if (!Array.isArray(rows) || (!claude && !rows.length && raw.trim())) continue;
        const eventId = "file:" + snap.ino + ":" + snap.mtimeMs + ":" + snap.size;
        return {
          id: eventId,
          session,
          ts: snap.mtimeMs,
          kind: "tool_call",
          name: claude ? "claude.todos.TodoWrite" : "task.md.update_steps",
          call_id: eventId,
          input: { items: rows },
        };
      } finally {
        await fh.close();
      }
    } catch {
      /* Missing, inaccessible, replaced, or malformed state is not a known empty list. */
    }
  }
}

async function readClaudeTasksDirEvent(
  session: string,
  id: string,
  home: string,
): Promise<ConvEvent | undefined> {
  const tasksRoot = join(home, ".claude", "tasks");
  const dirPath = join(tasksRoot, id);
  try {
    const dirSt = await lstat(dirPath);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return undefined;
    const [realHome, realTasksRoot, realDir] = await Promise.all([
      realpath(home),
      realpath(tasksRoot),
      realpath(dirPath),
    ]);
    if (realTasksRoot !== resolve(realHome, ".claude", "tasks")) return undefined;
    if (realDir !== join(realTasksRoot, id)) return undefined;

    const jsonFiles = (await readdir(realDir))
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .sort(compareTaskFileNames)
      .slice(0, MAX_CLAUDE_TASK_FILES);
    if (!jsonFiles.length) return undefined;

    const collected: Array<{ row: Record<string, unknown>; fileName: string }> = [];
    const sigParts: string[] = [];
    let validFileCount = 0;
    let maxMtimeMs = 0;

    for (const fileName of jsonFiles) {
      const filePath = join(realDir, fileName);
      let fh;
      try {
        const st = await lstat(filePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_NATIVE_BYTES) continue;
        if ((await realpath(filePath)) !== join(realDir, fileName)) continue;
        fh = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const snap = await fh.stat();
        if (!snap.isFile() || snap.ino !== st.ino || snap.dev !== st.dev || snap.size > MAX_NATIVE_BYTES) continue;
        const buf = Buffer.alloc(snap.size);
        let offset = 0;
        while (offset < snap.size) {
          const r = await fh.read(buf, offset, snap.size - offset, offset);
          if (!r.bytesRead) break;
          offset += r.bytesRead;
        }
        const after = await fh.stat();
        if (offset !== snap.size || after.size !== snap.size || after.mtimeMs !== snap.mtimeMs) continue;
        const parsed: unknown = JSON.parse(buf.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        validFileCount += 1;
        if (snap.mtimeMs > maxMtimeMs) maxMtimeMs = snap.mtimeMs;
        sigParts.push(`${fileName}:${snap.ino}:${snap.mtimeMs}:${snap.size}`);
        if (isDeletedNativeTaskStatus(rec.status)) continue;
        const row =
          rec.id === undefined && rec.taskId === undefined
            ? { ...rec, id: basename(fileName, ".json") }
            : rec;
        collected.push({ row, fileName });
      } catch {
        /* Skip individual malformed, symlinked, or mid-write task files. */
      } finally {
        await fh?.close().catch(() => {});
      }
    }

    if (validFileCount === 0) return undefined;
    collected.sort(compareParsedClaudeTasks);
    const rows = collected.map((entry) => entry.row);
    const digest = createHash("sha256")
      .update(sigParts.join("|"))
      .digest("hex")
      .slice(0, CLAUDE_TASK_DIGEST_HEX_LEN);
    const eventId = `tasks-dir:${maxMtimeMs}:${digest}`;
    return {
      id: eventId,
      session,
      ts: maxMtimeMs,
      kind: "tool_call",
      name: "claude.tasks.TodoWrite",
      call_id: eventId,
      input: { items: rows },
    };
  } catch {
    return undefined;
  }
}

export async function nativeTodoEvent(session: string, home = homedir()): Promise<ConvEvent | undefined> {
  const m = /^(claude|claude-code|antigravity|agy):([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})$/.exec(session);
  if (!m) return;
  const id = m[2]!,
    claude = m[1]!.startsWith("claude");
  if (!claude) {
    return readNativeTodoFile(session, home, false, id);
  }
  const [todosEv, tasksEv] = await Promise.all([
    readNativeTodoFile(session, home, true, id),
    readClaudeTasksDirEvent(session, id, home),
  ]);
  if (todosEv && tasksEv) return tasksEv.ts >= todosEv.ts ? tasksEv : todosEv;
  return tasksEv ?? todosEv;
}

const OMP_PLAN_HEADER_BYTES = 4096;
const OMP_PLAN_SCAN_CHUNK_BYTES = 256 * 1024;
const OMP_PLAN_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const OMP_PLAN_LINE_MAX_BYTES = 2 * 1024 * 1024;

/** Native OMP/Pi tool details are authoritative. Follow the active tail's parent chain, never the latest sibling. */
export async function readOmpPlan(
  session: string,
  source: string | undefined,
  home = homedir(),
): Promise<ConvEvent | undefined> {
  const m = /^(omp|pi):([\w-]+)$/.exec(session);
  if (!source || !m) return;
  const root = resolve(home, "." + m[1], "agent", "sessions");
  const candidate = resolve(source.startsWith("~/") ? join(home, source.slice(2)) : source);
  if (!candidate.startsWith(root + sep) || !candidate.endsWith(".jsonl")) return;
  try {
    const canonicalHome = await realpath(home);
    if ((await realpath(candidate)) !== join(canonicalHome, relative(home, candidate))) return;
    const fh = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size <= 0) return;
      const header = Buffer.alloc(Math.min(st.size, OMP_PLAN_HEADER_BYTES));
      const got = await fh.read(header, 0, header.length, 0);
      // OMP v3 JSONL transcripts prepend metadata prelude lines (e.g. `{"type":"title","v":1,...}`)
      // before the `{"type":"session","version":3,"id":...}` header; scan the leading 4 KiB lines.
      let sessionHeader: { type?: unknown; id?: unknown } | undefined;
      for (const rawLine of header.toString("utf8", 0, got.bytesRead).split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rec = parsed as { type?: unknown; id?: unknown };
        if (rec.type === "session") {
          sessionHeader = rec;
          break;
        }
      }
      if (!sessionHeader || sessionHeader.id !== m[2]) return;

      type Entry = {
        type: string;
        id: string;
        parentId?: string;
        timestamp?: string;
        customType?: string;
        data?: { phases?: unknown };
        message?: { role?: string; toolName?: string; isError?: boolean; details?: { phases?: unknown; op?: string } };
      };
      const entries = new Map<string, Entry>();
      const visited = new Set<string>();
      let cursorId: string | undefined;
      let filePos = st.size;
      let scanned = 0;
      let carryBuf: Buffer = Buffer.alloc(0);
      const readBuf = Buffer.allocUnsafe(Math.min(OMP_PLAN_SCAN_CHUNK_BYTES, st.size));

      while (filePos > 0 && scanned < OMP_PLAN_SCAN_MAX_BYTES) {
        const readLen = Math.min(readBuf.length, filePos);
        const readOff = filePos - readLen;
        const res = await fh.read(readBuf, 0, readLen, readOff);
        if (res.bytesRead <= 0) break;
        filePos = readOff;
        scanned += res.bytesRead;

        const chunk = readBuf.subarray(0, res.bytesRead);
        const combined = carryBuf.length > 0 ? Buffer.concat([chunk, carryBuf]) : chunk;
        const firstNl = filePos > 0 ? combined.indexOf(0x0a) : -1;
        let decodeBuf: Buffer;
        if (filePos > 0) {
          if (firstNl < 0) {
            carryBuf = combined.length <= OMP_PLAN_LINE_MAX_BYTES ? Buffer.from(combined) : Buffer.alloc(0);
            continue;
          }
          carryBuf = firstNl <= OMP_PLAN_LINE_MAX_BYTES ? Buffer.from(combined.subarray(0, firstNl)) : Buffer.alloc(0);
          decodeBuf = combined.subarray(firstNl + 1);
        } else {
          carryBuf = Buffer.alloc(0);
          decodeBuf = combined;
        }
        const lines = decodeBuf.toString("utf8").split("\n");

        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i]?.trim();
          if (!line) continue;
          let e: Entry;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            e = parsed as Entry;
          } catch {
            // Active OMP sessions frequently have a partially flushed trailing line; skip safely.
            continue;
          }
          if (e.type !== "session" && e.type !== "title" && typeof e.id === "string" && e.id) {
            if (cursorId === undefined) cursorId = e.id;
            if (!entries.has(e.id) && !visited.has(e.id)) {
              entries.set(e.id, e);
            }
          }
        }

        while (cursorId) {
          if (visited.has(cursorId)) return;
          const cursor = entries.get(cursorId);
          if (!cursor) break; // parent lives in an older chunk; scan further back
          visited.add(cursorId);
          entries.delete(cursorId);

          const { message, data } = cursor;
          const phases =
            cursor.type === "custom" && cursor.customType === "user_todo_edit"
              ? data?.phases
              : message?.role === "toolResult" &&
                  message.toolName === "todo" &&
                  !message.isError &&
                  message.details?.op !== "view"
                ? message.details?.phases
                : undefined;
          if (Array.isArray(phases)) {
            if (!phases.every((p) => p && typeof p === "object" && Array.isArray((p as { tasks?: unknown }).tasks))) {
              return;
            }
            const stamp = Date.parse(cursor.timestamp ?? "");
            if (!Number.isFinite(stamp)) return;
            return {
              id: cursor.id,
              session,
              ts: stamp,
              kind: "tool_call",
              name: "todo.phases.TodoWrite",
              call_id: cursor.id,
              input: { todos: phases.flatMap((p) => (p as { tasks: unknown[] }).tasks) },
            };
          }
          cursorId = typeof cursor.parentId === "string" && cursor.parentId ? cursor.parentId : undefined;
          if (!cursorId) return; // reached session root on the active branch
        }
      }
    } finally {
      await fh.close();
    }
  } catch {
    /* An incomplete tail, branch boundary or inaccessible session has no authoritative state. */
  }
}

const ANTIGRAVITY_STEPS_SCAN_CHUNK_BYTES = 256 * 1024;
const ANTIGRAVITY_STEPS_SCAN_MAX_BYTES = 16 * 1024 * 1024;
const ANTIGRAVITY_STEPS_LINE_MAX_BYTES = 2 * 1024 * 1024;
const OVERSIZED_LINE_PROBE_BYTES = 4096;
const OVERSIZED_BOUNDARY_SEAM_BYTES = 64;
const MARKER_UPDATE_STEPS = Buffer.from("update_steps", "utf8");
const MARKER_CHECKPOINT = Buffer.from("CHECKPOINT", "utf8");
const MARKER_USER_INPUT = Buffer.from("USER_INPUT", "utf8");
const MARKER_SEAM_OVERLAP_BYTES =
  Math.max(MARKER_UPDATE_STEPS.length, MARKER_CHECKPOINT.length, MARKER_USER_INPUT.length) - 1;
const UNESCAPED_BOUNDARY_TYPE_RE = /[{,]\s*"type"\s*:\s*"(?:USER_INPUT|CHECKPOINT)"/;
const EMPTY_SCAN_BUF = Buffer.alloc(0);

function bufferHasAntigravityMarker(buf: Buffer): boolean {
  return (
    buf.indexOf(MARKER_UPDATE_STEPS) !== -1 ||
    buf.indexOf(MARKER_CHECKPOINT) !== -1 ||
    buf.indexOf(MARKER_USER_INPUT) !== -1
  );
}

/**
 * Extracts the top-level `"type"` string field from the head of a JSON object line without
 * parsing multi-megabyte payloads. Returns `undefined` if `"type"` does not appear within `head`.
 */
function extractTopLevelJsonType(head: string): string | undefined {
  let i = 0;
  const n = head.length;
  const skipWs = () => {
    while (i < n && (head[i] === " " || head[i] === "\t" || head[i] === "\r" || head[i] === "\n")) i += 1;
  };
  skipWs();
  if (i >= n || head[i] !== "{") return undefined;
  i += 1;

  const readString = (): string | undefined => {
    if (i >= n || head[i] !== '"') return undefined;
    i += 1;
    let out = "";
    while (i < n) {
      const ch = head[i]!;
      if (ch === "\\") {
        if (i + 1 >= n) return undefined;
        out += head[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    return undefined;
  };

  const skipValue = (): boolean => {
    skipWs();
    if (i >= n) return false;
    const ch = head[i]!;
    if (ch === '"') return readString() !== undefined;
    if (ch === "{" || ch === "[") {
      let depth = 0;
      let inStr = false;
      let esc = false;
      while (i < n) {
        const c = head[i]!;
        i += 1;
        if (inStr) {
          if (esc) esc = false;
          else if (c === "\\") esc = true;
          else if (c === '"') inStr = false;
        } else if (c === '"') {
          inStr = true;
        } else if (c === "{" || c === "[") {
          depth += 1;
        } else if (c === "}" || c === "]") {
          depth -= 1;
          if (depth === 0) return true;
        }
      }
      return false;
    }
    while (
      i < n &&
      head[i] !== "," &&
      head[i] !== "}" &&
      head[i] !== " " &&
      head[i] !== "\t" &&
      head[i] !== "\r" &&
      head[i] !== "\n"
    ) {
      i += 1;
    }
    return i < n;
  };

  while (i < n) {
    skipWs();
    if (i >= n || head[i] === "}") return undefined;
    const key = readString();
    if (key === undefined) return undefined;
    skipWs();
    if (i >= n || head[i] !== ":") return undefined;
    i += 1;
    skipWs();
    if (key === "type") return readString();
    if (!skipValue()) return undefined;
    skipWs();
    if (i < n && head[i] === ",") {
      i += 1;
      continue;
    }
    return undefined;
  }
  return undefined;
}

function bufferHasUnescapedBoundaryType(buf: Buffer): boolean {
  for (const marker of [MARKER_USER_INPUT, MARKER_CHECKPOINT]) {
    let idx = buf.indexOf(marker);
    while (idx !== -1) {
      const start = Math.max(0, idx - OVERSIZED_BOUNDARY_SEAM_BYTES);
      const end = Math.min(buf.length, idx + marker.length + 2);
      if (UNESCAPED_BOUNDARY_TYPE_RE.test(buf.toString("utf8", start, end))) {
        return true;
      }
      idx = buf.indexOf(marker, idx + marker.length);
    }
  }
  return false;
}

function seamHasUnescapedBoundaryType(left: Buffer, right: Buffer, seamBuf: Buffer): boolean {
  const leftTail = left.subarray(Math.max(0, left.length - OVERSIZED_BOUNDARY_SEAM_BYTES));
  const rightHead = right.subarray(0, Math.min(right.length, OVERSIZED_BOUNDARY_SEAM_BYTES));
  if (leftTail.length === 0 || rightHead.length === 0) return false;
  leftTail.copy(seamBuf, 0);
  rightHead.copy(seamBuf, leftTail.length);
  return bufferHasUnescapedBoundaryType(seamBuf.subarray(0, leftTail.length + rightHead.length));
}

/**
 * Reverse-tail scans an Antigravity session's `transcript_full.jsonl` (or `transcript.jsonl`)
 * for the latest `update_steps` tool call when the last update fell beyond the tail RPC window.
 * Strictly confined inside `<home>/.gemini`, refusing symlinks.
 */
export async function readAntigravityLatestStepsEvent(
  session: string,
  source: string | undefined,
  home = homedir(),
): Promise<ConvEvent | undefined> {
  if (!source || !/^(?:antigravity|agy):([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})$/.test(session)) return;
  const root = resolve(home, ".gemini");
  const expanded = resolve(source.startsWith("~/") ? join(home, source.slice(2)) : source);
  if (basename(expanded) !== "transcript.jsonl") return;
  try {
    const realRoot = await realpath(root);
    const realSource = await realpath(expanded);
    const normalizedRoot = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    if (realSource !== realRoot && !realSource.startsWith(normalizedRoot)) return;

    const fullCandidate = join(dirname(realSource), "transcript_full.jsonl");
    const candidates = [fullCandidate, realSource];
    for (const candidate of candidates) {
      let fh;
      try {
        const st = await lstat(candidate);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0) continue;
        fh = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const snap = await fh.stat();
        if (!snap.isFile() || snap.size <= 0) continue;

        type StepsScanOutcome =
          | { kind: "event"; event: ConvEvent }
          | { kind: "boundary" }
          | { kind: "continue" };

        const inspectLine = (line: string): StepsScanOutcome => {
          if (!line) return { kind: "continue" };
          const hasSteps = line.includes("update_steps");
          const hasBoundary = line.includes("CHECKPOINT") || line.includes("USER_INPUT");
          if (!hasSteps && !hasBoundary) return { kind: "continue" };
          let row: {
            type?: unknown;
            step_index?: unknown;
            created_at?: unknown;
            tool_calls?: Array<{ name?: unknown; args?: Record<string, unknown> }>;
          };
          try {
            row = JSON.parse(line) as typeof row;
          } catch {
            return { kind: "continue" };
          }
          if (!row || typeof row !== "object") return { kind: "continue" };
          if (row.type === "CHECKPOINT" || row.type === "USER_INPUT") {
            return { kind: "boundary" };
          }
          if (!hasSteps || !Array.isArray(row.tool_calls)) return { kind: "continue" };
          for (let j = row.tool_calls.length - 1; j >= 0; j -= 1) {
            const tc = row.tool_calls[j];
            if (!tc || typeof tc.name !== "string") continue;
            const norm = tc.name.toLowerCase().split(/[.:/]|__/).pop()?.replace(/_/g, "");
            if (norm !== "updatesteps") continue;
            const steps = tc.args?.steps;
            if (steps === undefined) continue;
            const stepIdx = typeof row.step_index === "number" && Number.isFinite(row.step_index) ? row.step_index : 0;
            const parsedTs = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
            const ts = Number.isFinite(parsedTs) ? parsedTs : snap.mtimeMs;
            const id = `s${stepIdx}:c${j}`;
            return {
              kind: "event",
              event: {
                id,
                session,
                ts,
                kind: "tool_call",
                name: "update_steps",
                call_id: `s${stepIdx}:${j}`,
                input: { steps },
              },
            };
          }
          return { kind: "continue" };
        };

        // Allocate ONE reusable chunk buffer and reusable tiny seam buffers per file scan to avoid per-iteration allocations.
        const chunkStorage = Buffer.allocUnsafe(Math.min(ANTIGRAVITY_STEPS_SCAN_CHUNK_BYTES, snap.size));
        const seamBuf = Buffer.allocUnsafe(MARKER_SEAM_OVERLAP_BYTES * 2);
        const oversizedSeamBuf = Buffer.allocUnsafe(OVERSIZED_BOUNDARY_SEAM_BYTES * 2);
        let cursor = snap.size;
        let scanned = 0;
        let carryBuf: Buffer = EMPTY_SCAN_BUF;
        let carryOversized = false;
        let oversizedSawBoundaryType = false;
        let oversizedHeadBuf: Buffer = EMPTY_SCAN_BUF;

        while (cursor > 0 && scanned < ANTIGRAVITY_STEPS_SCAN_MAX_BYTES) {
          const readLen = Math.min(chunkStorage.length, cursor);
          const readOff = cursor - readLen;
          const res = await fh.read(chunkStorage, 0, readLen, readOff);
          if (res.bytesRead <= 0) break;
          cursor = readOff;
          scanned += res.bytesRead;

          const chunkBuf = chunkStorage.subarray(0, res.bytesRead);
          const firstNl = chunkBuf.indexOf(0x0a);

          if (firstNl === -1) {
            if (carryOversized) {
              if (!oversizedSawBoundaryType) {
                if (bufferHasUnescapedBoundaryType(chunkBuf)) {
                  oversizedSawBoundaryType = true;
                } else if (oversizedHeadBuf.length > 0) {
                  oversizedSawBoundaryType = seamHasUnescapedBoundaryType(chunkBuf, oversizedHeadBuf, oversizedSeamBuf);
                }
              }
              oversizedHeadBuf =
                chunkBuf.length >= OVERSIZED_LINE_PROBE_BYTES
                  ? Buffer.from(chunkBuf.subarray(0, OVERSIZED_LINE_PROBE_BYTES))
                  : Buffer.concat([chunkBuf, oversizedHeadBuf]).subarray(0, OVERSIZED_LINE_PROBE_BYTES);
              if (cursor === 0) {
                const topType = extractTopLevelJsonType(oversizedHeadBuf.toString("utf8"));
                const isBoundary =
                  topType !== undefined
                    ? topType === "USER_INPUT" || topType === "CHECKPOINT"
                    : oversizedSawBoundaryType;
                carryOversized = false;
                oversizedSawBoundaryType = false;
                oversizedHeadBuf = EMPTY_SCAN_BUF;
                if (isBoundary) return undefined;
              }
            } else if (cursor === 0) {
              const fullLine = carryBuf.length > 0 ? Buffer.concat([chunkBuf, carryBuf]) : chunkBuf;
              if (bufferHasAntigravityMarker(fullLine)) {
                const outcome = inspectLine(fullLine.toString("utf8"));
                if (outcome.kind === "boundary") return undefined;
                if (outcome.kind === "event") return outcome.event;
              }
              carryBuf = EMPTY_SCAN_BUF;
            } else if (chunkBuf.length + carryBuf.length > ANTIGRAVITY_STEPS_LINE_MAX_BYTES) {
              // Oversized line (>2 MiB, e.g. USER_INPUT with inline base64 image or large CHECKPOINT):
              // drop the body to bound memory, but preserve boundary detection until its head is reached.
              oversizedSawBoundaryType =
                bufferHasUnescapedBoundaryType(carryBuf) ||
                bufferHasUnescapedBoundaryType(chunkBuf) ||
                (carryBuf.length > 0 && seamHasUnescapedBoundaryType(chunkBuf, carryBuf, oversizedSeamBuf));
              oversizedHeadBuf =
                chunkBuf.length >= OVERSIZED_LINE_PROBE_BYTES
                  ? Buffer.from(chunkBuf.subarray(0, OVERSIZED_LINE_PROBE_BYTES))
                  : Buffer.concat([chunkBuf, carryBuf]).subarray(0, OVERSIZED_LINE_PROBE_BYTES);
              carryOversized = true;
              carryBuf = EMPTY_SCAN_BUF;
            } else {
              carryBuf = carryBuf.length > 0 ? Buffer.concat([chunkBuf, carryBuf]) : Buffer.from(chunkBuf);
            }
            continue;
          }

          const lastNl = chunkBuf.lastIndexOf(0x0a);
          const wasCarryOversized = carryOversized;
          if (carryOversized) {
            const trailingBuf = chunkBuf.subarray(lastNl + 1);
            if (!oversizedSawBoundaryType) {
              if (trailingBuf.length > 0 && bufferHasUnescapedBoundaryType(trailingBuf)) {
                oversizedSawBoundaryType = true;
              } else if (trailingBuf.length > 0 && oversizedHeadBuf.length > 0) {
                oversizedSawBoundaryType = seamHasUnescapedBoundaryType(
                  trailingBuf,
                  oversizedHeadBuf,
                  oversizedSeamBuf,
                );
              }
            }
            const headBuf =
              trailingBuf.length >= OVERSIZED_LINE_PROBE_BYTES
                ? trailingBuf.subarray(0, OVERSIZED_LINE_PROBE_BYTES)
                : trailingBuf.length > 0 && oversizedHeadBuf.length > 0
                  ? Buffer.concat([trailingBuf, oversizedHeadBuf]).subarray(0, OVERSIZED_LINE_PROBE_BYTES)
                  : trailingBuf.length > 0
                    ? trailingBuf
                    : oversizedHeadBuf;
            const topType = extractTopLevelJsonType(headBuf.toString("utf8"));
            const isBoundary =
              topType !== undefined
                ? topType === "USER_INPUT" || topType === "CHECKPOINT"
                : oversizedSawBoundaryType;
            carryOversized = false;
            oversizedSawBoundaryType = false;
            oversizedHeadBuf = EMPTY_SCAN_BUF;
            if (isBoundary) return undefined;
          }

          const chunkHasMarker = bufferHasAntigravityMarker(chunkBuf);

          if (chunkHasMarker || (!wasCarryOversized && carryBuf.length > 0)) {
            if (!wasCarryOversized) {
              const trailingBuf = chunkBuf.subarray(lastNl + 1);

              // Inspect the boundary-straddling line (`trailingBuf + carryBuf`) first (newest line in this chunk).
              let pieceCHasMarker = false;
              if (carryBuf.length > 0) {
                if (bufferHasAntigravityMarker(carryBuf)) {
                  pieceCHasMarker = true;
                } else if (trailingBuf.length > 0) {
                  if (chunkHasMarker && bufferHasAntigravityMarker(trailingBuf)) {
                    pieceCHasMarker = true;
                  } else {
                    const leftTail = trailingBuf.subarray(Math.max(0, trailingBuf.length - MARKER_SEAM_OVERLAP_BYTES));
                    const rightHead = carryBuf.subarray(0, Math.min(carryBuf.length, MARKER_SEAM_OVERLAP_BYTES));
                    leftTail.copy(seamBuf, 0);
                    rightHead.copy(seamBuf, leftTail.length);
                    pieceCHasMarker = bufferHasAntigravityMarker(seamBuf.subarray(0, leftTail.length + rightHead.length));
                  }
                }
              } else if (trailingBuf.length > 0 && chunkHasMarker && bufferHasAntigravityMarker(trailingBuf)) {
                pieceCHasMarker = true;
              }

              if (pieceCHasMarker) {
                const pieceC =
                  trailingBuf.length > 0 && carryBuf.length > 0
                    ? Buffer.concat([trailingBuf, carryBuf])
                    : trailingBuf.length > 0
                      ? trailingBuf
                      : carryBuf;
                const outcome = inspectLine(pieceC.toString("utf8"));
                if (outcome.kind === "boundary") return undefined;
                if (outcome.kind === "event") return outcome.event;
              }
            }

            if (chunkHasMarker) {
              // Walk complete lines strictly inside `chunkBuf` backwards, decoding only lines matching an ASCII marker.
              let lineEnd = lastNl;
              while (lineEnd > firstNl) {
                const prevNl = chunkBuf.lastIndexOf(0x0a, lineEnd - 1);
                const lineBuf = chunkBuf.subarray(prevNl + 1, lineEnd);
                if (lineBuf.length > 0 && bufferHasAntigravityMarker(lineBuf)) {
                  const outcome = inspectLine(lineBuf.toString("utf8"));
                  if (outcome.kind === "boundary") return undefined;
                  if (outcome.kind === "event") return outcome.event;
                }
                lineEnd = prevNl;
              }

              if (cursor === 0 && firstNl > 0) {
                const leadBuf = chunkBuf.subarray(0, firstNl);
                if (bufferHasAntigravityMarker(leadBuf)) {
                  const outcome = inspectLine(leadBuf.toString("utf8"));
                  if (outcome.kind === "boundary") return undefined;
                  if (outcome.kind === "event") return outcome.event;
                }
              }
            }
          }

          if (cursor > 0 && firstNl > 0 && firstNl <= ANTIGRAVITY_STEPS_LINE_MAX_BYTES) {
            carryBuf = Buffer.from(chunkBuf.subarray(0, firstNl));
          } else {
            carryBuf = EMPTY_SCAN_BUF;
          }
        }
        if (carryOversized && oversizedSawBoundaryType) return undefined;
      } catch {
        continue;
      } finally {
        await fh?.close().catch(() => {});
      }
    }
  } catch {
    /* Missing or inaccessible transcript */
  }
}
