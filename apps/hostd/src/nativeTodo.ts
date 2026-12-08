import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, relative, sep } from "node:path";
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
      if (!st.isFile()) return;
      const header = Buffer.alloc(Math.min(st.size, 4096));
      const got = await fh.read(header, 0, header.length, 0);
      const first = JSON.parse(header.toString("utf8", 0, got.bytesRead).split("\n")[0]!);
      if (first.type !== "session" || first.id !== m[2]) return;
      const offset = Math.max(0, st.size - MAX_NATIVE_BYTES),
        buf = Buffer.alloc(st.size - offset);
      const tail = await fh.read(buf, 0, buf.length, offset);
      if (tail.bytesRead !== buf.length) return;
      const lines = buf.toString("utf8").trimEnd().split("\n");
      if (offset) lines.shift();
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
      let cursor: Entry | undefined;
      for (const line of lines) {
        const e = JSON.parse(line) as Entry;
        if (e.type !== "session" && e.id) {
          entries.set(e.id, e);
          cursor = e;
        }
      }
      while (cursor) {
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
          if (!phases.every((p) => p && Array.isArray(p.tasks))) return;
          const stamp = Date.parse(cursor.timestamp ?? "");
          if (!Number.isFinite(stamp)) return;
          return {
            id: cursor.id,
            session,
            ts: stamp,
            kind: "tool_call",
            name: "todo.phases.TodoWrite",
            call_id: cursor.id,
            input: { todos: phases.flatMap((p) => p.tasks) },
          };
        }
        entries.delete(cursor.id);
        cursor = cursor.parentId ? entries.get(cursor.parentId) : undefined;
      }
    } finally {
      await fh.close();
    }
  } catch {
    /* An incomplete tail, branch boundary or inaccessible session has no authoritative state. */
  }
}
