import type { Device } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { refreshHostSpaces, rpcCall } from "./relay";
import { createStore, settingsStore } from "./store";

/** Dispatched on `window` to open the read-only local workspace importer modal from any view. */
export const OPEN_WORKSPACE_IMPORT_EVENT = "pocket:open-workspace-import";

/** User-facing notice shown when the target host does not implement read-only workspace import RPCs. */
export const WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE =
  "当前电脑主机端暂不支持工作区自动导入，升级主机端后可用";

/** User-facing notice shown in demo/mock mode before connecting a real host. */
export const WORKSPACE_IMPORT_DEMO_NOTICE =
  "当前处于演示模式；连接真实电脑主机端后可只读导入本机已有工作区";

/** User-facing notice shown when host advertises capabilities.workspaceImport === false (read-only preview only). */
export const WORKSPACE_IMPORT_READONLY_NOTICE =
  "当前电脑主机端仅支持只读预览（核心写入暂不可用，请确认主机端已连接或重新连接后再导入）";

export type WorkspaceImportSourceKind = "directory" | "archive";

export type WorkspaceImportConflict =
  | "none"
  | "same_folder"
  | "same_name_diff_folder"
  | "unreadable";

export interface WorkspaceImportCandidate {
  candidateId: string;
  name: string;
  folder: string;
  groupName?: string;
  conflict: WorkspaceImportConflict;
  existingSpaceId?: string;
}

export interface DiscoverImportableRequest {
  roots?: string[];
  archivePath?: string;
}

export interface DiscoverImportableWorkspacesResult {
  planId: string;
  sourceKind: WorkspaceImportSourceKind;
  candidates: WorkspaceImportCandidate[];
}

export interface ImportDiscoveredWorkspacesParams {
  planId: string;
  candidateIds: string[];
  renames?: Record<string, string>;
}

export interface ImportedWorkspaceRecord {
  candidateId: string;
  spaceId: string;
  name: string;
  folder: string;
  groupName?: string;
}

export type ImportSkippedReason = "same_folder" | "same_name_diff_folder" | "unreadable" | (string & {});

export interface ImportSkippedCandidate {
  candidateId: string;
  reason: ImportSkippedReason;
}

export interface ImportDiscoveredWorkspacesResult {
  importId: string;
  created: ImportedWorkspaceRecord[];
  skipped: ImportSkippedCandidate[];
}

export type UndoSkippedReason = "missing" | "modified" | "active" | "not_empty" | "unverified" | (string & {});

export interface UndoWorkspaceImportSkipped {
  spaceId: string;
  reason: UndoSkippedReason;
}

export interface UndoWorkspaceImportResult {
  undone: string[];
  skipped: UndoWorkspaceImportSkipped[];
}

export interface HostWithWorkspaceImportCapability {
  capabilities?: {
    guardedIdleClose?: boolean;
    workspaceImport?: boolean;
  };
}

export function hostSupportsWorkspaceImport(device: Device | undefined | null): boolean {
  return Boolean(
    (device as (Device & HostWithWorkspaceImportCapability) | null | undefined)?.capabilities?.workspaceImport === true,
  );
}

/** True ONLY when the host explicitly reports capabilities.workspaceImport === false (preview may work, write blocked). */
export function hostExplicitlyBlocksWorkspaceWrite(device: Device | undefined | null): boolean {
  return (device as (Device & HostWithWorkspaceImportCapability) | null | undefined)?.capabilities?.workspaceImport === false;
}

export function formatImportSkipReason(reason: string): string {
  switch (reason) {
    case "same_folder":
      return "目标目录已存在对应工作区";
    case "same_name_diff_folder":
      return "空间名称重复且目录不同，请重命名后再导入";
    case "unreadable":
      return "目标目录或档案条目不可读取";
    default:
      return reason || "已跳过";
  }
}

export function formatUndoSkipReason(reason: string): string {
  switch (reason) {
    case "missing":
      return "该工作区已不存在";
    case "modified":
      return "该工作区已被修改，为保护数据未自动撤销";
    case "active":
      return "该工作区当前处于激活状态，未自动撤销";
    case "not_empty":
      return "该工作区已包含会话或标签，未自动撤销";
    case "unverified":
      return "无法核验导入来源，未自动撤销";
    default:
      return reason || "未撤销";
  }
}

export type WorkspaceImportRpcCaller = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export interface WorkspaceImportModalState {
  open: boolean;
  deviceId: string | null;
}

