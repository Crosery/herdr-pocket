import type { RpcErrorCode } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hc.ts";
import type { HerdrAdapter } from "./herdr.ts";

/** A verified close failure must not fall through to a second, less specific destructive action. */
export class CloseTargetError extends Error {
  code: RpcErrorCode;
  partial?: boolean;
  spaceId?: string;
  constructor(code: RpcErrorCode, message: string, meta?: { partial?: boolean; spaceId?: string }) {
    super(message);
    this.code = code;
    if (meta?.partial) this.partial = true;
    if (meta?.spaceId) this.spaceId = meta.spaceId;
  }
}

type Document = Record<string, unknown>;
type DocRead = { value: unknown; version: number };
export interface CloseCore {
  terminals: ReadonlyMap<string, HcTerminal>;
  docGet?: (name: string) => Promise<DocRead | null>;
  docSet?: (name: string, value: unknown, version: number) => Promise<number | null>;
  kill: (address: string) => Promise<void>;
  rm?: (address: string) => Promise<void>;
  label?: (address: string, labels: Record<string, string>) => Promise<void>;
}

// Bound close-path contention to three CAS attempts. Never replay a stale replacement value.
const MAX_CLOSE_CAS_ATTEMPTS = 3;

export async function editCloseDocument<T>(
  core: CloseCore,
  edit: (doc: Document, spaces: Document[]) => { next: Document; receipt: T } | undefined,
  initial?: DocRead | null,
): Promise<T | undefined> {
  if (!core.docGet) return;
  for (let attempt = 0; attempt < MAX_CLOSE_CAS_ATTEMPTS; attempt++) {
    let snapshot: DocRead | null;
    try {
      snapshot = attempt === 0 && initial !== undefined ? initial : await core.docGet("herdr-app");
    } catch {
      throw new CloseTargetError("internal", "无法读取空间布局，请刷新后重试");
    }
    if (!snapshot) {
      if (attempt) throw new CloseTargetError("conflict", "空间布局已变化，无法重新读取，请刷新后重试");
      return;
    }
    const doc = snapshot.value as Document | null;
    if (!Array.isArray(doc?.spaces)) {
      if (attempt) throw new CloseTargetError("conflict", "空间布局已变化，请刷新后重试");
      return;
    }
    const change = edit(doc, doc.spaces);
    if (!change) return;
    if (!core.docSet) throw new CloseTargetError("unsupported", "无法保存空间布局");
    try {
      const version = await core.docSet("herdr-app", change.next, snapshot.version);
      if (version !== null) return change.receipt;
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code !== "conflict" && !/conflict|version mismatch|stale version/i.test(e.message ?? "")) {
        throw new CloseTargetError("internal", "保存空间布局失败，请刷新后重试");
      }
    }
  }
  throw new CloseTargetError("conflict", "空间布局持续变化，未能保存关闭操作，请刷新后重试");
}

export function collectTerminalIdsFromRoot(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectTerminalIdsFromRoot(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.terminal === "string" && rec.terminal.trim()) out.push(rec.terminal.trim());
  if (typeof rec.terminalId === "string" && rec.terminalId.trim()) out.push(rec.terminalId.trim());
  for (const key of ["content", "children", "left", "right", "first", "second", "tabs", "panes"]) {
    if (key in rec && rec[key] !== undefined) collectTerminalIdsFromRoot(rec[key], out);
  }
  return out;
}

export function uniqueSpace<T>(matches: T[]): T | undefined {
  if (matches.length > 1) throw new CloseTargetError("conflict", "存在同名空间，请选择具体空间后重试");
  return matches[0];
}

type DisplayName = (space: Document) => string;

function conflict(): never {
  throw new CloseTargetError("conflict", "空间标识和名称不一致或存在多个匹配，请刷新后重试");
}

export function findSpace(
  spaces: Document[], id: string, name: string,
  display: DisplayName = s => typeof s.name === "string" ? s.name.trim() : "",
): Document | undefined {
  const match = uniqueSpace(spaces.filter(s => s && (id ? s.id === id : display(s) === name)));
  if (match?.machine) throw new CloseTargetError("forbidden", "不能在本机关闭其他电脑的空间，请切换到所属电脑");
  if (match && name && display(match) !== name) conflict();
  return match;
}

/** Extracts the normalized root folder identity of a doc space to guard CAS retries against replacement under the same ID. */
export function spaceFolderIdentity(space: Document | undefined): string {
  if (!space || typeof space !== "object") return "";
  for (const key of ["folder", "cwd", "root", "path", "dir"]) {
    const val = space[key];
    if (typeof val === "string" && val.trim()) return val.trim().replace(/[\\/]+$/, "");
  }
  return "";
}

