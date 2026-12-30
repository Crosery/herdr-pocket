import type { RpcResult } from "@herdr-pocket/protocol";

/**
 * Bounded viewer + host + agent/root scoped full-resolution file/image read cache (`24 MiB` / `48` entries LRU).
 *
 * Invariants:
 * 1. Zero quality degradation: stores exact full-resolution `files.read` result (`slice` + exact bytes).
 * 2. Strict scope isolation: keyed by `(viewerScope, deviceId, agentKey, root/cwd, spaceId, path, encoding)`.
 *    Two roots/agents on the same host with the same relative path (`same-name.md`) NEVER collide.
 * 3. Viewer-rotation late-receipt fence (`viewerScopeEpoch`): calling `setFullFileReadViewerScope` (on login/server/
 *    token/device switch) or `clearFullFileReadCache` clears all cached bytes and increments `viewerScopeEpoch`.
 *    Any late RPC receipt carrying an older `viewerEpoch` is NEVER written into the new viewer's cache and never
 *    reuses prior viewer bytes.
 * 4. Strong source version validation: sends `{ ifNoneMatchVersion, ifNoneMatchMtime, ifNoneMatchSize }`.
 *    `hostd` computes a single-read `v2:` cryptographic version over `(realPath, dev, ino, size, encoding, sha256(bytes))`
 *    and replies `{ unchanged: true }` ONLY when every byte and file identity match.
 * 5. Safe eviction & race handling: returns `{ ...response, retry: true }` on eviction/supersede so callers issue
 *    one unconditional `files.read` rather than rendering 0-byte empty content or clobbering a newer entry.
 */

export const FULL_FILE_READ_CACHE_MAX_ENTRIES = 48;
export const FULL_FILE_READ_CACHE_MAX_BYTES = 24 * 1024 * 1024;

type ReadResult = RpcResult<"files.read">;
export type ResolvedConditionalFileRead = ReadResult & { retry?: boolean };

export interface FullFileReadScope {
  viewerScope?: string;
  viewerEpoch?: number;
  deviceId?: string;
  agentKey?: string;
  cwd?: string;
  root?: string;
  spaceId?: string;
}

export interface CachedFullFileEntry {
  slice: ReadResult;
  version?: string;
  resolvedPath?: string;
  mtime: number;
  size: number;
  approxBytes: number;
  storedSeq: number;
}

const cache = new Map<string, CachedFullFileEntry>();
let totalBytes = 0;
let activeViewerScope = "default";
let viewerScopeEpoch = 0;
let storeSeq = 0;

/** Derives a non-secret viewer scope digest from `(server, token, deviceId)` — never embeds raw tokens. */
export function buildFullFileReadViewerScope(
  server: string | null | undefined,
  token: string | null | undefined,
  deviceId?: string | null,
): string {
  const normServer = (server ?? "").trim().replace(/\/+$/, "");
  const normDev = (deviceId ?? "").trim();
  const tok = token ?? "";
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < tok.length; i += 1) {
    const ch = tok.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  const tokDigest = tok ? `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}` : "anon";
  return `${normServer}|${normDev}|${tokDigest}`;
}

export function getFullFileReadViewerEpoch(): number {
  return viewerScopeEpoch;
}

export function assertFullFileReadViewerEpoch(expectedEpoch: number | undefined): void {
  if (expectedEpoch !== undefined && expectedEpoch !== viewerScopeEpoch) {
    throw createViewerScopeAbortError();
  }
}

export function setFullFileReadViewerScope(viewerScope: string | undefined): void {
  const next = viewerScope?.trim() || "default";
  if (next !== activeViewerScope) {
    cache.clear();
    totalBytes = 0;
    activeViewerScope = next;
    viewerScopeEpoch += 1;
  }
}

function makeKey(
  deviceId: string,
  path: string,
  encoding?: string,
  scope?: FullFileReadScope,
): string {
  const viewer = scope?.viewerScope?.trim() || activeViewerScope;
  const agent = scope?.agentKey?.trim() || "";
  const root = scope?.cwd?.trim() || scope?.root?.trim() || "";
  const space = scope?.spaceId?.trim() || "";
  return [viewer, deviceId, agent, root, space, path, encoding ?? ""].join("\u0000");
}

function estimateSliceBytes(slice: ReadResult): number {
  const b64 = typeof slice.base64 === "string" ? slice.base64.length : 0;
  const txt = typeof slice.text === "string" ? slice.text.length * 2 : 0;
  return Math.max(256, b64 + txt);
}

