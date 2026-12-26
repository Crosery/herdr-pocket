import type { RpcErrorCode } from "@herdr-pocket/protocol";
import type { HcTerminal } from "./hc.ts";
import type { HerdrAdapter } from "./herdr.ts";

/** A verified close failure must not fall through to a second, less specific destructive action. */
export class CloseTargetError extends Error {
  code: RpcErrorCode;
  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.code = code;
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
    const snapshot = attempt === 0 && initial !== undefined ? initial : await core.docGet("herdr-app");
    if (!snapshot) {
      if (attempt) throw new CloseTargetError("conflict", "空间布局已变化，无法重新读取，请刷新后重试");
      return;
    }
    const doc = snapshot.value as Document | null;
    if (!Array.isArray(doc?.spaces)) return;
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

export function uniqueSpace<T>(matches: T[]): T | undefined {
  if (matches.length > 1) throw new CloseTargetError("conflict", "存在同名空间，请选择具体空间后重试");
  return matches[0];
}

export function findSpace(spaces: Document[], id: string, name: string): Document | undefined {
  const match = uniqueSpace(spaces.filter((s) => s && (id ? s.id === id : s.name === name)));
  if (match?.machine) throw new CloseTargetError("forbidden", "不能在本机关闭其他电脑的空间，请切换到所属电脑");
  return match;
}

export async function finishTerminals(core: CloseCore, doomed: Set<string>): Promise<void> {
  // Detached children die with their parent. Independently placed children retain their own space.
  const children = new Map<string, string[]>();
  for (const [addr, t] of core.terminals) {
    if (!t.parent || t.labels?.["herdr.space"]) continue;
    const list = children.get(t.parent) ?? [];
    list.push(addr);
    children.set(t.parent, list);
  }
  for (const parent of doomed) {
    for (const child of children.get(parent) ?? []) doomed.add(child);
  }
  const results = await Promise.allSettled([...doomed].map(async (addr) => {
    const labels = core.terminals.get(addr)?.labels;
    const clear = { "herdr.space": "", "herdr.tab": "", where: "" };
    await core.label?.(addr, clear).catch(() => {});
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
    await core.rm?.(addr).catch(() => {});
  }));
  const failures = results.filter((r) => r.status === "rejected").length;
  if (failures) throw new CloseTargetError("internal", `仍有 ${failures} 个终端未能关闭，请刷新后重试`);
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
