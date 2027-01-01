import type { ToolDef } from "./llmTypes.ts";
import { BOT_EXECUTION_MODES, BOT_THINKING_EFFORTS, type BotOwnerOperation } from "@herdr-pocket/protocol";
import type { ProjectRequest } from "./projectChatIntent.ts";

const name = { type: "string", description: "机主消息中的协作助理名称或唯一标识" };
const profile = {
  specialty: { type: "string" }, soul: { type: "string" }, enabled: { type: "boolean" },
  executionMode: { type: "string", enum: BOT_EXECUTION_MODES },
  thinkingEffort: { type: "string", enum: BOT_THINKING_EFFORTS },
  providerId: { type: "string" }, model: { type: "string" },
  acpDeviceId: { type: "string" }, acpHarness: { type: "string" }, acpModel: { type: "string" },
};
function tool(name: BotOwnerOperation, runningTitle: string, description: string, properties: Record<string, unknown>): ToolDef & { runningTitle: string } {
  return { name, runningTitle, description,
    input_schema: { type: "object", properties, additionalProperties: false, ...(properties.name ? { required: ["name"] } : {}) } };
}

export const COLLAB_BOT_TOOLS = [
  tool("collab_bot_list", "查看协作助理", "列出机主的协作助理，不读取任何私有记忆。", {}),
  tool("collab_bot_create", "创建协作助理", "按机主本条明确要求创建一位协作助理，不自动选择电脑或授予工具。", { name, ...profile }),
  tool("collab_bot_update", "调整协作助理", "按机主本条要求调整一位协作助理的名称、专长、工作原则、模型、推理或启停。", { name, next: name, ...profile }),
  tool("collab_bot_delete", "核对助理删除请求", "提出删除协作助理的请求，必须由原机主随后单独确认。会移除记忆、巡检、话题和绑定。", { name }),
] as const;
export const COLLAB_BOT_TOOL_NAMES = new Set(COLLAB_BOT_TOOLS.map(t => t.name));

export function collabBotOperation(request: ProjectRequest) {
  const action = request.kind === "confirm" ? request.action : request.kind;
  const operation = action === "rename" ? "update" : action;
  return COLLAB_BOT_TOOLS.find(t => t.name === "collab_bot_" + operation);
}
