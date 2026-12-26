import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  DiscoverImportableRequest, HerdrDoc, HerdrDocSpace, ImportSpacesRequest, WorkspaceImportCandidate,
  WorkspaceImportPlan, WorkspaceImportResult, WorkspaceUndoResult,
} from "@herdr-pocket/protocol";
import { docSpaceDisplayName } from "./create.ts";
import type { HcAdapter, HcTerminal } from "./hc.ts";
import { RpcFailure } from "./sessionRpc.ts";
import { discoverWorkspaceSource, importName, type WorkspaceSource } from "./workspaceImporters.ts";
import { importPathAccess, invalidImport, type ImportPathPolicy } from "./workspaceImportPaths.ts";

// One local review session. Plans and receipts are opaque, memory-only and bounded per host.
export const IMPORT_REVIEW_MS = 10 * 60 * 1000;
export const IMPORT_UNDO_MS = 30 * 60 * 1000;
const MAX_PENDING = 64;
const DOC = "herdr-app";
const missing = () => new RpcFailure("not_found", "没有可用的导入记录，请重新预览");
const conflict = () => new RpcFailure("conflict", "工作区或空间已经变化，请重新预览");
const uncertain = () => new RpcFailure("conflict", "写入结果尚未核实，请先刷新空间，勿重复操作");
const unavailable = () => new RpcFailure("unsupported", "当前电脑暂不支持写入空间，请先连接桌面服务");
type Core = Pick<HcAdapter, "docGet" | "docSetCas" | "listAll" | "terminals">;

interface Control {
  /** Authenticates the live caller again and binds both host and viewer generation. */
  scope(from: string, write: boolean): string;
  policy(): ImportPathPolicy;
  core(): Core | undefined;
  invalidate(): void;
}
interface Snapshot { doc: HerdrDoc; version: number; revision: string }
/** Before dispatch an explicit retry may repeat preflight. After dispatch it may only verify. */
interface Receipt<T> {
  flight?: Promise<T>;
  verify?: () => Promise<T>;
}
interface Staged {
  scope: string;
  expires: number;
  request: DiscoverImportableRequest;
  preview: WorkspaceImportPlan;
  sourceRevision: string;
  documentRevision?: string;
  receipt?: Receipt<WorkspaceImportResult> & { selection: string };
}
interface Undo {
  scope: string;
  expires: number;
  created: HerdrDocSpace[];
  receipt: Receipt<WorkspaceUndoResult>;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function snapshot(core: Core | undefined): Promise<Snapshot | undefined> {
  if (!core) return;
  const read = await core.docGet(DOC).catch(() => null);
  if (!read || !Number.isSafeInteger(read.version) || read.version < 0 ||
      !record(read.value) || !Array.isArray(read.value.spaces)) return;
  const doc = read.value as HerdrDoc;
  if (!doc.spaces.every(sp => record(sp) && typeof sp.id === "string" && sp.id.length)) return;
  const revision = createHash("sha256").update(JSON.stringify([read.version, doc])).digest("hex");
  return { doc, version: read.version, revision };
}

function localPath(folder: unknown): string | undefined {
  if (typeof folder !== "string" || !folder) return;
  if (folder.startsWith("~/")) return join(homedir(), folder.slice(2));
  if (isAbsolute(folder)) return resolve(folder);
}
const label = (value: string) => value.trim().normalize("NFC").toLowerCase();

/** Directory identity is case-sensitive unless this very filesystem proves an alias. */
async function candidates(source: WorkspaceSource, doc: HerdrDoc | undefined, policy: ImportPathPolicy) {
  const byPath = new Map<string, string>();
  const byIdentity = new Map<string, string>();
  const byName = new Map<string, string>();
  const folded = new Set(source.folders.map(f => label(f.folder)));
  const access = await importPathAccess(policy);
  for (const space of doc?.spaces ?? []) {
    if (space.machine) continue;
    byName.set(label(docSpaceDisplayName(space)), space.id);
    const path = localPath(space.folder);
    if (!path) continue;
    const key = access.localKey(path);
    byPath.set(key ?? path, space.id);
    if (key && folded.has(label(key))) {
      const match = await access.folder(path).catch(() => null);
      if (match?.identity) byIdentity.set(match.identity, space.id);
    }
  }
  const proposed = new Set<string>();
  return source.folders.map(({ folder, name, groupName, identity }): WorkspaceImportCandidate => {
    const same = byPath.get(folder) ?? (identity ? byIdentity.get(identity) : undefined);
    const collision = byName.get(label(name));
    const existingSpaceId = same ?? collision;
    const conflict = !identity ? "unreadable" : same ? "same_folder" :
      collision || proposed.has(label(name)) ? "same_name_diff_folder" : "none";
    if (conflict === "none") proposed.add(label(name));
    return {
      candidateId: randomUUID(), folder, name, conflict,
      ...(groupName ? { groupName } : {}), ...(existingSpaceId ? { existingSpaceId } : {}),
    };
  });
}

function selection(request: ImportSpacesRequest, plan: WorkspaceImportPlan) {
  const ids = request.candidateIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > plan.candidates.length ||
      (request.renames !== undefined && !record(request.renames))) throw invalidImport();
  const selected = new Set(ids);
  const items = plan.candidates.filter(item => selected.has(item.candidateId));
  if (selected.size !== ids.length || items.length !== ids.length) throw invalidImport("所选工作区不在当前预览中");
  const renames = new Map<string, string>();
  for (const [key, value] of Object.entries(request.renames ?? {})) {
    if (!selected.has(key)) throw invalidImport();
    renames.set(key, importName(value));
  }
  return items.map(item => ({ ...item, name: renames.get(item.candidateId) ?? item.name }));
}

