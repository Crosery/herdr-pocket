import { isDeepStrictEqual } from "node:util";
import {
  parseAgentKey, PROJECT_HANDOFF_LEASE_MS, UNBOUND_BOT_REPO, type AssistantItem, type ProjectBotRecord,
} from "@herdr-pocket/protocol";
import { ProjectBotStoreError } from "./botCollaborationProfile.ts";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";
import type { AssistantHost } from "./assistantPorts.ts";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";
import { projectReader } from "./projectProgress.ts";
import { prepareHandoff, submittedHandoff, type HandoffReview } from "./projectHandoff.ts";
import { consumeProjectTicket } from "./directOwnerChat.ts";
import { collabBotOperation } from "./collabBotToolCatalog.ts";
import { confirmationText, parseProjectRequest, PROJECT_BOT_TOOL, type ProjectAction, type ProjectRequest } from "./projectChatIntent.ts";
import { ProjectChatRefusal, refuse, selectDevice, verifyProjectBinding, type VerifiedBinding } from "./projectChatBinding.ts";

type Stamp = ReturnType<typeof stamp>;
type Outcome = "verified" | "needs_confirmation" | "cancelled" | "unverified";
interface Review {
  action: ProjectAction;
  binding?: VerifiedBinding;
  destination?: Destination;
  handoff?: HandoffReview;
  stamp?: Stamp;
  label: string;
  actor: string;
  digest: string;
  request: AssistantItem;
  expires: number;
}

// A question about an irreversible change is not a grant. Only the next owner
// message can confirm. A restart, copied message or another viewer cannot resume it.
const reviews = new WeakMap<ProjectBotRuntime, Review>();
const clarify = "请指定一项操作和目标，例如“给「工作区名」创建一个协作助理，叫「名字」”。没有改动助理，也没有操作电脑。";
const stale = "原确认已失效或目标已变化。请重新说明要做的操作。";
const untrusted = "请从已配对设备直接发送这项请求。没有改动助理。";
function receipt(text: string, outcome: Outcome = "verified") { return { tool: PROJECT_BOT_TOOL, text, outcome }; }
function label(v: string) {
  // Display only a bounded single-line label, never a Markdown link or a command.
  return "「" + v.replace(/[\p{Cc}\p{Cf}\x60*_<>\[\]「」]/gu, " ").trim() + "」";
}

function stamp(runtime: ProjectBotRuntime, bot: ProjectBotRecord) {
  const store = runtime.store.collaboration;
  const rooms = store.listRooms("all").filter(r => r.memberBotIds.includes(bot.projectId));
  return {
    bot, generation: store.generation(bot.projectId), revision: store.archives.read(bot.projectId).revision,
    rooms: rooms.map(r => [r.roomId, r.runRevision, r.sequence, r.busy, r.stoppedThroughSequence]),
    items: runtime.listItems(bot.projectId).map(i => [i.itemId, i.status, i.updatedAt]),
    active: runtime.store.getActiveProjectId(),
  };
}
function match(runtime: ProjectBotRuntime, value: string) {
  const matches = runtime.listBots().bots.filter(bot => bot.name === value || bot.projectId === value);
  if (matches.length > 1) refuse("有多位同名助理，请指定助理 ID。");
  const bot = matches[0];
  if (!bot) refuse("没找到这位协作助理，未改动任何项目。");
  return bot;
}
function scope(binding: VerifiedBinding) {
  const target = binding.agent ? "会话" + label(parseAgentKey(binding.agent)?.localId ?? binding.agent) : "工作区" + label(binding.spaceName!);
  return label(binding.deviceName) + "的" + target;
}