export const workspaceImportModalStore = createStore<WorkspaceImportModalState>({
  open: false,
  deviceId: null,
});

export function openWorkspaceImportModal(deviceId?: string | null): void {
  const nextDeviceId = typeof deviceId === "string" && deviceId.trim() ? deviceId.trim() : null;
  workspaceImportModalStore.set({ open: true, deviceId: nextDeviceId });
}

export function closeWorkspaceImportModal(): void {
  workspaceImportModalStore.set({ open: false, deviceId: null });
}

export class WorkspaceImportUnsupportedError extends Error {
  readonly code = "unsupported";
  constructor(message = WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE) {
    super(message);
    this.name = "WorkspaceImportUnsupportedError";
  }
}

const UNSUPPORTED_METHOD_RE =
  /unknown[_\s-]?method|method[_\s-]?not[_\s-]?found|not[_\s-]?implemented|unimplemented|unsupported|no handler/i;
const FORBIDDEN_WRITE_RE = /forbidden|read[_\s-]?only|core[_\s-]?unavailable/i;

export function isWorkspaceImportUnsupportedError(err: unknown): boolean {
  if (err instanceof WorkspaceImportUnsupportedError) return true;
  if (!err || typeof err !== "object") {
    return typeof err === "string" && UNSUPPORTED_METHOD_RE.test(err);
  }
  const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "";
  const message =
    typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message : "";
  return UNSUPPORTED_METHOD_RE.test(code) || UNSUPPORTED_METHOD_RE.test(message);
}

export function isWorkspaceImportForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return typeof err === "string" && FORBIDDEN_WRITE_RE.test(err);
  }
  const code = typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code : "";
  const message =
    typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message : "";
  return FORBIDDEN_WRITE_RE.test(code) || FORBIDDEN_WRITE_RE.test(message);
}

