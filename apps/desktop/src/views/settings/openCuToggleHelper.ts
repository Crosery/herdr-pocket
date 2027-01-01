/**
 * Unified OpenCU (`computer-use`) toggle synchronizer & SWR cache persistence for Desktop Settings.
 * Prevents split-brain between local `clientConfig.plugins.computerUse` and live
 * hostd `cu.setEnabled` RPC state across both local and remote hosts.
 */
import type { RpcResult } from "@herdr-pocket/protocol";
import type { CefRuntimeInstallStatus } from "../../lib/native";

export const CU_TOGGLE_RPC_TIMEOUT_MS = 15_000;
export const MAX_CACHED_CU_STATUS_HOSTS = 32;
export const PLUGINS_CEF_STATUS_STORAGE_KEY = "herdr.plugins.cefStatus.v1";
export const PLUGINS_CU_STATUS_STORAGE_KEY = "herdr.plugins.cuStatusByHost.v1";

export function loadPersistedCefStatus(): CefRuntimeInstallStatus | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(PLUGINS_CEF_STATUS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Partial<CefRuntimeInstallStatus>;
    if (typeof rec.installed !== "boolean" || typeof rec.running !== "boolean") return null;
    return { ...(rec as CefRuntimeInstallStatus), downloading: false };
  } catch {
    return null;
  }
}

export function persistCefStatus(next: CefRuntimeInstallStatus | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (!next) {
      localStorage.removeItem(PLUGINS_CEF_STATUS_STORAGE_KEY);
      return;
    }
    localStorage.setItem(PLUGINS_CEF_STATUS_STORAGE_KEY, JSON.stringify({ ...next, downloading: false }));
  } catch {
    // ignore storage errors
  }
}

export function loadPersistedCuStatusMap(): Map<string, RpcResult<"cu.status">> {
  const out = new Map<string, RpcResult<"cu.status">>();
  if (typeof localStorage === "undefined") return out;
  try {
    const raw = localStorage.getItem(PLUGINS_CU_STATUS_STORAGE_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [hostId, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!hostId || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Partial<RpcResult<"cu.status">>;
      if (typeof rec.platform !== "string" || typeof rec.installed !== "boolean") continue;
      out.set(hostId, {
        ...(rec as RpcResult<"cu.status">),
        sessions: Array.isArray(rec.sessions) ? rec.sessions : [],
        devices: Array.isArray(rec.devices) ? rec.devices : undefined,
      });
      if (out.size >= MAX_CACHED_CU_STATUS_HOSTS) break;
    }
  } catch {
    // ignore storage errors
  }
  return out;
}

export function persistCuStatusMap(map: ReadonlyMap<string, RpcResult<"cu.status">>): void {
  if (typeof localStorage === "undefined") return;
  try {
    const obj: Record<string, RpcResult<"cu.status">> = {};
    for (const [k, v] of map.entries()) obj[k] = v;
    localStorage.setItem(PLUGINS_CU_STATUS_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage errors
  }
}

export interface DesktopComputerUseSyncDeps {
  enabled: boolean;
  targetHostId: string;
  targetHostOnline: boolean;
  isRemoteHost: boolean;
  isMock: boolean;
  setLocalConfig: (enabled: boolean) => Promise<void>;
  callHostSetEnabled: (hostId: string, enabled: boolean) => Promise<unknown>;
  refreshStatus: (hostId: string) => void;
}

export async function syncDesktopComputerUseEnabled(
  deps: DesktopComputerUseSyncDeps,
): Promise<{ hostSynced: boolean }> {
  if (!deps.isRemoteHost) {
    await deps.setLocalConfig(deps.enabled);
  }
  if (deps.targetHostId && deps.targetHostOnline && !deps.isMock) {
    await deps.callHostSetEnabled(deps.targetHostId, deps.enabled);
    deps.refreshStatus(deps.targetHostId);
    return { hostSynced: true };
  }
  if (deps.targetHostId && deps.targetHostOnline) {
    deps.refreshStatus(deps.targetHostId);
  }
  return { hostSynced: false };
}
