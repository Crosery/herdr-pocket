/**
 * Deterministic multi-host device resolution for Assistant tools (B-15).
 *
 * Eliminates avoidable `要指定电脑` failures when:
 * 1. Exactly one online host exists,
 * 2. The current turn/space/ACP session is already bound to a single online host
 *    (`sourceDevice.localHostId`, pinned browser host, prior turn bound host, ACP host,
 *    or unique active-agent cwd match), or
 * 3. The model passes a natural local alias (`本机` / `这台电脑` / `local` / `current`).
 *
 * When genuinely ambiguous (`>= 2` online hosts with no context binding), returns a clear
 * actionable error listing ONLY online hosts with both ID and display name so the model can
 * pick the right computer in one retry.
 */
import type { Agent, Device } from "@herdr-pocket/protocol";
import { MATCH_MIN, foldName, pickOne, rank } from "./lookup.ts";
import { spaceOf, tokens } from "./boardAndAlerts.ts";

const LOCAL_HOST_ALIAS_RE = /^(?:本机|这台电脑|当前电脑|本地|本地电脑|当前主机|local|localhost|this\s+computer|current\s+(?:host|computer|device))$/i;
const ALL_HOSTS_ALIAS_RE = /^(?:all|全部|所有|全部电脑|所有电脑|\*)$/i;

export interface HostDeviceResolveContext {
  /** Verified sender device's co-located host ID (`turn.sourceDevice?.localHostId`). */
  fallbackHostId?: string;
  /** Online host ID already bound in the current turn (e.g. prior tool target or resolved ACP host). */
  boundHostId?: string;
  /** Host IDs currently owning pinned browser spaces in this turn. */
  pinnedBrowserHostIds?: readonly string[];
  /** Explicit cwd path hint (e.g. from `read_file` / `list_files`) for matching active online agents. */
  cwdHint?: string;
  /** Current live agents snapshot for unique cwd-based host inference. */
  agents?: readonly Agent[];
}

export function isAllHostsSelector(ref: unknown): boolean {
  if (ref === undefined || ref === null) return true;
  if (typeof ref !== "string") return false;
  const trimmed = ref.trim();
  return !trimmed || ALL_HOSTS_ALIAS_RE.test(trimmed);
}

export function isLocalHostAlias(ref: unknown): boolean {
  return typeof ref === "string" && LOCAL_HOST_ALIAS_RE.test(ref.trim());
}

function inferUniqueHostFromCwd(
  onlineHosts: readonly Device[],
  agents: readonly Agent[] | undefined,
  cwdHint: string | undefined,
): string | undefined {
  const cleanCwd = (cwdHint ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleanCwd || cleanCwd === "~" || cleanCwd === "." || !agents?.length) return undefined;
  const onlineIds = new Set(onlineHosts.map((d) => d.id));
  const matchedHosts = new Set<string>();
  for (const a of agents) {
    if (!onlineIds.has(a.deviceId) || !a.cwd) continue;
    const agentCwd = a.cwd.trim().replace(/[\\/]+$/, "");
    if (!agentCwd) continue;
    if (
      cleanCwd === agentCwd ||
      cleanCwd.startsWith(`${agentCwd}/`) ||
      cleanCwd.startsWith(`${agentCwd}\\`) ||
      agentCwd.startsWith(`${cleanCwd}/`) ||
      agentCwd.startsWith(`${cleanCwd}\\`)
    ) {
      matchedHosts.add(a.deviceId);
    }
  }
  return matchedHosts.size === 1 ? [...matchedHosts][0] : undefined;
}

