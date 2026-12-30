/**
 * Unified, human-safe error classification and payload validation for native Mobile Companion Phone Memos.
 * Never exposes raw machine errors (`[object Object]`, `Network request failed`, `not found`, stack strings).
 */
import type { AssistantMemoListResponse, AssistantMemoRecord } from "@herdr-pocket/protocol";

export type MobileMemoSyncErrorKind =
  | "legacy_server"
  | "not_found"
  | "offline"
  | "server_unavailable"
  | "invalid_response"
  | "conflict"
  | "unauthorized"
  | "unknown";

export interface ClassifiedMobileMemoError {
  kind: MobileMemoSyncErrorKind;
  message: string;
}

export function createInvalidMobileMemoPayloadError(): Error & { memoErrorKind: MobileMemoSyncErrorKind } {
  return Object.assign(new Error("invalid_memo_payload"), { memoErrorKind: "invalid_response" as const });
}

export function isValidMobileMemoRecord(item: unknown): item is AssistantMemoRecord {
  if (!item || typeof item !== "object") return false;
  const rec = item as Record<string, unknown>;
  return typeof rec.id === "string" && rec.id.length > 0 && typeof rec.content === "string";
}

export function assertValidMobileMemoListResponse(res: unknown): AssistantMemoListResponse {
  if (!res || typeof res !== "object") throw createInvalidMobileMemoPayloadError();
  const rec = res as Record<string, unknown>;
  if (rec.ok === false || !Array.isArray(rec.memos)) throw createInvalidMobileMemoPayloadError();
  if (!rec.memos.every(isValidMobileMemoRecord)) throw createInvalidMobileMemoPayloadError();
  return res as AssistantMemoListResponse;
}

export function assertValidMobileMemoMutationResponse(res: unknown): { memo: AssistantMemoRecord; revision: number } {
  if (!res || typeof res !== "object") throw createInvalidMobileMemoPayloadError();
  const rec = res as Record<string, unknown>;
  if (rec.ok === false || !isValidMobileMemoRecord(rec.memo)) throw createInvalidMobileMemoPayloadError();
  return res as { memo: AssistantMemoRecord; revision: number };
}

export function extractMobileMemoHttpError(status: number, body: unknown): Error & { status: number; code?: string } {
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  let code: string | undefined;
  let msg = "";
  if (typeof rec.message === "string" && rec.message.trim()) msg = rec.message.trim();
  if (typeof rec.error === "string" && rec.error.trim()) {
    if (!msg) msg = rec.error.trim();
  } else if (rec.error && typeof rec.error === "object") {
    const nested = rec.error as Record<string, unknown>;
    if (typeof nested.code === "string") code = nested.code;
    if (!msg && typeof nested.message === "string" && nested.message.trim()) msg = nested.message.trim();
    if (!msg && typeof nested.code === "string" && nested.code.trim()) msg = nested.code.trim();
  }
  if (!code && typeof rec.code === "string") code = rec.code;
  const err = Object.assign(new Error(msg || `HTTP ${status}`), { status, ...(code ? { code } : {}) });
  return err;
}