type CloseIdentity = { kind: "workspace"; id: string } | { kind: "core"; id: string; space?: Document };
const spaceKey = (terminal: HcTerminal) => terminal.labels?.["herdr.space"]?.trim() || "";
const whereName = (terminal: HcTerminal) => terminal.labels?.where?.split(" / ")[0]?.trim() || "";

/** Bind exactly once before dispatch. An ID copied from a label is not an
 * authority to close an unrelated core space or to select a remote namespace. */
export function resolveSpaceClose(input: {
  id: string;
  name: string;
  spaces: Document[];
  display: DisplayName;
  core: CloseCore;
  names?: ReadonlyMap<string, string>;
  bridge?: { agents: Array<{ workspace_id?: string }>; workspaces?: Array<{ id: string; label: string }> };
}): CloseIdentity {
  const { id, name, spaces, display, core, bridge, names } = input;
  const pinned = id !== name ? id : "";
  const workspaces = bridge?.workspaces ?? [];
  const missing = () => new CloseTargetError("not_found", "找不到要关闭的空间，请刷新后重试");
  if (id.startsWith("herdr:")) {
    const wsId = id.slice("herdr:".length).trim();
    const ws = uniqueSpace(workspaces.filter(w => w.id === wsId));
    const known = ws || bridge?.agents.some(a => a.workspace_id === wsId);
    if (known && name && (ws?.label.trim() || wsId) !== name) conflict();
    if (pinned) {
      if (!known || !wsId) throw missing();
      if (spaces.some(s => s?.id === id)) conflict();
      return { kind: "workspace", id: wsId };
    }
  }
  if (id && !pinned) findSpace(spaces, id, name, display); // reject alias/ID collisions
  const space = findSpace(spaces, pinned, name, display);
  if (space && (typeof space.id !== "string" || !space.id.trim())) conflict();
  if (pinned && space) return { kind: "core", id: pinned, space };
  if (pinned && name && spaces.some(s => s && display(s) === name)) conflict();

  const ids = new Set<string>();
  if (space) ids.add(space.id as string);
  let orphan = false;
  for (const t of core.terminals.values()) {
    const key = spaceKey(t);
    const label = (key && names?.get(key)?.trim()) || whereName(t);
    if (key && id === key && name && label && label !== name) conflict();
    if (pinned ? key !== pinned : label !== name) continue;
    if (!key) orphan = true;
    else ids.add(key);
  }
  const resolved = uniqueSpace([...ids]);
  if (!pinned) {
    const ws = uniqueSpace(workspaces.filter(w => (w.label.trim() || w.id) === name));
    const wsId = ws?.id || (bridge?.agents.some(a => a.workspace_id === name) &&
      !workspaces.some(w => w.id === name) ? name : "");
    if (wsId) {
      if (resolved || orphan) conflict();
      return { kind: "workspace", id: wsId };
    }
  }
  if (!resolved && !orphan) throw missing();
  // A label-based resolution must pass the same duplicate/remote checks as an ID.
  if (resolved) findSpace(spaces, resolved, name, display);
  return { kind: "core", id: resolved ?? "", space };
}

function spaceReferences(space: Document | undefined, terminals: Set<string>, tabs?: Set<string>): void {
  if (!Array.isArray(space?.tabs)) return;
  for (const tab of space.tabs) {
    if (!tab || typeof tab !== "object") continue;
    if (typeof tab.id === "string") tabs?.add(tab.id);
    for (const addr of collectTerminalIdsFromRoot(tab.root)) terminals.add(addr);
    if (!Array.isArray(tab.terminals)) continue;
    for (const entry of tab.terminals) {
      const addr = typeof entry === "string" ? entry : entry?.terminal ?? entry?.terminalId ?? entry?.id;
      if (typeof addr === "string" && addr.trim()) terminals.add(addr.trim());
    }
  }
}

/** Build a fresh kill set only after the successful CAS. Either a retained
 * layout reference or a conflicting live owner vetoes the entire detached subtree. */