export function resolveHostDeviceWithContext(
  devices: readonly Device[],
  ref: unknown,
  ctx: HostDeviceResolveContext = {},
): string {
  const hosts = devices.filter((d) => d.kind === "host");
  const online = hosts.filter((d) => d.online);
  const onlineById = new Map(online.map((d) => [d.id, d]));

  const pickFromContextOrSingleOnline = (): string => {
    if (ctx.fallbackHostId && onlineById.has(ctx.fallbackHostId)) {
      return ctx.fallbackHostId;
    }
    if (ctx.boundHostId && onlineById.has(ctx.boundHostId)) {
      return ctx.boundHostId;
    }
    if (ctx.pinnedBrowserHostIds?.length) {
      const onlinePinned = [...new Set(ctx.pinnedBrowserHostIds.filter((id) => onlineById.has(id)))];
      if (onlinePinned.length === 1) return onlinePinned[0]!;
    }
    const cwdHost = inferUniqueHostFromCwd(online, ctx.agents, ctx.cwdHint);
    if (cwdHost) return cwdHost;

    if (online.length === 1) return online[0]!.id;
    if (online.length === 0) {
      throw new Error(
        hosts.length > 0
          ? `现在没有在线的电脑（已配对但离线：${hosts.map((d) => `${d.id}=${d.name}`).join("、")}）`
          : "现在没有在线的电脑",
      );
    }
    throw new Error(
      `当前有 ${online.length} 台在线电脑且未绑定目标主机，请传 device 指定在线主机。要指定电脑：${online
        .map((d) => `${d.id}=${d.name}`)
        .join("、")}`,
    );
  };

  if (typeof ref !== "string" || !ref.trim() || isLocalHostAlias(ref)) {
    return pickFromContextOrSingleOnline();
  }

  const r = ref.trim();
  // Prefer online exact/substring match when multiple hosts share similar names.
  const exactOnline = online.find((d) => d.id === r) ?? online.find((d) => d.name.toLowerCase() === r.toLowerCase());
  if (exactOnline) return exactOnline.id;
  const hit =
    hosts.find((d) => d.id === r) ??
    online.find((d) => d.name.toLowerCase().includes(r.toLowerCase())) ??
    hosts.find((d) => d.name.toLowerCase().includes(r.toLowerCase()));
  if (hit) return hit.id;
  const pick = pickOne(r, hosts, (d) => [d.name]);
  if ("hit" in pick) return pick.hit.id;
  const available = online.length > 0
    ? online.map((d) => `${d.id}=${d.name}`).join("、")
    : hosts.map((d) => `${d.name}（离线）`).join("、");
  throw new Error(`没有叫「${r}」的电脑，当前可用在线电脑：${available || "无"}`);
}

export function formatAgentCostsSummary(
  agents: readonly Agent[],
  input: Record<string, unknown>,
  deps: {
    resolveDevice: (ref: unknown) => string;
    deviceName: (id: string) => string;
    handleOf: (a: Agent) => string;
  },
): string {
  let list = agents.filter((a) => !a.isShell);
  if (typeof input.device === "string" && input.device.trim()) {
    const id = deps.resolveDevice(input.device);
    list = list.filter((a) => a.deviceId === id);
  }
  if (typeof input.space === "string" && input.space.trim()) {
    const want = foldName(input.space);
    list = list.filter(
      (a) =>
        foldName(spaceOf(a) ?? "") === want ||
        (rank(input.space as string, [a], (x) => [spaceOf(x)])[0]?.score ?? 0) >= MATCH_MIN,
    );
  }
  if (!list.length) return "没有对得上的 agent。";
  const by = input.group_by === "agent" || input.group_by === "device" ? input.group_by : "space";
  const money = (n: number) => `$${n.toFixed(2)}`;
  const ctx = (a: Agent) =>
    a.contextTokens
      ? ` | 上下文 ${tokens(a.contextTokens)}${a.contextLimit ? `/${tokens(a.contextLimit)}（${Math.round((100 * a.contextTokens) / a.contextLimit)}%）` : ""}`
      : "";
  const known = list.filter((a) => a.costUsd !== undefined);
  const total = known.reduce((n, a) => n + (a.costUsd ?? 0), 0);
  const lines = [
    `开着的 ${list.length} 个 agent 合计 ${money(total)}${known.length < list.length ? `（${list.length - known.length} 个没有花费记录）` : ""}`,
  ];
  if (by === "agent") {
    for (const a of [...list].sort((x, y) => (y.costUsd ?? 0) - (x.costUsd ?? 0)).slice(0, 30)) {
      lines.push(
        `${deps.handleOf(a)} | ${deps.deviceName(a.deviceId)} / ${spaceOf(a) ?? "没有空间"} | ${a.costUsd !== undefined ? money(a.costUsd) : "无记录"}${a.model ? ` | ${a.model}` : ""}${ctx(a)}`,
      );
    }
  } else {
    const groups = new Map<string, Agent[]>();
    for (const a of list) {
      const k = by === "device" ? deps.deviceName(a.deviceId) : `${deps.deviceName(a.deviceId)} / ${spaceOf(a) ?? "没有空间"}`;
      groups.set(k, [...(groups.get(k) ?? []), a]);
    }
    const rows = [...groups]
      .map(([k, as]) => ({ k, as, sum: as.reduce((n, a) => n + (a.costUsd ?? 0), 0) }))
      .sort((x, y) => y.sum - x.sum);
    for (const g of rows.slice(0, 30)) {
      const top = [...g.as].sort((x, y) => (y.costUsd ?? 0) - (x.costUsd ?? 0))[0]!;
      lines.push(
        `${g.k} | ${money(g.sum)} | ${g.as.length} 个 agent | 最贵：${deps.handleOf(top)} ${top.costUsd !== undefined ? money(top.costUsd) : ""}`,
      );
    }
  }
  lines.push("（这是每个 agent 当前会话累计的花费；按天、按程序的历史花费用 usage 查。）");
  return lines.join("\n");
}