export function classifyMobileMemoSyncError(
  err: unknown,
  op: "load" | "create" | "update" | "save" | "delete" | "restore",
): ClassifiedMobileMemoError {
  const rec = (err && typeof err === "object" ? err : {}) as {
    memoErrorKind?: MobileMemoSyncErrorKind;
    httpStatus?: number;
    status?: number;
    code?: unknown;
    message?: unknown;
  };
  const explicitKind = rec.memoErrorKind;
  const status = typeof rec.httpStatus === "number" ? rec.httpStatus : typeof rec.status === "number" ? rec.status : 0;
  const code = typeof rec.code === "string" ? rec.code.toLowerCase() : "";
  const raw = typeof rec.message === "string" ? rec.message.trim() : "";
  const isRouteMissing = /^cannot (?:get|post|patch|delete)\b/i.test(raw);
  const isItemOp = op === "update" || op === "delete" || op === "restore";

  let kind: MobileMemoSyncErrorKind = explicitKind ?? "unknown";
  if (!explicitKind) {
    if (status === 409 || code === "conflict" || /(?:409|conflict|版本冲突|已被.*更新|已在.*修改|已在.*删除|已变更)/i.test(raw)) {
      kind = "conflict";
    } else if (status === 401 || status === 403 || code === "unauthorized" || code === "forbidden") {
      kind = "unauthorized";
    } else if (
      (isItemOp && (status === 404 || code === "not_found") && !isRouteMissing && code !== "unsupported") ||
      (op === "save" && code === "not_found" && /(?:未找到|不存在|永久删除|已删除|memo not found)/i.test(raw))
    ) {
      kind = "not_found";
    } else if (
      status === 404 ||
      status === 501 ||
      code === "not_found" ||
      code === "unsupported" ||
      /^(?:not found|404|cannot (?:get|post|patch|delete))/i.test(raw) ||
      /\b404\b/i.test(raw)
    ) {
      kind = "legacy_server";
    } else if (
      status >= 500 ||
      /(?:\b50[0-9]\b|service unavailable|bad gateway|gateway timeout|internal server error|服务不可用)/i.test(raw)
    ) {
      kind = "server_unavailable";
    } else if (
      code === "offline" ||
      code === "timeout" ||
      /(?:network request failed|failed to fetch|networkerror|fetch failed|econn|etimedout|enotfound|socket|abort|timeout|连不上|离线|网络)/i.test(raw)
    ) {
      kind = "offline";
    } else if (/invalid_memo_payload/i.test(raw)) {
      kind = "invalid_response";
    }
  }

  if (kind === "not_found") {
    if (op === "delete") return { kind, message: "原备忘录已在另一端删除，无需重复删除" };
    if (op === "restore") return { kind, message: "原备忘录已被永久删除，无法恢复" };
    return { kind, message: "原备忘录已在另一端永久删除，已保留本地草稿，不会自动新建；如需保存请点「另存为新备忘录」" };
  }

  if (kind === "legacy_server") {
    if (op === "delete") return { kind, message: "当前服务端版本较旧或记录已变动，未能确认删除结果，请升级服务端或刷新核对" };
    if (op === "restore") return { kind, message: "当前服务端版本较旧，暂不支持恢复此备忘录，请升级服务端后重试" };
    return { kind, message: "当前服务端版本较旧，暂不支持随身备忘录同步；本地草稿已保留，请升级服务端后重试" };
  }
  if (kind === "conflict") {
    if (op === "delete") return { kind, message: "备忘录已在其他端更新，已保留最新记录，请先核对后再删除" };
    if (op === "restore") return { kind, message: "备忘录已在其他端更新，已取消覆盖，请先查看最新内容" };
    return { kind, message: "备忘录已在其他端更新，已保留本地草稿，请先核对最新内容" };
  }
  if (kind === "offline") {
    if (op === "delete") return { kind, message: "网络连接中断，未能确认删除结果，已保留当前状态并可重试核对" };
    if (op === "restore") return { kind, message: "网络连接中断，暂时无法恢复，联网后可重试" };
    return { kind, message: "网络连接中断，暂无法同步备忘录；本地草稿已保留，联网后可重试" };
  }
  if (kind === "server_unavailable") {
    if (op === "delete") return { kind, message: "服务暂时不可用，未能完成删除，已保留当前状态，请稍后核对" };
    if (op === "restore") return { kind, message: "服务暂时不可用，暂时无法恢复，请稍后重试" };
    return { kind, message: "服务端暂时不可用，暂无法同步备忘录；已保留当前内容，请稍后重试" };
  }
  if (kind === "invalid_response") {
    if (op === "delete") return { kind, message: "服务端返回异常，未能确认删除结果，已尝试核对最新列表" };
    return { kind, message: "服务端返回的备忘录数据格式异常，已保留当前内容，请稍后重试" };
  }
  if (kind === "unauthorized") {
    return { kind, message: "当前登录态已失效，暂无法同步备忘录，请重新连接后重试" };
  }
  if (op === "delete") return { kind, message: "未能确认删除结果，已保留当前状态并尝试核对最新列表" };
  if (op === "restore") return { kind, message: "暂时无法完成恢复，请稍后核对最新列表" };
  if (op === "save") return { kind, message: "暂时无法保存到服务器，已保留本地未同步草稿，请稍后重试" };
  return { kind, message: "暂时无法同步备忘录，已保留当前内容，请稍后重试" };
}

