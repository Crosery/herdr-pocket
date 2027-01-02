/**
 * Multi-server profile store (unified Server + Account model), pending offline migration queue,
 * and cross-server one-click migration orchestrator.
 *
 * Security: on Tauri desktop, bearer tokens NEVER touch WebKit/WebView2 `localStorage` — they are
 * persisted strictly via Rust `0600` atomic `server-profiles.json`, and sign-out scrubs revoked tokens.
 */
import {
  HOST_MIGRATE_CLIENT_TIMEOUT_MS,
  classifyHostMigrationSupport,
  classifyMigrationFailure,
  isManagedOfficialServerUrl, normalizeMigrationTargetServerUrl,
  isWorkspaceMigrationSelection, isFullWorkspaceSelection, selectWorkspaceMigrationData,
  WORKSPACE_MIGRATION_BUNDLE_PATH, WORKSPACE_MIGRATION_IMPORT_PATH,
  type Device, type HostMigrateServerParams, type HostMigrateServerResult,
  type WorkspaceMigrationBundle, type WorkspaceMigrationImportOptions, type WorkspaceMigrationImportResult,
} from "@herdr-pocket/protocol";
import { clearDesktopServerProfiles, isTauri, loadDesktopServerProfiles, saveDesktopServerProfiles } from "./bridge";
import { isMockServer } from "./mock";
import {
  applyAuthenticatedPairResponse, createPairCode, getActiveToken, normalizeServer,
  registerServerProfileSignOutHook, registerServerProfileTransitionHook,
  restRequest, type ServerPairTransitionMeta,
} from "./relay";
import {
  MigrationRpcError,
  formatMigrationErrorForUser,
  invokeRemoteSourceHostRpc,
  probeSourceRelayHealth,
  verifyHostArrivedOnTarget,
  type SourceMigrationCapabilities,
} from "./serverMigrationUpgrade";
import { createStore, liveStore, settingsStore } from "./store";

export {
  MigrationRpcError,
  buildManualHostReconnectCommand,
  formatMigrationErrorForUser,
  invokeRemoteSourceHostRpc,
  setRemoteSourceRpcInvokerForTest,
  upgradeLegacySourceHostAndMigrate,
  verifyHostArrivedOnTarget,
  type SourceMigrationCapabilities,
} from "./serverMigrationUpgrade";

export type SavedServerMode = "official" | "lan" | "cloudflare" | "relay";
export interface ServerProfileAccount { kind: "official" | "self_hosted_default"; label: string; provider?: "google" | "github"; }
export interface SavedServerHostSnapshot { id: string; name: string; platform?: string; online: boolean; version?: string; capabilities?: Device["capabilities"]; lastSeenAt: number; }
export interface ServerProfile {
  server: string; label: string; mode: SavedServerMode; account: ServerProfileAccount;
  deviceId: string; deviceName: string; token: string; lastConnectedAt: number; lastKnownHosts: SavedServerHostSnapshot[];
}
export interface PendingOfflineHostMigration { id: string; sourceServer: string; targetServer: string; hostId: string; hostName: string; platform?: string; queuedAt: number; }
export interface ServerProfilesState { profiles: ServerProfile[]; pendingOffline: PendingOfflineHostMigration[]; }

const STORAGE_KEY = "atmamis-server-profiles-v1";
const MAX_PROFILES = 16;

function inferProfileMode(server: string, isOfficial?: boolean): SavedServerMode {
  if (isOfficial || isManagedOfficialServerUrl(server)) return "official";
  const host = server.replace(/^https?:\/\//i, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").toLowerCase();
  if (host.includes("cloudflare") || host.endsWith(".trycloudflare.com") || host.endsWith(".cfargotunnel.com")) return "cloudflare";
  if (
    host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".local") || host.endsWith(".lan") ||
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
  ) return "lan";
  return "relay";
}

function defaultLabel(server: string, mode: SavedServerMode): string {
  if (mode === "official") return "Atmamis 官方节点";
  const host = server.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return mode === "lan" ? `局域网 · ${host}` : host || server;
}

function parseState(raw: string | null | undefined): ServerProfilesState {
  if (!raw) return { profiles: [], pendingOffline: [] };
  try {
    const p = JSON.parse(raw) as Partial<ServerProfilesState>;
    return {
      profiles: Array.isArray(p.profiles) ? p.profiles.filter((x): x is ServerProfile => Boolean(x?.server && x.token && x.deviceId)).slice(0, MAX_PROFILES) : [],
      pendingOffline: Array.isArray(p.pendingOffline) ? p.pendingOffline.filter((x): x is PendingOfflineHostMigration => Boolean(x?.id && x.sourceServer && x.targetServer && x.hostId)) : [],
    };
  } catch { return { profiles: [], pendingOffline: [] }; }
}

