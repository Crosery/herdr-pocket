import type { Device } from "@herdr-pocket/protocol";

export type MobileLinkLike = "idle" | "connecting" | "online" | "offline" | "unauthorized";

export type MobileDeviceAvailabilityState =
  | "online_direct"
  | "online_relay"
  | "relay_disconnected"
  | "offline";

export interface MobileDeviceAvailability {
  state: MobileDeviceAvailabilityState;
  /** True when the app currently has an active verified route (relay connected + online, or live direct link). */
  reachable: boolean;
  /** True when the device is a host reachable enough for Remote Desktop / Live Hardware Metrics. */
  canInteractHost: boolean;
  /** True when local relay connection is down and there is no live direct route (remote state cannot be verified). */
  relayDisconnected: boolean;
  /** True when a host currently has an active direct route (LAN / WebRTC / mapped TCP). */
  isDirect: boolean;
}

/**
 * Classifies a paired device's real-time reachability by combining:
 * 1) whether this phone has an active verified direct link to the host,
 * 2) whether this phone is currently connected to the relay (`link === "online"`),
 * 3) the relay-reported `device.online` state.
 *
 * When `link !== "online"` and there is no active direct link, the device is marked
 * `"relay_disconnected"` (`reachable: false`) rather than falsely claiming `"在线"`
 * or asserting the remote computer shut down (`"离线"`).
 */
export function resolveMobileDeviceAvailability(
  d: Pick<Device, "id" | "kind" | "online">,
  opts?: { link?: MobileLinkLike; hasDirect?: boolean },
): MobileDeviceAvailability {
  const link = opts?.link ?? "online";
  const relayOnline = link === "online";
  const isDirect = d.kind === "host" && Boolean(opts?.hasDirect);

  if (isDirect) {
    return {
      state: "online_direct",
      reachable: true,
      canInteractHost: true,
      relayDisconnected: !relayOnline,
      isDirect: true,
    };
  }

  if (!relayOnline) {
    return {
      state: "relay_disconnected",
      reachable: false,
      canInteractHost: false,
      relayDisconnected: true,
      isDirect: false,
    };
  }

  if (d.online) {
    return {
      state: "online_relay",
      reachable: true,
      canInteractHost: d.kind === "host",
      relayDisconnected: false,
      isDirect: false,
    };
  }

  return {
    state: "offline",
    reachable: false,
    canInteractHost: false,
    relayDisconnected: false,
    isDirect: false,
  };
}

/**
 * Returns true when a paired device is currently reachable from the mobile app:
 * either online over a connected relay, or a host with an active healthy direct link.
 */
export function isMobileDeviceReachable(
  d: Pick<Device, "id" | "kind" | "online">,
  directMap: Readonly<Record<string, string | undefined>>,
  link: MobileLinkLike = "online",
): boolean {
  return resolveMobileDeviceAvailability(d, {
    link,
    hasDirect: Boolean(directMap[d.id]),
  }).reachable;
}

/**
 * Formats a concise, honest single-line status subtitle for a device card.
 */
export function formatMobileDeviceSubline(opts: {
  device: Pick<Device, "id" | "kind" | "online" | "platform" | "lastSeenAt">;
  platformLabel?: string | null;
  agentCount: number;
  relTimeText: string;
  availability: MobileDeviceAvailability;
}): string {
  const { device, platformLabel, agentCount, relTimeText, availability } = opts;
  const statusPart =
    availability.state === "online_direct"
      ? availability.relayDisconnected
        ? "直连在线"
        : "在线 · 直连"
      : availability.state === "online_relay"
        ? "在线"
        : availability.state === "relay_disconnected"
          ? relTimeText
            ? `连接已断开，状态未知 · 上次可达 ${relTimeText}`
            : "连接已断开，状态未知"
          : `离线 · ${relTimeText}`;

  return [
    platformLabel || device.platform || null,
    device.kind === "host" ? `${agentCount} 个 agent` : "手机端",
    statusPart,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Formats the top header subtitle on the Mobile Devices page without reporting
 * false online counts when the relay connection is disconnected.
 */
export function formatMobileDevicesHeaderSub(opts: {
  list: readonly Pick<Device, "id" | "kind" | "online">[];
  directMap: Readonly<Record<string, string | undefined>>;
  link: MobileLinkLike;
  isDemo: boolean;
}): string {
  const { list, directMap, link, isDemo } = opts;
  const total = list.length;
  if (isDemo) {
    const online = list.filter((d) => isMobileDeviceReachable(d, directMap, "online")).length;
    return `${total} 台模拟设备，${online} 台在线`;
  }
  if (link === "online") {
    const online = list.filter((d) => isMobileDeviceReachable(d, directMap, link)).length;
    return `${total} 台设备，${online} 台在线`;
  }
  const directOnline = list.filter((d) => isMobileDeviceReachable(d, directMap, link)).length;
  if (directOnline > 0) {
    return `${total} 台设备，${directOnline} 台直连在线 · 中继已断开`;
  }
  return `${total} 台设备 · 连接已断开，状态未知`;
}

/**
 * Formats the subtitle of the per-device ActionSheet honestly across relay/direct/disconnected states.
 */
export function formatMobileDeviceActionSheetSub(
  device: Pick<Device, "kind">,
  availability: MobileDeviceAvailability,
): string {
  const kindLabel = device.kind === "host" ? "电脑" : "手机或其他客户端";
  const statusLabel =
    availability.state === "online_direct"
      ? availability.relayDisconnected
        ? "直连在线"
        : "在线 · 直连"
      : availability.state === "online_relay"
        ? "在线"
        : availability.state === "relay_disconnected"
          ? "连接已断开，状态未知"
          : "离线";
  return `${kindLabel} · ${statusLabel}`;
}

/**
 * Resolves the live device record for an open sheet/menu by ID so offline transitions,
 * relay disconnects, online recoveries, direct-only survival, and device removals reflect
 * immediately instead of rendering a stale `Device` snapshot captured when the sheet opened.
 */
export function resolveLiveMobileDevice(
  deviceId: string | null,
  devices: Readonly<Record<string, Device | undefined>>,
  directMap: Readonly<Record<string, string | undefined>>,
  link: MobileLinkLike = "online",
): Device | null {
  if (!deviceId) return null;
  const live = devices[deviceId];
  if (!live) return null;
  const reachable = isMobileDeviceReachable(live, directMap, link);
  if (reachable !== live.online) {
    return { ...live, online: reachable };
  }
  return live;
}

/**
 * Normalizes host records for summary metrics polling / fence reconciliation so a host
 * that lost relay connectivity while keeping a live direct link stays eligible, and a
 * relay-only host stops polling when the local relay link disconnects.
 */
export function withMobileDirectReachability(
  hosts: readonly Device[],
  directMap: Readonly<Record<string, string | undefined>>,
  link: MobileLinkLike = "online",
): Device[] {
  let changed = false;
  const out = hosts.map((h) => {
    const reachable = isMobileDeviceReachable(h, directMap, link);
    if (reachable !== h.online) {
      changed = true;
      return { ...h, online: reachable };
    }
    return h;
  });
  return changed ? out : (hosts as Device[]);
}
