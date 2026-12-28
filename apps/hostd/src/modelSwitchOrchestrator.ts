import {
  isModelSelectionCurrent, normalizeSwitchHarness, type Agent, type ModelSwitchOutcome, type RpcParams,
} from "@herdr-pocket/protocol";
import { switchLoadedCodexSelection } from "./codexThread.ts";
import type { HcTerminal } from "./hc.ts";
import { verifyPtyEffort, verifyPtyModelSwitch, type ModelIO } from "./modelCommandTransaction.ts";
import { resumeInPlaceSwitch, type ResumeServices } from "./resumeInPlaceSwitch.ts";
import { RpcFailure } from "./sessionRpc.ts";

type Request = RpcParams<"agent.setModel">;
type Selection = { currentModel?: string; currentThinking?: string };
type Control = (agent: Agent, request: Request, checkTarget: () => void) => Promise<Selection | undefined>;
const controlPorts = new Map<string, Control>([["codex", switchLoadedCodexSelection]]);
const userCommands = new WeakSet<Request>();

/** Preserve explicit single-line CLI commands on older cores that cannot
 * prove PTY lifetime. Not a JSON-RPC option, and never a retry after a write. */
export function fromTypedSlash(request: Request) {
  userCommands.add(request);
  return request;
}

function hasArchiveBinding(agent: Agent, t?: HcTerminal): boolean {
  return Boolean(agent.sessionKey && ((agent.turn ?? 0) > 0 || (t?.turn ?? 0) > 0 ||
    (t?.pid && t.created_ms && t.foreground?.pid)));
}

function readback(active: Agent, request: Request, observed?: Selection) {
  const requested = { modelId: request.modelId ?? active.model, thinkingLevel: request.thinkingLevel };
  const outcome: ModelSwitchOutcome = {
    requestedModel: request.modelId, requestedEffort: request.thinkingLevel, ...(observed ? {
      status: "confirmed", ok: true, appliedModel: observed.currentModel,
      appliedEffort: observed.currentThinking, verifiedAt: Date.now(),
    } : { status: "dispatched_unconfirmed", ok: false }),
  };
  return { kind: "observed" as const, active, requested, outcome };
}

export async function applyModelSwitch(
  agent: Agent, request: Request, io: ModelIO & ResumeServices,
) {
  const harness = normalizeSwitchHarness(agent.harness);
  const core = agent.source === "hc" || (agent.source === "herdr" && io.hc.terminals.has(agent.localId));
  const terminal = core ? io.hc.terminals.get(agent.localId) : undefined;
  const args = terminal?.foreground?.argv ?? [];
  const codex = harness === "codex";
  const control = controlPorts.get(harness);
  const effortOnly = codex && request.thinkingLevel && !request.roleSlot &&
    (!request.modelId || isModelSelectionCurrent({ modelId: request.modelId }, { currentModel: agent.model }));

  if (!request.roleSlot) {
    if (!request.modelId && !request.thinkingLevel) throw new RpcFailure("bad_request", "需要指定模型或思考等级");
    if (agent.source !== "hc" && agent.source !== "herdr") throw new RpcFailure("bad_request", "只读会话不能切换模型");
    if (args.some(arg => /^--(?:remote|remote-agent)(?:=|$)/.test(arg))) {
      throw new RpcFailure("unsupported", "此会话使用远端控制服务，请在原终端切换");
    }
    // 1. Once a loaded owner replied, any rejection/uncertainty must be
    // returned to the user, not followed by a different write path.
    if (control && core && !args.some(arg => /^--no-daemon(?:=|$)/.test(arg))) {
      const observed = await control(agent, request, io.checkTarget);
      io.checkTarget();
      if (observed) return readback(agent, request, observed);
    }
    // 2. A verified live session must never be driven through a menu.
    if (hasArchiveBinding(agent, terminal)) {
      if (terminal?.created_ms) {
        const result = await resumeInPlaceSwitch(agent, terminal, request, io);
        return readback(result.active, request, result.observed);
      }
      if (!userCommands.has(request)) throw new RpcFailure("unsupported", "缺少终端代际，未执行原地续接");
    } else if ((agent.turn ?? 0) > 0 || (terminal?.turn ?? 0) > 0) {
      throw new RpcFailure("conflict", "已有对话但尚未核实会话标识，未向输入框写入命令");
    }
    // 3. Fresh unindexed editors (plus direct commands typed by the
    // user on legacy transports) have no persistent session to resume.
    if (effortOnly) {
      if (!core) throw new RpcFailure("unsupported", "当前终端无法核实草稿，请在原终端中切换");
      const observed = await verifyPtyEffort(agent, request.thinkingLevel!, io);
      io.checkTarget();
      return readback(agent, request, observed);
    }
  }
  const result = await verifyPtyModelSwitch(agent, request, io);
  io.assertForeground();
  return { kind: "terminal" as const, ...result };
}
