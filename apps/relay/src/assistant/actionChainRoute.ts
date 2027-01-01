import { ACTION_CHAIN_API_TIMEOUT_MS, type DecisionBackendConfig } from "@herdr-pocket/protocol";
import type { ToolDef } from "./llmTypes.ts";

/** A generic chat endpoint is not evidence of vision support or low latency.
 * Do not silently opt users into sending frames, or select an unrelated model. */
export function hasFastDecisionRoute(backend?: DecisionBackendConfig): boolean {
  if (!backend || backend.provider === "mock") return false;
  if (backend.provider === "gemini_decisions") return true;
  if (!backend.baseUrl) return false;
  return backend.provider === "systemone" || backend.supportsImages === true
    || (backend.apiTimeoutMs !== undefined && backend.apiTimeoutMs <= ACTION_CHAIN_API_TIMEOUT_MS);
}

export const DESKTOP_CHAIN_HINT =
  "已启用快决策。原生桌面多步任务优先调用 run_action_chain，传完整剩余目标和 target={mode:'desktop',appName}，保持同一电脑。仅单步、启动应用、只读检查、手机操作或行动链安全退让后才用 computer_act；遇接管、授权、密码、支付或风险立即停下，不得改换工具绕过。";

/** Preserve the allowlist, ordering and original global tool schemas. Never convert an
 * approved atomic action into an autonomous chain: that requires its own tool call. */
export function prioritizeDesktopChain(tools: ToolDef[], preferred: boolean): ToolDef[] {
  if (!preferred || !tools.some(t => t.name === "run_action_chain")) return tools;
  return tools.map(t => t.name === "computer_act" || t.name === "run_action_chain"
    ? { ...t, description: DESKTOP_CHAIN_HINT + t.description } : t);
}
