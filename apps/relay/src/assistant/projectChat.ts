import { isDeepStrictEqual } from "node:util";
import { parseAgentKey, PROJECT_HANDOFF_LEASE_MS, type AssistantItem, type ProjectBotRecord } from "@herdr-pocket/protocol";
import { ASSISTANT_ACTION_TTL_MS } from "./actionGuard.ts";
import type { AssistantHost } from "./assistant.ts";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";
import { projectReader } from "./projectProgress.ts";
import { prepareHandoff, submittedHandoff, type HandoffReview } from "./projectHandoff.ts";
import { consumeProjectTicket } from "./directOwnerChat.ts";
import { confirmationText, parseProjectRequest, PROJECT_BOT_TOOL, type ProjectAction, type ProjectRequest } from "./projectChatIntent.ts";
import { ProjectChatRefusal, refuse, verifyProjectBinding, type VerifiedBinding } from "./projectChatBinding.ts";

type Stamp = ReturnType<typeof stamp>;
type Outcome = "verified" | "needs_confirmation" | "cancelled" | "unverified";
interface Review {
  action: ProjectAction;
  binding?: VerifiedBinding;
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
    bot, generation: store.generation(bot.projectId),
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
    case "delete": return "删除" + label(name) + "会移除它的项目事项、直聊及房间成员身份，不能撤销。" + review;
    case "rename": return "将" + label(name) + "改名为" + label(action.next) + "。" + review;
    case "bind": return "将" + label(name) + "关联到" + scope(binding!) + "，撤销旧绑定及这位助理原有的密钥和转交授权。" + review;
    case "create": return "为" + scope(binding!) + "创建协作助理" + label(name) + "。" + review;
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
  host: AssistantHost;
  current: () => boolean;
  reviewRequired: () => boolean;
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
export async function runProjectChat(
  { runtime, host, current, reviewRequired }: ProjectChatContext,
  { item, request }: { item: AssistantItem; request: ProjectRequest },
) {
  const ticket = consumeProjectTicket(item);
  const prior = reviews.get(runtime);
  reviews.delete(runtime);
  if (!ticket || !current()) return receipt(untrusted, "unverified");
  const valid = () => current() && ticket.current();
  const check = () => { if (!valid()) refuse(stale); };
  try {
    if (request.kind === "clarify") return receipt(clarify, "unverified");
    if (request.kind === "cancel") return receipt("已取消，未执行刚才的更改。", "cancelled");
    if (request.kind === "list") {
      const bots = runtime.listBots().bots;
      return receipt(bots.length ? bots.map(b => label(b.name) + (b.spaceName ? " · " + label(b.spaceName) : "")).join("\n")
        : "还没有协作助理。告诉我要关联的工作区就能创建。");
    }
    if (request.kind === "progress") {
      const b = match(runtime, request.name);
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
    const binding = action.kind === "bind" || action.kind === "create"
      ? await verifyProjectBinding(action, bot, host, check) : undefined;
    check();
    if (review && (review.expires <= Date.now() || !isDeepStrictEqual(binding, review.binding))) refuse(stale);
    return runtime.store.collaboration.atomic(() => {
      check();
      if (bot && !isDeepStrictEqual(stamp(runtime, match(runtime, action.name)), before)) refuse(stale);
      const repeat = duplicate(runtime, action, binding, bot);
      if (repeat) return receipt(repeat, "unverified");
      if (!review && (action.kind === "delete" || action.kind === "bind" || reviewRequired() || !ticket.canWriteWithoutReview)) {
        reviews.set(runtime, { action, binding, stamp: before, label: name, actor: ticket.actor, digest: ticket.digest,
          request: item, expires: Date.now() + ASSISTANT_ACTION_TTL_MS });
        return receipt(proposal(action, name, binding), "needs_confirmation");
      }
      return apply(runtime, action, binding, bot);
    });
  } catch (e) {
    return receipt(e instanceof ProjectChatRefusal ? e.message : "暂时无法核实项目状态，请检查电脑连接与绑定后重试。", "unverified");
  }
}