function scrubLocalStorage(): void {
  try { if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

function loadInitialState(): ServerProfilesState {
  if (isTauri()) { scrubLocalStorage(); return { profiles: [], pendingOffline: [] }; }
  try {
    const raw = (typeof window !== "undefined" ? window.PocketHarmony?.getPref?.(STORAGE_KEY) : null) ||
      (typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null);
    return parseState(raw);
  } catch { return { profiles: [], pendingOffline: [] }; }
}

function persistState(s: ServerProfilesState): void {
  const empty = s.profiles.length === 0 && s.pendingOffline.length === 0;
  if (isTauri()) { scrubLocalStorage(); void (empty ? clearDesktopServerProfiles() : saveDesktopServerProfiles(JSON.stringify(s))); return; }
  const encoded = JSON.stringify(s);
  try { if (typeof window !== "undefined") empty ? window.PocketHarmony?.deletePref?.(STORAGE_KEY) : window.PocketHarmony?.setPref?.(STORAGE_KEY, encoded); } catch { /* ignore */ }
  try { if (typeof localStorage !== "undefined") empty ? localStorage.removeItem(STORAGE_KEY) : localStorage.setItem(STORAGE_KEY, encoded); } catch { /* ignore */ }
}
export const serverProfilesStore = createStore<ServerProfilesState>(loadInitialState());
const setPersisted = (updater: (prev: ServerProfilesState) => ServerProfilesState): void => serverProfilesStore.set((prev) => { const next = updater(prev); persistState(next); return next; });
/** Hydrates desktop `0600` server profiles from Rust storage (and scrubs any legacy localStorage copy). */
export async function hydrateServerProfiles(): Promise<void> {
  if (!isTauri()) return;
  scrubLocalStorage();
  const loaded = parseState(await loadDesktopServerProfiles());
  if (loaded.profiles.length === 0 && loaded.pendingOffline.length === 0) return;
  serverProfilesStore.set((prev) => {
    const merged = [...prev.profiles], pending = [...prev.pendingOffline];
    for (const p of loaded.profiles) if (!merged.some((m) => m.server === p.server)) merged.push(p);
    for (const q of loaded.pendingOffline) if (!pending.some((m) => m.id === q.id)) pending.push(q);
    return { profiles: merged.slice(0, MAX_PROFILES), pendingOffline: pending };
  });
}
if (isTauri()) void hydrateServerProfiles();

export function isSavedOfficialServerProfile(serverInput?: string | null): boolean {
  const norm = serverInput ? normalizeServer(serverInput) : "";
  if (!norm) return false;
  return serverProfilesStore.get().profiles.some((p) => p.server === norm && (p.mode === "official" || p.account.kind === "official"));
}

export function hostsFromDeviceMap(devices: Record<string, Device>): SavedServerHostSnapshot[] {
  return Object.values(devices)
    .filter((d) => d.kind === "host")
    .map((d) => ({ id: d.id, name: d.name, platform: d.platform, online: d.online, version: d.version, ...(d.capabilities ? { capabilities: d.capabilities } : {}), lastSeenAt: d.lastSeenAt }))
    .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt);
}

export function upsertServerProfile(input: {
  server: string; token: string; deviceId: string; deviceName: string;
  label?: string; account?: ServerProfileAccount; isOfficial?: boolean; lastKnownHosts?: SavedServerHostSnapshot[];
}): ServerProfile | null {
  const server = normalizeServer(input.server);
  if (!server || isMockServer(server) || !input.token.trim() || !input.deviceId.trim()) return null;
  let saved: ServerProfile | null = null;
  setPersisted((prev) => {
    const existing = prev.profiles.find((p) => p.server === server);
    const mode = inferProfileMode(server, input.isOfficial || existing?.mode === "official");
    const account: ServerProfileAccount = input.account ?? existing?.account ??
      (mode === "official" ? { kind: "official", label: "官方账号" } : { kind: "self_hosted_default", label: "默认机主账号" });
    saved = {
      server, label: input.label?.trim() || existing?.label || defaultLabel(server, mode), mode, account,
      deviceId: input.deviceId, deviceName: input.deviceName || existing?.deviceName || "本机",
      token: input.token, lastConnectedAt: Date.now(), lastKnownHosts: input.lastKnownHosts ?? existing?.lastKnownHosts ?? [],
    };
    return { ...prev, profiles: [saved, ...prev.profiles.filter((p) => p.server !== server)].slice(0, MAX_PROFILES) };
  });
  return saved;
}

export function snapshotCurrentServerProfile(): ServerProfile | null {
  const s = settingsStore.get();
  const token = getActiveToken();
  if (!s.server || isMockServer(s.server) || !token || !s.deviceId) return null;
  return upsertServerProfile({ server: s.server, token, deviceId: s.deviceId, deviceName: s.deviceName || "本机", lastKnownHosts: hostsFromDeviceMap(liveStore.get().devices) });
}

export function removeServerProfile(serverInput: string): void {
  const server = normalizeServer(serverInput);
  setPersisted((prev) => ({ profiles: prev.profiles.filter((p) => p.server !== server), pendingOffline: prev.pendingOffline.filter((q) => q.sourceServer !== server && q.targetServer !== server) }));
}
export function queuePendingOfflineHost(item: Omit<PendingOfflineHostMigration, "id" | "queuedAt">): void {
  const sourceServer = normalizeServer(item.sourceServer), targetServer = normalizeServer(item.targetServer);
  const id = `${sourceServer}\0${targetServer}\0${item.hostId}`;
  setPersisted((prev) => ({ ...prev, pendingOffline: [{ ...item, id, sourceServer, targetServer, queuedAt: Date.now() }, ...prev.pendingOffline.filter((q) => q.id !== id)] }));
}
export const removePendingOfflineHost = (id: string): void => setPersisted((prev) => ({ ...prev, pendingOffline: prev.pendingOffline.filter((q) => q.id !== id) }));

registerServerProfileTransitionHook(({ prevServer, prevToken, prevDeviceId, prevDeviceName, nextServer, nextPair, meta }) => {
  if (prevServer && !isMockServer(prevServer) && prevToken && prevDeviceId) {
    upsertServerProfile({ server: prevServer, token: prevToken, deviceId: prevDeviceId, deviceName: prevDeviceName || "本机", lastKnownHosts: hostsFromDeviceMap(liveStore.get().devices) });
  }
  if (!isMockServer(nextServer)) {
    upsertServerProfile({ server: nextServer, token: nextPair.token, deviceId: nextPair.device.id, deviceName: nextPair.device.name, label: meta?.label, account: meta?.account, isOfficial: meta?.isOfficial });
  }
});

registerServerProfileSignOutHook((signedOutServer) => {
  if (signedOutServer) removeServerProfile(signedOutServer);
  else if (isTauri()) scrubLocalStorage();
});

export async function switchToServerProfile(serverInput: string): Promise<ServerProfile> {
  const server = normalizeServer(serverInput);
  const target = serverProfilesStore.get().profiles.find((p) => p.server === server);
  if (!target) throw new Error("未找到对应的服务器档案");
  const before = settingsStore.get();
  const active = getActiveToken();
  // Never replace a valid connection with an expired or unreachable saved credential.
  await fetchServerProfileHosts(server, target.token);
  if (before.server !== settingsStore.get().server || active !== getActiveToken() ||
      !serverProfilesStore.get().profiles.some((p) => p.server === server && p.token === target.token)) {
    throw new Error("服务器档案已变化，请重新选择");
  }
  const meta: ServerPairTransitionMeta = { isOfficial: target.mode === "official", label: target.label, account: target.account };
  await applyAuthenticatedPairResponse(target.server, {
    token: target.token,
    device: { id: target.deviceId, name: target.deviceName, kind: "viewer", online: true, createdAt: target.lastConnectedAt, lastSeenAt: Date.now() },
  }, meta);
  return target;
}

export async function fetchServerProfileHosts(serverInput: string, token: string): Promise<SavedServerHostSnapshot[]> {
  const server = normalizeServer(serverInput);
  const res = await restRequest<{ devices?: Device[] }>(server, "/v1/devices", { token, timeoutMs: 8_000 });
  const hosts = (Array.isArray(res.devices) ? res.devices : [])
    .filter((d) => d.kind === "host")
    .map((d) => ({ id: d.id, name: d.name, platform: d.platform, online: d.online, version: d.version, ...(d.capabilities ? { capabilities: d.capabilities } : {}), lastSeenAt: d.lastSeenAt }))
    .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeenAt - a.lastSeenAt);
  setPersisted((prev) => ({ ...prev, profiles: prev.profiles.map((p) => (p.server === server && p.token === token ? { ...p, lastKnownHosts: hosts } : p)) }));
  return hosts;
}

