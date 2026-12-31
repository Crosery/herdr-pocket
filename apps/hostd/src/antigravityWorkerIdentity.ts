import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  classifySubSessionKind,
  resolveAntigravitySwarmRosterName,
  sanitizeSwarmRosterName,
  type SubSession,
  type SubSessionKind,
} from "@herdr-pocket/protocol";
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
const MAX_MEMBERS_JSON_BYTES = 2 * 1024 * 1024;
const CHILD_HEAD_PROBE_BYTES = 4096;
const MEMBERS_SYNC_CACHE_MAX = 64;
const MEMBERS_SYNC_NEGATIVE_TTL_MS = 2_000;
const SOURCE_MISS_TTL_MS = 5_000;
const SWARM_BOARD_ASSIGNMENT_MARKER = "recorded on the board as #";
const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

type Identity = Pick<SubSession, "role" | "preview" | "parentCall" | "kind" | "swarmRosterName">;
type Metadata = Map<string, Identity>;
type Page = { events?: unknown[]; next_before?: string | number | null };
const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const parse = (v: string) => { try { return JSON.parse(v) as unknown; } catch { return undefined; } };

/** Antigravity transcripts serialize individual tool arg values as JSON strings (`"\"qa\""`); unwrap safely. */
export function unwrapAntigravityArgString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const decoded = parse(trimmed);
    if (typeof decoded === "string") return decoded;
  }
  return v;
}

