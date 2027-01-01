import type { Agent } from "./agentIdentity.ts";
import type { AssistantItem } from "./assistantMessages.ts";
import type { ConvEvent } from "./eventOrder.ts";
import type { Device } from "./deviceContracts.ts";
import type { WorkspaceState, WorkspaceTask } from "./assistantWorkspace.ts";
import { noticeIdentity } from "./noticeCompletion.ts";
import { humanizeAgentRuntimeDetail, sanitizeAssistantNoticePayload, stripRawToolCallJson } from "./phoneFeedSanitizer.ts";

/** Work and navigation evidence for one paired viewer. Rendering never writes the calendar. */
export interface ActivityContext {
  server?: string | null;
  deviceId?: string | null;
  self?: Pick<Device, "id" | "kind"> | null;
  hasSnapshot: boolean;
  link: string;
  hostFilter?: string | null;
  devices: Readonly<Record<string, Device>>;
  agents: Readonly<Record<string, readonly Agent[]>>;
}

export interface PhoneWorkTarget {
  kind: "agent";
  id: string;
  server: string;
  viewerId: string;
  deviceId: string;
  sessionKey: string;
  programPid?: number;
  sessionClearedAt?: number;
}

export type Visit = { at: number; key: string } & (
  { kind: "session"; target: PhoneWorkTarget } |
  { kind: "project"; owner: string; deviceId: string; spaceId: string }
);

export interface WorkEntry {
  id: string;
  at: number;
  category: "work" | "mine";
  title: string;
  status: string;
  source: string;
  detail: string;
  fullText?: string;
  noticeId?: string;
  taskId?: string;
  incidentKey?: string;
  acknowledged?: boolean;
  degraded?: boolean;
  target?: PhoneWorkTarget;
}

export interface WorkInput {
  context: ActivityContext;
  assistantName: string;
  visits?: readonly Visit[];
  items?: readonly AssistantItem[];
  workspace?: WorkspaceState["entries"];
  tools?: (agent: Agent) => readonly ConvEvent[] | undefined;
}

const validTime = (n?: number): n is number => typeof n === "number" && n > 0 && n <= 8.64e15;
const labels = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(" · ");
const agentSpace = (a: Agent) => a.where?.split(" / ")[0]?.trim() || null;
const agentTab = (a: Agent) => a.where?.split(" / ").slice(1).join(" / ").trim() || null;
const agentName = (a: Agent) => (a.name || a.title)?.trim().replace(/^action\s+required\s*[|｜:：]\s*/i, "").trim() || a.localId;
const location = (ctx: ActivityContext, a: Agent) =>
  labels(ctx.devices[a.deviceId]?.name || a.deviceId, agentSpace(a), agentTab(a));

export function activityOwner(ctx: ActivityContext) {
  return ctx.link === "online" && ctx.hasSnapshot && !!ctx.server?.trim() &&
    !/^(?:mock|demo):[/][/]/i.test(ctx.server.trim()) && ctx.deviceId && ctx.self?.kind === "viewer" &&
    ctx.self.id === ctx.deviceId ? JSON.stringify([ctx.server, ctx.deviceId]) : null;
}

function currentAgents(ctx: ActivityContext) {
  const byKey = new Map<string, Agent>();
  const ambiguous = new Set<string>();
  for (const [id, list] of Object.entries(ctx.agents)) {
    const host = ctx.devices[id];
    if (host?.kind !== "host" || host.id !== id || !host.online) continue;
    for (const agent of list) {
      if (id !== agent.deviceId || agent.key !== id + "/" + agent.source + ":" + agent.localId ||
          agent.isShell || agent.exitedToShell || agent.dormant) continue;
      if (byKey.has(agent.key)) ambiguous.add(agent.key);
      byKey.set(agent.key, agent);
    }
  }
  for (const key of ambiguous) byKey.delete(key);
  return byKey;
}

function workTarget(ctx: ActivityContext, agent?: Agent): PhoneWorkTarget | undefined {
  if (!agent?.sessionKey?.trim() || !ctx.deviceId || !ctx.server) return;
  return {
    kind: "agent", id: agent.key, sessionKey: agent.sessionKey, programPid: agent.programPid,
    sessionClearedAt: agent.sessionClearedAt, deviceId: agent.deviceId,
    server: ctx.server, viewerId: ctx.deviceId,
  };
}

