import { encodeTextWithEncoding, type Agent, type FileEncoding } from "@herdr-pocket/protocol";

export const DISCONNECTED_SAVE_NO_CANDIDATE_MSG =
  "原空间连接已关闭，内容尚未写入磁盘（草稿已保留）。请先在该目录重新打开空间，或使用「复制全文 / 导出本地副本」。";

export const DISCONNECTED_SAVE_REBIND_AVAILABLE_MSG =
  "原空间连接已关闭，内容尚未写入磁盘（草稿已保留）。检测到同主机同目录下有运行中的连接，可确认重新绑定后保存，或使用「复制全文 / 导出本地副本」。";

export const DISCONNECTED_REBIND_TARGET_CHANGED_MSG =
  "原确认的同目录连接已变更或关闭，内容尚未写入磁盘（草稿已保留）。请使用「复制全文 / 导出本地副本」或重新确认同目录连接。";

export interface SameHostRootCandidateInput {
  sourceDeviceId: string | undefined;
  sourceAgentKey: string | undefined;
  sourceCwd: string | undefined;
  agentsByHost: Readonly<Record<string, readonly Agent[] | undefined>>;
  devices: Readonly<Record<string, { online?: boolean; name?: string } | undefined>>;
  isOptimistic?: (agentKey: string) => boolean;
  hostReadOnly?: boolean;
}

const DISCONNECTED_AGENT_ERROR_RE =
  /找不到这个\s*agent|agent.*(?:关掉|关闭|not\s*found|missing|closed|gone)|会话.*(?:关掉|关闭)|空间.*(?:关掉|关闭)|不在这台电脑上/i;

/**
 * Normalizes a workspace root path for strict equality comparison.
 * Returns empty string for missing, relative, or traversal paths so rebinding never guesses.
 */
export function normalizeCanonicalWorkspaceRoot(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const slashNorm = trimmed.replace(/\\/g, "/");
  const isUnc = slashNorm.startsWith("//");
  const isPosixAbs = slashNorm.startsWith("/");
  const isHome = slashNorm === "~" || slashNorm.startsWith("~/");
  const isWinDrive = /^[A-Za-z]:\//.test(slashNorm);
  if (!isPosixAbs && !isHome && !isWinDrive) return "";

  const prefix = isUnc ? "//" : "";
  const body = (isUnc ? slashNorm.slice(2) : slashNorm).replace(/\/{2,}/g, "/");
  const segments = body.split("/");
  if (segments.some((seg) => seg === ".." || seg === ".")) return "";

  let normalized = `${prefix}${body}`;
  if (isWinDrive) {
    normalized = `${normalized[0]!.toLowerCase()}${normalized.slice(1)}`;
  }
  if (normalized.length > 1 && !(isWinDrive && normalized.length === 3) && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Distinguishes a closed/disconnected Agent `not_found` failure from a missing file on disk.
 * Never masks `forbidden` (read-only host or secret-path guard) or other explicit RPC errors.
 */
export function isDisconnectedAgentFileError(
  err: unknown,
  opts?: { agentDisconnected?: boolean },
): boolean {
  const rec = err as { code?: string; message?: string } | null | undefined;
  if (!rec || rec.code === "forbidden") return false;
  if (rec.code !== "not_found") return false;
  if (opts?.agentDisconnected) return true;
  return DISCONNECTED_AGENT_ERROR_RE.test(String(rec.message ?? ""));
}

/**
 * Finds running, confirmed live Agents on the EXACT same host (`deviceId`) and EXACT same
 * canonical workspace root (`cwd`). Never crosses hosts, directories, subdirectories, or
 * read-only hosts, and never includes optimistic placeholders, dormant entries, or passive history.
 */
export function findSameHostSameRootWriteCandidates(input: SameHostRootCandidateInput): Agent[] {
  const {
    sourceDeviceId,
    sourceAgentKey,
    sourceCwd,
    agentsByHost,
    devices,
    isOptimistic,
    hostReadOnly = false,
  } = input;
  if (!sourceDeviceId || hostReadOnly) return [];
  if (devices[sourceDeviceId]?.online === false) return [];
  const targetRoot = normalizeCanonicalWorkspaceRoot(sourceCwd);
  if (!targetRoot) return [];

  const list = agentsByHost[sourceDeviceId];
  if (!Array.isArray(list) || list.length === 0) return [];

  const matched: Agent[] = [];
  for (const candidate of list) {
    if (!candidate || typeof candidate.key !== "string" || !candidate.key) continue;
    if (candidate.deviceId !== sourceDeviceId) continue;
    if (sourceAgentKey && candidate.key === sourceAgentKey) continue;
    if (isOptimistic?.(candidate.key)) continue;
    if (candidate.dormant) continue;
    if (candidate.source === "uniflo") continue;
    if (candidate.status === "offline") continue;
    if (normalizeCanonicalWorkspaceRoot(candidate.cwd) !== targetRoot) continue;
    matched.push(candidate);
  }

  matched.sort(
    (a, b) =>
      Number(Boolean(a.isShell)) - Number(Boolean(b.isShell)) ||
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
      a.key.localeCompare(b.key),
  );
  return matched;
}

/**
 * Re-validates a user-selected rebind target right before sending `files.write`.
 * Guarantees stale modal state can never write to an unauthorized or drifted connection.
 */
export function validateExplicitRebindTarget(
  candidateKey: string | undefined | null,
  input: SameHostRootCandidateInput,
): Agent | null {
  if (!candidateKey) return null;
  const eligible = findSameHostSameRootWriteCandidates(input);
  return eligible.find((a) => a.key === candidateKey) ?? null;
}

export function buildLocalCopyFilename(title?: string | null, filePath?: string | null): string {
  const raw = (title?.trim() || filePath?.trim() || "").replace(/\\/g, "/");
  const base = raw.split("/").filter(Boolean).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "unsaved-draft.txt";
}

export function buildDraftExportBlob(draft: string, encoding: FileEncoding = "utf-8"): Blob {
  try {
    const encoded = encodeTextWithEncoding(draft, encoding);
    const bytes = new Uint8Array(encoded.byteLength);
    bytes.set(encoded);
    return new Blob([bytes], { type: "text/plain;charset=utf-8" });
  } catch {
    return new Blob([draft], { type: "text/plain;charset=utf-8" });
  }
}

export function triggerLocalDraftDownload(opts: {
  draft: string;
  encoding?: FileEncoding;
  title?: string | null;
  filePath?: string | null;
  createUrl: (blob: Blob) => string;
  revokeUrl: (url: string) => void;
  revokeDelayMs: number;
  timers?: Set<ReturnType<typeof setTimeout>>;
}): { filename: string; bytes: number } {
  const filename = buildLocalCopyFilename(opts.title, opts.filePath);
  const blob = buildDraftExportBlob(opts.draft, opts.encoding ?? "utf-8");
  const url = opts.createUrl(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  const tid = setTimeout(() => {
    opts.timers?.delete(tid);
    opts.revokeUrl(url);
  }, opts.revokeDelayMs);
  opts.timers?.add(tid);
  return { filename, bytes: blob.size };
}