/** Enforces optimistic version + live/trash state checks for local Demo Mode mutations identically to Relay SQLite. */
export function validateMobileDemoMemoMutation(
  cur: AssistantMemoRecord | undefined,
  op: "update" | "soft_delete" | "purge" | "restore" | "restore_version",
  expectedVersion?: number,
): string | null {
  if (!cur) {
    return op === "restore" ? "备忘录已被永久删除，无法恢复" : "未找到这条备忘录，请核对最新列表";
  }
  const isDeleted = cur.deletedAt != null;
  if (op === "update" || op === "restore_version") {
    if (isDeleted) return "备忘录已在其他端删除，已保留本地草稿，不会自动复活";
    if (typeof expectedVersion === "number" && cur.version !== expectedVersion) {
      return "备忘录已在其他端更新，已保留本地草稿，请先核对最新内容";
    }
    return null;
  }
  if (op === "soft_delete") {
    if (isDeleted) return "备忘录已在其他端移至最近删除，请核对最新列表";
    if (typeof expectedVersion === "number" && cur.version !== expectedVersion) {
      return "备忘录已在其他端更新，已保留最新记录，请先核对后再删除";
    }
    return null;
  }
  if (op === "purge") {
    if (!isDeleted) return "备忘录已在其他端恢复，已取消永久删除，请先核对最新内容";
    if (typeof expectedVersion === "number" && cur.version !== expectedVersion) {
      return "备忘录已在其他端更新，已保留最新记录，请先核对后再删除";
    }
    return null;
  }
  if (!isDeleted) return "备忘录已在其他端恢复，请先核对最新内容";
  if (typeof expectedVersion === "number" && cur.version !== expectedVersion) {
    return "备忘录已在其他端更新，已取消覆盖，请先查看最新内容";
  }
  return null;
}

/**
 * Resolves the create `draftKey` when copying an archived-generation memo into the active generation:
 * - Reuses an active, non-graduated pending draft with matching source content so retries keep their `requestId`.
 * - Otherwise allocates a fresh `archive_copy:<id>#<n>` key never seen in `unsyncedDrafts` or `graduatedDrafts`
 *   so independent explicit copies NEVER PATCH over a previously created/edited copy.
 */
export function resolveArchiveCopyDraftKey(
  sourceMemoId: string,
  sourceContent: string,
  unsyncedDrafts: Readonly<Record<string, { content?: string; requestId?: string } | undefined>>,
  graduatedDrafts: Readonly<Record<string, unknown>>,
  isGraduated?: (draftKey: string, requestId?: string) => boolean,
): string {
  const legacyKey = `archive_copy:${sourceMemoId}`;
  const prefix = `${legacyKey}#`;
  const matchesSource = (k: string) => k === legacyKey || k.startsWith(prefix);
  for (const [key, draft] of Object.entries(unsyncedDrafts)) {
    if (!draft || !matchesSource(key)) continue;
    if (draft.content !== undefined && draft.content !== sourceContent) continue;
    if (graduatedDrafts[key] || isGraduated?.(key, draft.requestId)) continue;
    return key;
  }
  let seq = 1;
  while (true) {
    const candidate = `${prefix}${seq}`;
    if (!unsyncedDrafts[candidate] && !graduatedDrafts[candidate] && !isGraduated?.(candidate)) return candidate;
    seq += 1;
  }
}
