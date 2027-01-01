/**
 * Unified OpenCU (`computer-use`) toggle synchronizer for Mobile Extension Marketplace.
 * Prevents split-brain where toggling `computer-use` only flipped local AsyncStorage
 * without invoking `cu.setEnabled` on the connected online host.
 */

export const MOBILE_CU_TOGGLE_RPC_TIMEOUT_MS = 15_000;

export interface MobileHostDeviceLike {
  id?: string;
  kind?: string;
  online?: boolean;
}

export function pickFirstOnlineMobileHostId(
  devices: Record<string, MobileHostDeviceLike | undefined> | undefined,
): string | null {
  if (!devices || typeof devices !== "object") return null;
  for (const d of Object.values(devices)) {
    if (d && d.kind === "host" && d.online && typeof d.id === "string" && d.id.trim()) {
      return d.id;
    }
  }
  return null;
}

export interface MobileComputerUseSyncDeps {
  enabled: boolean;
  setLocalEnabled: (enabled: boolean) => void;
  getDevices?: () => Record<string, MobileHostDeviceLike | undefined> | undefined;
  isMock?: () => boolean;
  callRpc?: (
    to: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<unknown>;
}

export interface MobileComputerUseSyncResult {
  syncedHostId: string | null;
  hostOffline: boolean;
}

export async function syncMobileComputerUseEnabled(
  deps: MobileComputerUseSyncDeps,
): Promise<MobileComputerUseSyncResult> {
  let hostId: string | null = null;
  let mock = false;

  if (deps.getDevices) {
    hostId = pickFirstOnlineMobileHostId(deps.getDevices());
  } else {
    try {
      const storeMod = await import("./store");
      hostId = pickFirstOnlineMobileHostId(
        storeMod.useLive?.getState?.()?.devices as
          | Record<string, MobileHostDeviceLike | undefined>
          | undefined,
      );
      const server = storeMod.useSettings?.getState?.()?.server;
      const mockMod = await import("./mock");
      mock = Boolean(server && mockMod.isMockServer(server));
    } catch {
      hostId = null;
    }
  }

  if (deps.isMock) {
    mock = deps.isMock();
  }

  if (hostId && !mock) {
    const rpc =
      deps.callRpc ??
      (await import("./relay").then(
        (m) =>
          m.call as unknown as (
            to: string,
            method: string,
            params: Record<string, unknown>,
            timeoutMs?: number,
          ) => Promise<unknown>,
      ));
    if (!rpc) throw new Error("RPC 客户端不可用，无法同步电脑操控开关。");
    await rpc(hostId, "cu.setEnabled", { enabled: deps.enabled, actor: "user" }, MOBILE_CU_TOGGLE_RPC_TIMEOUT_MS);
    deps.setLocalEnabled(deps.enabled);
    return { syncedHostId: hostId, hostOffline: false };
  }

  deps.setLocalEnabled(deps.enabled);
  return { syncedHostId: null, hostOffline: !mock };
}