export function spaceCloseTerminals(
  core: CloseCore, id: string, name: string, initial: Document | undefined,
  removed: Document | undefined, retained: Document[],
): Set<string> {
  const doomed = new Set<string>();
  const protectedIds = new Set<string>();
  const retainedTabs = new Set<string>();
  spaceReferences(removed, doomed);
  for (const space of retained) spaceReferences(space, protectedIds, retainedTabs);
  if (removed && initial !== removed) {
    const prior = new Set<string>();
    spaceReferences(initial, prior);
    for (const addr of prior) if (!doomed.has(addr)) protectedIds.add(addr);
  }
  const children = new Map<string, string[]>();
  for (const [addr, t] of core.terminals) {
    const owner = spaceKey(t);
    const where = whereName(t);
    const tab = t.labels?.["herdr.tab"];
    if ((owner && owner !== id) || (!owner && where && name && where !== name) || (tab && retainedTabs.has(tab))) {
      protectedIds.add(addr);
    }
    if (t.parent) {
      const list = children.get(t.parent) ?? [];
      list.push(addr);
      children.set(t.parent, list);
      if (!owner && !doomed.has(addr) && (t.keep || t.die_with_parent === false)) protectedIds.add(addr);
    }
    if (id ? owner === id : !owner && where === name) doomed.add(addr);
  }
  for (const parent of protectedIds) {
    doomed.delete(parent);
    for (const child of children.get(parent) ?? []) protectedIds.add(child);
  }
  return includeDetached(core, doomed, protectedIds);
}

/** A pane owns only detached descendants. A separate tab/document claim is
 * enough to protect a moved child even while its live labels are catching up. */
export function terminalCloseTargets(core: CloseCore, localId: string, spaces: Document[] = []): Set<string> {
  const protectedIds = new Set<string>();
  for (const space of spaces) {
    if (!Array.isArray(space?.tabs)) continue;
    for (const tab of space.tabs) {
      const refs = new Set<string>();
      spaceReferences({ tabs: [tab] }, refs);
      if (!space.machine && refs.has(localId)) continue;
      for (const addr of refs) protectedIds.add(addr);
    }
  }
  return includeDetached(core, new Set([localId]), protectedIds, core.terminals.get(localId)?.labels?.["herdr.tab"]);
}

function includeDetached(
  core: CloseCore, doomed: Set<string>, protectedIds: ReadonlySet<string>, tabId?: string,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const [addr, t] of core.terminals) {
    if (!t.parent || spaceKey(t) || t.keep || t.die_with_parent === false || protectedIds.has(addr)) continue;
    const ownTab = t.labels?.["herdr.tab"];
    if (tabId && ownTab && ownTab !== tabId) continue;
    const list = children.get(t.parent) ?? [];
    list.push(addr);
    children.set(t.parent, list);
  }
  for (const parent of doomed) {
    for (const child of children.get(parent) ?? []) doomed.add(child);
  }
  return doomed;
}

export interface TerminalGenerationExpectation {
  createdMs?: number;
  pid?: number;
}

export interface ExpectedTerminalSpec {
  allowed: Set<string>;
  generations: Map<string, TerminalGenerationExpectation>;
}

/** True when a live terminal at the same address has a newer/different birth generation (`created_ms` or root `pid`). */
export function isTerminalGenerationMismatch(
  term: Pick<HcTerminal, "created_ms" | "pid"> | undefined,
  expected: TerminalGenerationExpectation | undefined,
): boolean {
  if (!term || !expected) return false;
  if (typeof expected.createdMs === "number" && typeof term.created_ms === "number" && term.created_ms !== expected.createdMs) {
    return true;
  }
  if (typeof expected.pid === "number" && typeof term.pid === "number" && term.pid !== expected.pid) {
    return true;
  }
  return false;
}