function proposal(action: ProjectAction, name: string, binding: VerifiedBinding | undefined) {
  const review = "如确定，请回复“" + confirmationText(action, name) + "”；回复“取消”可放弃。";
  switch (action.kind) {
    case "handoff": return refuse(stale);
    case "delete": return "删除" + label(name) + "会移除它的记忆、笔记、巡检、项目事项、所有直聊话题、绑定及房间成员身份，不能撤销。" + review;
    case "update": return "将" + label(name) + "的设置调整为：" + label(action.summary) + "。" + review;
    case "rename": return "将" + label(name) + "改名为" + label(action.next) + "。" + review;
    case "bind": return "将" + label(name) + "关联到" + scope(binding!) + "，撤销旧绑定及这位助理原有的密钥和转交授权。" + review;
    case "create": return (binding ? "为" + scope(binding) : "") + "创建协作助理" + label(name)
      + (action.specialty ? "，负责" + label(action.specialty) : "") + "。" + review;
  }
}

function duplicate(runtime: ProjectBotRuntime, action: ProjectAction, binding?: VerifiedBinding, bot?: ProjectBotRecord) {
  if (action.kind !== "create" && action.kind !== "rename") return;
  const name = action.kind === "create" ? action.name : action.next;
  const others = runtime.listBots().bots.filter(b => b.projectId !== bot?.projectId);
  if (binding?.spaceId) {
    const bound = others.find(b => b.deviceId === binding.deviceId && b.spaceId === binding.spaceId);
    if (bound) return "这个工作区已有协作助理" + label(bound.name) + "，未重复创建。";
  }
  if (others.some(b => b.name === name || b.projectId === name)) return "已有同名协作助理。为避免关联错项目，没有进行更改。";
}

function apply(runtime: ProjectBotRuntime, action: ProjectAction, binding?: VerifiedBinding, bot?: ProjectBotRecord) {
  if (action.kind === "delete") {
    if (!runtime.deleteBot(bot!.projectId) || runtime.getBot(bot!.projectId)) refuse(stale);
    return receipt("已删除协作助理" + label(bot!.name) + "。");
  }
  if (action.kind === "rename") {
    runtime.updateBot(bot!.projectId, { name: action.next });
    if (runtime.getBot(bot!.projectId)?.name !== action.next) refuse(stale);
    return receipt("已将" + label(bot!.name) + "改名为" + label(action.next) + "。");
  }
  if (action.kind === "update" && bot) {
    const { soul, ...patch } = action.patch;
    if (patch.model && !patch.executionMode) {
      if (bot.executionMode === "acp") { patch.acpModel = patch.model; delete patch.model; }
      else if (bot.executionMode !== "cloud") refuse("请同时指定服务商和模型，例如：让协作助理「名字」使用云端「服务商」的「模型」。");
    }
    const profile = runtime.store.collaboration.archives.read(bot.projectId);
    runtime.updateCollabBot(bot.projectId, patch, { revision: profile.revision, ...(soul !== undefined && { soul }) });
    return receipt("已修改协作助理" + label(bot.name) + "：" + label(action.summary) + "。");
  }
  if (action.kind === "create" && !action.space) {
    const created = runtime.createBot({ name: action.name, specialty: action.specialty, repoPath: UNBOUND_BOT_REPO, roleKind: "specialist", advisorEnabled: false, allowedTools: [] });
    return receipt("已创建协作助理" + label(created.name) + "，未绑定电脑。");
  }
  if (!binding) refuse(stale);
  const data = {
    deviceId: binding.deviceId, spaceId: binding.spaceId ?? "", spaceName: binding.spaceName ?? "",
    boundAgentKey: binding.agent ?? "", repoPath: binding.repoPath,
  };
  const saved = action.kind === "create"
    ? runtime.createBot({ ...data, name: action.name, templateId: "project_pm" })
    : runtime.updateBot(bot!.projectId, { ...data, secretGrants: [], handoffGrants: [] }).bot;
  const current = runtime.getBot(saved.projectId);
  if (!current || current.repoPath !== binding.repoPath || current.deviceId !== binding.deviceId ||
      current.spaceId !== binding.spaceId || current.boundAgentKey !== binding.agent) refuse(stale);
  return receipt((action.kind === "create" ? "已创建" + label(current.name) + "，关联到" : "已关联" + label(current.name) + "到") + scope(binding) + "。");
}

