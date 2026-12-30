import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { SubSession } from "@herdr-pocket/protocol";
import { cleanTitle } from "./util.ts";

// Fetch parent tool metadata once per roster. Keep memory proportional to the
// roster rather than retaining event bodies, terminal output or model reasoning.
const PARENT_PAGE = 256;
const PARENT_PAGES = 4;
const MAX_FIELD_BYTES = 8192;
const PARENT_CACHE = 32;
const CONCURRENT_PARENTS = 4;
const PREVIEW_CHARS = 300; // same preview limit as UnifloAdapter.toSubSession
const ROLE_CHARS = 96;
type Identity = Pick<SubSession, "role" | "preview" | "parentCall">;
type Metadata = Map<string, Identity>;
type Page = { events?: unknown[]; next_before?: string | number | null };
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const parse = (v: string) => { try { return JSON.parse(v) as unknown; } catch { return undefined; } };
const role = (v: unknown) => {
  const name = typeof v === "string" ? cleanTitle(v)?.slice(0, ROLE_CHARS) : undefined;
  return name && !/^@?self$/i.test(name) ? name : undefined;
};
const preview = (v: unknown) => typeof v === "string" ? v.replace(/<\/?[\w-]+[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS) || undefined : undefined;
const sessionId = (v: unknown) => typeof v === "string" && v ? `antigravity:${v.replace(/^antigravity:/, "")}` : undefined;

/** Extract just the JSON object at the start of an Antigravity tool result.
 * It may be followed by human instructions. Do not search prose for arbitrary IDs. */
function body(raw: string, roster: boolean): unknown {
  const text = raw.trim().replace(/^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?[ \r\n]*)+/, "").replace(roster ? /^You have \d+ active subagent\(s\):\s*/i : /^Created the following subagent:\s*/i, "");
  if (!text.startsWith(roster ? "[" : "{")) return;
  return parse(text.slice(0, text.lastIndexOf(roster ? "]" : "}") + 1));
}

// Keep the same line limit as UnifloAdapter. Streaming bounds the live payload
// to one line per reader, even for long-running sessions with large tool results.
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** Bounded yield cadence & wall-clock budget so large Antigravity transcripts never block the Node event loop. */
const HISTORY_YIELD_LINES = 64;
const HISTORY_READ_BUDGET_MS = 120;
/** Negative/partial cache TTL (ms) when a child lacks `role`/`parentCall` and local transcript stat has not changed. */
const PARTIAL_CACHE_TTL_MS = 15_000;
const MAX_PENDING_CALLS = 256;
const REWRITTEN_STEPS = 64; // Uniflo Antigravity Links.assigned ring size
const NON_RESULTS = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE', 'CHECKPOINT', 'CONVERSATION_HISTORY', 'DIRECTORY_RULES', 'EPHEMERAL_MESSAGE']);
type Invocation = { name: string; id: string; identity?: Identity };

function assignment(value: unknown, parentCall: string): Identity | undefined {
  const input = typeof value === 'string' ? parse(value) : value;
  if (!obj(input)) return;
  const assigned = role(input.Role) ?? role(input.role) ?? role(input.TypeName);
  const task = preview(input.Prompt ?? input.prompt);
  if (assigned || task) return { role: assigned, preview: task, parentCall };
}

/** Follow Uniflo's call numbering, including non-worker calls, canceled planners
 * and rewritten results. The join to a child always requires its exact ID. */
function historyReader(wanted: Set<string>) {
  const metadata: Metadata = new Map();
  let plannerMax = -1;
  let pending: Invocation[] = [];
  const assigned = new Map<number, Invocation | undefined>();
  function read(record: unknown): boolean {
    if (!obj(record) || typeof record.type !== 'string' || !Number.isSafeInteger(record.step_index)) return false;
    const step = record.step_index as number;
    if (record.type === 'PLANNER_RESPONSE') {
      const prefix = `s${step}:`;
      // Antigravity starts the next planner after completing or abandoning the
      // previous batch. Some older logs omit results for abandoned calls.
      if (step > plannerMax) pending = [];
      if (record.status === 'CANCELED' || record.status === 'CANCELLED') {
        pending = pending.filter(call => !call.id.startsWith(prefix));
      } else if (step > plannerMax && Array.isArray(record.tool_calls)) {
        for (const [i, tool] of record.tool_calls.entries()) {
          if (pending.length >= MAX_PENDING_CALLS || !obj(tool) || typeof tool.name !== 'string') return false;
          const id = `${prefix}${i}`;
          pending.push({ name: tool.name, id, identity: tool.name === 'invoke_subagent' ? assignment(tool.args, id) : undefined });
        }
      }
      plannerMax = Math.max(step, plannerMax);
      return true;
    }
    if (!record.type || NON_RESULTS.has(record.type)) return true;
    if (!assigned.has(step)) {
      assigned.set(step, pending.shift());
      if (assigned.size > REWRITTEN_STEPS) assigned.delete(assigned.keys().next().value!);
    }
    const call = assigned.get(step);
    if (!call || record.status !== 'DONE' || record.source !== 'MODEL' || record.type !== 'GENERIC' ||
        (typeof record.exit_code === 'number' && record.exit_code !== 0) || typeof record.content !== 'string') return true;
    if (call.name === 'invoke_subagent' && call.identity) {
      const result = body(record.content, false);
      const key = obj(result) && sessionId(result.conversationId);
      if (key && wanted.has(key)) {
        const prev = metadata.get(key);
        if (prev?.parentCall && prev.parentCall !== call.id) return false;
        metadata.set(key, call.identity);
      }
    }
    return true;
  }
  return { read, metadata };
}