/** Only the final, verified receipt is destructive. Never re-expand a stale child graph here. */
export async function finishTerminals(
  core: CloseCore,
  doomed: ReadonlySet<string>,
  expectedOwner?: { id?: string; name?: string; generations?: ReadonlyMap<string, TerminalGenerationExpectation> },
): Promise<number> {
  const killed: string[] = [];
  const results = await Promise.allSettled([...doomed].map(async (addr) => {
    const before = core.terminals.get(addr);
    const labels = before?.labels;
    const expectedId = expectedOwner?.id || (before ? spaceKey(before) : "");
    const expectedWhere = expectedOwner?.name || (before ? whereName(before) : "");
    const beforeCreatedMs = typeof before?.created_ms === "number" ? before.created_ms : undefined;
    const beforePid = typeof before?.pid === "number" ? before.pid : undefined;
    const expectedGen = expectedOwner?.generations?.get(addr);
    if (isTerminalGenerationMismatch(before, expectedGen)) return;
    const clear = { "herdr.space": "", "herdr.tab": "", where: "" };
    await core.label?.(addr, clear).catch(() => {});
    // Re-check live ownership AND terminal generation right before kill: if the terminal moved to
    // another space OR the address was reused by a newer terminal instance while clearing labels was
    // in flight, abort rather than killing the new terminal.
    const liveAfter = core.terminals.get(addr);
    if (liveAfter) {
      const liveOwner = spaceKey(liveAfter);
      const liveWhere = whereName(liveAfter);
      const whereMoved = Boolean(expectedWhere && liveWhere && liveWhere !== expectedWhere);
      const reassigned = expectedId
        ? Boolean((liveOwner && liveOwner !== expectedId) || (!liveOwner && whereMoved))
        : Boolean(liveOwner || whereMoved);
      const reusedDuringLabel =
        (beforeCreatedMs !== undefined && typeof liveAfter.created_ms === "number" && liveAfter.created_ms !== beforeCreatedMs) ||
        (beforePid !== undefined && typeof liveAfter.pid === "number" && liveAfter.pid !== beforePid) ||
        isTerminalGenerationMismatch(liveAfter, expectedGen);
      if (reassigned || reusedDuringLabel) return;
    }
    try {
      await core.kill(addr);
    } catch (err) {
      // A successful app-side close may have already removed the terminal.
      if ((err as { code?: string }).code !== "not_found" &&
        !/(?:terminal|address).*?(?:not found|no longer exists)|no such terminal/i.test((err as Error).message)) {
        if (labels && core.label) {
          const restore = Object.fromEntries(Object.keys(clear).map((key) => [key, labels[key] ?? ""]));
          await core.label(addr, restore).catch(() => {});
        }
        throw err;
      }
    }
    killed.push(addr);
  }));
  const failures = results.filter((r) => r.status === "rejected").length;
  if (failures) {
    // Do not block error reporting on slow cleanup of other already-killed terminals.
    if (killed.length && core.rm) {
      void Promise.resolve().then(() => Promise.resolve()).then(() => Promise.allSettled(killed.map((addr) => core.rm?.(addr).catch(() => {}))));
    }
    throw new CloseTargetError("internal", `仍有 ${failures} 个终端未能关闭，请刷新后重试`, { partial: true });
  }
  if (killed.length && core.rm) {
    await Promise.allSettled(killed.map((addr) => core.rm!(addr).catch(() => {})));
  }
  return killed.length;
}

function normalizeExpectedTerminalAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hcIdx = trimmed.indexOf("/hc:");
  const herdrIdx = hcIdx < 0 ? trimmed.indexOf("/herdr:") : -1;
  if (hcIdx >= 0) return trimmed.slice(hcIdx + 4).trim();
  if (herdrIdx >= 0) return trimmed.slice(herdrIdx + 7).trim();
  if (trimmed.startsWith("hc:")) return trimmed.slice(3).trim();
  if (trimmed.startsWith("herdr:")) return trimmed.slice(6).trim();
  return trimmed;
}

/**
 * Normalizes optional client-confirmed terminal IDs and optional per-terminal birth generations
 * (`createdMs` / `created_ms`, `pid`). Returns `null` when omitted (legacy clients), or an
 * `ExpectedTerminalSpec` (including empty `allowed` when the user confirmed an empty space).
 */
export function parseExpectedTerminals(raw: unknown, rawGenerations?: unknown): ExpectedTerminalSpec | null {
  if (raw === undefined && rawGenerations === undefined) return null;
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new CloseTargetError("bad_request", "空间成员校验参数无效，请刷新后重试");
  }
  const allowed = new Set<string>();
  const generations = new Map<string, TerminalGenerationExpectation>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const local = normalizeExpectedTerminalAddress(item);
        if (local) allowed.add(local);
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        const rawId = typeof rec.id === "string" ? rec.id : typeof rec.address === "string" ? rec.address : "";
        const local = normalizeExpectedTerminalAddress(rawId);
        if (!local) throw new CloseTargetError("bad_request", "空间成员校验参数无效，请刷新后重试");
        allowed.add(local);
        const cm = typeof rec.createdMs === "number" ? rec.createdMs : typeof rec.created_ms === "number" ? rec.created_ms : undefined;
        const p = typeof rec.pid === "number" ? rec.pid : undefined;
        if (cm !== undefined || p !== undefined) generations.set(local, { ...(cm !== undefined ? { createdMs: cm } : {}), ...(p !== undefined ? { pid: p } : {}) });
      } else {
        throw new CloseTargetError("bad_request", "空间成员校验参数无效，请刷新后重试");
      }
    }
  }
  if (rawGenerations !== undefined) {
    if (!rawGenerations || typeof rawGenerations !== "object" || Array.isArray(rawGenerations)) {
      throw new CloseTargetError("bad_request", "空间成员代次校验参数无效，请刷新后重试");
    }
    for (const [k, v] of Object.entries(rawGenerations as Record<string, unknown>)) {
      const local = normalizeExpectedTerminalAddress(k);
      if (!local || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const cm = typeof rec.createdMs === "number" && Number.isFinite(rec.createdMs)
        ? rec.createdMs
        : typeof rec.created_ms === "number" && Number.isFinite(rec.created_ms)
          ? rec.created_ms
          : undefined;
      const p = typeof rec.pid === "number" && Number.isFinite(rec.pid) ? rec.pid : undefined;
      if (cm !== undefined || p !== undefined) {
        if (raw === undefined) allowed.add(local);
        generations.set(local, { ...(cm !== undefined ? { createdMs: cm } : {}), ...(p !== undefined ? { pid: p } : {}) });
      }
    }
  }
  return { allowed, generations };
}