interface ProjectChatContext {
  runtime: ProjectBotRuntime;
  host: Pick<AssistantHost, "call" | "agents" | "devices">;
  current: () => boolean;
  reviewRequired: () => boolean;
}

type Destination = { kind: "cloud"; id: string; label?: string } | { kind: "acp"; id: string; name: string; createdAt: number };

/** Keep the user's selector until approval. A recycled device id or changed label
 * must not silently change the target of an already presented proposal. */
function destinationOf(runtime: ProjectBotRuntime, host: ProjectChatContext["host"], action: ProjectAction): Destination | undefined {
  if (action.kind !== "update") return;
  const { providerId, acpDeviceId } = action.patch;
  if (acpDeviceId) {
    const { id, name, createdAt } = selectDevice(host, acpDeviceId);
    return { kind: "acp", id, name, createdAt };
  }
  if (providerId) {
    const matches = runtime.collabProviders().filter(p => p.id === providerId || p.label === providerId);
    if (matches.length > 1) refuse("有多个同名服务商，请指定唯一服务商 ID。");
    // An explicit id may be configured later. The resolver still fails closed when it is unavailable.
    return { kind: "cloud", id: matches[0]?.id ?? providerId, label: matches[0]?.label };
  }
}

export function projectChatRequest(runtime: ProjectBotRuntime, items: readonly AssistantItem[]) {
  const users = items.filter(i => i.role === "user");
  const item = users.at(-1);
  if (!item) return;
  const prior = reviews.get(runtime);
  if (prior && users.at(-2) !== prior.request) reviews.delete(runtime);
  const request = parseProjectRequest(item.text, reviews.has(runtime));
  if (request) return { item, request };
}

/** Foreground native tool. No model chooses a machine, grants confirmation, or
 * generates its arguments. A failed lookup never falls through to a general tool loop. */
export async function runProjectChat(ctx: ProjectChatContext, turn: { item: AssistantItem; request: ProjectRequest }) {
  const operation = collabBotOperation(turn.request);
  const result = await runOwnerRequest(ctx, turn);
  // Keep the project audit namespace stable while exposing the specific operation to callers.
  const traceSteps = operation && result.outcome === "verified"
    ? [{ id: operation.name, title: operation.runningTitle, kind: "project", status: "done" as const }]
    : undefined;
  return { ...result, traceSteps, operation: operation && { name: operation.name, runningTitle: operation.runningTitle } };
}

