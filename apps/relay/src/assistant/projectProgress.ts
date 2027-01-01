import {
  parseAgentKey, PROJECT_ITEM_STATUS_LABELS, PROJECT_STATUS_RPC_MS, readProjectStatus,
  resolveBotLinkedSpaces,
  type AssistantSubagentJob, type ProjectBotRecord, type ProjectItemStatus,
  type ProjectStatusResult, type ProjectStatusTarget,
} from "@herdr-pocket/protocol";
import type { CollaborationServices } from "./collaborationServices.ts";
import type { LlmResult, ToolDef } from "./llmTypes.ts";
import type { ProjectBotStore } from "./projectBotStore.ts";
import type { SubagentRunOutput } from "./subagentEngine.ts";
import { markRoomProjectRead } from "./botRoomLive.ts";

type Job = Readonly<AssistantSubagentJob>;
type Host = CollaborationServices["host"];
type ReadOnlyTarget = { deviceId: string; params: ProjectStatusTarget };
const NAME = "read_project_progress";

/** Only already authenticated direct-room turns can hold one of these closures.
 * There is no generic dispatcher, path argument or credential available to the model. */
interface ProjectReader {
  available: boolean;
  read: () => Promise<{ text: string; verified: boolean }>;
}
const readers = new WeakMap<Job, ProjectReader>();

export function projectTarget(bot: ProjectBotRecord): ReadOnlyTarget | undefined {
  if (bot.linkedSpaces !== undefined) {
    const primaryLinked = resolveBotLinkedSpaces(bot).find(sp => sp.deviceId && sp.spaceId && sp.cwd);
    if (!primaryLinked?.spaceId || !primaryLinked.cwd) return undefined;
    const address = bot.boundAgentKey ? parseAgentKey(bot.boundAgentKey) : undefined;
    const agent = bot.boundAgentKey && address?.deviceId === primaryLinked.deviceId && address.localId && bot.spaceId === primaryLinked.spaceId
      ? bot.boundAgentKey : undefined;
    return {
      deviceId: primaryLinked.deviceId,
      params: { spaceId: primaryLinked.spaceId, repoPath: primaryLinked.cwd, ...(agent ? { agent } : {}) },
    };
  }
  const { repoPath, boundAgentKey: agent, spaceId } = bot;
  const address = agent ? parseAgentKey(agent) : undefined;
  const deviceId = bot.deviceId || address?.deviceId;
  if (!deviceId || !repoPath || (agent && (!address || address.deviceId !== deviceId || !address.localId))) return;
  if (spaceId) return { deviceId, params: { spaceId, repoPath, ...(agent ? { agent } : {}) } };
  if (agent) return { deviceId, params: { agent, repoPath } };
}

/** Only the local project ledger, never free text, past handovers or the global inbox. */
function ledger(projects: ProjectBotStore, projectId: string) {
  const counts = new Map<ProjectItemStatus, number>();
  for (const { status } of projects.listItems(projectId)) counts.set(status, (counts.get(status) ?? 0) + 1);
  if (!counts.size) return "";
  const order: ProjectItemStatus[] = ["needs_you", "working", "waiting", "done", "planned", "canceled"];
  return "项目事项：" + order.filter(k => counts.has(k)).map(k => counts.get(k) + " 项" + PROJECT_ITEM_STATUS_LABELS[k]).join("，") + "。";
}

function describe(proof: ProjectStatusResult | undefined, space: boolean) {
  if (!proof || proof.state === "unavailable") {
    if (proof?.reason === "changed" || proof?.reason === "binding") return "绑定的空间或会话已变化，这次未能核实进度。";
    return "这次未能核实会话和代码变更。";
  }
  const { sessions: s, git } = proof;
  const states = [
    s.working && s.working + " 个工作中", s.blocked && s.blocked + " 个阻塞",
    s.done && s.done + " 个本轮已结束", s.idle && s.idle + " 个空闲", s.unknown && s.unknown + " 个状态未知",
  ].filter(Boolean);
  const activity = (space ? "空间会话：" : "绑定会话：") + (states.join("，") || "未发现同目录的活跃会话") + "。";
  if (git.state === "not_repository") return activity + "\n绑定目录不是代码仓库根目录。";
  if (git.state === "unavailable") return activity + "\n未能核实代码变更。";
  // Git's conventional seven-character object abbreviation, never a claim that anything shipped.
  const source = git.head ? "Git 当前提交 " + git.head.slice(0, 7) : "Git 暂无提交";
  const changes = git.staged || git.unstaged || git.conflicts
    ? "已暂存 " + git.staged + " 项，未暂存 " + git.unstaged + " 项" + (git.conflicts ? "，冲突 " + git.conflicts + " 项" : "")
    : "没有未提交的变更";
  return activity + "\n" + source + "：" + changes + "。";
}