const rawRole = (v: unknown): string | undefined => {
  const unwrapped = unwrapAntigravityArgString(v);
  return typeof unwrapped === "string" ? cleanTitle(unwrapped)?.slice(0, ROLE_CHARS) : undefined;
};
const role = (v: unknown): string | undefined => {
  const name = rawRole(v);
  return name && !/^@?self$/i.test(name) ? name : undefined;
};
const preview = (v: unknown): string | undefined => {
  const unwrapped = unwrapAntigravityArgString(v);
  return typeof unwrapped === "string"
    ? unwrapped.replace(/<\/?[\w-]+[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS) || undefined
    : undefined;
};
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
/** Negative/partial cache TTL (ms) when a child lacks complete identity and local transcript stat has not changed. */
const PARTIAL_CACHE_TTL_MS = 15_000;
const MAX_PENDING_CALLS = 256;
const REWRITTEN_STEPS = 64; // Uniflo Antigravity Links.assigned ring size
const NON_RESULTS = new Set(['USER_INPUT', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE', 'CHECKPOINT', 'CONVERSATION_HISTORY', 'DIRECTORY_RULES', 'EPHEMERAL_MESSAGE']);
type Invocation = { name: string; id: string; identity?: Identity };

function subagentAssignment(value: unknown, parentCall: string): Identity | undefined {
  const input = typeof value === 'string' ? parse(value) : value;
  if (!obj(input)) return;
  const assigned = role(input.Role) ?? role(input.role) ?? role(input.TypeName) ?? role(input.typeName);
  const task = preview(input.Prompt ?? input.prompt);
  return { kind: "subagent", ...(assigned ? { role: assigned } : {}), ...(task ? { preview: task } : {}), parentCall };
}

function swarmAddAssignment(value: unknown, parentCall: string): Identity | undefined {
  const input = typeof value === 'string' ? parse(value) : value;
  if (!obj(input)) return;
  const action = unwrapAntigravityArgString(input.action)?.trim().toLowerCase();
  if (action !== "add") return;
  const rosterName = sanitizeSwarmRosterName(unwrapAntigravityArgString(input.name));
  const task = preview(input.brief);
  return {
    kind: "swarm_worker",
    ...(rosterName ? { swarmRosterName: rosterName, role: rosterName } : {}),
    ...(task ? { preview: task } : {}),
    parentCall,
  };
}

function parseSwarmAddResult(raw: string): Array<{ key: string; rosterName?: string }> {
  const result = body(raw, false);
  if (!obj(result)) return [];
  const out: Array<{ key: string; rosterName?: string }> = [];
  const pushOne = (cid: unknown, name: unknown) => {
    const key = sessionId(cid);
    if (!key) return;
    const rosterName = sanitizeSwarmRosterName(typeof name === "string" ? name : undefined) ?? undefined;
    out.push({ key, rosterName });
  };
  if (typeof result.conversation_id === "string" || typeof result.conversationId === "string") {
    pushOne(result.conversation_id ?? result.conversationId, result.name);
  }
  if (Array.isArray(result.workers)) {
    for (const item of result.workers) {
      if (obj(item)) pushOne(item.conversation_id ?? item.conversationId, item.name);
    }
  }
  return out;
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
          const toolName = tool.name.replace(/^default_api:/, "");
          const identity =
            toolName === 'invoke_subagent'
              ? subagentAssignment(tool.args, id)
              : toolName === 'swarm'
                ? swarmAddAssignment(tool.args, id)
                : undefined;
          pending.push({ name: toolName, id, identity });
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
    } else if (call.name === 'swarm' && call.identity) {
      for (const added of parseSwarmAddResult(record.content)) {
        if (!wanted.has(added.key)) continue;
        const roster = added.rosterName ?? call.identity.swarmRosterName;
        metadata.set(added.key, {
          ...call.identity,
          kind: "swarm_worker",
          ...(roster ? { swarmRosterName: roster, role: roster } : {}),
        });
      }
    }
    return true;
  }
  return { read, metadata };
}

function defaultGeminiRoot(): string {
  return join(homedir(), ".gemini");
}

/** Verifies `source` is `<geminiRoot>/.../brain/<id>/.system_generated/logs/transcript.jsonl` and returns canonical paths. */
async function resolveLocalBrainPaths(
  sessionKey: string,
  source: string | undefined,
  geminiRoot: string,
): Promise<{ canonicalTranscript: string; systemGenDir: string; brainDir: string; canonicalRoot: string } | undefined> {
  if (!source || !sessionKey.startsWith("antigravity:")) return undefined;
  const resolvedSource = expandHome(source);
  if (!isAbsolute(resolvedSource)) return undefined;
  const id = sessionKey.slice("antigravity:".length);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
  const suffix = join("brain", id, ".system_generated", "logs", "transcript.jsonl");
  const rel = relative(geminiRoot, resolvedSource);
  if (rel.startsWith("..") || isAbsolute(rel) || !(rel === suffix || rel.endsWith(sep + suffix))) return undefined;
  try {
    const [canonicalRoot, canonicalTranscript] = await Promise.all([realpath(geminiRoot), realpath(resolvedSource)]);
    if (canonicalTranscript !== join(canonicalRoot, rel)) return undefined;
    const systemGenDir = dirname(dirname(canonicalTranscript));
    const brainDir = dirname(dirname(systemGenDir));
    return { canonicalTranscript, systemGenDir, brainDir, canonicalRoot };
  } catch {
    return undefined;
  }
}

function parseMembersJsonPayload(raw: string): Map<string, string> {
  const parsed = parse(raw);
  const workers = new Map<string, string>();
  if (!obj(parsed) || !obj(parsed.members)) return workers;
  for (const [memberName, entry] of Object.entries(parsed.members)) {
    if (!obj(entry)) continue;
    const memberRole = typeof entry.role === "string" ? entry.role.trim().toLowerCase() : "";
    if (memberRole !== "worker") continue;
    const key = sessionId(entry.conversation_id ?? entry.conversationId);
    const roster = sanitizeSwarmRosterName(memberName);
    if (key && roster) workers.set(key, roster);
  }
  return workers;
}

/** Reads `<brain>/<parentId>/.system_generated/swarm/members.json` when verified inside `geminiRoot`. */
async function readSwarmMembersAsync(
  parent: string,
  source: string | undefined,
  geminiRoot: string,
): Promise<{ localVerified: boolean; found: boolean; workers: Map<string, string>; statSig?: string; brainDir?: string; canonicalRoot?: string }> {
  const paths = await resolveLocalBrainPaths(parent, source, geminiRoot);
  if (!paths) return { localVerified: false, found: false, workers: new Map() };
  const membersPath = join(paths.systemGenDir, "swarm", "members.json");
  try {
    const st = await lstat(membersPath);
    if (!st.isFile() || st.size > MAX_MEMBERS_JSON_BYTES) {
      return { localVerified: true, found: false, workers: new Map(), brainDir: paths.brainDir, canonicalRoot: paths.canonicalRoot };
    }
    const canonicalMembers = await realpath(membersPath);
    const relMembers = relative(paths.canonicalRoot, canonicalMembers);
    if (relMembers.startsWith("..") || isAbsolute(relMembers)) {
      return { localVerified: true, found: false, workers: new Map(), brainDir: paths.brainDir, canonicalRoot: paths.canonicalRoot };
    }
    const raw = await readFile(canonicalMembers, "utf8");
    return {
      localVerified: true,
      found: true,
      workers: parseMembersJsonPayload(raw),
      statSig: `m:${st.ino}:${st.mtimeMs}:${st.size}`,
      brainDir: paths.brainDir,
      canonicalRoot: paths.canonicalRoot,
    };
  } catch {
    return { localVerified: true, found: false, workers: new Map(), brainDir: paths.brainDir, canonicalRoot: paths.canonicalRoot };
  }
}

/** Reads the first 4 KiB of a local child `transcript.jsonl` to detect the Swarm board assignment header. */
async function probeChildTranscriptKind(
  childKey: string,
  brainDir: string,
  canonicalRoot: string,
): Promise<SubSessionKind | undefined> {
  if (!childKey.startsWith("antigravity:")) return undefined;
  const childId = childKey.slice("antigravity:".length);
  if (!/^[a-zA-Z0-9_-]+$/.test(childId)) return undefined;
  const candidate = join(brainDir, childId, ".system_generated", "logs", "transcript.jsonl");
  try {
    const st = await lstat(candidate);
    if (!st.isFile()) return undefined;
    const canonical = await realpath(candidate);
    const rel = relative(canonicalRoot, canonical);
    if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const buf = Buffer.allocUnsafe(CHILD_HEAD_PROBE_BYTES);
      const { bytesRead } = await handle.read(buf, 0, CHILD_HEAD_PROBE_BYTES, 0);
      if (bytesRead <= 0) return "subagent";
      const head = buf.subarray(0, bytesRead).toString("utf8");
      return head.includes(SWARM_BOARD_ASSIGNMENT_MARKER) ? "swarm_worker" : "subagent";
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function readHistory(
  parent: string,
  source: string,
  wanted: Set<string>,
  geminiRoot: string,
): Promise<{ metadata: Metadata; statSig: string } | undefined> {
  const paths = await resolveLocalBrainPaths(parent, source, geminiRoot);
  if (!paths) return undefined;
  const before = await lstat(paths.canonicalTranscript);
  if (!before.isFile() || before.size > MAX_HISTORY_BYTES || !before.size) return undefined;
  const statSig = `${before.ino}:${before.mtimeMs}:${before.size}`;
  const file = await open(paths.canonicalTranscript, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() || stat.size > MAX_HISTORY_BYTES) return undefined;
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

type SyncMembersCacheEntry =
  | { found: true; statSig: string; workers: Map<string, string> }
  | { found: false; at: number };

const membersSyncCache = new Map<string, SyncMembersCacheEntry>();

function loadSwarmMembersSync(
  parentKey: string,
  parentSource: string | undefined,
  geminiRoot: string,
): Map<string, string> | undefined {
  if (!parentSource || !parentKey.startsWith("antigravity:")) return undefined;
  const resolvedSource = expandHome(parentSource);
  if (!isAbsolute(resolvedSource)) return undefined;
  const id = parentKey.slice("antigravity:".length);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
  const suffix = join("brain", id, ".system_generated", "logs", "transcript.jsonl");
  const rel = relative(geminiRoot, resolvedSource);
  if (rel.startsWith("..") || isAbsolute(rel) || !(rel === suffix || rel.endsWith(sep + suffix))) return undefined;

  const membersPath = join(dirname(dirname(resolvedSource)), "swarm", "members.json");
  const cached = membersSyncCache.get(membersPath);
  const now = Date.now();
  try {
    const st = lstatSync(membersPath);
    if (!st.isFile() || st.size > MAX_MEMBERS_JSON_BYTES) return new Map();
    const statSig = `${st.ino}:${st.mtimeMs}:${st.size}`;
    if (cached && cached.found && cached.statSig === statSig) return cached.workers;
    const canonicalRoot = realpathSync(geminiRoot);
    const canonicalMembers = realpathSync(membersPath);
    const relMembers = relative(canonicalRoot, canonicalMembers);
    if (relMembers.startsWith("..") || isAbsolute(relMembers)) return undefined;
    const workers = parseMembersJsonPayload(readFileSync(canonicalMembers, "utf8"));
    membersSyncCache.delete(membersPath);
    membersSyncCache.set(membersPath, { found: true, statSig, workers });
    if (membersSyncCache.size > MEMBERS_SYNC_CACHE_MAX) {
      const oldest = membersSyncCache.keys().next().value;
      if (oldest !== undefined) membersSyncCache.delete(oldest);
    }
    return workers;
  } catch {
    if (cached && !cached.found && now - cached.at < MEMBERS_SYNC_NEGATIVE_TTL_MS) return new Map();
    membersSyncCache.delete(membersPath);
    membersSyncCache.set(membersPath, { found: false, at: now });
    if (membersSyncCache.size > MEMBERS_SYNC_CACHE_MAX) {
      const oldest = membersSyncCache.keys().next().value;
      if (oldest !== undefined) membersSyncCache.delete(oldest);
    }
    return new Map();
  }
}

/**
 * Counts genuine `/swarm` workers (and working `/swarm` workers) for a local Antigravity parent session
 * using its authoritative `<brain>/<parentId>/.system_generated/swarm/members.json` roster file.
 * Returns `undefined` when not an Antigravity session or when local brain paths are unavailable.
 */
export function countAntigravitySwarmWorkersSync(
  parentKey: string,
  parentSource: string | undefined,
  childByParent: ReadonlyMap<string, ReadonlyMap<string, "idle" | "work">>,
  geminiRoot = defaultGeminiRoot(),
): [number, number] | undefined {
  if (!parentKey.startsWith("antigravity:") || !childByParent.has(parentKey)) return undefined;
  const members = loadSwarmMembersSync(parentKey, parentSource, geminiRoot);
  if (!members) return undefined;
  if (members.size === 0) return [0, 0];

  const seen = new Set<string>([parentKey]);
  let swarmTotal = 0;
  let swarmWorking = 0;
  for (const key of seen) {
    const kids = childByParent.get(key);
    if (!kids) continue;
    for (const [childKey, status] of kids) {
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      if (members.has(childKey)) {
        swarmTotal += 1;
        if (status === "work") swarmWorking += 1;
      }
    }
  }
  return [swarmTotal, swarmWorking];
}

/** Authoritative single-child classification (`members.json` -> child transcript head -> local non-member default). */
export async function classifyAntigravityChild(
  parentKey: string,
  subKey: string,
  parentSource: string | undefined,
  geminiRoot = defaultGeminiRoot(),
): Promise<{ kind: SubSessionKind; swarmRosterName?: string } | null> {
  if (!parentKey.startsWith("antigravity:") || !subKey.startsWith("antigravity:")) return null;
  const members = await readSwarmMembersAsync(parentKey, parentSource, geminiRoot);
  if (!members.localVerified) return null;
  const roster = members.workers.get(subKey);
  if (roster) return { kind: "swarm_worker", swarmRosterName: roster };
  if (members.brainDir && members.canonicalRoot) {
    const probed = await probeChildTranscriptKind(subKey, members.brainDir, members.canonicalRoot);
    if (probed) return { kind: probed };
  }
  return { kind: "subagent" };
}

/** Host-side authoritative routing resolver for `subagent.send` (blocks subagent->swarm misrouting & spoofing). */
export function resolveHostSubagentSendTarget(opts: {
  parentHarness: string;
  subKey: string;
  subMeta: { harness?: string; title?: string; role?: string } | null;
  resolvedLocal?: { kind: SubSessionKind; swarmRosterName?: string } | null;
  requestedRoster?: string;
  requestedSubKind?: SubSessionKind;
  requestedSubLabel?: string;
}): { effectiveRoster: string | null; rawLabel: string; kind: SubSessionKind } {
  const harness = opts.subMeta?.harness ?? opts.parentHarness;
  const authoritativeKind =
    opts.resolvedLocal?.kind ??
    (opts.requestedSubKind === "subagent" ? "subagent" : undefined);

  const subInput = {
    harness,
    title: opts.subMeta?.title,
    role: opts.subMeta?.role,
    kind: authoritativeKind,
    swarmRosterName: opts.resolvedLocal?.swarmRosterName,
  };
  const kind = classifySubSessionKind(subInput, opts.parentHarness);

  let effectiveRoster: string | null = null;
  if (kind === "swarm_worker") {
    const fromAuthoritative = resolveAntigravitySwarmRosterName(subInput, opts.parentHarness);
    const fromRequested = !opts.subMeta?.title && !opts.resolvedLocal ? sanitizeSwarmRosterName(opts.requestedRoster) : null;
    effectiveRoster = fromAuthoritative ?? fromRequested;
  }

  const rawLabel =
    (typeof opts.requestedSubLabel === "string" && opts.requestedSubLabel.trim()) ||
    opts.subMeta?.title?.trim() ||
    opts.subKey;

  return { effectiveRoster, rawLabel, kind };
}

export class AntigravityWorkerIdentity {
  private readonly geminiRoot: string;
  private cache = new Map<string, { children: string; complete: boolean; statSig?: string; at: number; metadata: Metadata }>();
  private pending = new Map<string, { signature: string; result: Promise<{ metadata: Metadata; statSig?: string }> }>();
  private sourceInflight = new Map<string, Promise<string | undefined>>();
  private sourceMissAt = new Map<string, number>();
  private waiting: Array<(acquired: boolean) => void> = [];
  private readers = 0;
  private generation = 0;

  constructor(opts?: { geminiRoot?: string }) {
    this.geminiRoot = opts?.geminiRoot ?? defaultGeminiRoot();
  }

  clear() {
    this.generation++;
    this.cache.clear();
    this.pending.clear();
    this.sourceInflight.clear();
    this.sourceMissAt.clear();
    membersSyncCache.clear();
    for (const wake of this.waiting.splice(0)) wake(false);
  }

  /** Single-flight cold-start parent source resolution + bounded negative TTL cache to keep concurrent sends FIFO. */
  async classifyChild(
    parentKey: string,
    subKey: string,
    resolveSource: () => Promise<string | undefined>,
  ): Promise<{ kind: SubSessionKind; swarmRosterName?: string } | null> {
    if (!parentKey.startsWith("antigravity:") || !subKey.startsWith("antigravity:")) return null;
    const missedAt = this.sourceMissAt.get(parentKey);
    if (missedAt !== undefined && Date.now() - missedAt < SOURCE_MISS_TTL_MS) return null;
    let flight = this.sourceInflight.get(parentKey);
    if (!flight) {
      flight = resolveSource().catch(() => undefined).finally(() => { if (this.sourceInflight.get(parentKey) === flight) this.sourceInflight.delete(parentKey); });
      this.sourceInflight.set(parentKey, flight);
    }
    const source = await flight;
    if (!source) {
      this.sourceMissAt.set(parentKey, Date.now());
      if (this.sourceMissAt.size > PARENT_CACHE) { const oldest = this.sourceMissAt.keys().next().value; if (oldest !== undefined) this.sourceMissAt.delete(oldest); }
      return null;
    }
    this.sourceMissAt.delete(parentKey);
    return classifyAntigravityChild(parentKey, subKey, source, this.geminiRoot);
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
          // For partial/negative local transcript caches, reuse only while the local transcript + members stat signature is unchanged.
          const currentSource = await getSource?.().catch(() => undefined);
          const currentSig = await this.combinedStatSig(parent, currentSource);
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
            if (!match) return false;
            if (match.kind === "swarm_worker" && match.swarmRosterName) return true;
            return Boolean((match.role || match.kind === "subagent") && match.parentCall && (!child.parentCall || child.parentCall === match.parentCall));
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
      const kind = row.kind ?? identity?.kind;
      const swarmRosterName = row.swarmRosterName ?? identity?.swarmRosterName;
      const label = role(row.role) ?? identity?.role;
      const title =
        kind === "swarm_worker" && swarmRosterName
          ? swarmRosterName
          : role(row.title)
            ? row.title
            : label;
      return {
        ...row,
        title,
        role: label,
        ...(kind ? { kind } : {}),
        ...(swarmRosterName ? { swarmRosterName } : {}),
        parentCall: row.parentCall ?? identity?.parentCall,
        preview: row.preview || identity?.preview,
      };
    });
  }

  private async combinedStatSig(parent: string, source: string | undefined): Promise<string | undefined> {
    const tSig = source ? await statSourceSig(source) : undefined;
    const m = await readSwarmMembersAsync(parent, source, this.geminiRoot);
    if (!tSig && !m.statSig) return undefined;
    return `${tSig ?? ""}|${m.statSig ?? ""}`;
  }

  private async collect(parent: string, children: SubSession[], get: (path: string) => Promise<Page>, getSource?: () => Promise<string | undefined>): Promise<{ metadata: Metadata; statSig?: string }> {
    const wanted = new Set(children.map(r => r.key));
    const calls = new Map<string, Identity>();
    const links = new Map<string, string>();
    const source = await getSource?.().catch(() => undefined);
    const [membersInfo, history] = await Promise.all([
      readSwarmMembersAsync(parent, source, this.geminiRoot),
      source ? readHistory(parent, source, wanted, this.geminiRoot).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const roster: Metadata = new Map(history?.metadata ?? []);

    // Authoritative `members.json` always classifies true `/swarm` workers (even on large truncated transcripts).
    for (const child of children) {
      const memberRoster = membersInfo.workers.get(child.key);
      if (memberRoster) {
        const prev = roster.get(child.key);
        roster.set(child.key, {
          ...prev,
          kind: "swarm_worker",
          swarmRosterName: memberRoster,
          role: memberRoster,
        });
      }
    }

    const transcriptSig = history?.statSig ?? (source ? await statSourceSig(source) : undefined);
    const statSig = transcriptSig || membersInfo.statSig ? `${transcriptSig ?? ""}|${membersInfo.statSig ?? ""}` : undefined;

    const allResolvedFromLocal = children.every(c => {
      const hit = roster.get(c.key);
      if (!hit) return false;
      if (hit.kind === "swarm_worker" && hit.swarmRosterName) return true;
      return Boolean(hit.kind && (hit.role || hit.parentCall));
    });
    if (allResolvedFromLocal) return { metadata: roster, statSig };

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
        const toolName = typeof e.name === "string" ? e.name.replace(/^default_api:/, "") : "";
        if (e.kind === "tool_call" && typeof e.call_id === "string" && e.call_id) {
          if (toolName === "invoke_subagent") {
            const identity = subagentAssignment(e.input, e.call_id);
            if (identity) calls.set(e.call_id, identity);
          } else if (toolName === "swarm") {
            const identity = swarmAddAssignment(e.input, e.call_id);
            if (identity) calls.set(e.call_id, identity);
          }
        }
        if (e.kind !== "tool_result" || typeof e.output !== "string") continue;
        if (toolName === "invoke_subagent" && typeof e.call_id === "string" && e.call_id) {
          const result = body(e.output, false);
          const key = obj(result) && sessionId(result.conversationId);
          if (key && wanted.has(key)) link(key, e.call_id);
        } else if (toolName === "swarm" && typeof e.call_id === "string" && e.call_id) {
          for (const added of parseSwarmAddResult(e.output)) {
            if (wanted.has(added.key)) {
              link(added.key, e.call_id);
              if (added.rosterName && !roster.has(added.key)) {
                roster.set(added.key, { kind: "swarm_worker", swarmRosterName: added.rosterName, role: added.rosterName });
              }
            }
          }
        } else if (toolName === "manage_subagents") {
          const list = body(e.output, true);
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (!obj(item)) continue;
            const key = sessionId(item.conversationId);
            const assigned = role(item.role);
            if (key && wanted.has(key) && !roster.has(key)) {
              roster.set(key, { kind: "subagent", ...(assigned ? { role: assigned } : {}) });
            }
          }
        }
      }
      if ([...wanted].every(key => roster.get(key)?.kind === "swarm_worker" || calls.has(links.get(key) ?? ""))) break;
      if (page.next_before == null || String(page.next_before) === q.get("before")) break;
      q.set("before", String(page.next_before));
    }
    for (const [key, call] of links) {
      const task = calls.get(call);
      if (task && !invalid.has(key)) {
        const existing = roster.get(key);
        const authoritativeKind = existing?.kind === "swarm_worker" && membersInfo.workers.has(key) ? "swarm_worker" : task.kind ?? existing?.kind;
        const authoritativeRoster = membersInfo.workers.get(key) ?? existing?.swarmRosterName ?? task.swarmRosterName;
        roster.set(key, {
          ...task,
          ...(authoritativeKind ? { kind: authoritativeKind } : {}),
          ...(authoritativeRoster ? { swarmRosterName: authoritativeRoster } : {}),
          role: authoritativeRoster ?? task.role ?? existing?.role,
        });
      }
    }

    // For verified local Antigravity parents, classify any remaining children not in `members.json` via 4 KiB child head probe.
    if (membersInfo.localVerified) {
      for (const child of children) {
        const existing = roster.get(child.key);
        if (existing?.kind) continue;
        const probed =
          membersInfo.brainDir && membersInfo.canonicalRoot
            ? await probeChildTranscriptKind(child.key, membersInfo.brainDir, membersInfo.canonicalRoot)
            : undefined;
        const resolvedKind: SubSessionKind = probed ?? "subagent";
        const fallbackRoster =
          resolvedKind === "swarm_worker"
            ? (sanitizeSwarmRosterName(child.title) ?? sanitizeSwarmRosterName(child.role) ?? undefined)
            : undefined;
        roster.set(child.key, {
          ...existing,
          kind: resolvedKind,
          ...(fallbackRoster ? { swarmRosterName: fallbackRoster, role: existing?.role ?? fallbackRoster } : {}),
        });
      }
    }

    return { metadata: roster, statSig };
  }
}