async function readHistory(
  parent: string,
  source: string,
  wanted: Set<string>,
): Promise<{ metadata: Metadata; statSig: string } | undefined> {
  const id = parent.slice('antigravity:'.length);
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !isAbsolute(source)) return;
  const root = join(homedir(), '.gemini');
  const suffix = join('brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const rel = relative(root, source);
  if (rel.startsWith('..') || isAbsolute(rel) || !(rel === suffix || rel.endsWith(sep + suffix))) return;
  const canonical = await realpath(source);
  if (canonical !== join(await realpath(root), rel)) return;
  const before = await lstat(canonical);
  if (!before.isFile() || before.size > MAX_HISTORY_BYTES || !before.size) return;
  const statSig = `${before.ino}:${before.mtimeMs}:${before.size}`;
  const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() || stat.size > MAX_HISTORY_BYTES) return;
    const reader = historyReader(wanted);
    const pieces: Buffer[] = [];
    let size = 0;
    let linesSinceYield = 0;
    const deadline = performance.now() + HISTORY_READ_BUDGET_MS;
    for await (const block of file.createReadStream({ autoClose: false, end: stat.size - 1 })) {
      const bytes = block as Buffer;
      for (let start = 0; start < bytes.length;) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        size += part.length;
        // Never continue pairing across an unreadable gap in the call queue.
        if (size > MAX_LINE_BYTES) return { metadata: reader.metadata, statSig };
        if (end < 0) { pieces.push(part); break; }
        if (size) {
          const line = pieces.length ? Buffer.concat([...pieces, part], size) : part;
          if (!reader.read(parse(line.toString('utf8')))) return { metadata: reader.metadata, statSig };
          linesSinceYield += 1;
          if (linesSinceYield >= HISTORY_YIELD_LINES) {
            linesSinceYield = 0;
            if (performance.now() >= deadline) return { metadata: reader.metadata, statSig };
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        pieces.length = size = 0;
        start = end + 1;
      }
      if (reader.metadata.size === wanted.size || performance.now() >= deadline) break;
    }
    if (size && reader.metadata.size < wanted.size && performance.now() < deadline && !reader.read(parse(Buffer.concat(pieces, size).toString('utf8')))) {
      return { metadata: reader.metadata, statSig };
    }
    return { metadata: reader.metadata, statSig };
  } finally { await file.close(); }
}

async function statSourceSig(source: string | undefined): Promise<string | undefined> {
  if (!source || !isAbsolute(source)) return undefined;
  try {
    const st = await lstat(source);
    return st.isFile() ? `${st.ino}:${st.mtimeMs}:${st.size}` : undefined;
  } catch {
    return undefined;
  }
}

export class AntigravityWorkerIdentity {
  private cache = new Map<string, { children: string; complete: boolean; statSig?: string; at: number; metadata: Metadata }>();
  private pending = new Map<string, { signature: string; result: Promise<{ metadata: Metadata; statSig?: string }> }>();
  private waiting: Array<(acquired: boolean) => void> = [];
  private readers = 0;
  private generation = 0;

  clear() {
    this.generation++;
    this.cache.clear();
    this.pending.clear();
    for (const wake of this.waiting.splice(0)) wake(false);
  }

  private async readWhenReady<T>(generation: number, read: () => Promise<T>, empty: T): Promise<T> {
    if (this.readers >= CONCURRENT_PARENTS) {
      const acquired = await new Promise<boolean>(resolve => this.waiting.push(resolve));
      if (!acquired) return empty;
    } else {
      this.readers++;
    }
    try {
      if (generation !== this.generation) return empty;
      const result = await read();
      return generation === this.generation ? result : empty;
    } finally {
      const next = this.waiting.shift();
      if (next) next(true); // Hand the slot directly to the next distinct parent.
      else this.readers--;
    }
  }