/** Pre-flight probe fetching source hosts (with versions/capabilities) and Relay `/v1/health` version in parallel. */
export async function probeSourceMigrationCapabilities(
  sourceServerInput: string,
  sourceToken: string,
): Promise<SourceMigrationCapabilities> {
  const [hosts, health] = await Promise.all([
    fetchServerProfileHosts(sourceServerInput, sourceToken),
    probeSourceRelayHealth(sourceServerInput, sourceToken),
  ]);
  return { ...health, hosts };
}

export type RemoteHostMigrateInvoker = (sourceServer: string, sourceToken: string, hostId: string, params: HostMigrateServerParams) => Promise<HostMigrateServerResult>;
let customRemoteMigrateInvoker: RemoteHostMigrateInvoker | null = null;
export function setRemoteHostMigrateInvokerForTest(fn: RemoteHostMigrateInvoker | null): void { customRemoteMigrateInvoker = fn; }

export async function invokeRemoteHostMigrate(
  sourceServerInput: string, sourceToken: string, hostId: string, params: HostMigrateServerParams, timeoutMs = HOST_MIGRATE_CLIENT_TIMEOUT_MS,
): Promise<HostMigrateServerResult> {
  const sourceServer = normalizeServer(sourceServerInput);
  if (customRemoteMigrateInvoker) return customRemoteMigrateInvoker(sourceServer, sourceToken, hostId, params);
  return invokeRemoteSourceHostRpc<HostMigrateServerResult>(
    sourceServer,
    sourceToken,
    hostId,
    "host.migrateServer",
    params as unknown as Record<string, unknown>,
    timeoutMs,
  );
}