export function formatWorkspaceImportError(err: unknown): string {
  if (isWorkspaceImportUnsupportedError(err)) {
    return WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE;
  }
  if (isWorkspaceImportForbiddenError(err)) {
    return WORKSPACE_IMPORT_READONLY_NOTICE;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  if (typeof err === "string" && err.trim()) {
    return err.trim();
  }
  return "操作失败，请稍后重试";
}

export function normalizeWorkspaceImportRoots(raw: string | readonly string[] | undefined | null): string[] {
  if (!raw) return [];
  const pieces = typeof raw === "string" ? raw.split(/\r?\n/) : raw;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of pieces) {
    const trimmed = String(item ?? "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Accepts POSIX absolute paths (`/...`), home-relative paths (`~/...`), Windows drive paths, or UNC paths. */
export function isValidWorkspaceImportAbsolutePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^(\/|~(?:\/|$)|[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/.test(trimmed);
}

export function validateDiscoverImportableParams(input: {
  sourceKind: WorkspaceImportSourceKind;
  roots?: readonly string[];
  archivePath?: string;
}): { ok: true; payload: DiscoverImportableRequest; sourceKind: WorkspaceImportSourceKind } | { ok: false; reason: string } {
  const sourceKind: WorkspaceImportSourceKind = input.sourceKind === "archive" ? "archive" : "directory";
  const roots = normalizeWorkspaceImportRoots(input.roots);
  const archivePath = typeof input.archivePath === "string" ? input.archivePath.trim() : "";

  if (sourceKind === "directory") {
    if (roots.length === 0) {
      return { ok: false, reason: "请先填写至少一个目标电脑上的绝对目录路径" };
    }
    const invalidRoot = roots.find((r) => !isValidWorkspaceImportAbsolutePath(r));
    if (invalidRoot) {
      return { ok: false, reason: `目录路径需为绝对路径（如 /workspace/projects）：${invalidRoot}` };
    }
    return { ok: true, sourceKind: "directory", payload: { roots } };
  }

  if (!archivePath) {
    return { ok: false, reason: "请先填写工作区记录文件的绝对路径" };
  }
  if (!isValidWorkspaceImportAbsolutePath(archivePath)) {
    return { ok: false, reason: `记录文件路径需为绝对路径（如 /workspace/workspaces.json）：${archivePath}` };
  }
  if (!archivePath.toLowerCase().endsWith(".json")) {
    return { ok: false, reason: `工作区记录文件需为 .json 文件（如 /workspace/workspaces.json）：${archivePath}` };
  }
  const invalidRoot = roots.find((r) => !isValidWorkspaceImportAbsolutePath(r));
  if (invalidRoot) {
    return { ok: false, reason: `允许解析的根目录需为绝对路径：${invalidRoot}` };
  }
  return {
    ok: true,
    sourceKind: "archive",
    payload: {
      archivePath,
      ...(roots.length > 0 ? { roots } : {}),
    },
  };
}

export function isCandidateSelectable(candidate: Pick<WorkspaceImportCandidate, "conflict">): boolean {
  return candidate.conflict === "none" || candidate.conflict === "same_name_diff_folder";
}

export function selectDefaultImportHostId(
  devices: Readonly<Record<string, Device | undefined>>,
  preferredDeviceId?: string | null,
  localHostId?: string | null,
): string {
  const hosts = Object.values(devices).filter((d): d is Device => Boolean(d && d.kind === "host"));
  if (hosts.length === 0) return "";
  if (preferredDeviceId) {
    const preferredOnline = hosts.find((d) => d.id === preferredDeviceId && d.online);
    if (preferredOnline) return preferredOnline.id;
  }
  if (localHostId) {
    const localOnline = hosts.find((d) => d.id === localHostId && d.online);
    if (localOnline) return localOnline.id;
  }
  const firstOnline = hosts.find((d) => d.online);
  if (firstOnline) return firstOnline.id;
  if (preferredDeviceId && hosts.some((d) => d.id === preferredDeviceId)) return preferredDeviceId;
  return hosts[0]!.id;
}

function normalizeConflict(value: unknown): WorkspaceImportConflict {
  if (
    value === "none" ||
    value === "same_folder" ||
    value === "same_name_diff_folder" ||
    value === "unreadable"
  ) {
    return value;
  }
  return "unreadable";
}

async function invokeWorkspaceImportRpc(
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  callRpc?: WorkspaceImportRpcCaller,
): Promise<unknown> {
  if (!deviceId.trim()) {
    throw new Error("请先选择一台在线电脑主机");
  }
  if (callRpc) {
    try {
      return await callRpc(deviceId, method, params);
    } catch (err) {
      if (isWorkspaceImportUnsupportedError(err)) {
        throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
      }
      throw err;
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return await rpcCall(deviceId, method as any, params as any);
  } catch (err) {
    if (isWorkspaceImportUnsupportedError(err)) {
      throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
    }
    throw err;
  }
}

export function isWorkspaceImportDemoMode(): boolean {
  const server = settingsStore.get().server;
  return Boolean(server && isMockServer(server));
}

/**
 * Pure read-only discovery RPC (`workspace.discoverImportable`).
 * Strictly validates explicit `sourceKind` and target-host paths before sending any RPC
 * so empty `{}` whole-machine scans are never issued.
 */
export async function discoverImportableWorkspaces(
  deviceId: string,
  opts: {
    sourceKind?: WorkspaceImportSourceKind;
    roots?: string[];
    archivePath?: string;
    callRpc?: WorkspaceImportRpcCaller;
  },
): Promise<DiscoverImportableWorkspacesResult> {
  const inferredKind: WorkspaceImportSourceKind =
    opts.sourceKind ?? (opts.archivePath?.trim() ? "archive" : "directory");
  const validation = validateDiscoverImportableParams({
    sourceKind: inferredKind,
    roots: opts.roots,
    archivePath: opts.archivePath,
  });
  if (!validation.ok) {
    throw new Error(validation.reason);
  }

  const raw = await invokeWorkspaceImportRpc(
    deviceId,
    "workspace.discoverImportable",
    validation.payload as unknown as Record<string, unknown>,
    opts.callRpc,
  );

  if (!raw || typeof raw !== "object") {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.planId !== "string" || !rec.planId.trim() || !Array.isArray(rec.candidates)) {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }

  const candidates: WorkspaceImportCandidate[] = [];
  for (const item of rec.candidates) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    const candidateId = typeof c.candidateId === "string" ? c.candidateId.trim() : "";
    const folder = typeof c.folder === "string" ? c.folder.trim() : "";
    const name = typeof c.name === "string" ? c.name.trim() : "";
    if (!candidateId || !folder) continue;
    candidates.push({
      candidateId,
      name: name || folder.split(/[\\/]/).filter(Boolean).pop() || candidateId,
      folder,
      ...(typeof c.groupName === "string" && c.groupName.trim() ? { groupName: c.groupName.trim() } : {}),
      conflict: normalizeConflict(c.conflict),
      ...(typeof c.existingSpaceId === "string" && c.existingSpaceId.trim()
        ? { existingSpaceId: c.existingSpaceId.trim() }
        : {}),
    });
  }

  return {
    planId: rec.planId,
    sourceKind: rec.sourceKind === "archive" ? "archive" : validation.sourceKind,
    candidates,
  };
}

/**
 * Imports selected workspace candidates via `workspace.importSpaces`.
 * Writes only empty space metadata without launching terminals or modifying source files.
 */
export async function importDiscoveredWorkspaces(
  deviceId: string,
  params: ImportDiscoveredWorkspacesParams,
  opts?: { callRpc?: WorkspaceImportRpcCaller },
): Promise<ImportDiscoveredWorkspacesResult> {
  if (!params.planId.trim()) {
    throw new Error("导入计划已失效，请重新扫描");
  }
  const candidateIds = [...new Set(params.candidateIds.map((id) => id.trim()).filter(Boolean))];
  if (candidateIds.length === 0) {
    throw new Error("请先勾选至少一个可导入的工作区");
  }

  const renames: Record<string, string> = {};
  if (params.renames) {
    for (const [id, nextName] of Object.entries(params.renames)) {
      const trimmed = nextName.trim();
      if (candidateIds.includes(id) && trimmed) {
        renames[id] = trimmed;
      }
    }
  }

  const payload: Record<string, unknown> = {
    planId: params.planId,
    candidateIds,
    ...(Object.keys(renames).length > 0 ? { renames } : {}),
  };

  const raw = await invokeWorkspaceImportRpc(
    deviceId,
    "workspace.importSpaces",
    payload,
    opts?.callRpc,
  );

  if (!raw || typeof raw !== "object") {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.importId !== "string" || !rec.importId.trim() || !Array.isArray(rec.created)) {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }

  const created: ImportedWorkspaceRecord[] = [];
  for (const item of rec.created) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.spaceId !== "string" || typeof c.name !== "string" || typeof c.folder !== "string") continue;
    created.push({
      candidateId: typeof c.candidateId === "string" ? c.candidateId : c.spaceId,
      spaceId: c.spaceId,
      name: c.name,
      folder: c.folder,
      ...(typeof c.groupName === "string" && c.groupName.trim() ? { groupName: c.groupName.trim() } : {}),
    });
  }

  const skipped: ImportSkippedCandidate[] = [];
  if (Array.isArray(rec.skipped)) {
    for (const item of rec.skipped) {
      if (!item || typeof item !== "object") continue;
      const s = item as Record<string, unknown>;
      const candidateId = typeof s.candidateId === "string" ? s.candidateId : "";
      const reason = typeof s.reason === "string" ? s.reason : "已跳过";
      if (candidateId) skipped.push({ candidateId, reason });
    }
  }

  if (!opts?.callRpc) {
    refreshHostSpaces(deviceId);
  }

  return {
    importId: rec.importId,
    created,
    skipped,
  };
}

/**
 * Reverts newly created, still-empty, unmodified spaces from a prior import via `workspace.undoImport`.
 */
export async function undoWorkspaceImport(
  deviceId: string,
  importId: string,
  opts?: { callRpc?: WorkspaceImportRpcCaller },
): Promise<UndoWorkspaceImportResult> {
  if (!importId.trim()) {
    throw new Error("缺少可撤销的导入记录编号");
  }

  const raw = await invokeWorkspaceImportRpc(
    deviceId,
    "workspace.undoImport",
    { importId: importId.trim() },
    opts?.callRpc,
  );

  if (!raw || typeof raw !== "object") {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.undone) || !Array.isArray(rec.skipped)) {
    throw new WorkspaceImportUnsupportedError(WORKSPACE_IMPORT_UNSUPPORTED_MESSAGE);
  }

  const undone = rec.undone.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  const skipped: UndoWorkspaceImportSkipped[] = [];
  for (const item of rec.skipped) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const spaceId = typeof s.spaceId === "string" ? s.spaceId : "";
    const reason = typeof s.reason === "string" ? s.reason : "已跳过";
    if (spaceId) skipped.push({ spaceId, reason });
  }

  if (!opts?.callRpc) {
    refreshHostSpaces(deviceId);
  }

  return { undone, skipped };
}