function additions(items: WorkspaceImportCandidate[], doc: HerdrDoc) {
  const created: WorkspaceImportResult["created"] = [];
  const skipped: WorkspaceImportResult["skipped"] = [];
  const spaces: HerdrDocSpace[] = [];
  const names = new Set(doc.spaces.filter(sp => !sp.machine).map(sp => label(docSpaceDisplayName(sp))));
  const used = new Set(doc.spaces.map(sp => sp.id));
  for (const { candidateId, name, folder, groupName, conflict } of items) {
    if (conflict === "same_folder" || conflict === "unreadable") {
      skipped.push({ candidateId, reason: conflict });
      continue;
    }
    if (names.has(label(name))) {
      skipped.push({ candidateId, reason: "same_name_diff_folder" });
      continue;
    }
    let spaceId = "sp" + randomBytes(12).toString("hex");
    while (used.has(spaceId)) spaceId = "sp" + randomBytes(12).toString("hex");
    names.add(label(name));
    used.add(spaceId);
    // No trust flags, tabs, launchers, hooks, group metadata or source object spreads.
    spaces.push({ id: spaceId, name, folder, tabs: [] });
    created.push({ candidateId, spaceId, name, folder, ...(groupName ? { groupName } : {}) });
  }
  return { spaces, result: { importId: randomUUID(), created, skipped } };
}

function undoReason(original: HerdrDocSpace, doc: HerdrDoc, terminals: HcTerminal[]): WorkspaceUndoResult["skipped"][number]["reason"] | undefined {
  const matches = doc.spaces.filter(sp => sp.id === original.id);
  const current = matches[0];
  if (!current) return "missing";
  if (matches.length !== 1) return "unverified";
  if (current.active || doc.activeSpaceId === original.id) return "active";
  if (!Array.isArray(current.tabs) || current.tabs.length || terminals.some(t => {
    const id = t.labels?.["herdr.space"]?.trim();
    return id ? id === original.id : t.labels?.where?.split(" / ")[0]?.trim() === original.name;
  })) return "not_empty";
  if (!isDeepStrictEqual(original, current)) return "modified";
}

export class WorkspaceImports {
  private readonly control: Control;
  private readonly plans = new Map<string, Staged>();
  private readonly batches = new Map<string, Undo>();
  private scanning = 0;

  constructor(control: Control) { this.control = control; }

  private sweep() {
    const now = Date.now();
    for (const [id, p] of this.plans) if (p.expires <= now) this.plans.delete(id);
    for (const [id, batch] of this.batches) if (batch.expires <= now) this.batches.delete(id);
  }

  async discover(params: DiscoverImportableRequest, from: string): Promise<WorkspaceImportPlan> {
    const scope = this.control.scope(from, false);
    this.sweep();
    if (this.plans.size + this.scanning >= MAX_PENDING) throw new RpcFailure("conflict", "预览较多，请稍后重试");
    this.scanning++;
    try {
      const request = structuredClone(params);
      const policy = this.control.policy();
      const source = await discoverWorkspaceSource(request, policy);
      const current = await snapshot(this.control.core());
      const preview = { planId: randomUUID(), sourceKind: source.kind, candidates: await candidates(source, current?.doc, policy) };
      if (this.control.scope(from, false) !== scope) throw missing();
      this.plans.set(preview.planId, {
        scope, expires: Date.now() + IMPORT_REVIEW_MS, request, preview,
        sourceRevision: source.revision, documentRevision: current?.revision,
      });
      return structuredClone(preview);
    } finally { this.scanning--; }
  }

  async commit(params: ImportSpacesRequest, from: string): Promise<WorkspaceImportResult> {
    const scope = this.control.scope(from, true);
    this.sweep();
    if (!record(params) || typeof params.planId !== "string" ||
        Object.keys(params).some(k => k !== "planId" && k !== "candidateIds" && k !== "renames")) throw invalidImport();
    const plan = this.plans.get(params.planId);
    if (!plan || plan.scope !== scope) throw missing();
    const items = selection(params, plan.preview);
    const fingerprint = JSON.stringify(items.map(item => [item.candidateId, item.name]));
    const receipt = plan.receipt ??= { selection: fingerprint };
    if (receipt.selection !== fingerprint) throw conflict();
    return this.once(receipt, from, scope, () => this.write(plan, items, from, receipt));
  }

