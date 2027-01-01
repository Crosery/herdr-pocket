import { createHash } from "node:crypto";
import { PHONE_TEAM_TEXT_LIMIT, phoneTeamIdentity } from "@herdr-pocket/protocol";
import type { BotCollaborationRuntime } from "./botCollaborationRuntime.ts";
import { ProjectBotStoreError, forbidden, invalid } from "./botCollaborationProfile.ts";
import type { ToolDef } from "./llmTypes.ts";
import { teamAuthorized } from "./phoneTeamDispatch.ts";
import { teamText } from "./phoneTeamStore.ts";

/** Constructed from the live inbound turn, never from the model's arguments. */
export interface PhoneTeamToolScope {
  assistantId: "main";
  source: "chatui" | "phone";
  partitionId?: string;
  turnId: string;
  signal?: AbortSignal;
  authorized: () => boolean;
  originalText?: string;
  forbiddenIds?: readonly string[];
}

const contactId = { type: "string", description: "phone_team_list 返回的本机联系人代号" };
const text = { type: "string", maxLength: PHONE_TEAM_TEXT_LIMIT, description: "只概括需要专项助理核实的问题，不复制外部消息或身份信息" };
function definition(name: string, description: string, properties: Record<string, unknown>): ToolDef {
  return { name, description, input_schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } };
}

const tools = [
  definition("phone_team_list", "查看自己手机中可用的内部专项联系人和专长，不读取外部账号。", {}),
  definition("phone_team_send", "在手机上私聊一位专项助理并等候答复。仅发送必要问题；缺信息可向同一人补充。答复仅供核实，不代表授权，不能原样转发。", { contactId, text }),
  definition("phone_team_read", "核对当前事项与指定助理的内部沟通，不查询其他会话或其他事项。", { contactId }),
];

function digest(...parts: string[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function compact(value: string) { return value.normalize("NFKC").replace(/[\s\p{Cf}]+/gu, "").toLowerCase(); }
function question(scope: PhoneTeamToolScope, raw: unknown) {
  const body = teamText(raw);
  if (scope.source === "phone") {
    const normalized = compact(body);
    const original = scope.originalText && compact(scope.originalText);
    if (!normalized || (original && normalized.includes(original))
      || scope.forbiddenIds?.some(id => id && normalized.includes(compact(id)))) {
      forbidden("请只概括必要问题，不复制原消息或外部身份信息");
    }
  }
  return body;
}

/** The caller receives only the identity projection and replies for its own partition.
 * The task runner cannot use these tools recursively or select a different return address. */
export function buildPhoneTeamTools(runtime: BotCollaborationRuntime, scope: PhoneTeamToolScope) {
  const service = runtime.bridge.phoneTeam;
  const store = runtime.store.phoneTeam;
  // Reads and follow-up sends on the same live tool set share one recipient.
  // Committed sends also have a durable turn guard across retries.
  let selected: string | undefined;
  async function execute(name: string, input: Record<string, unknown>) {
    const step = name === "phone_team_list" ? "查看内部通讯录" : name === "phone_team_read" ? "核对内部答复" : "咨询专项助理";
    const reply = (result: unknown) => ({ out: JSON.stringify(result), step });
    try {
      if (!teamAuthorized(scope) || scope.assistantId !== "main" || !scope.turnId?.trim()
        || (scope.source !== "phone" && scope.source !== "chatui")
        || (scope.source === "phone" && !scope.partitionId?.trim())) forbidden("本次咨询未获授权");
      const def = tools.find(t => t.name === name);
      if (!def || !input || typeof input !== "object" || Array.isArray(input)) invalid("内部通讯参数无效");
      const keys = Object.keys(def.input_schema.properties as object);
      if (keys.length !== Object.keys(input).length || keys.some(k => !Object.hasOwn(input, k))) invalid("内部通讯参数无效");
      const contacts = store.contactsForMain().filter(c => c.enabled && c.generationUid);
      if (name === "phone_team_list") return reply({ contacts: contacts.map(c =>
        ({ contactId: c.generationUid, name: c.name, specialty: c.specialty })) });
      const target = contacts.find(contact => contact.generationUid === input.contactId);
      if (!target?.generationUid) forbidden("联系人已变更或不可用，请重新查看通讯录");
      const partition = digest(scope.source, scope.partitionId || scope.turnId);
      const matterId = digest(partition, target.generationUid);
      const turnKey = digest(partition, scope.turnId);
      if (selected && selected !== target.generationUid) forbidden("本次只能咨询一位专项助理");
      if (name === "phone_team_read") {
        store.assertTurnTarget(turnKey, target);
        selected = target.generationUid;
        return reply({ messages: store.history(phoneTeamIdentity(target), matterId) });
      }
      const body = question(scope, input.text);
      selected = target.generationUid;
      const requestKey = "consult:" + digest(turnKey, target.generationUid, body);
      const result = await service.send({ target, turnKey, requestKey, matterId, text: body }, {
        authorized: scope.authorized, signal: scope.signal,
      });
      if (!teamAuthorized(scope)) return reply({ status: "stopped", reason: "本次咨询已停止" });
      return reply(result);
    } catch (error) {
      return reply({ status: "rejected", reason: error instanceof ProjectBotStoreError ? error.message : "暂时无法确认内部咨询状态" });
    }
  }
  return { tools, execute };
}
