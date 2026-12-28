import {
  ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS, acpCatalogIssue, acpIssueLabel,
  type AcpCatalogIssue, type AcpHarnessInfoView, type AssistantAcpConfig, type Device,
} from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistant.ts";

type Directory = readonly AcpHarnessInfoView[];
type HostSnapshot = { device: Device; rows?: Directory; failed?: boolean };
export type AcpDestination = Device | AcpRouteFailure | undefined;
const routingMessages = {
  owner: "本轮使用的电脑已离线或更换",
  pin: "指定的电脑已离线，请重新选择电脑",
  offline: "电脑已离线或更换",
  missing: "未安装",
  probe: "暂时无法检测",
  changed: "电脑或模型已更换，请确认后重试",
  unconfirmed: "未能确认本次执行结果，请先查看原电脑上的进度，避免重复操作",
};
type RouteIssue = AcpCatalogIssue | keyof typeof routingMessages;

/** Only local copy derived from closed codes, never raw peer diagnostics. */
export class AcpRouteFailure extends Error {
  constructor(...issues: RouteIssue[]) {
    const labels = issues.map(code => code === "auth_required" || code === "quota_exhausted" || code === "unavailable"
      ? acpIssueLabel(code) : routingMessages[code]);
    super("电脑智能体不可用：" + labels.join("、"));
  }
}

export function sameAcpOwner(host: AssistantHost, device: Device): boolean {
  return host.devices().some(live => live.kind === "host" && live.online && live.id === device.id &&
    live.createdAt === device.createdAt);
}

function candidates(host: AssistantHost, pin?: string) {
  // Freeze the incarnation before awaiting any host. Device objects in a
  // live store may be mutated or reused by the next registration.
  return host.devices().filter(d => d.kind === "host" && d.online && (!pin || pin === d.id))
    .map(d => ({ ...d }));
}

async function inspect(host: AssistantHost, device: Device, multi: boolean, zero = false): Promise<HostSnapshot> {
  try {
    let rows = host.acpHarnesses?.(device.id);
    if (host.resolveAcpHarnesses) {
      const found = await host.resolveAcpHarnesses(device.id, multi);
      if (found.length) rows = found;
      else if (multi) return { device, failed: true };
    } else if (!rows && (multi || zero)) {
      rows = (await host.call(device.id, "acp.harnesses", {}, ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS)).harnesses;
    }
    return { device, rows };
  } catch {
    return { device, failed: true };
  }
}

function usable(row: AcpHarnessInfoView): boolean {
  return Boolean(row?.id?.trim() && row.available && !acpCatalogIssue(row));
}

/** Auto-configuration uses exactly one computer's harness IDs. A backup
 * installed only on another host is not a valid fallback for this RPC. */
export async function discoverAcpDefault(host: AssistantHost) {
  const hosts = candidates(host);
  const snapshots = await Promise.all(hosts.map(d => inspect(host, d, hosts.length > 1, true)));
  const ready = snapshots.flatMap(({ device, rows }) => {
    if (!rows?.length || !sameAcpOwner(host, device)) return [];
    const choices = rows.filter(usable);
    return choices.length ? [{ device, choices, live: choices.some(h => h.health === "healthy") }] : [];
  });
  const best = ready.find(s => s.live) ?? ready[0];
  if (!best) return;
  const {device,choices} = best;
  const primary = choices.find(h => h.health === "healthy") ?? choices[0]!;
  const config: AssistantAcpConfig = {
    harness: primary.id, deviceId: device.id, permissionMode: "auto", fallbackToModel: false,
    // Preserve the zero-state limit of three local backups.
    fallbacks: choices.filter(h => h.id !== primary.id).slice(0, 3).map(h => ({harness:h.id})),
  };
  return { device, config, choices };
}

/** One selector per conversational turn. Fan out only metadata reads; after
 * dispatch, subsequent tool rounds and cancellations stay with that owner.
 * An explicit device is a constraint, never merely a sorting preference. */
export class AcpDeviceRouter {
  private readonly host: AssistantHost;
  private readonly sticky: boolean;
  private selected?: HostSnapshot;
  constructor(host: AssistantHost, sticky: boolean) {
    this.host = host;
    this.sticky = sticky;
  }
  directory(id: string) {
    return this.selected?.device.id === id ? this.selected.rows : undefined;
  }

  async resolve(cfg: AssistantAcpConfig, signal?: AbortSignal): Promise<AcpDestination> {
    const pin = cfg.deviceId?.trim();
    const held = this.sticky ? this.selected?.device : undefined;
    if (held && ((pin && held.id !== pin) || !sameAcpOwner(this.host, held))) {
      return new AcpRouteFailure("owner");
    }
    const hosts = candidates(this.host, held?.id || pin);
    if (!hosts.length) return pin ? new AcpRouteFailure("pin") : undefined;
    const snapshots = await Promise.all(hosts.map(d => inspect(this.host, d, hosts.length > 1)));
    if (signal?.aborted) throw new Error("cancelled");
    const reasons = new Set<RouteIssue>();
    const targetModel = cfg.model?.trim();
    const ranked = snapshots.flatMap(snapshot => {
      const {device, rows, failed} = snapshot;
      if (!sameAcpOwner(this.host, device)) { reasons.add("offline"); return []; }
      if (failed || (hosts.length > 1 && !rows?.length)) { reasons.add("probe"); return []; }
      const match = rows?.find(h => h.id === cfg.harness);
      if (match && !usable(match)) {
        const issue = acpCatalogIssue(match);
        reasons.add(match.probeStatus === "missing_binary" ? "missing" : issue ?? "probe");
        return [];
      }
      if (!match && rows?.length) { reasons.add("missing"); return []; }
      // Legacy hosts and user-entered model IDs remain usable. An exact
      // match includes the provider: never equate two same-named suffixes.
      const exact = !targetModel || match?.models?.some(m => m.id === targetModel);
      return [{snapshot, advertised: Boolean(match), exact: Boolean(exact),
        verified: match?.health === "healthy", listed: Boolean(match?.models?.length)}];
    });
    ranked.sort((a,b) => Number(b.advertised) - Number(a.advertised) ||
      Number(b.exact) - Number(a.exact) || Number(b.verified) - Number(a.verified) ||
      Number(b.listed) - Number(a.listed));
    if (!ranked.length) return new AcpRouteFailure(...reasons);
    this.selected = ranked[0]!.snapshot;
    return this.selected.device;
  }

  valid(device: Device | undefined, before: AssistantAcpConfig, now?: AssistantAcpConfig) {
    return (!device || sameAcpOwner(this.host, device)) && now?.deviceId === before.deviceId &&
      now?.harness === before.harness && now.model === before.model && now.effort === before.effort &&
      now.permissionMode === before.permissionMode && now.fallbackToModel === before.fallbackToModel &&
      JSON.stringify(now.fallbacks ?? []) === JSON.stringify(before.fallbacks ?? []);
  }
}
