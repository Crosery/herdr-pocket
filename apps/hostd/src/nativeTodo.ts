import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, relative, sep } from "node:path";
import type { ConvEvent } from "@herdr-pocket/protocol";

// User-owned harness state only. Never read cwd/task.md, another worker's todo file, or arbitrary paths.
const MAX_NATIVE_BYTES = 128 * 1024;
export function markdownTasks(markdown: string) {
  return markdown.split(/\r?\n/).flatMap((line) => {
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX/~-])\]\s+(.+?)\s*$/.exec(line);
    if (!m) return [];
    return [
      {
        content: m[2]!,
        status: /x/i.test(m[1]!) ? "completed" : m[1] === "/" ? "in_progress" : m[1] === " " ? "pending" : "cancelled",
      },
    ];
  });
}
export async function nativeTodoEvent(session: string, home = homedir()): Promise<ConvEvent | undefined> {
  const m = /^(claude|claude-code|antigravity|agy):([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})$/.exec(session);
  if (!m) return;
  const id = m[2]!,
    claude = m[1]!.startsWith("claude");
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
      const header = Buffer.alloc(Math.min(st.size, 4096));
      const got = await fh.read(header, 0, header.length, 0);
      const first = JSON.parse(header.toString("utf8", 0, got.bytesRead).split("\n")[0]!);
      if (!first || typeof first !== "object" || first.type !== "session" || first.id !== m[2]) return;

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
      let carry = "";

      while (filePos > 0 && scanned < OMP_PLAN_SCAN_MAX_BYTES) {
        const readLen = Math.min(OMP_PLAN_SCAN_CHUNK_BYTES, filePos);
        const readOff = filePos - readLen;
        const buf = Buffer.allocUnsafe(readLen);
        const res = await fh.read(buf, 0, readLen, readOff);
        if (res.bytesRead <= 0) break;
        filePos = readOff;
        scanned += res.bytesRead;

        const text = buf.toString("utf8", 0, res.bytesRead) + carry;
        const lines = text.split("\n");
        carry = filePos > 0 ? (lines.shift() ?? "") : "";
        if (carry.length > OMP_PLAN_LINE_MAX_BYTES) carry = "";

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
          if (e.type !== "session" && typeof e.id === "string" && e.id) {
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

        let cursor = snap.size;
        let scanned = 0;
        let carry = "";
        while (cursor > 0 && scanned < ANTIGRAVITY_STEPS_SCAN_MAX_BYTES) {
          const readLen = Math.min(ANTIGRAVITY_STEPS_SCAN_CHUNK_BYTES, cursor);
          const readOff = cursor - readLen;
          const buf = Buffer.allocUnsafe(readLen);
          const res = await fh.read(buf, 0, readLen, readOff);
          if (res.bytesRead <= 0) break;
          cursor = readOff;
          scanned += res.bytesRead;

          const text = buf.toString("utf8", 0, res.bytesRead) + carry;
          const parts = text.split("\n");
          carry = cursor > 0 ? (parts.shift() ?? "") : "";
          if (carry.length > ANTIGRAVITY_STEPS_LINE_MAX_BYTES) carry = "";

          for (let i = parts.length - 1; i >= 0; i -= 1) {
            const line = parts[i];
            if (!line || !line.includes("update_steps")) continue;
            let row: {
              step_index?: unknown;
              created_at?: unknown;
              tool_calls?: Array<{ name?: unknown; args?: Record<string, unknown> }>;
            };
            try {
              row = JSON.parse(line) as typeof row;
            } catch {
              continue;
            }
            if (!Array.isArray(row.tool_calls)) continue;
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
                id,
                session,
                ts,
                kind: "tool_call",
                name: "update_steps",
                call_id: `s${stepIdx}:${j}`,
                input: { steps },
              };
            }
          }
        }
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
