/**
 * Live status boards (`voiceBoard`, `backendBoard`, timestamp-free `todoOnlyBoard`),
 * agent handle naming (`handlesFor`, `titleOf`), subscription quota aggregation,
 * unified alert collection, and launcher/space resolution helpers.
 */
import {
  clipAgentTitleHandle, isPrimaryQuotaBar,
  type Agent,
  type AgentQuotaBar,
  type AgentStatus,
  type AssistantConnectorConfig,
  type AssistantItem,
  type Device,
  type HostMetrics,
  type HostQuotasResult,
  type HostSubscriptionAccount,
  type LogEntry,
  type Notice,
  type Reminder,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";
import { dedupeConsecutiveAnchorSegments } from "./outboundFormatters.ts";
import { resolveScheduledTaskDueAt } from "./quietRuns.ts";
import { clip, clockTime, cnNumber, normName, oneLine, spokenFor, spokenTime } from "./speech.ts";
import { timeZone, zoneLabel, zonedDateKey } from "./timezone.ts";
import type { WorkspaceStore } from "./workspace.ts";

export const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
  omp: "omp",
  opencode: "OpenCode",
  gemini: "Gemini",
};

/** Remaining-quota alert thresholds (0..100%). */
export const QUOTA_LOW_REMAINING_PCT = 20;
export const QUOTA_CRITICAL_REMAINING_PCT = 5;
/** Unified `alerts` tool lookback windows, limits, RPC timeouts, and host health thresholds. */
export const ALERT_LOG_LOOKBACK_MS = 30 * 60_000;
export const ALERT_LOG_LIMIT = 8;
export const ALERT_NOTICE_LOOKBACK_MS = 30 * 60_000;
export const ALERT_RECENT_NOTICE_LIMIT = 6;
export const ALERT_CALENDAR_LOOKAHEAD_MS = 2 * 60 * 60_000;
export const HOST_QUOTAS_TIMEOUT_MS = 12_000;
export const HOST_METRICS_TIMEOUT_MS = 6_000;
export const ALERT_METRIC_CPU_HIGH_PCT = 90;
export const ALERT_METRIC_MEM_HIGH_PCT = 90;
export const ALERT_METRIC_DISK_HIGH_PCT = 90;
export const ALERT_METRIC_BATTERY_LOW_PCT = 15;
export const QUOTA_NOTE_ALERT_RE =
  /(?:429|rate[ _-]?limit|exhausted|expired|unauthoriz|forbidden|限流|耗尽|过期|失效|认证失败|异常)/i;

export function titleOf(a: Agent): string {
  const t = (a.title || a.preview || "").trim();
  if (t) return clip(oneLine(t), 40);
  const folder = a.cwd?.split("/").filter(Boolean).pop();
  return folder ? `${a.harness} @ ${folder}` : `${a.harness} ${a.localId}`;
}

export function spaceOf(a: Agent): string | undefined {
  return a.where?.split(" / ")[0]?.trim() || undefined;
}

/**
 * A short name for every agent that is not a plain shell: the name given in herdr,
 * else its space when alone there, else space and tab, else start of title, else
 * folder and program. Adds computer name when colliding across machines.
 */
export function handlesFor(agents: Agent[], deviceName: (id: string) => string): Map<string, string> {
  const real = agents.filter((a) => !a.isShell);
  const perSpace = new Map<string, number>();
  for (const a of real) {
    const space = spaceOf(a);
    if (space) perSpace.set(`${a.deviceId}\u0000${space}`, (perSpace.get(`${a.deviceId}\u0000${space}`) ?? 0) + 1);
  }
  const candidates = new Map<string, string[]>();
  for (const a of real) {
    const list: string[] = [];
    if (a.name?.trim()) {
      const cleanName = dedupeConsecutiveAnchorSegments(oneLine(a.name));
      if (cleanName) list.push(cleanName);
    }
    const space = spaceOf(a);
    const tab = a.where?.split(" / ").slice(1).join(" / ").trim();
    if (space && perSpace.get(`${a.deviceId}\u0000${space}`) === 1) list.push(space);
    if (space && tab && !/^\d+$/.test(tab)) {
      const nSpace = normName(space);
      const nTab = normName(tab);
      if (nSpace === nTab) list.push(space);
      else if (nSpace && nTab.startsWith(nSpace)) list.push(dedupeConsecutiveAnchorSegments(tab));
      else list.push(dedupeConsecutiveAnchorSegments(`${space} ${tab}`));
    }
    const title = clipAgentTitleHandle(a.title || a.preview || "");
    if (title) list.push(title);
    const folder = a.cwd?.split("/").filter(Boolean).pop();
    const program = HARNESS_NAMES[a.harness] ?? a.harness;
    list.push(folder ? `${folder} 的 ${program}` : `${program} ${a.localId}`);
    candidates.set(a.key, [...new Set(list)]);
  }
  const count = new Map<string, number>();
  for (const list of candidates.values()) {
    for (const c of new Set(list.map(normName))) count.set(c, (count.get(c) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const a of real) {
    const list = candidates.get(a.key)!;
    let handle = list.find((c) => count.get(normName(c)) === 1 && !taken.has(normName(c)));
    if (!handle) {
      handle = `${list[0]}（${deviceName(a.deviceId)}）`;
      if (taken.has(normName(handle))) handle = `${list[0]}（${deviceName(a.deviceId)} ${a.localId}）`;
    }
    taken.add(normName(handle));
    out.set(a.key, handle);
  }
  return out;
}

export function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

export function span(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
}

export function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

export function parseAgo(v: string, now: number): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(v.trim());
  if (!m) return now - 3_600_000;
  return now - Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as "s"]!;
}