function online(host: Host, id: string) {
  return host?.devices().find(d => d.id === id && d.kind === "host" && d.online);
}

export function projectReader(
  bot: ProjectBotRecord, projects: ProjectBotStore, host: Host, allowed: () => boolean,
): ProjectReader {
  const target = projectTarget(bot);
  const generation = projects.collaboration.generation(bot.projectId);
  const check = () => {
    if (!allowed() || !generation || projects.collaboration.generation(bot.projectId) !== generation) throw new Error("cancelled");
  };
  async function consult() {
    check();
    if (!target) return { text: "还没有可核实的会话绑定。可在这位助理的设置里关联工作空间。", verified: false };
    const { deviceId, params } = target;
    const device = online(host, deviceId);
    if (!host || !device) return { text: "绑定的电脑不在线，暂时无法核实会话和代码变更。", verified: false };
    const createdAt = device.createdAt;
    let evidence: ProjectStatusResult | undefined;
    try {
      evidence = readProjectStatus(await host.call(deviceId, "workspace.projectStatus", params, PROJECT_STATUS_RPC_MS));
    } catch { /* Older or restricted hosts: no fallback to an unrestricted file or terminal RPC. */ }
    check();
    const current = online(host, deviceId)?.createdAt === createdAt ? evidence : undefined;
    return { text: describe(current, !!params.spaceId), verified: current?.state === "checked" && current.git.state !== "unavailable" };
  }
  let pending: ReturnType<typeof consult> | undefined;
  return {
    available: !!target,
    read: async () => {
      const current = await (pending ??= consult());
      check();
      return { ...current, text: [ledger(projects, bot.projectId), current.text].filter(Boolean).join("\n") };
    },
  };
}

export function bindProjectReader(
  job: Job, bot: ProjectBotRecord, projects: ProjectBotStore, host: Host, allowed: () => boolean,
) {
  readers.set(job, projectReader(bot, projects, host, allowed));
}

/** The fast path is intentionally limited to a whole progress question. Other requests can
 * choose this same read tool; questions containing other actions are never swallowed by it. */
export function directProgress(job: Job): Promise<string> | undefined {
  const reader = readers.get(job);
  if (!reader) return;
  const intent = job.task.trim().replace(/[\s？?。.！!]+$/u, "");
  if (/^(?:请|麻烦)?(?:帮我)?(?:查一下|查查|看看|汇报一下|说一下)?(?:现在|目前|当前|最新)?的?(?:这个|本)?项目(?:现在|目前|当前|最新)?的?(?:进度|进展|状态)(?:是|如何|怎么样|怎样|到哪了|是什么|是什么情况|呢)?$/.test(intent)
    || /^(?:what(?:'s| is) (?:the )?(?:current )?)?project (?:status|progress)$/i.test(intent)) return reader.read().then(r => r.text);
}

export function projectReadTools(job: Job): ToolDef[] {
  if (!readers.get(job)?.available) return [];
  return [{
    name: NAME,
    description: "查询本项目的实时会话、阻塞、代码变更与已登记事项。询问进度时优先查证，无须追问项目名。仅限当前绑定，不执行操作。",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  }];
}

/** Return the verified, side-effect-free receipt directly. Never concatenate speculation before it. */
export async function resolveProjectRead(job: Job, response: LlmResult): Promise<SubagentRunOutput | undefined> {
  const reader = readers.get(job);
  const requests = response.content.filter(b => b.type !== "text");
  const request = requests[0];
  if (!reader?.available || requests.length !== 1 || request?.type !== "tool_use" || request.name !== NAME ||
      !request.id || !request.input || typeof request.input !== "object" || Array.isArray(request.input) ||
      Object.keys(request.input).length || response.stopReason !== "tool_use") return;
  markRoomProjectRead(job);
  const { text: answer } = await reader.read();
  return { status: "completed", summary: answer, output: answer };
}