async function runOwnerRequest(
  { runtime, host, current, reviewRequired }: ProjectChatContext,
  { item, request }: { item: AssistantItem; request: ProjectRequest },
) {
  const ticket = consumeProjectTicket(item);
  const prior = reviews.get(runtime);
  reviews.delete(runtime);
  if (!ticket || !current() || !isDeepStrictEqual(parseProjectRequest(ticket.text, !!prior), request)) return receipt(untrusted, "unverified");
  const valid = () => current() && ticket.current();
  const check = () => { if (!valid()) refuse(stale); };
  try {
    if (request.kind === "clarify") return receipt(clarify, "unverified");
    if (request.kind === "cancel") return receipt("已取消，未执行刚才的更改。", "cancelled");
    if (request.kind === "list") {
      const bots = runtime.listBots().bots;
      return receipt(bots.length ? bots.map(b => label(b.name) + (b.spaceName ? " · " + label(b.spaceName) : "")).join("\n")
        : "还没有协作助理。告诉我名字就能创建，也可以指定工作区。");
    }
    if (request.kind === "progress") {
      const b = match(runtime, request.name);
      if (b.enabled === false || b.allowedTools?.includes("read_project_progress") === false) refuse("未启用这位助理的项目进度读取权限。");
      const before = stamp(runtime, b);
      const answer = await projectReader(b, runtime.store, host, valid).read();
      check();
      if (!isDeepStrictEqual(stamp(runtime, match(runtime, request.name)), before)) refuse(stale);
      return receipt(label(b.name) + "\n" + answer.text, answer.verified ? "verified" : "unverified");
    }
    let action: ProjectAction;
    let review: Review | undefined;
    if (request.kind === "confirm") {
      if (!prior || prior.expires <= Date.now() || ticket.actor !== prior.actor || ticket.digest !== prior.digest ||
          request.action !== prior.action.kind || request.name !== prior.label) refuse(stale);
      action = prior.action;
      review = prior;
    } else action = request;
    const bot = action.kind === "create" ? undefined : match(runtime, action.name);
    const name = bot?.name ?? action.name;
    const before = bot && stamp(runtime, bot);
    if (review && !isDeepStrictEqual(review.stamp, before)) refuse(stale);
    if (action.kind === "handoff" && bot) {
      const sameRequest = () => {
        check();
        if (!isDeepStrictEqual(stamp(runtime, match(runtime, action.name)), before)) refuse(stale);
      };
      if (review) {
        if (!review.handoff) refuse(stale);
        const result = await runtime.collaboration.bridge.handoff(bot.projectId, review.request.id, action.task, review.handoff, sameRequest);
        return result.error ? receipt(result.error, "unverified") : receipt(submittedHandoff);
      }
      const expires = Date.now() + Math.min(PROJECT_HANDOFF_LEASE_MS, ASSISTANT_ACTION_TTL_MS);
      const handoff = await prepareHandoff(bot, host);
      sameRequest();
      if (Date.now() >= expires) refuse(stale);
      reviews.set(runtime, { action, handoff, stamp: before, label: action.name, actor: ticket.actor, digest: ticket.digest, request: item, expires });
      const project = bot.spaceName ? "工作区" + label(bot.spaceName) + "的" : "";
      return receipt("将上一条任务交给" + label(handoff.deviceName) + "上" + project + "空闲会话" + label(handoff.localId) +
        "，可能消耗该会话的额度。回复“" + confirmationText(action, action.name) + "”才会投递，或回复“取消”。", "needs_confirmation");
    }
    const destination = destinationOf(runtime, host, action);
    if (review && !isDeepStrictEqual(destination, review.destination)) refuse(stale);
    const binding = action.kind === "bind" || (action.kind === "create" && action.space)
      ? await verifyProjectBinding(action, bot, host, check) : undefined;
    check();
    if (review && (review.expires <= Date.now() || !isDeepStrictEqual(binding, review.binding))) refuse(stale);
    return runtime.store.collaboration.atomic(() => {
      check();
      if (bot && !isDeepStrictEqual(stamp(runtime, match(runtime, action.name)), before)) refuse(stale);
      const repeat = duplicate(runtime, action, binding, bot);
      if (repeat) return receipt(repeat, "unverified");
      if (!review && (action.kind === "delete" || action.kind === "bind" || (action.kind === "update" && action.patch.executionMode !== undefined) || reviewRequired() || !ticket.canWriteWithoutReview)) {
        reviews.set(runtime, { action, binding, destination, stamp: before, label: name, actor: ticket.actor, digest: ticket.digest,
          request: item, expires: Date.now() + ASSISTANT_ACTION_TTL_MS });
        return receipt(proposal(action, name, binding), "needs_confirmation");
      }
      if (action.kind === "update" && destination) {
        const key = destination.kind === "acp" ? "acpDeviceId" : "providerId";
        return apply(runtime, { ...action, patch: { ...action.patch, [key]: destination.id } }, binding, bot);
      }
      return apply(runtime, action, binding, bot);
    });
  } catch (e) {
    return receipt(e instanceof ProjectChatRefusal || e instanceof ProjectBotStoreError ? e.message : "暂时无法核实项目状态，请检查电脑连接与绑定后重试。", "unverified");
  }
}