  private async once<T>(receipt: Receipt<T>, from: string, scope: string, start: () => Promise<T>): Promise<T> {
    const flight = receipt.flight ??= Promise.resolve().then(receipt.verify ?? start);
    let result: T;
    try { result = await flight; }
    catch (e) {
      if (flight === receipt.flight) delete receipt.flight;
      throw e;
    }
    if (scope !== this.control.scope(from, true)) throw missing();
    return structuredClone(result);
  }

  private check(scope: string, from: string, core: Core, expires: number) {
    if (this.control.scope(from, true) !== scope || this.control.core() !== core || expires <= Date.now()) throw conflict();
  }

  /** Never retry an ambiguous write. A lost receipt is success only if the exact reserved ids can be verified. */
  private async cas<T>(receipt: Receipt<T>, core: Core, before: Snapshot, spaces: HerdrDocSpace[],
    verified: (doc: HerdrDoc) => boolean, finish: () => T): Promise<T> {
    const version = before.version;
    receipt.verify = async () => {
      if (this.control.core() !== core) throw uncertain();
      const after = await snapshot(core);
      if (!after || after.version <= version || !verified(after.doc)) throw uncertain();
      const result = finish();
      delete receipt.verify;
      return result;
    };
    const result = await core.docSetCas(DOC, { ...before.doc, spaces }, before.version).catch(() => null);
    if (result?.conflict) {
      delete receipt.verify;
      throw conflict();
    }
    this.control.invalidate();
    // Some core versions synthesize a version on an empty ACK. Verify the actual document even on ok:true.
    return receipt.verify();
  }

  private async write(plan: Staged, items: WorkspaceImportCandidate[], from: string,
    receipt: Receipt<WorkspaceImportResult>): Promise<WorkspaceImportResult> {
    const core = this.control.core();
    if (!core || !plan.documentRevision) throw unavailable();
    const current = await snapshot(core);
    if (!current || current.revision !== plan.documentRevision) throw conflict();
    this.check(plan.scope, from, core, plan.expires);
    // CAS fences document changes. Revalidate the filesystem *after* the potentially slow core read.
    const fresh = await discoverWorkspaceSource(plan.request, this.control.policy()).catch(() => null);
    if (!fresh || fresh.revision !== plan.sourceRevision) throw conflict();
    const { spaces, result } = additions(items, current.doc);
    this.check(plan.scope, from, core, plan.expires);
    if (!spaces.length) return result;
    if (this.batches.size >= MAX_PENDING) throw new RpcFailure("conflict", "导入记录较多，请稍后重试");
    const expected = structuredClone(spaces);
    return this.cas(receipt, core, current, [...current.doc.spaces, ...spaces], doc =>
      expected.every(sp => isDeepStrictEqual(doc.spaces.filter(s => s.id === sp.id), [sp])), () => {
        this.batches.set(result.importId, { scope: plan.scope, created: expected, expires: Date.now() + IMPORT_UNDO_MS, receipt: {} });
        return result;
      });
  }

  async undo(params: { importId: string }, from: string): Promise<WorkspaceUndoResult> {
    const scope = this.control.scope(from, true);
    this.sweep();
    if (!record(params) || typeof params.importId !== "string" || Object.keys(params).length !== 1) throw invalidImport();
    const batch = this.batches.get(params.importId);
    if (!batch || batch.scope !== scope) throw missing();
    return this.once(batch.receipt, from, scope, () => this.remove(batch, from));
  }

  private async remove(batch: Undo, from: string): Promise<WorkspaceUndoResult> {
    const core = this.control.core();
    if (!core) throw unavailable();
    const current = await snapshot(core);
    if (!current) throw unavailable();
    const live = await core.listAll(true).catch(() => null);
    if (!live || live.some(t => !t || typeof t.address !== "string")) throw new RpcFailure("conflict", "无法核实空间是否仍为空，请刷新后重试");
    const terminals = [...live, ...core.terminals.values()];
    const result: WorkspaceUndoResult = { undone: [], skipped: [] };
    for (const original of batch.created) {
      const reason = undoReason(original, current.doc, terminals);
      if (reason) result.skipped.push({ spaceId: original.id, reason });
      else result.undone.push(original.id);
    }
    this.check(batch.scope, from, core, batch.expires);
    if (result.undone.length) {
      const removed = new Set(result.undone);
      return this.cas(batch.receipt, core, current, current.doc.spaces.filter(sp => !removed.has(sp.id)),
        doc => !doc.spaces.some(sp => removed.has(sp.id)), () => result);
    }
    return result;
  }
}
