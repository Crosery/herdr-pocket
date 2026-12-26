import { checkModelComposer } from "./modelComposer.ts";
import {
  isModelSelectionCurrent, modelSwitchReceipt, normalizeSwitchHarness, parseModelSwitchTerminalVerdict,
  parseTerminalModelAndThinking, sameModelId, type Agent, type ModelSwitchOutcome, type OmpModelRole,
} from "@herdr-pocket/protocol";
import { assertCodexComposer } from "./codexEffort.ts";
import { endsInPanel } from "./hc.ts";
import { setAgentModelAndThinking, type SwitchTransport } from "./models.ts";
import { POST_SWITCH_POLL_INTERVALS_MS } from "./modelSwitchPlan.ts";
import { setTimeout as pause } from "node:timers/promises";

type Intent = { modelId?: string; thinkingLevel?: string; roleSlot?: OmpModelRole };
type Selection = { currentModel?: string; currentThinking?: string };
export function observedReceipt(request: Intent, observed: Selection) {
  return modelSwitchReceipt({
    ok: true, status: "confirmed", requestedModel: request.modelId, requestedEffort: request.thinkingLevel,
    appliedModel: observed.currentModel, appliedEffort: observed.currentThinking, verifiedAt: Date.now(),
  });
}

/** A changed footer is evidence only when the selected dimensions changed together.
 * Never invent provider identity from the requested value, or accept unchanged text.
 */
export function verifyModelScreens(before: string, after: string, request: Intent, harness: string): ModelSwitchOutcome {
  const effort = request.thinkingLevel?.toLowerCase();
  // An exact variant ID can encode its own effort. No leaf-only or nearby
  // variant is accepted, and an explicit conflicting effort still wins.
  const folded = effort && ["gemini", "antigravity"].includes(normalizeSwitchHarness(harness)) &&
    request.modelId?.toLowerCase().endsWith("-" + effort);
  const result = parseModelSwitchTerminalVerdict(before, after, request.modelId, folded ? undefined : effort, harness);
  if (result.status !== "confirmed") return { ...result, requestedEffort: request.thinkingLevel };
  const pending: ModelSwitchOutcome = {
    status: "dispatched_unconfirmed", ok: false,
    requestedModel: request.modelId, requestedEffort: request.thinkingLevel,
  };
  if (!after.trim() || before.trim() === after.trim() || endsInPanel(after)) return pending;
  const current = parseTerminalModelAndThinking(harness, after);
  if (current.currentModel && request.modelId && !sameModelId(current.currentModel, request.modelId)) return pending;
  if (current.currentThinking && effort && current.currentThinking.toLowerCase() !== effort) return pending;
  const appliedEffort = result.appliedEffort ?? (folded ? effort : undefined);
  if (!isModelSelectionCurrent(request, { currentModel: result.appliedModel, currentThinking: appliedEffort })) return pending;
  return {
    ...pending, ok: true, status: "confirmed", appliedModel: result.appliedModel, appliedEffort, verifiedAt: Date.now(),
  };
}

export async function verifyModelSwitch(agent: Agent, request: Intent, io: SwitchTransport) {
  const harness = normalizeSwitchHarness(agent.harness);
  const read = async () => {
    io.assertForeground?.();
    const screen = agent.source === "hc" ? await io.hc.snapshotText(agent.localId, 0)
      : (await io.herdr?.read?.(agent.localId, 0))?.text ?? "";
    io.assertForeground?.();
    return screen;
  };
  const before = request.roleSlot ? "" : await read();
  const guarded = async (line: string) => {
    const screen = await read();
    const prior = verifyModelScreens(before, screen, request, agent.harness);
    if (prior.status === "rejected" || prior.status === "fallback") throw new Error(prior.reason || "终端拒绝了切换");
    const check = async (text: string, expected = "") => {
      if (harness === "codex" && agent.source === "hc" && io.hc.snapshotWithMeta) {
        assertCodexComposer(await io.hc.snapshotWithMeta(agent.localId, 0), expected);
      } else checkModelComposer(text, agent.harness, expected);
      io.assertForeground?.();
    };
    await check(screen);
    const beforeEnter = async () => check(await read(), line);
    if (agent.source === "hc") {
      await io.hc.send(agent.localId, line, true, { bracketedPaste: false, checkTarget: io.assertForeground, beforeEnter });
    } else {
      if (!io.herdr) throw new Error("无法核实终端输入");
      await io.herdr.send(agent.localId, line, false);
      await beforeEnter();
      io.assertForeground?.();
      await io.herdr.keys(agent.localId, ["enter"]);
    }
  };
  // Observe samples already taken by automatic picker detection. This keeps
  // transient rejections and avoids a second timeout after a quiet repaint.
  const sampled: { screen?: string } = {};
  const onSample = (screen: string) => {
    io.assertForeground?.();
    sampled.screen = screen;
    return verifyModelScreens(before, screen, request, agent.harness).status !== "dispatched_unconfirmed";
  };
  const sent = await setAgentModelAndThinking(agent, request, { ...io, guarded, onSample });
  if (sent.modelRoles) return { ...sent, requested: request, outcome: undefined };
  // The command builder resolves roles, aliases and effort-suffixed variants. These are
  // comparison targets only; no requested value is ever returned as an observation.
  const requested = {
    modelId: sent.currentModel ?? request.modelId ?? (harness === "codex" ? agent.model : undefined),
    thinkingLevel: request.thinkingLevel ?? sent.currentThinking,
  };
  const polled = !sent.note && sampled.screen !== undefined;
  let outcome = verifyModelScreens(before, polled ? sampled.screen! : await read(), requested, agent.harness);
  for (const delay of polled ? [] : POST_SWITCH_POLL_INTERVALS_MS) {
    if (outcome.status !== "dispatched_unconfirmed") break;
    await pause(delay);
    outcome = verifyModelScreens(before, await read(), requested, agent.harness);
  }
  return {
    ...sent, requested, outcome: {
      ...outcome, requestedModel: request.modelId, requestedEffort: request.thinkingLevel,
    },
  };
}