function matches(agent: Agent | undefined, target: PhoneWorkTarget) {
  return !!agent && agent.deviceId === target.deviceId && agent.key === target.id &&
    !!target.sessionKey && agent.sessionKey === target.sessionKey &&
    agent.programPid === target.programPid && agent.sessionClearedAt === target.sessionClearedAt;
}

/** Call again immediately before navigation. Labels are not identity. */
export function phoneAgentAvailable(ctx: ActivityContext, target: PhoneWorkTarget) {
  return !!activityOwner(ctx) && ctx.server === target.server && ctx.deviceId === target.viewerId &&
    matches(currentAgents(ctx).get(target.id), target);
}

/** Volatile references, never a copy of names, prompts, command lines or conversation text. */
export class PhoneVisitHistory {
  private owner: string | null = null;
  private entries: Visit[] = [];

  clear() {
    this.owner = null;
    this.entries = [];
  }

  read(ctx: ActivityContext): readonly Visit[] {
    return this.owner && this.owner === activityOwner(ctx) ? this.entries : [];
  }

  private record(ctx: ActivityContext, visit: Visit) {
    const owner = activityOwner(ctx);
    if (!owner || !validTime(visit.at)) return;
    if (this.owner !== owner) this.clear();
    this.owner = owner;
    const prev = this.entries[0];
    if (prev?.key === visit.key && visit.at - prev.at < 5000) return;
    let count = 1;
    this.entries = [visit, ...this.entries.filter(v => v.key !== visit.key || ++count <= 4)].slice(0, 36);
  }

  session(ctx: ActivityContext, key: string, at: number) {
    const target = workTarget(ctx, currentAgents(ctx).get(key));
    if (target) this.record(ctx, { kind: "session", at, target, key: JSON.stringify(["agent", key]) });
  }

  project(ctx: ActivityContext, name: string, at: number) {
    const owner = activityOwner(ctx);
    if (!owner) return;
    const projects = new Map<string, Visit>();
    for (const agent of currentAgents(ctx).values()) {
      if ((ctx.hostFilter && agent.deviceId !== ctx.hostFilter) || !agent.spaceId || agentSpace(agent) !== name) continue;
      const key = JSON.stringify(["space", agent.deviceId, agent.spaceId]);
      projects.set(key, { kind: "project", owner, key, deviceId: agent.deviceId, spaceId: agent.spaceId, at });
    }
    const one = projects.values().next().value;
    if (one && projects.size === 1) this.record(ctx, one);
  }
}

function workStatus(a: Agent) {
  if (a.errored) return "遇到错误";
  if (a.status === "blocked") return "等待处理";
  if ((a.subagentsWorking ?? 0) > 0) return "子任务运行中";
  if (a.status === "working") return "进行中";
  if (a.status === "done" || (a.status === "idle" && a.lastTurnDone)) return "本轮结束";
  return null;
}

// Tool names and actual process names only. Never include a command, input, output, or prompt.
const safeName = (name: string) => /^[\p{L}\p{N}_.:-]{1,72}$/u.test(name);
function recentTool(agent: Agent, events?: readonly ConvEvent[]) {
  if (!agent.sessionKey || !events?.length) return;
  let call: Extract<ConvEvent, { kind: "tool_call" }> | undefined;
  let result: Extract<ConvEvent, { kind: "tool_result" }> | undefined;
  let turnEnded = false;
  for (const e of events) {
    if (e.session !== agent.sessionKey || !validTime(e.ts) || e.ts < (agent.sessionClearedAt ?? 0)) continue;
    if (e.kind === "turn_start") { call = undefined; result = undefined; turnEnded = false; }
    if (e.kind === "turn_end") turnEnded = true;
    if (e.kind === "tool_call" && e.call_id && safeName(e.name)) {
      call = e;
      result = undefined;
    }
    if (e.kind === "tool_result" && call && e.call_id === call.call_id && e.ts >= call.ts) result = e;
  }
  if (!call) return;
  const label = result ? result.is_error ? "调用失败" : "已调用" :
    !turnEnded && agent.status === "working" && call.ts >= (agent.statusSince ?? 0) ? "正在调用" : "最近调用";
  return { at: result?.ts ?? call.ts, text: label + " " + call.name };
}

