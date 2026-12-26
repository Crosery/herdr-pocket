import type { IncomingMessage } from "node:http";
import {
  PLUGIN_SETUP_REVIEW_MS, type AssistantItem, type Device, type PluginSetupCard, type PluginSetupDiagnosis,
} from "@herdr-pocket/protocol";
import { extractBearerToken } from "../httpAuth.ts";
import { hashToken } from "../store.ts";
import {
  CHAT_PLUGIN_IDS, DIAGNOSE_PLUGIN, SETUP_PLUGIN, parsePluginChatIntent, pluginSetupQuery, pluginTitle,
  validChatToolInput, type PluginChatIntent,
} from "./pluginChatIntent.ts";
import { CLOUD_MEDIA_PLUGINS } from "./pluginInheritance.ts";
import { runDirectSetup } from "./pluginSetupPlan.ts";
import { observeSetup, type PluginSetupContext } from "./pluginSetupState.ts";
import { stalePluginPlan } from "./pluginSetupStore.ts";

type ChatServices = Pick<PluginSetupContext, "config" | "store" | "runtime" | "assistant" | "catalogService">;
interface Ticket {
  services: ChatServices;
  actor: string;
  createdAt: number;
  digest: string;
  expires: number;
  revision: number;
  text: string;
  intent?: PluginChatIntent;
  allowChanges: boolean;
}
interface Outcome {
  ok: boolean;
  summary: string;
  setupCard?: PluginSetupCard;
  changed?: boolean;
  enabled?: boolean;
  verificationLevel?: PluginSetupDiagnosis["verificationLevel"];
}

/** Identity, not a serialized item ID, links a direct HTTP message to its one foreground answer.
 * A queued preview, a copy from disk, a synthetic wake or a channel sender has no such capability. */
const pending = new WeakMap<AssistantItem, Ticket>();
const CHAT_BODY_KEYS = new Set(["text", "sourceDevice", "images", "attachments", "busyMode", "busyMessageMode", "channel", "saveHash"]);

export function registerPluginChat(
  services: ChatServices, req: IncomingMessage, auth: Device | "admin", body: Record<string, unknown>, item: AssistantItem,
): void {
  if (auth === "admin" || auth.kind !== "viewer" || typeof body.text !== "string" ||
      item.text !== body.text.trim() || item.role !== "user" || item.via !== "text" ||
      item.sourceDevice?.viewerDeviceId !== auth.id || item.attachments?.length ||
      item.origin?.channel !== "app" || item.origin.chatType !== "dm" || item.origin.direction !== "inbound" ||
      (body.channel !== undefined && body.channel !== "main") || Object.keys(body).some(key => !CHAT_BODY_KEYS.has(key))) return;
  const bearer = extractBearerToken(req);
  if (!bearer) return;
  const intent = parsePluginChatIntent(item.text);
  if (!intent && !pluginSetupQuery(item.text)) return;
  pending.set(item, {
    services, actor: auth.id, createdAt: auth.createdAt, digest: hashToken(bearer), text: item.text, intent,
    revision: services.store.pluginSetup.revision(), expires: Date.now() + PLUGIN_SETUP_REVIEW_MS,
    allowChanges: services.assistant.settings().confirm === "never",
  });
}

export function takePluginChat(item: AssistantItem | undefined, signal: AbortSignal, isCurrent: () => boolean): PluginChatTurn | undefined {
  if (!item) return;
  const ticket = pending.get(item);
  pending.delete(item);
  if (!ticket || item.text !== ticket.text) return;
  const { services, actor, createdAt, digest, expires, text, intent, revision, allowChanges } = ticket;
  const scope = services.config.hmacAnchor(JSON.stringify(["plugin-setup/chat", actor, digest]));
  return new PluginChatTurn({
    ...services, actor, scope,
    // Chat cannot choose a machine, perform a host call or reuse an interactive plan.
    devices: () => [],
    readComputerUse: async () => { throw stalePluginPlan(); },
    reauthorize: () => {
      if (signal.aborted || !isCurrent() || item.text !== text || Date.now() >= expires ||
          !services.store.matchesViewerSession(actor, createdAt, digest)) throw stalePluginPlan();
    },
  }, intent, revision, allowChanges);
}

function cardFor(
  state: PluginSetupDiagnosis, request: PluginChatIntent, action: PluginSetupCard["action"], summary: string, mayIncurCost: boolean,
): PluginSetupCard {
  const base = {
    kind: "plugin_setup" as const, pluginId: state.pluginId, title: pluginTitle(state.pluginId), summary,
    verificationLevel: state.readiness === "ready" ? state.verificationLevel : "unverified" as const,
    goal: request.goal, mayIncurCost,
  };
  return action === "sealed_secret"
    ? { ...base, action, requiresSealedSecret: true }
    : { ...base, action, requiresSealedSecret: false };
}