export type HostMigrationStatus = "idle" | "pairing" | "migrating" | "upgrading" | "upgrade_required" | "done" | "queued_offline" | "rolled_back" | "failed";

export function officialMigrationEndpoint(server: string): boolean {
  return isManagedOfficialServerUrl(server) || isSavedOfficialServerProfile(server);
}

async function transferWorkspace(
  source: string, sourceToken: string, target: string, targetToken: string, options?: WorkspaceMigrationImportOptions,
): Promise<WorkspaceMigrationImportResult> {
  if (!isWorkspaceMigrationSelection(options)) throw new Error("请明确选择要迁入的内容");
  const selection = { ...options };
  if (officialMigrationEndpoint(target)) selection.providers = false;
  if (!selection.providers || officialMigrationEndpoint(source)) selection.includeSecrets = false;
  if (!isWorkspaceMigrationSelection(selection)) throw new Error("当前目标不支持所选内容");
  const all = isFullWorkspaceSelection(selection);
  const path = WORKSPACE_MIGRATION_BUNDLE_PATH + (selection.includeSecrets ? "?includeSecrets=1" : "");
  const exported = await restRequest<WorkspaceMigrationBundle>(source, path, {
    token: sourceToken, timeoutMs: 20_000, redirect: "error",
    ...(!all ? { method: "POST", body: JSON.stringify(selection) } : {}),
  }).catch((err: unknown) => {
    const status = (err as { httpStatus?: number } | null)?.httpStatus;
    if (status === 404 || status === 405) {
      if (!all) throw new Error("来源服务器不支持按选项导出，请升级来源服务器后重试。不会改为全量上传。");
      throw new Error("来源服务器版本较旧，暂不支持工作区数据导出，请升级来源服务器后重试，或改为仅迁入电脑。");
    }
    throw err;
  });
  const bundle = selectWorkspaceMigrationData(exported, selection);
  return restRequest<WorkspaceMigrationImportResult>(target, WORKSPACE_MIGRATION_IMPORT_PATH, {
    method: "POST", token: targetToken, timeoutMs: 25_000, redirect: "error",
    body: JSON.stringify({ bundle, options: selection }),
  });
}

export interface OneClickServerMigrationResult {
  migrated: number;
  queuedOffline: number;
  failed: number;
  definiteFailed: number;
  unverifiedTransport: number;
  upgradeRequired: number;
  workspace?: WorkspaceMigrationImportResult;
  workspaceError?: string;
}