function composeNoticeDetail(body?: string, details?: string, title?: string): { detail: string; fullText?: string; degraded?: boolean } {
  const leadSanitized = body?.trim() ? sanitizeAssistantNoticePayload(body, { taskTitle: title }) : null;
  const extraSanitized = details?.trim() ? stripRawToolCallJson(details) : null;
  const lead = leadSanitized ? leadSanitized.text : "";
  const extra = extraSanitized ? extraSanitized.text : "";
  const degraded = Boolean(leadSanitized?.degraded && !extra);
  if (!extra || lead.includes(extra)) return { detail: lead || extra, ...(degraded ? { degraded: true } : {}) };
  const fullText = lead ? `${lead}\n\n${extra}` : extra;
  return { detail: lead || extra, fullText, ...(degraded ? { degraded: true } : {}) };
}

function stableShortHash(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Deterministic idempotency reference for converting a phone work/notice entry into a calendar task. */
export function workEntryTaskRef(entry: Pick<WorkEntry, "id" | "noticeId" | "taskId">): string {
  if (entry.noticeId?.trim()) return `activity:notice:${entry.noticeId.trim()}`;
  return `activity:${entry.id}`;
}

/** True when this work/notice entry already corresponds to a saved calendar task. */
export function isWorkEntryImported(
  entry: Pick<WorkEntry, "id" | "noticeId" | "taskId">,
  workspace?: WorkspaceState["entries"],
  tasks?: readonly WorkspaceTask[],
): boolean {
  const ref = workEntryTaskRef(entry);
  const directTaskId = entry.taskId?.trim();
  if (workspace) {
    for (const row of Object.values(workspace)) {
      if (row.kind !== "task" || !row.value || row.conflict || row.dirty || row.sent || !(row.version > 0)) continue;
      if ((directTaskId && row.value.id === directTaskId) || row.value.sourceRef === ref) return true;
    }
  }
  if (tasks) {
    for (const t of tasks) {
      if ((directTaskId && t.id === directTaskId) || t.sourceRef === ref) return true;
    }
  }
  return false;
}

/** Builds a human-owned calendar task from a phone work/notice entry, preserving full text. */
export function buildTaskFromWorkEntry(
  entry: Pick<WorkEntry, "id" | "title" | "detail" | "fullText" | "noticeId" | "taskId" | "source">,
  dateKey: string,
  now: number,
): WorkspaceTask {
  const ref = workEntryTaskRef(entry);
  const title = (entry.title?.trim() || entry.detail?.trim() || "动态待办").slice(0, 120);
  const notesBody = (entry.fullText || entry.detail || "").trim();
  const notes = notesBody ? notesBody.slice(0, 4000) : undefined;
  return {
    id: `activity-task-${stableShortHash(ref)}`,
    title,
    ...(notes ? { notes } : {}),
    dateKey,
    priority: "p1",
    status: "todo",
    executor: "human",
    source: "assistant",
    sourceRef: ref,
    createdAt: now,
    updatedAt: now,
  };
}

export function workActivity(input: WorkInput, append: (row: WorkEntry) => void) {
  const ctx = input.context;
  if (!activityOwner(ctx)) return;
  const agents = currentAgents(ctx);
  const taskIds = new Set<string>();
  for (const [key, row] of Object.entries(input.workspace ?? {})) {
    if (row.kind !== "task" || !row.value || !(row.version > 0) || row.conflict || row.dirty || row.sent) continue;
    const task = row.value;
    const receipt = task.trace?.completionReceipt;
    if (key !== "task:" + task.id || task.id !== row.id || task.status !== "done" ||
        !receipt?.summary?.trim() || !validTime(receipt.completedAt) ||
        !["agent_session", "agent_notice", "owner_chat", "voice_call", "calendar_trigger"].includes(receipt.sourceKind) ||
        (task.trace?.lastRunStatus && task.trace.lastRunStatus !== "ok")) continue;
    const agent = receipt.agentKey ? agents.get(receipt.agentKey) : undefined;
    const current = agent && agent.deviceId === receipt.deviceId && receipt.sessionKey &&
      agent.sessionKey === receipt.sessionKey && (agent.sessionClearedAt ?? 0) <= receipt.completedAt ? agent : undefined;
    taskIds.add(task.id);
    append({
      category: "work", id: key, at: receipt.completedAt, title: task.title, status: "任务完成",
      source: current ? labels(location(ctx, current), agentName(current)) :
        labels(receipt.deviceName, receipt.spaceName, receipt.sessionTitle, receipt.harness) || "日程任务",
      detail: receipt.summary.trim(), taskId: task.id, target: workTarget(ctx, current),
    });
  }
  const reported = new Set<string>();
  for (const item of input.items ?? []) {
    const n = item.notice;
    if (item.origin || n?.origin || !n?.id || !validTime(n.ts) ||
        (n.taskId && taskIds.has(n.taskId))) continue;
    const isActionableReminder = Boolean(
      n.taskId || n.details?.trim() || n.verdict === "decide" || n.verdict === "failed" || n.urgent,
    );
    if (n.kind === "reminder" && !isActionableReminder) continue;
    const agent = n.agent ? agents.get(n.agent) : undefined;
    const current = agent && n.targetIdentity && noticeIdentity(agent) === n.targetIdentity ? agent : undefined;
    if (current) reported.add(current.key);
    const { detail, fullText, degraded } = composeNoticeDetail(n.body, n.details, current ? agentName(current) : n.title);
    const status = degraded || n.verdict === "failed" ? "遇到错误" : n.kind === "blocked" || n.verdict === "decide" ?
      "等待处理" : n.verdict === "ok" ? "助理已确认" : n.kind === "reminder" ? "定时提醒" : "工作通知";
    append({
      category: "work", id: "notice:" + (n.dedupKey || n.id), at: n.ts,
      title: current ? agentName(current) : n.title, status, detail,
      ...(fullText ? { fullText } : {}),
      noticeId: n.id,
      ...(n.taskId ? { taskId: n.taskId } : {}),
      ...(n.incidentKey ? { incidentKey: n.incidentKey } : {}),
      ...(n.acknowledged || item.acknowledged ? { acknowledged: true } : {}),
      ...(degraded ? { degraded: true } : {}),
      source: current ? location(ctx, current) : input.assistantName, target: workTarget(ctx, current),
    });
  }
  for (const agent of agents.values()) {
    const status = workStatus(agent);
    if (!status || agent.restoredQuiet || reported.has(agent.key)) continue;
    const tool = recentTool(agent, input.tools?.(agent));
    const hasProcesses = Boolean(agent.status === "working" && agent.runtime?.processes?.some((p) => p.name !== agent.harness && safeName(p.name)));
    append({
      category: "work", id: JSON.stringify(["state", agent.key, agent.sessionKey, agent.programPid, agent.sessionClearedAt]),
      at: Math.max(agent.statusSince || agent.updatedAt, tool?.at ?? 0),
      title: agentName(agent), source: location(ctx, agent), status,
      detail: humanizeAgentRuntimeDetail({
        errored: agent.errored,
        status: agent.status,
        subagentsWorking: agent.subagentsWorking,
        toolText: tool?.text,
        hasProcesses,
      }),
      target: workTarget(ctx, agent),
    });
  }
  for (const visit of input.visits ?? []) {
    const id = JSON.stringify(["mine", visit.key, visit.at]);
    if (visit.kind === "session") {
      const target = visit.target;
      const a = agents.get(target.id);
      if (!a || !matches(a, target) || target.server !== ctx.server || target.viewerId !== ctx.deviceId) continue;
      append({
        category: "mine", id, at: visit.at, title: agentName(a),
        source: location(ctx, a), status: "查看会话", detail: a.harness, target,
      });
    } else {
      if (visit.owner !== activityOwner(ctx)) continue;
      const a = [...agents.values()].find(a => a.deviceId === visit.deviceId && a.spaceId === visit.spaceId);
      if (!a || !agentSpace(a)) continue;
      append({
        category: "mine", id, at: visit.at, title: agentSpace(a)!,
        source: ctx.devices[a.deviceId]?.name || a.deviceId, status: "切换项目", detail: "",
      });
    }
  }
}