  async enrich(parent: string, rows: SubSession[], get: (path: string) => Promise<Page>, getSource?: () => Promise<string | undefined>): Promise<SubSession[]> {
    if (!parent.startsWith("antigravity:") || !rows.length) return rows;
    const local = rows.filter(r => r.parent === parent && r.key.startsWith("antigravity:") && r.key !== parent);
    if (!local.length) return [];
    const signature = JSON.stringify(local.map(c => [c.key, c.parentCall]).sort());
    const generation = this.generation;
    let metadata: Metadata | undefined;
    while (generation === this.generation) {
      const cached = this.cache.get(parent);
      if (cached?.children === signature) {
        if (cached.complete) {
          metadata = cached.metadata;
          break;
        }
        const now = Date.now();
        if (cached.statSig && now - cached.at < PARTIAL_CACHE_TTL_MS) {
          // For partial/negative local transcript caches, reuse only while the local transcript stat signature is unchanged.
          const currentSource = await getSource?.().catch(() => undefined);
          const currentSig = currentSource ? await statSourceSig(currentSource) : undefined;
          if (currentSig && currentSig === cached.statSig) {
            metadata = cached.metadata;
            break;
          }
        }
      }
      const current = this.pending.get(parent);
      if (current) {
        const result = await current.result.catch(() => undefined);
        if (current.signature !== signature) continue;
        metadata = result?.metadata;
        break;
      }
      // Keep at most one cache's worth of running + queued parent reads. At
      // capacity apply backpressure to callers, then recheck deduplication.
      if (this.pending.size >= PARENT_CACHE) {
        await this.pending.values().next().value!.result.catch(() => undefined);
        continue;
      }
      const result = this.readWhenReady(generation, () => this.collect(parent, local, get, getSource), { metadata: new Map() });
      this.pending.set(parent, { signature, result });
      try {
        const collected = await result.catch(() => undefined);
        const snapshot = collected?.metadata;
        metadata = snapshot;
        if (snapshot && generation === this.generation) {
          const complete = local.every(child => {
            const match = snapshot.get(child.key);
            return Boolean(match?.role && match.parentCall && (!child.parentCall || child.parentCall === match.parentCall));
          });
          this.cache.delete(parent);
          this.cache.set(parent, { children: signature, complete, statSig: collected?.statSig, at: Date.now(), metadata: snapshot });
          if (this.cache.size > PARENT_CACHE) this.cache.delete(this.cache.keys().next().value!);
        }
      } finally {
        if (this.pending.get(parent)?.result === result) this.pending.delete(parent);
      }
      break;
    }
    return local.map(row => {
      const hit = metadata?.get(row.key);
      const identity = row.parentCall && hit?.parentCall && row.parentCall !== hit.parentCall ? undefined : hit;
      const label = role(row.role) ?? identity?.role;
      const title = role(row.title) ? row.title : label;
      return { ...row, title, role: label, parentCall: row.parentCall ?? identity?.parentCall, preview: row.preview || identity?.preview };
    });
  }

  private async collect(parent: string, children: SubSession[], get: (path: string) => Promise<Page>, getSource?: () => Promise<string | undefined>): Promise<{ metadata: Metadata; statSig?: string }> {
    const wanted = new Set(children.map(r => r.key));
    const calls = new Map<string, Identity>();
    const links = new Map<string, string>();
    const source = await getSource?.().catch(() => undefined);
    const history = source ? await readHistory(parent, source, wanted).catch(() => undefined) : undefined;
    const roster = history?.metadata || new Map<string, Identity>();
    const statSig = history?.statSig ?? (source ? await statSourceSig(source) : undefined);
    if (children.every(c => roster.get(c.key)?.role)) return { metadata: roster, statSig };
    const invalid = new Set<string>();
    const link = (key: string, call: string) => {
      if (links.has(key) && links.get(key) !== call) invalid.add(key);
      else links.set(key, call);
    };
    for (const c of children) if (c.parentCall) link(c.key, c.parentCall);
    const url = `/v1/sessions/${encodeURIComponent(parent)}/events`;
    const q = new URLSearchParams({ limit: String(PARENT_PAGE), max_text: String(MAX_FIELD_BYTES) });
    for (let i = 0; i < PARENT_PAGES; i++) {
      const page = await get(`${url}?${q}`).catch(() => undefined);
      if (!page) break;
      for (const e of page.events ?? []) {
        if (!obj(e) || e.session !== parent || e.partial || e.is_error) continue;
        if (e.kind === "tool_call" && e.name === "invoke_subagent" && typeof e.call_id === "string" && e.call_id) {
          const identity = assignment(e.input, e.call_id);
          if (identity) calls.set(e.call_id, identity);
        }
        if (e.kind !== "tool_result" || typeof e.output !== "string") continue;
        if (e.name === "invoke_subagent" && typeof e.call_id === "string" && e.call_id) {
          const result = body(e.output, false);
          const key = obj(result) && sessionId(result.conversationId);
          if (key && wanted.has(key)) link(key, e.call_id);
        } else if (e.name === "manage_subagents") {
          const list = body(e.output, true);
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (!obj(item)) continue;
            const key = sessionId(item.conversationId);
            const assigned = role(item.role);
            if (key && wanted.has(key) && assigned && !roster.has(key)) roster.set(key, { role: assigned });
          }
        }
      }
      if ([...wanted].every(key => calls.has(links.get(key) ?? ""))) break;
      if (page.next_before == null || String(page.next_before) === q.get("before")) break;
      q.set("before", String(page.next_before));
    }
    for (const [key, call] of links) {
      const task = calls.get(call);
      if (task && !invalid.has(key)) roster.set(key, { ...task, role: task.role ?? roster.get(key)?.role });
    }
    return { metadata: roster, statSig };
  }
}