function report(intent: PluginChatIntent, { diagnosis: state, changed, linkedCloud }: Awaited<ReturnType<typeof runDirectSetup>>): Outcome {
  const { pluginId, enabled, verificationLevel } = state;
  const paid = linkedCloud || CLOUD_MEDIA_PLUGINS.some(id => id === pluginId);
  const title = pluginTitle(pluginId);
  const manual = (action: PluginSetupCard["action"], summary: string): Outcome => ({
    ok: false, summary, changed: false, enabled, setupCard: cardFor(state, intent, action, summary, paid),
  });
  if (state.needsLocalRuntime) return manual("local_runtime", "请在目标电脑上检查运行环境。安装和系统授权需要你亲自确认。");
  if (intent.preferAssistant && !state.canReuseAssistant && state.configSource === "manual") {
    return manual("open_details", "保留了你原来的配置。请在详情中确认要使用的服务，不会覆盖已存的密钥。");
  }
  if (state.needsHumanSecret) return manual("sealed_secret", "请在独立密钥框中保存密钥，不要发到聊天里。保存后可再检查。");
  if (state.readiness !== "ready") return manual("open_details", state.summary);
  if (intent.reviewOnly || (!enabled && intent.goal === "configure_and_enable")) {
    return manual("review", paid ? "这项操作可能产生费用。请先查看步骤并确认，尚未执行。" : "请先核对配置步骤并确认，尚未执行。");
  }
  const prefix = changed && enabled ? "已启用，" : enabled ? "已开启，" : "未开启，";
  return { ok: true, enabled, verificationLevel, changed, summary: title + prefix + state.summary + "。" };
}

const noAuthority = (): Outcome => ({
  ok: false, summary: "未获得本次配置授权。请在主对话中直接说明要配置或启用哪个插件，不要发送密钥。",
});
const serialize = (value: unknown, step: string) => ({ out: JSON.stringify(value), step });

/** A scoped request is consumed as one operation even if the model retries it. */
export class PluginChatTurn {
  readonly intent?: PluginChatIntent;
  private readonly ctx: PluginSetupContext;
  private readonly revision: number;
  private readonly allowChanges: boolean;
  private flight?: Promise<Outcome>;
  receipt?: Outcome;

  constructor(ctx: PluginSetupContext, intent: PluginChatIntent | undefined, revision: number, allowChanges: boolean) {
    this.ctx = ctx;
    this.intent = intent;
    this.revision = revision;
    this.allowChanges = allowChanges;
  }

  async diagnose(id?: string) {
    if (id) {
      const { diagnosis } = await observeSetup(this.ctx, id);
      return { ok: true, diagnosis };
    }
    // Compact, reviewed metadata only. No endpoints, custom values, hints or model addresses.
    const plugins = [];
    for (const pluginId of CHAT_PLUGIN_IDS) {
      const { diagnosis: d } = await observeSetup(this.ctx, pluginId);
      plugins.push({
        pluginId, title: pluginTitle(pluginId), enabled: d.enabled, readiness: d.readiness,
        verificationLevel: d.verificationLevel, requiresSealedSecret: d.needsHumanSecret,
      });
    }
    return { ok: true, plugins };
  }

  async setup(id: string | undefined) {
    if (!this.intent || this.intent.pluginId !== id) return this.receipt = noAuthority();
    const intent = this.intent;
    this.flight ??= (async () => {
      this.ctx.reauthorize();
      if (this.revision !== this.ctx.store.pluginSetup.revision()) throw stalePluginPlan();
      const result = await runDirectSetup(this.ctx, intent, this.allowChanges);
      this.ctx.reauthorize();
      return report(intent, result);
    })();
    return this.receipt = await this.flight;
  }
}

export async function chatPluginTool(name: string, input: unknown, chat?: PluginChatTurn) {
  const denied = noAuthority();
  if (!chat) return serialize(denied, "未获得配置授权");
  try {
    if (validChatToolInput(name, input)) {
      if (name === DIAGNOSE_PLUGIN) return serialize(await chat.diagnose(input.pluginId), "检查插件配置");
      if (name === SETUP_PLUGIN) return serialize(await chat.setup(input.pluginId), "核对插件设置");
    }
    if (chat.intent) chat.receipt = denied;
    return serialize(denied, "未执行无效配置");
  } catch {
    const stale = { ok: false, summary: "配置、授权或连接发生了变化，暂时无法核实结果。请重新检查插件状态。" };
    if (chat.intent) chat.receipt = stale;
    return serialize(stale, "需要重新检查插件");
  }
}