export async function runOneClickServerMigration(opts: {
  sourceServer: string; sourceToken: string; targetServer: string; targetToken: string; targetLabel?: string;
  hosts: SavedServerHostSnapshot[]; includeWorkspace: boolean; workspaceOptions?: WorkspaceMigrationImportOptions;
  onHostStatus?: (hostId: string, status: HostMigrationStatus, detail?: string) => void;
  confirmTargetArrivalIntervalMs?: number;
}): Promise<OneClickServerMigrationResult> {
  const targetNorm = normalizeMigrationTargetServerUrl(opts.targetServer);
  let migrated = 0, queuedOffline = 0, failed = 0, definiteFailed = 0, unverifiedTransport = 0, upgradeRequired = 0;
  if (!targetNorm || targetNorm === normalizeServer(opts.sourceServer)) throw new Error("请选择其他可信的 HTTPS 目标服务器");
  let workspace: WorkspaceMigrationImportResult | undefined;
  if (opts.includeWorkspace) {
    try {
      workspace = await transferWorkspace(opts.sourceServer, opts.sourceToken, targetNorm, opts.targetToken, opts.workspaceOptions);
    } catch (err) {
      // Older sources must not cause an implicit full export or a partial host cutover.
      return { migrated, queuedOffline, failed, definiteFailed, unverifiedTransport, upgradeRequired, workspaceError: err instanceof Error ? err.message : String(err) };
    }
  }
  for (const h of opts.hosts.filter((x) => !x.online)) {
    queuePendingOfflineHost({ sourceServer: opts.sourceServer, targetServer: targetNorm, hostId: h.id, hostName: h.name, platform: h.platform });
    opts.onHostStatus?.(h.id, "queued_offline", "已加入待迁入列表，上线后可一键补迁");
    queuedOffline += 1;
  }
  await Promise.all(opts.hosts.filter((x) => x.online).map(async (h) => {
    // Pre-flight guard: NEVER mint unused target pair codes for hosts known to lack `host.migrateServer`.
    if (classifyHostMigrationSupport(h) === "upgrade_required") {
      const detail = formatMigrationErrorForUser(new MigrationRpcError("unsupported: unknown method host.migrateServer", "unsupported"), h.version);
      opts.onHostStatus?.(h.id, "upgrade_required", detail);
      failed += 1;
      definiteFailed += 1;
      upgradeRequired += 1;
      return;
    }
    try {
      opts.onHostStatus?.(h.id, "pairing", "正在目标服务器签发一次性配对码…");
      const pair = await createPairCode(targetNorm, opts.targetToken, "host");
      opts.onHostStatus?.(h.id, "migrating", "正在原子切换服务器连接…");
      await invokeRemoteHostMigrate(opts.sourceServer, opts.sourceToken, h.id, { targetServer: targetNorm, pairCode: pair.code, targetLabel: opts.targetLabel });
      removePendingOfflineHost(`${normalizeServer(opts.sourceServer)}\0${targetNorm}\0${h.id}`);
      opts.onHostStatus?.(h.id, "done", "电脑已切换到目标服务器");
      migrated += 1;
    } catch (err) {
      const code = err instanceof MigrationRpcError ? err.code : (err as { code?: string } | null)?.code;
      const rawMsg = err instanceof Error ? err.message : String(err);
      const kind = err instanceof MigrationRpcError ? err.failureKind : classifyMigrationFailure(code, rawMsg);
      if (kind === "unverified_transport") {
        const arrived = await verifyHostArrivedOnTarget(targetNorm, opts.targetToken, h, {
          intervalMs: opts.confirmTargetArrivalIntervalMs,
        });
        if (arrived) {
          removePendingOfflineHost(`${normalizeServer(opts.sourceServer)}\0${targetNorm}\0${h.id}`);
          opts.onHostStatus?.(h.id, "done", "已核实电脑在目标服务器上线");
          migrated += 1;
          return;
        }
        opts.onHostStatus?.(h.id, "failed", formatMigrationErrorForUser(err, h.version));
        failed += 1;
        unverifiedTransport += 1;
        return;
      }
      const userMsg = formatMigrationErrorForUser(err, h.version);
      if (kind === "unsupported_host") {
        opts.onHostStatus?.(h.id, "upgrade_required", userMsg);
        upgradeRequired += 1;
      } else if (kind === "rolled_back") {
        opts.onHostStatus?.(h.id, "rolled_back", userMsg);
      } else {
        opts.onHostStatus?.(h.id, "failed", userMsg);
      }
      failed += 1;
      definiteFailed += 1;
    }
  }));
  return { migrated, queuedOffline, failed, definiteFailed, unverifiedTransport, upgradeRequired, workspace };
}
