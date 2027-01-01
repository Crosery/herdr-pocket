import {
  isSubagentLikeAgent, parseAgentKey, PROJECT_BOT_LIMITS, PROJECT_STATUS_RPC_MS, readProjectStatus,
  type Agent, type Device, type ProjectBotRecord, type ProjectStatusTarget, type SpaceInfo,
} from "@herdr-pocket/protocol";
import type { AssistantHost } from "./assistantPorts.ts";
import type { ProjectAction } from "./projectChatIntent.ts";

type Host = Pick<AssistantHost, "call" | "devices" | "agents">;
type Destination = Extract<ProjectAction, {kind: "create" | "bind"}>;

export interface VerifiedBinding {
  deviceId: string;
  deviceName: string;
  deviceCreatedAt: number;
  repoPath: string;
  spaceId?: string;
  spaceName?: string;
  agent?: string;
  session?: string;
}

export class ProjectChatRefusal extends Error {}
export function refuse(text: string): never { throw new ProjectChatRefusal(text); }

function cleanField(value: unknown, limit: number = PROJECT_BOT_LIMITS.maxFieldChars): value is string {
  return typeof value === "string" && !!value && value === value.trim() && value.length <= limit
    && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

export function selectDevice(host: Host, selector?: string, exactId?: string) {
  const devices = host.devices().filter(d => d.kind === "host" &&
    (!selector || selector === d.id || selector === d.name) && (!exactId || exactId === d.id));
  if (devices.length > 1) refuse("有多台电脑符合条件。请指定电脑名和工作区；同名电脑请用设备 ID。");
  const device = devices[0];
  if (!device || !device.online) refuse("目标电脑不在线或尚未配对，没有更改关联。");
  return device;
}

function eligible(agent: Agent, device: Device) {
  const key = parseAgentKey(agent.key);
  return key?.deviceId === device.id && key.source === "hc" && key.localId === agent.localId
    && agent.deviceId === device.id && agent.source === "hc" && !agent.isShell
    && !agent.exitedToShell && !agent.dormant && !isSubagentLikeAgent(agent);
}
function generation(agent: Agent): string {
  return JSON.stringify([agent.key, agent.sessionKey, agent.sessionClearedAt, agent.programPid, agent.cwd]);
}

function pickSpace(rows: SpaceInfo[], target: string) {
  const matches = rows.filter(s => s.name === target || s.id === target);
  if (matches.length > 1) refuse("找到多个同名工作区，请提供工作区 ID。");
  const space = matches[0];
  if (!space || !cleanField(space.id) || !cleanField(space.name) || !cleanField(space.folder, PROJECT_BOT_LIMITS.maxRepoPathChars)) {
    refuse("没能核实这个工作区的目录，请检查电脑上的工作区名称和目录。");
  }
  return { spaceId: space.id, spaceName: space.name, repoPath: space.folder };
}

/** A picker is discovery, not identity. Ask the live host to corroborate the id,
 * directory, optional name and membership together. No fallback to title/where. */
export async function verifyProjectBinding(
  request: Destination, bot: ProjectBotRecord | undefined, host: Host, check: () => void,
): Promise<VerifiedBinding> {
  check();
  const sessionRequest = request.kind === "bind" && request.target === "session" ? request.value : undefined;
  const exactDevice = sessionRequest ? parseAgentKey(sessionRequest)?.deviceId : undefined;
  const found = selectDevice(host, request.device, exactDevice);
  const deviceId = found.id, deviceCreatedAt = found.createdAt, deviceName = found.name;
  const verifyOwner = () => {
    check();
    const current = selectDevice(host, request.device, exactDevice);
    if (current.id !== deviceId || current.createdAt !== deviceCreatedAt || current.name !== deviceName) {
      refuse("电脑身份已变化，请重新核对关联。");
    }
  };
  let target: ProjectStatusTarget;
  let spaceName: string | undefined;
  let session: string | undefined;
  if (sessionRequest) {
    const matching = host.agents().filter(a => (a.key === sessionRequest || a.localId === sessionRequest) && eligible(a, found));
    const agent = matching[0];
    if (!agent || matching.length !== 1 || !cleanField(agent.cwd, PROJECT_BOT_LIMITS.maxRepoPathChars)) {
      refuse("没有找到唯一且可核实的会话，请提供这台电脑上的会话标识。");
    }
    session = generation(agent);
    const sameProject = bot?.deviceId === deviceId && bot.repoPath === agent.cwd;
    if (sameProject && bot.spaceId) {
      target = { agent: agent.key, spaceId: bot.spaceId, repoPath: agent.cwd };
      spaceName = bot.spaceName;
    } else target = { agent: agent.key, repoPath: agent.cwd };
  } else {
    const label = request.kind === "create" ? request.space : request.value;
    const list = await host.call(deviceId, "spaces.list", {}, PROJECT_STATUS_RPC_MS);
    verifyOwner();
    const selected = pickSpace(list.spaces, label);
    spaceName = selected.spaceName;
    target = { spaceId: selected.spaceId, repoPath: selected.repoPath,
      ...(label === spaceName ? { spaceName } : {}) };
  }
  const status = readProjectStatus(await host.call(deviceId, "workspace.projectStatus", target, PROJECT_STATUS_RPC_MS));
  verifyOwner();
  if (status?.state !== "checked") refuse("未能核实绑定的工作区或会话。请核对当前电脑与目录，未改动任何助理。");
  if (session && !host.agents().some(a => eligible(a, found) && generation(a) === session)) {
    refuse("会话已更换，请核对后重试。");
  }
  return { deviceId, deviceName, deviceCreatedAt, repoPath: target.repoPath, spaceName, spaceId: target.spaceId,
    agent: target.agent, session };
}