export function fmtClock(t: number): string {
  return new Date(t).toLocaleString("zh-CN", {
    timeZone: timeZone(),
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function fmtTime(t: number): string {
  return new Date(t).toLocaleString("zh-CN", {
    timeZone: timeZone(),
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function clampPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

export function formatQuotaWindowLabel(label: string, windowMinutes?: number): string {
  const clean = label.trim() || "额度窗口";
  if (!windowMinutes || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return clean;
  if (/(?:5h|5\s*小时|7d|7\s*天|周|week|hour|day|分钟|min)/i.test(clean)) return clean;
  if (windowMinutes % 1440 === 0) return `${clean} (${windowMinutes / 1440}d)`;
  if (windowMinutes % 60 === 0) return `${clean} (${windowMinutes / 60}h)`;
  return `${clean} (${windowMinutes}m)`;
}

export function formatQuotaAlertTag(remainingPct: number): string {
  if (remainingPct === 0) return "[已耗尽/紧急告警]";
  if (remainingPct <= QUOTA_CRITICAL_REMAINING_PCT) return "[极低/紧急告警]";
  if (remainingPct <= QUOTA_LOW_REMAINING_PCT) return "[偏低告警]";
  return "";
}

export function formatAccountStatusTag(
  status: HostSubscriptionAccount["status"] | undefined,
  statusNote: string | undefined,
  stale: boolean,
): string {
  const note = statusNote ? `：${clip(oneLine(statusNote), 80)}` : "";
  if (status === "expired") return `[认证过期告警${note}]`;
  if (status === "error") return `[查询异常告警${note}]`;
  if (status === "needs_cli_upgrade") return `[需升级 CLI${note}]`;
  if (status === "no_quota_api") return `[无剩余额度接口${note}]`;
  return stale ? "[缓存旧值]" : "";
}

export function formatResetAt(resetAt: number | undefined, now: number): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return "";
  const clock = fmtTime(resetAt);
  const diffMs = resetAt - now;
  if (diffMs <= 0) return clock;
  const totalMin = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMin < 60) return `${clock}（约 ${totalMin} 分钟后）`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return `${clock}（约 ${totalHours} 小时${remMin ? ` ${remMin} 分钟` : ""}后）`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return `${clock}（约 ${days} 天${remHours ? ` ${remHours} 小时` : ""}后）`;
}

export interface BoardContext {
  now: number;
  devices: readonly Device[];
  agents: readonly Agent[];
  items: readonly AssistantItem[];
  reminders: readonly Reminder[];
  reasons: ReadonlyMap<string, string>;
  workspace?: WorkspaceStore;
  socialSnapshots: readonly AssistantConnectorConfig[];
  sourceAtlasPromptBlock?: string;
  deviceName: (id: string) => string;
}

function groupAgentsForBoard(agents: readonly Agent[], deviceName: (id: string) => string) {
  const real = agents.filter((a) => !a.isShell);
  const newest = (s: AgentStatus) => real.filter((a) => a.status === s).sort((x, y) => (y.statusSince ?? 0) - (x.statusSince ?? 0));
  return {
    agents: real,
    handles: handlesFor([...agents], deviceName),
    blocked: newest("blocked"),
    working: newest("working"),
    done: newest("done"),
    idle: real.filter((a) => a.status === "idle").length,
  };
}

function formatStopReason(reasons: ReadonlyMap<string, string>, a: Agent, handle: string, max: number): string {
  const r = reasons.get(a.key);
  if (!r) return "";
  return clip(r.replace(handle, "").replace(/^[\s，,、：:]+/, "").replace(/[。.]\s*$/, ""), max);
}

/** Voice call snapshot (no keys, at most 300 characters). */
export function buildVoiceBoard(ctx: BoardContext): string {
  const g = groupAgentsForBoard(ctx.agents, ctx.deviceName);
  const t = ctx.now;
  const hosts = ctx.devices.filter((d) => d.kind === "host");
  const online = hosts.filter((d) => d.online).length;
  const name = (a: Agent) => g.handles.get(a.key) ?? titleOf(a);
  const since = (a: Agent) => spokenFor(t - (a.statusSince ?? t));
  const build = (nBlocked: number, nWorking: number, nDone: number, reason: number): string => {
    const lines = [
      `现在是${spokenTime(t)}。${online ? `${cnNumber(online)}台电脑在线` : "没有电脑在线"}${hosts.length > online ? `，${cnNumber(hosts.length - online)}台离线` : ""}。`,
    ];
    if (!g.agents.length) return [...lines, "一个 agent 都没有。"].join("\n");
    const more = (n: number, shown: number) => (n > shown ? `，另外 ${n - shown} 个` : "");
    lines.push(
      g.blocked.length
        ? `等我的 ${g.blocked.length} 个：${g.blocked
            .slice(0, nBlocked)
            .map((a) => {
              const why = reason ? formatStopReason(ctx.reasons, a, name(a), reason) : "";
              return `${name(a)}（等了${since(a)}${why ? `，${why}` : ""}）`;
            })
            .join("；")}${more(g.blocked.length, nBlocked)}。`
        : "没有等我的。",
    );
    lines.push(
      g.working.length
        ? `在跑的 ${g.working.length} 个：${g.working.slice(0, nWorking).map(name).join("、")}${more(g.working.length, nWorking)}。`
        : "没有在跑的。",
    );
    if (g.done.length) {
      lines.push(`跑完还没看的：${g.done.slice(0, nDone).map((a) => `${name(a)}（${since(a)}前）`).join("、")}${more(g.done.length, nDone)}。`);
    }
    if (g.idle) lines.push(`空闲 ${g.idle} 个。`);
    return lines.join("\n");
  };
  for (const [b, w, d, r] of [
    [6, 3, 3, 24],
    [6, 3, 2, 14],
    [4, 3, 2, 0],
    [3, 2, 1, 0],
    [2, 1, 1, 0],
  ] as const) {
    const out = build(b, w, d, r);
    if (Array.from(out).length <= 300) return out;
  }
  return clip(build(1, 1, 1, 0), 299);
}

export function buildSocialChannelBoardLines(snapshots: readonly AssistantConnectorConfig[]): string[] {
  if (!snapshots.length) return [];
  const entries: string[] = [];
  for (const c of snapshots) {
    const ep = (c.endpoint || "").toLowerCase();
    const platform =
      c.kind === "wecom" || ep.startsWith("wecom://")
        ? "企业微信"
        : c.kind === "dingtalk" || ep.startsWith("dingtalk://")
          ? "钉钉"
          : c.kind === "wechat"
            ? "微信"
            : c.kind === "feishu"
              ? c.region === "lark"
                ? "Lark"
                : "飞书"
              : c.kind === "qq"
                ? "QQ"
                : null;
    if (!platform) continue;
    const display =
      c.label && c.label !== platform && c.label !== "飞书" && c.label !== "Lark"
        ? `${platform}「${c.label}」`
        : platform;
    let status: string;
    if (!c.enabled || c.liveState === "paused") status = "已暂停";
    else if (c.liveState === "needs_credentials") status = "缺少凭证，需重新扫码";
    else if (c.liveState === "expired") status = "登录已过期，需重新扫码";
    else if (c.liveState === "failed") status = "连接异常，需重新扫码或排查";
    else if (c.liveState === "needs_pairing") status = "待认主";
    else if (c.liveState === "connecting" || c.liveState === "reconnecting") status = c.ownerPaired ? "连接中·已认主" : "连接中";
    else if (c.liveState === "connected") status = c.ownerPaired === false ? "待认主" : "已连接·已认主";
    else status = "未建立连接，需重新扫码或检查凭证";
    entries.push(`${display}（${status}）`);
  }
  return entries.length ? [`已接入社交渠道：${entries.join("、")}`] : [];
}

export function buildAlertBoardLines(
  now: number,
  hosts: readonly Device[],
  reminders: readonly Reminder[],
  items: readonly AssistantItem[],
): string[] {
  const activeReminders = reminders.length;
  const pendingActions = items.filter((x) => x.action?.state === "pending" && now - x.action.createdAt <= ASSISTANT_ACTION_TTL_MS).length;
  const offlineHosts = hosts.filter((d) => !d.online).length;
  const recentAlerts = items.filter(
    (x) =>
      x.role === "notice" &&
      now - x.ts <= ALERT_NOTICE_LOOKBACK_MS &&
      (x.notice?.kind === "blocked" ||
        x.notice?.kind === "reminder" ||
        x.notice?.verdict === "failed" ||
        x.notice?.verdict === "decide" ||
        x.notice?.verdict === "paused"),
  ).length;
  const parts: string[] = [];
  if (activeReminders) parts.push(`待触发提醒 ${activeReminders} 条`);
  if (pendingActions) parts.push(`待确认操作 ${pendingActions} 项`);
  if (offlineHosts) parts.push(`离线电脑 ${offlineHosts} 台`);
  if (recentAlerts) parts.push(`近 30 分钟告警通知 ${recentAlerts} 条`);
  return parts.length ? [`告警与提醒：${parts.join("、")}（要查含订阅额度预警与系统日志的完整告警状态，用 alerts）`] : [];
}

export function buildCalendarBoardLines(
  now: number,
  workspace: WorkspaceStore | undefined,
  items: readonly AssistantItem[],
): string[] {
  if (!workspace) return [];
  const today = zonedDateKey(now);
  const all = workspace.listTasks().map((e) => e.task);
  const open = all.filter((t) => t.status !== "done");
  const doneCount = all.length - open.length;
  if (!open.length) {
    return doneCount > 0 ? [`日历任务：当前无未完成任务（已完成 ${doneCount} 条）。`] : [];
  }
  const statusRank = (s: WorkspaceTask["status"]) => (s === "doing" ? 0 : s === "review" ? 1 : 2);
  const prioRank = (p: WorkspaceTask["priority"]) => (p === "p0" ? 0 : p === "p1" ? 1 : 2);
  const dateRank = (d: string) => (d === today ? 0 : d !== "backlog" && d < today ? 1 : d !== "backlog" ? 2 : 3);
  const sorted = [...open].sort(
    (a, b) =>
      statusRank(a.status) - statusRank(b.status) ||
      dateRank(a.dateKey) - dateRank(b.dateKey) ||
      prioRank(a.priority) - prioRank(b.priority) ||
      b.updatedAt - a.updatedAt,
  );
  const shown = sorted.slice(0, 10);
  const recentOkNotices = items
    .filter((x) => x.role === "notice" && x.notice?.verdict === "ok" && now - x.ts <= 12 * 3600_000)
    .slice(-3)
    .map((x) => `- [近期完成记录] ${x.notice!.title}：${clip(oneLine(x.notice!.body), 72)}`);
  return [
    `日历近期任务（未完成 ${open.length} 条，已完成 ${doneCount} 条；若某条对应工作已完成，请用 update_calendar_task / batch_update_calendar_tasks 划为 done）：`,
    ...shown.map((t) => {
      const sched = t.scheduledTime ? ` ${t.scheduledTime}` : "";
      const auto = t.triggerAssistant ? " [到点唤醒小羊]" : "";
      return `- [${t.status}/${t.priority.toUpperCase()}] ${t.dateKey}${sched} | ${t.title}${auto} (id=${t.id})`;
    }),
    ...(open.length > shown.length ? [`（另有 ${open.length - shown.length} 条未完成任务，可用 list_calendar_tasks 查看）`] : []),
    ...recentOkNotices,
  ];
}

/** Lightweight timestamp-free todo snapshot injected into `dynamic` for explicit todo queries. */
export function buildTodoOnlyBoard(
  now: number,
  workspace: WorkspaceStore | undefined,
  items: readonly AssistantItem[],
): string {
  return buildCalendarBoardLines(now, workspace, items).join("\n");
}

/** Full backend live status snapshot with agent keys. */
export function buildBackendBoard(ctx: BoardContext): string {
  const g = groupAgentsForBoard(ctx.agents, ctx.deviceName);
  const t = ctx.now;
  const hosts = ctx.devices.filter((d) => d.kind === "host");
  const line = (a: Agent, state: string) => {
    const handle = g.handles.get(a.key) ?? titleOf(a);
    const title = titleOf(a);
    const why = formatStopReason(ctx.reasons, a, handle, 40);
    const queued = a.queued ? `输入框里排着 ${a.queued} 条没处理` : "";
    return ["- " + handle, title !== handle ? `标题：${title}` : "", HARNESS_NAMES[a.harness] ?? a.harness, ctx.deviceName(a.deviceId), state, why, queued, `key=${a.key}`]
      .filter(Boolean)
      .join(" | ");
  };
  const section = (title: string, list: Agent[], max: number, state: (a: Agent) => string) =>
    list.length ? [title, ...list.slice(0, max).map((a) => line(a, state(a))), ...(list.length > max ? [`（另外 ${list.length - max} 个没列出）`] : [])] : [];
  const forMs = (a: Agent) => ago(t - (a.statusSince ?? t));
  const hhmm = clockTime(t).split(" ")[1];
  const socialLines = buildSocialChannelBoardLines(ctx.socialSnapshots);
  const atlasLines = ctx.sourceAtlasPromptBlock ? [ctx.sourceAtlasPromptBlock] : [];
  return [
    `# 现况（${hhmm} 的快照）`,
    `现在：${clockTime(t)}（${zoneLabel(t)}）`,
    `电脑：${hosts.map((d) => `${d.name}（${d.online ? "在线" : `离线 ${ago(t - d.lastSeenAt)}`}）`).join("、") || "还没有"}`,
    `agent：共 ${g.agents.length} 个，等我 ${g.blocked.length}，在跑 ${g.working.length}，跑完没看 ${g.done.length}，空闲 ${g.idle}`,
    ...section("等我的：", g.blocked, 6, (a) => `等了 ${forMs(a)}`),
    ...section("在跑的：", g.working, 6, (a) => `跑了 ${forMs(a)}`),
    ...section("跑完还没看的：", g.done, 4, (a) => `${forMs(a)}前停的`),
    ...buildAlertBoardLines(t, hosts, ctx.reminders, ctx.items),
    ...buildCalendarBoardLines(t, ctx.workspace, ctx.items),
    ...socialLines,
    ...atlasLines,
    "空闲的没有列出，要看用 list_agents。",
  ].join("\n");
}

export function aggregateHostQuotas(
  got: ReadonlyArray<{ id: string; value: HostQuotasResult }>,
  deviceName: (id: string) => string,
) {
  const norm = (s: string | undefined) => (s ?? "").trim().toLowerCase();
  const groups = new Map<
    string,
    {
      provider: string;
      source: string;
      account?: string;
      plan?: string;
      status?: HostSubscriptionAccount["status"];
      statusNote?: string;
      balanceText?: string;
      stale: boolean;
      updatedAt: number;
      hosts: Set<string>;
      barMap: Map<string, { bar: AgentQuotaBar; hosts: Set<string>; updatedAt: number }>;
    }
  >();
  const allSources = new Set<string>();
  const ensureGroup = (provider: string, source: string, account: string | undefined, hostName: string, updatedAt: number) => {
    const cleanAccount = account?.trim() || undefined;
    const key = cleanAccount ? `${norm(provider)}|${norm(source)}|${norm(cleanAccount)}` : `${norm(provider)}|${norm(source)}|anon`;
    let g = groups.get(key);
    if (!g) {
      g = { provider: provider.trim() || source || "未知订阅", source: source.trim(), account: cleanAccount, stale: false, updatedAt, hosts: new Set([hostName]), barMap: new Map() };
      groups.set(key, g);
    } else {
      g.hosts.add(hostName);
      if (updatedAt > g.updatedAt) g.updatedAt = updatedAt;
    }
    return g;
  };
  for (const { id, value } of got) {
    const hostName = deviceName(id);
    const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
    for (const s of value.sources ?? []) if (s) allSources.add(s);
    for (const acc of value.accounts ?? []) {
      const g = ensureGroup(acc.provider, acc.source, acc.account, acc.hostName || hostName, updatedAt);
      const preferIncoming = !g.status || (!acc.stale && g.stale) || updatedAt >= g.updatedAt;
      if (acc.plan && (!g.plan || preferIncoming)) g.plan = acc.plan;
      if (acc.balanceText && (!g.balanceText || preferIncoming)) g.balanceText = acc.balanceText;
      if (preferIncoming) {
        g.status = acc.status;
        g.statusNote = acc.statusNote;
        g.stale = Boolean(acc.stale);
      }
    }
    for (const bar of value.quotas ?? []) {
      const barHost = bar.hostName || hostName;
      const g = ensureGroup(bar.provider, bar.source ?? "", bar.account, barHost, updatedAt);
      const usedRounded = clampPct(bar.usedPct);
      const baseBarKey = `${norm(bar.label)}|${bar.windowMinutes ?? ""}`;
      const barKey = g.account ? baseBarKey : `${baseBarKey}|${usedRounded}|${bar.resetAt ?? ""}`;
      const existing = g.barMap.get(barKey);
      if (!existing) {
        g.barMap.set(barKey, { bar, hosts: new Set([barHost]), updatedAt });
      } else {
        existing.hosts.add(barHost);
        const incomingPrimary = isPrimaryQuotaBar(bar);
        const existingPrimary = isPrimaryQuotaBar(existing.bar);
        const incomingBetter =
          (incomingPrimary && !existingPrimary) ||
          (incomingPrimary === existingPrimary &&
            ((!bar.stale && existing.bar.stale) || (Boolean(bar.stale) === Boolean(existing.bar.stale) && updatedAt > existing.updatedAt)));
        if (incomingBetter) {
          existing.bar = bar;
          existing.updatedAt = updatedAt;
        }
      }
    }
  }
  return {
    groups: [...groups.values()].map((g) => ({
      provider: g.provider,
      source: g.source,
      account: g.account,
      plan: g.plan,
      status: g.status,
      statusNote: g.statusNote,
      balanceText: g.balanceText,
      stale: g.stale,
      hosts: g.hosts,
      bars: [...g.barMap.values()].sort((a, b) => Number(isPrimaryQuotaBar(b.bar)) - Number(isPrimaryQuotaBar(a.bar))),
    })),
    allSources: [...allSources],
  };
}

export function formatQuotasReport(
  got: ReadonlyArray<{ id: string; value: HostQuotasResult }>,
  failed: readonly string[],
  now: number,
  deviceName: (id: string) => string,
): string {
  const { groups, allSources } = aggregateHostQuotas(got, deviceName);
  const lines: string[] = [];
  if (!groups.length) {
    lines.push(`当前在线电脑未检出已登录的订阅额度来源${allSources.length ? `（已检查：${allSources.join("、")}）` : ""}。`);
  } else {
    lines.push(`实时订阅额度（共 ${groups.length} 个订阅来源，按剩余额度与重置时间整理）：`);
    for (const g of groups) {
      const hostLabel = [...g.hosts].join("、");
      const statusTag = formatAccountStatusTag(g.status, g.statusNote, g.stale);
      const header = [g.provider, g.plan ? `(${g.plan})` : "", g.account ? `· ${g.account}` : "", g.balanceText ? `· 余额 ${g.balanceText}` : "", `[${hostLabel}]`, statusTag]
        .filter(Boolean)
        .join(" ");
      lines.push(`- ${header}`);
      if (!g.bars.length) {
        if (!statusTag) lines.push("  - 暂无窗口额度明细");
        continue;
      }
      for (const { bar, hosts } of g.bars) {
        const used = clampPct(bar.usedPct);
        const remaining = 100 - used;
        const label = formatQuotaWindowLabel(bar.label, bar.windowMinutes);
        const resetStr = formatResetAt(bar.resetAt, now);
        const stalePostResetExhausted = remaining === 0 && typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0 && bar.resetAt <= now;
        const isPrimary = isPrimaryQuotaBar(bar);
        const alertTag = !isPrimary ? "[次要模型池]" : stalePostResetExhausted ? "" : formatQuotaAlertTag(remaining);
        const hostNote = hosts.size > 0 && hosts.size < g.hosts.size ? `（${[...hosts].join("、")}）` : "";
        const staleTag = bar.stale || stalePostResetExhausted ? " [缓存旧值]" : "";
        const noteStr = bar.note ? `（${clip(oneLine(bar.note), 80)}）` : "";
        lines.push(`  - ${label}${hostNote}：剩余 ${remaining}%（已用 ${used}%）${resetStr ? ` | 重置 ${resetStr}` : ""}${alertTag ? ` ${alertTag}` : ""}${staleTag}${noteStr}`);
      }
    }
  }
  for (const f of failed) lines.push(`未查成：${f}`);
  return lines.join("\n");
}

export interface AlertsReportDeps {
  now: number;
  devices: readonly Device[];
  agents: readonly Agent[];
  items: readonly AssistantItem[];
  reminders: readonly Reminder[];
  reasons: ReadonlyMap<string, string>;
  workspace?: WorkspaceStore;
  resolveDevice: (ref: unknown) => string;
  deviceName: (id: string) => string;
  agentByKey: (key: string) => Agent | undefined;
  handleByKey: (key: string | undefined) => string;
  recentNotices: (sinceMs: number, limit: number) => Notice[];
  queryLogs?: (q: { since: number; levels: Array<"warn" | "error">; device?: string; limit: number }) => LogEntry[];
  askHost: <M extends RpcMethod>(deviceId: string, method: M, params: RpcParams<M>, timeoutMs: number) => Promise<RpcResult<M>>;
}

export async function collectAlertsReport(input: Record<string, unknown>, deps: AlertsReportDeps): Promise<string> {
  const { now } = deps;
  const includeQuotas = input.include_quotas !== false;
  const includeMetrics = input.include_metrics === true;
  const targetDeviceId = typeof input.device === "string" && input.device.trim() ? deps.resolveDevice(input.device) : undefined;
  const allHosts = deps.devices.filter((d) => d.kind === "host" && (!targetDeviceId || d.id === targetDeviceId));
  const onlineHosts = allHosts.filter((d) => d.online);
  const offlineHosts = allHosts.filter((d) => !d.online);

  const sections: string[] = [];
  const checkNotes: string[] = [];
  let totalAlerts = 0;

  const handles = handlesFor([...deps.agents], deps.deviceName);
  const agentIssues = deps.agents
    .filter((a) => !a.isShell && (!targetDeviceId || a.deviceId === targetDeviceId) && (a.status === "blocked" || a.errored === true))
    .sort((a, b) => (b.statusSince ?? 0) - (a.statusSince ?? 0));
  if (agentIssues.length) {
    totalAlerts += agentIssues.length;
    const lines = [`[待确认 / 异常 Agent（${agentIssues.length}）]`];
    for (const a of agentIssues.slice(0, 12)) {
      const handle = handles.get(a.key) ?? titleOf(a);
      const title = titleOf(a);
      const label = title !== handle ? `${handle}（${title}）` : handle;
      const kindLabel = a.errored ? "报错异常" : a.statusKind === "permission" ? "等权限确认" : a.statusKind === "auth" ? "等登录认证" : a.statusKind === "question" ? "等回答问题" : "待确认";
      const where = [deps.deviceName(a.deviceId), spaceOf(a)].filter(Boolean).join(" / ");
      const dur = a.statusSince ? `已持续 ${ago(now - a.statusSince)}` : "";
      const note = a.statusNote ? clip(oneLine(a.statusNote), 100) : formatStopReason(deps.reasons, a, handle, 80);
      lines.push(`- ${label} | ${kindLabel} | ${where}${dur ? ` | ${dur}` : ""}${note ? ` | ${note}` : ""}`);
    }
    sections.push(lines.join("\n"));
  }

  if (includeQuotas) {
    if (!onlineHosts.length) {
      checkNotes.push("当前无在线电脑，跳过实时订阅额度告警检查");
    } else {
      const quotaGot: Array<{ id: string; value: HostQuotasResult }> = [];
      await Promise.all(
        onlineHosts.map(async (d) => {
          try {
            const value = await deps.askHost(d.id, "host.quotas", { forceRefresh: false }, HOST_QUOTAS_TIMEOUT_MS);
            quotaGot.push({ id: d.id, value });
          } catch (e) {
            checkNotes.push(`${d.name} 订阅额度未查成：${(e as Error).message}`);
          }
        }),
      );
      const { groups } = aggregateHostQuotas(quotaGot, deps.deviceName);
      const quotaAlerts: string[] = [];
      for (const g of groups) {
        const hostLabel = [...g.hosts].join("、");
        const who = `${g.provider}${g.plan ? ` (${g.plan})` : ""}${g.account ? ` · ${g.account}` : ""} [${hostLabel}]`;
        if (g.status === "expired" || g.status === "error") {
          quotaAlerts.push(`- ${who}：${g.status === "expired" ? "认证过期" : "额度查询异常"}${g.statusNote ? `（${clip(oneLine(g.statusNote), 80)}）` : ""}`);
        }
        for (const { bar } of g.bars) {
          if (!isPrimaryQuotaBar(bar)) continue;
          const used = clampPct(bar.usedPct);
          const remaining = 100 - used;
          if (remaining === 0 && typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0 && bar.resetAt <= now) continue;
          const noteAlert = Boolean(bar.note && QUOTA_NOTE_ALERT_RE.test(bar.note));
          if (remaining <= QUOTA_LOW_REMAINING_PCT || noteAlert) {
            const sev = remaining === 0 ? "已耗尽/紧急告警" : remaining <= QUOTA_CRITICAL_REMAINING_PCT ? "极低/紧急告警" : remaining <= QUOTA_LOW_REMAINING_PCT ? "偏低告警" : "状态告警";
            const label = formatQuotaWindowLabel(bar.label, bar.windowMinutes);
            const resetStr = formatResetAt(bar.resetAt, now);
            quotaAlerts.push(`- ${who} · ${label}：剩余 ${remaining}%（已用 ${used}%）[${sev}]${resetStr ? ` | 重置 ${resetStr}` : ""}${bar.note ? `（${clip(oneLine(bar.note), 80)}）` : ""}`);
          }
        }
      }
      if (quotaAlerts.length) {
        totalAlerts += quotaAlerts.length;
        sections.push(`[订阅额度告警（${quotaAlerts.length}）]\n${quotaAlerts.join("\n")}`);
      }
    }
  }

  const reminderLines: string[] = [];
  for (const r of deps.reminders) {
    if (targetDeviceId && r.agent) {
      const a = deps.agentByKey(r.agent);
      if (a && a.deviceId !== targetDeviceId) continue;
    }
    const when = r.dueAt ? `${fmtTime(r.dueAt)}${r.dueAt <= now ? "（已到点）" : ""}` : `盯着 ${deps.handleByKey(r.agent)}（${r.until === "blocked" ? "卡住等人时" : "停下时"}）`;
    reminderLines.push(`- [定时提醒] ${r.text} | ${when} (${r.id})`);
  }
  for (const it of deps.items) {
    if (it.action?.state !== "pending" || now - it.action.createdAt > ASSISTANT_ACTION_TTL_MS) continue;
    if (targetDeviceId && it.action.device && it.action.device !== targetDeviceId) continue;
    reminderLines.push(`- [待确认操作] ${it.action.summary} | 已等 ${ago(now - it.action.createdAt)} (${it.action.id})`);
  }
  if (deps.workspace) {
    const dueOrSoonTasks = deps.workspace
      .listTasks()
      .map((e) => e.task)
      .filter((t) => {
        if (!t.triggerAssistant || t.status === "done") return false;
        const dueAt = resolveScheduledTaskDueAt(t);
        return dueAt !== null && (t.lastTriggeredAt ?? 0) < dueAt && dueAt <= now + ALERT_CALENDAR_LOOKAHEAD_MS;
      })
      .sort((a, b) => (resolveScheduledTaskDueAt(a) ?? 0) - (resolveScheduledTaskDueAt(b) ?? 0))
      .slice(0, 6);
    for (const t of dueOrSoonTasks) {
      const dueAt = resolveScheduledTaskDueAt(t)!;
      reminderLines.push(`- [日历定时唤醒] ${t.title} | ${fmtTime(dueAt)}${dueAt <= now ? "（已到点待执行）" : ""} (${t.priority.toUpperCase()})`);
    }
  }
  const recentNotices = deps
    .recentNotices(now - ALERT_NOTICE_LOOKBACK_MS, ALERT_RECENT_NOTICE_LIMIT * 2)
    .filter((n) => {
      if (targetDeviceId && n.agent) {
        const a = deps.agentByKey(n.agent);
        if (a && a.deviceId !== targetDeviceId) return false;
      }
      return n.kind === "blocked" || n.kind === "reminder" || n.verdict === "failed" || n.verdict === "decide" || n.verdict === "paused";
    })
    .slice(-ALERT_RECENT_NOTICE_LIMIT);
  for (const n of recentNotices) {
    reminderLines.push(`- [近期告警通知 ${fmtClock(n.ts)}] ${n.title}：${clip(oneLine(n.body), 120)}`);
  }
  if (reminderLines.length) {
    totalAlerts += reminderLines.length;
    sections.push(`[提醒、待确认与近期通知（${reminderLines.length}）]\n${reminderLines.join("\n")}`);
  }

  const infraLines: string[] = [];
  for (const d of offlineHosts) infraLines.push(`- [离线设备] ${d.name}（已离线 ${ago(now - d.lastSeenAt)}）`);
  const recentLogs = deps.queryLogs?.({ since: now - ALERT_LOG_LOOKBACK_MS, levels: ["warn", "error"], device: targetDeviceId, limit: ALERT_LOG_LIMIT }) ?? [];
  for (const r of recentLogs) {
    infraLines.push(`- [${r.level.toUpperCase()} 日志 ${fmtClock(r.ts)}] ${r.source}${r.deviceName ? `/${r.deviceName}` : ""} ${r.kind}：${clip(oneLine(r.msg), 160)}`);
  }
  if (infraLines.length) {
    totalAlerts += infraLines.length;
    sections.push(`[离线设备与近期系统告警日志（${infraLines.length}）]\n${infraLines.join("\n")}`);
  }

  if (includeMetrics && onlineHosts.length) {
    const metricAlerts: string[] = [];
    await Promise.all(
      onlineHosts.map(async (d) => {
        try {
          const m: HostMetrics = await deps.askHost(d.id, "host.metrics", {}, HOST_METRICS_TIMEOUT_MS);
          const cpuPct = typeof m.cpu?.usagePct === "number" && Number.isFinite(m.cpu.usagePct) ? Math.round(m.cpu.usagePct) : undefined;
          if (cpuPct !== undefined && cpuPct >= ALERT_METRIC_CPU_HIGH_PCT) metricAlerts.push(`- ${d.name}：CPU 占用偏高（${cpuPct}%）`);
          const memTotal = m.memory?.totalBytes ?? 0;
          const memUsed = m.memory?.usedBytes ?? 0;
          if (memTotal > 0) {
            const memPct = Math.round((memUsed / memTotal) * 100);
            if (memPct >= ALERT_METRIC_MEM_HIGH_PCT) metricAlerts.push(`- ${d.name}：内存占用偏高（${memPct}%）`);
          }
          for (const disk of m.disks ?? []) {
            if (disk.usagePct >= ALERT_METRIC_DISK_HIGH_PCT) metricAlerts.push(`- ${d.name}：磁盘 ${disk.mount} 占用偏高（${Math.round(disk.usagePct)}%）`);
          }
          if (typeof m.batteryPct === "number" && Number.isFinite(m.batteryPct) && m.batteryPct <= ALERT_METRIC_BATTERY_LOW_PCT) {
            metricAlerts.push(`- ${d.name}：电量偏低（${Math.round(m.batteryPct)}%）`);
          }
          if (m.thermalState === "serious" || m.thermalState === "critical") metricAlerts.push(`- ${d.name}：温度告警（${m.thermalState}）`);
        } catch (e) {
          checkNotes.push(`${d.name} 主机资源未查成：${(e as Error).message}`);
        }
      }),
    );
    if (metricAlerts.length) {
      totalAlerts += metricAlerts.length;
      sections.push(`[主机资源健康告警（${metricAlerts.length}）]\n${metricAlerts.join("\n")}`);
    }
  }

  if (totalAlerts === 0) {
    const checked = ["agent 状态", ...(includeQuotas ? ["订阅额度"] : []), "定时提醒与待确认操作", "设备在线状态", "近 30 分钟 warn/error 日志", ...(includeMetrics ? ["主机资源健康"] : [])].join("、");
    return `当前无告警（已检查：${checked}，均正常）。${checkNotes.length ? `\n补充说明：${checkNotes.join("；")}` : ""}`;
  }
  const out = [`当前共 ${totalAlerts} 项告警/提醒需要注意：`, ...sections];
  if (checkNotes.length) out.push(`补充说明：${checkNotes.join("；")}`);
  return out.join("\n\n");
}
