import {
  isKnownAgentHarness, isSubagentLikeAgent, parseAgentKey, PROJECT_STATUS_RPC_MS,
  type Agent, type ProjectBotRecord, type ProjectHandoffLease, type ProjectHandoffResult,
} from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistantPorts.ts";
import { refuse } from "./projectChatBinding.ts";
import { projectTarget } from "./projectProgress.ts";

type Host = Pick<AssistantHost, "call" | "devices" | "agents">;
export interface HandoffReview {
  lease: ProjectHandoffLease;
  deviceId: string;
  createdAt: number;
  deviceName: string;
  session: string;
  localId: string;
}

const changed = "接力目标已变化，请重新核对。没有改投其他会话。";
const unavailable = "绑定范围内没有能核实为空闲的会话。请先查看电脑上的会话状态，未启动新程序。";
export const uncertainHandoff = "未确认投递结果，请先核对原会话。没有换人，也未自动重发。";
export const submittedHandoff = "已投递到原会话，尚未确认完成。";

/** The older explicit item-approval flow may predate host leases. It still
 * cannot enqueue input behind a busy, blocked, ambiguous or nested session. */
export function availableForDelivery(a: Agent) {
  const key = parseAgentKey(a.key);
  return !!key && key.deviceId === a.deviceId && key.localId === a.localId && key.source === a.source &&
    (a.status === "idle" || a.status === "done") && !a.statusKind && !a.errored &&
    !a.dormant && !a.exitedToShell && !a.isShell && !a.interaction && !a.subscreen &&
    !a.queued && !a.queuedItems?.length && !a.queuedText && a.queuedSince === undefined &&
    !a.subagentsWorking && !(a.subagents && a.subagentsWorking === undefined) && !isSubagentLikeAgent(a);
}

function device(host: Host, deviceId: string) {
  const matches = host.devices().filter(d => d.id === deviceId);
  const d = matches[0];
  if (matches.length !== 1 || !d || d.kind !== "host" || !d.online) refuse("绑定的电脑不在线或身份不明确，未投递。");
  return { deviceId, deviceName: d.name, createdAt: d.createdAt };
}

function recipient(bot: ProjectBotRecord, host: Host, deviceId: string, key: string) {
  if (bot.boundAgentKey && key !== bot.boundAgentKey) return;
  const matches = host.agents().filter(a => a.key === key);
  const a = matches[0];
  if (!a || matches.length !== 1 || a.deviceId !== deviceId || a.source !== "hc" || !availableForDelivery(a) ||
      !isKnownAgentHarness(a.harness) || a.isShell !== false || !a.sessionKey || !a.cwd ||
      a.cwd !== bot.repoPath || !Number.isSafeInteger(a.programPid) || a.programPid! <= 0) return;
  const session = JSON.stringify([a.key, a.sessionKey, a.sessionClearedAt, a.programPid, a.cwd, a.harness, a.turn]);
  return { session, localId: a.localId };
}

export async function prepareHandoff(bot: ProjectBotRecord, host: Host): Promise<HandoffReview> {
  const target = projectTarget(bot);
  if (!target || !bot.deviceId || bot.deviceId !== target.deviceId) refuse("请先将这位助理关联到确定的电脑和工作区或会话。");
  const selected = device(host, bot.deviceId);
  let lease: ProjectHandoffResult;
  try {
    lease = await host.call(selected.deviceId, "workspace.projectHandoff", {
      stage: "prepare", target: target.params,
    }, PROJECT_STATUS_RPC_MS);
  } catch { refuse("电脑暂时无法核实接力目标。请检查连接、版本与写入权限，未投递。"); }
  if (lease?.state !== "prepared" || typeof lease.agent !== "string" ||
      typeof lease.leaseId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(lease.leaseId)) {
    refuse(bot.boundAgentKey ? "指定的会话忙碌或无法核实。没有改投其他会话。" : unavailable);
  }
  const proof = recipient(bot, host, selected.deviceId, lease.agent);
  if (!proof) refuse(unavailable);
  const review = { ...selected, ...proof, lease: { ...lease } };
  verifyHandoff(bot, host, review);
  return review;
}

export function verifyHandoff(bot: ProjectBotRecord, host: Host, review: HandoffReview) {
  const current = device(host, review.deviceId);
  if (bot.deviceId !== current.deviceId || current.createdAt !== review.createdAt || current.deviceName !== review.deviceName ||
      recipient(bot, host, current.deviceId, review.lease.agent)?.session !== review.session) refuse(changed);
}

/** Deliberately no fallback to terminal.send. An exception may follow a successful paste. */
export async function submitHandoff(host: Host, review: HandoffReview, task: string) {
  const { agent, leaseId } = review.lease;
  try {
    const result = await host.call(review.deviceId, "workspace.projectHandoff", { stage: "submit", agent, leaseId, task }, PROJECT_STATUS_RPC_MS);
    if (result?.state === "submitted" && result.agent === agent && result.leaseId === leaseId) return { sent: true };
    if (result?.state === "changed" || result?.state === "unavailable") return { error: changed };
  } catch { /* retain the uncertain outcome below */ }
  return { error: uncertainHandoff };
}