/**
 * Conditional membership + generation guard: rejects closing whenever ANY terminal in `doomed` was
 * NOT in the user-confirmed set OR its address was reused by a newer terminal (`created_ms` / `pid`).
 * Pure removals / move-aways (`doomed ⊆ allowed`) and ordinary status changes of the same terminal instance remain allowed.
 */
export function assertExpectedTerminalsSubset(
  expected: ExpectedTerminalSpec | null,
  doomed: ReadonlySet<string>,
  core?: Pick<CloseCore, "terminals">,
  opts?: { partial?: boolean; spaceId?: string },
): void {
  if (!expected) return;
  for (const addr of doomed) {
    if (!expected.allowed.has(addr)) {
      throw new CloseTargetError("conflict", "空间内新增或更换了运行中的终端，请刷新后重新确认", opts);
    }
    if (core && isTerminalGenerationMismatch(core.terminals.get(addr), expected.generations.get(addr))) {
      throw new CloseTargetError("conflict", "空间内已有重新创建的终端，请刷新后重新确认", opts);
    }
  }
}

export function assertExpectedWorkspaceAgentsSubset(
  expected: ExpectedTerminalSpec | null,
  agents: readonly { workspace_id?: string; terminal_id?: string }[],
  wsId: string,
): void {
  if (!expected) return;
  for (const agent of agents) {
    if (agent.workspace_id !== wsId) continue;
    const id = typeof agent.terminal_id === "string" ? agent.terminal_id.trim() : "";
    if (!id || !expected.allowed.has(id)) {
      throw new CloseTargetError("conflict", "空间内新增或更换了运行中的终端，请刷新后重新确认");
    }
  }
}

/** Rejects explicit `false` or `{ ok: false }` business refusals returned by `herdr-app do space.close`. */
export function assertNativeSpaceCloseReply(reply: unknown): void {
  if (reply === false) {
    throw new CloseTargetError("conflict", "关闭空间被桌面端拒绝");
  }
  if (reply && typeof reply === "object" && (reply as { ok?: unknown }).ok === false) {
    const rawMsg = (reply as { message?: unknown }).message;
    const msg = typeof rawMsg === "string" && rawMsg.trim() ? rawMsg.trim() : "关闭空间被桌面端拒绝";
    throw new CloseTargetError("conflict", msg);
  }
}

/** Accept an exact terminal mapping or a direct pane address, never an unrelated row by position. */
export async function closeHerdrPane(
  adapter: Pick<HerdrAdapter, "agents" | "panes" | "call">,
  localId: string,
): Promise<void> {
  const rows = [...adapter.agents, ...adapter.panes];
  const exact = rows.filter((row) => row.terminal_id === localId && row.pane_id?.trim());
  const candidates = exact.length ? exact : rows.filter((row) => row.pane_id === localId);
  const ids = new Set(candidates.map((row) => row.pane_id));
  if (ids.size > 1) throw new CloseTargetError("conflict", "终端对应多个窗格，请刷新后重试");
  const paneId = candidates[0]?.pane_id;
  if (!paneId) throw new CloseTargetError("unsupported", "找不到对应的终端窗格，请刷新后重试");
  try {
    const reply = await adapter.call("pane.close", { pane_id: paneId });
    if (reply === false || reply?.ok === false || reply?.error) throw new Error();
  } catch {
    throw new CloseTargetError("internal", "关闭终端窗格失败，请刷新后重试");
  }
  const closedId = candidates[0]?.terminal_id || localId;
  adapter.agents = adapter.agents.filter((x) => x.pane_id !== paneId && x.terminal_id !== closedId);
  adapter.panes = adapter.panes.filter((x) => x.pane_id !== paneId && x.terminal_id !== closedId);
}