export function getCachedFullFileRead(
  deviceId: string | undefined,
  path: string | undefined,
  encoding?: string,
  scope?: FullFileReadScope,
): CachedFullFileEntry | null {
  if (!deviceId || !path) return null;
  if (scope?.viewerEpoch !== undefined && scope.viewerEpoch !== viewerScopeEpoch) return null;
  const key = makeKey(deviceId, path, encoding, scope);
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

export function buildConditionalFileReadParams(
  deviceId: string | undefined,
  path: string | undefined,
  offset: number,
  encoding?: string,
  scope?: FullFileReadScope,
): { ifNoneMatchVersion?: string; ifNoneMatchMtime?: number; ifNoneMatchSize?: number } {
  if (offset !== 0) return {};
  const hit = getCachedFullFileRead(deviceId, path, encoding, scope);
  if (!hit || !hit.version) return {};
  return {
    ifNoneMatchVersion: hit.version,
    ifNoneMatchMtime: hit.mtime,
    ifNoneMatchSize: hit.size,
  };
}

function createViewerScopeAbortError(): Error {
  const err = new Error("登录身份已切换，已取消旧文件读取");
  err.name = "AbortError";
  return err;
}

export function resolveConditionalFileReadResult(
  deviceId: string | undefined,
  path: string | undefined,
  offset: number,
  encoding: string | undefined,
  response: ReadResult,
  scope?: FullFileReadScope,
): ResolvedConditionalFileRead {
  // Viewer/login rotation while RPC was in flight (A->B or A->B->A): cancel cleanly via AbortError
  // for cold, conditional, AND offset>0 continuation reads — never retry under the new viewer, never
  // yield stale bytes, and never pollute the new viewer's cache.
  if (scope?.viewerEpoch !== undefined && scope.viewerEpoch !== viewerScopeEpoch) {
    throw createViewerScopeAbortError();
  }
  if (offset !== 0 || !deviceId || !path) return response;
  if (response.unchanged === true) {
    const hit = getCachedFullFileRead(deviceId, path, encoding, scope);
    if (
      hit &&
      hit.version &&
      response.version &&
      hit.version === response.version &&
      hit.mtime === response.mtime &&
      hit.size === response.size &&
      (!response.resolvedPath || !hit.resolvedPath || hit.resolvedPath === response.resolvedPath)
    ) {
      return hit.slice;
    }
    return { ...response, retry: true };
  }
  if (
    !response.truncated &&
    response.kind !== "dir" &&
    response.version &&
    (response.base64 !== undefined || response.text !== undefined)
  ) {
    putCachedFullFileRead(deviceId, path, encoding, response, scope);
    if (response.resolvedPath && response.resolvedPath !== path) {
      putCachedFullFileRead(deviceId, response.resolvedPath, encoding, response, scope);
    }
  }
  return response;
}

export function putCachedFullFileRead(
  deviceId: string,
  path: string,
  encoding: string | undefined,
  slice: ReadResult,
  scope?: FullFileReadScope,
): void {
  if (!deviceId || !path || slice.truncated || slice.unchanged || !slice.version) return;
  if (scope?.viewerEpoch !== undefined && scope.viewerEpoch !== viewerScopeEpoch) return;
  const approxBytes = estimateSliceBytes(slice);
  if (approxBytes > FULL_FILE_READ_CACHE_MAX_BYTES) return;
  const key = makeKey(deviceId, path, encoding, scope);
  const prev = cache.get(key);
  if (prev) {
    if (slice.mtime < prev.mtime) return;
    totalBytes = Math.max(0, totalBytes - prev.approxBytes);
    cache.delete(key);
  }
  while (
    cache.size >= FULL_FILE_READ_CACHE_MAX_ENTRIES ||
    totalBytes + approxBytes > FULL_FILE_READ_CACHE_MAX_BYTES
  ) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) totalBytes = Math.max(0, totalBytes - oldest.approxBytes);
  }
  cache.set(key, {
    slice,
    version: slice.version,
    resolvedPath: slice.resolvedPath,
    mtime: slice.mtime,
    size: slice.size,
    approxBytes,
    storedSeq: ++storeSeq,
  });
  totalBytes += approxBytes;
}

export function clearFullFileReadCache(): void {
  cache.clear();
  totalBytes = 0;
  viewerScopeEpoch += 1;
}

export function getFullFileReadCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: totalBytes };
}
