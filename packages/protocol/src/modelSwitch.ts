import type { Agent, ModelSwitchTarget, PendingSwitchState, RpcParams, RpcResult } from "./index.ts";
import { normalizeSwitchHarness, parseTerminalModelAndThinking, sameModelId, stripModelEffortSuffix, extractModelExplicitEffort, type AgentThinkingLevel } from "./modelsMeta.ts";

/** Published by the host for a single verified in-place process handoff.
 * Not a write credential: commands still pin the current foreground PID. */
export type ModelSwitchHandoff =
  | { phase: "resuming" }
  | { phase: "resumed"; fromPid: number; toPid: number; sessionKey: string; sessionClearedAt?: number };

export function hasVerifiedModelHandoff(target: ModelSwitchTarget, agent: Partial<Agent>): boolean {
  const h = agent.modelHandoff;
  return Boolean(h?.phase === "resumed" && agent.source === "hc" && !agent.isShell && !agent.exitedToShell &&
    Number.isSafeInteger(h.fromPid) && h.fromPid > 0 && h.fromPid === target.programPid &&
    Number.isSafeInteger(h.toPid) && h.toPid > 0 && h.toPid !== h.fromPid && h.toPid === agent.programPid &&
    typeof h.sessionKey === "string" && h.sessionKey.trim() && h.sessionKey === target.sessionKey && h.sessionKey === agent.sessionKey &&
    h.sessionClearedAt === target.sessionClearedAt && h.sessionClearedAt === agent.sessionClearedAt);
}

/** A queued prompt follows a verified thread, not an arbitrary replacement in the same pane. */
export function matchesSwitchRecipient(target: ModelSwitchTarget, agent?: Partial<Agent>): boolean {
  return Boolean(agent && normalizeSwitchHarness(agent.harness ?? "") === "codex" && !agent.isShell && !agent.exitedToShell &&
    target.sessionKey === agent.sessionKey && target.sessionClearedAt === agent.sessionClearedAt &&
    (target.programPid === agent.programPid || hasVerifiedModelHandoff(target, agent)));
}

export function matchesSwitchTarget(target: ModelSwitchTarget, agent: ModelSwitchTarget): boolean {
  return target.sessionKey === agent.sessionKey && target.programPid === agent.programPid &&
    target.sessionClearedAt === agent.sessionClearedAt && (!target.model || sameModelId(target.model, agent.model));
}

/** Both the binding and the receipt belong to a live pane. A queued
 * effort-only switch must keep the original model across a PID change. */
export function ownsSwitchReceipt(sw: { target?: ModelSwitchTarget; modelId?: string; deviceId: string }, agent?: Partial<Agent>): boolean {
  if (!sw.target || !agent || sw.deviceId !== agent.deviceId || !matchesSwitchRecipient(sw.target, agent)) return false;
  const desired = sw.modelId || sw.target.model;
  return matchesSwitchTarget(sw.target, agent) || Boolean(desired && sameModelId(desired, agent.model));
}

export type ModelSwitchVerificationStatus = "confirmed" | "fallback" | "dispatched_unconfirmed" | "rejected" | "failed";

export interface ModelSwitchOutcome {
  ok: boolean;
  status: ModelSwitchVerificationStatus;
  requestedModel?: string;
  appliedModel?: string;
  requestedEffort?: string;
  appliedEffort?: string;
  reason?: string;
  fallbackFrom?: string;
  /** Local diagnostic only. Do not forward terminal buffers to viewers. */
  observedText?: string;
  verifiedAt?: number;
}

export interface ModelCatalogEntry {
  id: string;
  label?: string;
  provider?: string;
  verified?: boolean;
  supportedEfforts?: string[];
  defaultEffort?: string;
  legacy?: boolean;
}

/** Keep the legacy transport acknowledgement separate from actual application. */
export type ModelSwitchReceipt = Partial<Omit<ModelSwitchOutcome, "ok" | "observedText">> & {
  outcome?: Omit<ModelSwitchOutcome, "observedText">;
};

export function modelSwitchReceipt(result: ModelSwitchOutcome): ModelSwitchReceipt {
  const { observedText: _localOnly, ok, ...receipt } = result;
  return { ...receipt, outcome: { ok, ...receipt } };
}

// Only ordered effort levels can be rounded. Consent modes and explicit opt-out
// must not be silently converted to paid reasoning or enabled as a side effect.
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
function canonicalEffort(value?: string): string {
  const raw = value?.trim().toLowerCase() ?? "";
  if (raw === "med") return "medium";
  if (raw === "min") return "minimal";
  if (raw === "none") return "off";
  return raw;
}

export function snapReasoningLevel(
  requested: string | null | undefined,
  supported: readonly string[] | null | undefined,
): string | undefined {
  if (!requested?.trim() || !supported?.length) return;
  const wanted = canonicalEffort(requested);
  const exact = supported.find(x => x.trim().toLowerCase() === requested.trim().toLowerCase()) ??
    supported.find(x => canonicalEffort(x) === wanted);
  if (exact) return exact;
  const target = EFFORT_ORDER.indexOf(wanted);
  if (target < 0) return;
  let best: string | undefined, distance = Infinity;
  for (const level of supported) {
    const idx = EFFORT_ORDER.indexOf(canonicalEffort(level));
    if (idx < 0) continue;
    const gap = Math.abs(idx - target);
    if (gap < distance || (gap === distance && idx > target)) {
      best = level;
      distance = gap;
    }
  }
  return best;
}

function screenLines(screen: string) {
  return screen.replace(/\x1b\][^\x1b\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/).map(line => line.trim().replace(/^[•●✓✔■✗✘!│┃⎿\s]+/u, "").trim()).filter(Boolean);
}

/** A moved history line is not new evidence. Repeated identical receipts count by occurrence. */
function newLines(before: string, after: string): string[] {
  const seen = new Map<string, number>();
  for (const line of screenLines(before)) seen.set(line, (seen.get(line) ?? 0) + 1);
  return screenLines(after).filter(line => {
    const count = seen.get(line) ?? 0;
    if (count === 0) return true;
    seen.set(line, count - 1);
    return false;
  });
}

const REFUSED = /\b(?:not found|(?:invalid|unsupported|unrecognized|unknown)\s+(?:model|argument|option|command|reasoning|effort|parameter)|unexpected argument|failed to (?:switch|set|change)|(?:model|effort) .{0,80}?(?:unavailable|not supported|does not exist|not allowed|not available)|access denied|permission denied)\b|(?:不支持|未知|无效|不可用|不存在|无法切换|拒绝切换|切换失败|参数错误|未找到)(?:的)?(?:模型|参数|档位|命令)?/iu;
const MODEL_CHANGE = /^(?:(?:successfully\s+)?(?:set|switched|changed|updated|selected)(?:\s+(?:the\s+)?model)?\s+(?:to\s+)?|(?:current\s+)?model\s*(?:(?:successfully\s+)?(?:set|switched|changed|updated)\s+to\s+|[:：]\s*)|(?:已)?(?:切换|设置|更改)(?:模型)?(?:为|到|至)[:：]?\s*|(?:当前)?模型(?:已)?(?:切换到|切换为|设置为|[:：])\s*)["'`]?([\w@./:+-]+)/iu;
const FALLBACK = /^(?:(?:falling back|fell back|fallback) to|(?:已)?回退(?:至|到|为))\s*["'`]?([\w@./:+-]+)/iu;
const LEVEL = /(?:^|[\s,;|(·])(?:with\s+)?(?:(?:reasoning|thinking)(?:\s+(?:effort|level))?|effort|思考(?:等级)?|推理(?:强度)?)\s*(?:(?:is|changed to|set to|updated to|to)\s+|[:：=]\s*)?["'`]?(off|none|minimal|min|low|medium|med|high|xhigh|max|ultra|persistent|auto|default|normal|fast|smart|rush)\b/iu;
const LEVEL_SUFFIX = /[·|,(\s]+(off|none|minimal|low|medium|high|xhigh|max|ultra|persistent|auto|default)\)?\.?$/i;
const LEVEL_BEFORE = /(?:^|\s)(off|none|minimal|low|medium|high|xhigh|max|ultra|persistent)\s+(?:reasoning|effort|thinking)\b/i;

function cleanId(value: string): string {
  return value.replace(/\.$/, "");
}

/** Pure screen comparison. Never treats a request echo, picker row, or stale footer as a receipt. */
export function parseModelSwitchTerminalVerdict(
  beforeScreen: string,
  afterScreen: string,
  targetModel?: string,
  targetEffort?: string,
  harness = "",
): ModelSwitchOutcome {
  const requestedModel = targetModel?.trim() || undefined;
  const requestedEffort = targetEffort?.trim() || undefined;
  const pending: ModelSwitchOutcome = { ok: false, status: "dispatched_unconfirmed", requestedModel, requestedEffort };
  if (!requestedModel && !requestedEffort) return { ...pending, status: "failed", reason: "未指定模型或思考等级" };
  const lines = newLines(beforeScreen, afterScreen).filter(line =>
    !/^(?:[›»❯>$]\s*)?\/(?:models?|effort|thinking|reasoning(?:-effort)?)\b/i.test(line));
  if (!lines.length) return pending;
  if (lines.some(line => REFUSED.test(line))) {
    return { ...pending, status: "rejected", reason: "终端拒绝了模型或思考等级切换" };
  }
  const prior = parseTerminalModelAndThinking(harness, beforeScreen);
  const next = parseTerminalModelAndThinking(harness, afterScreen);
  const changedModel = next.currentModel && !sameModelId(prior.currentModel, next.currentModel);
  const changedLevel = next.currentThinking && canonicalEffort(next.currentThinking) !== canonicalEffort(prior.currentThinking);
  let appliedModel: string | undefined;
  let appliedEffort: string | undefined;
  let fallback = false;
  for (const line of lines) {
    const changed = MODEL_CHANGE.exec(line)?.[1];
    const alternative = FALLBACK.exec(line)?.[1];
    if (alternative || changed) {
      const id = cleanId((alternative ?? changed)!);
      if (!/^(?:effort|thinking|reasoning|model)$/i.test(id)) {
        appliedModel = id;
        appliedEffort = undefined;
        fallback = Boolean(alternative);
      }
    }
    if (changed || alternative || /^(?:set\s+|changed\s+)?(?:effort|reasoning|thinking|思考|推理)/iu.test(line)) {
      appliedEffort = LEVEL.exec(line)?.[1] ?? LEVEL_BEFORE.exec(line)?.[1] ?? LEVEL_SUFFIX.exec(line)?.[1] ?? appliedEffort;
    }
  }
  if (fallback && appliedModel) return {
    ...pending, status: "fallback", fallbackFrom: requestedModel ?? requestedEffort,
    appliedModel, appliedEffort, reason: "终端已回退，未使用原选择",
  };
  if (changedModel || changedLevel) {
    if (appliedModel && next.currentModel && !sameModelId(appliedModel, next.currentModel)) return pending;
    if (appliedEffort && next.currentThinking && canonicalEffort(appliedEffort) !== canonicalEffort(next.currentThinking)) return pending;
    appliedModel ??= next.currentModel;
    appliedEffort ??= next.currentThinking;
  }
  if (requestedModel && (!appliedModel || !sameModelId(requestedModel, appliedModel))) return pending;
  if (requestedEffort && canonicalEffort(appliedEffort) !== canonicalEffort(requestedEffort)) return pending;
  return { ...pending, ok: true, status: "confirmed", appliedModel, appliedEffort };
}

export interface AgentModelOption extends ModelCatalogEntry {
  id: string;
  label: string;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevels?: string[];
  effortModelMap?: Partial<Record<AgentThinkingLevel, string>>;
  source: "current" | "recent" | "catalog";
}

export interface AgentModelsResult {
  catalogPending?: boolean;
  catalogStale?: boolean;
  stale?: boolean;
  pending?: boolean;
  harness: string;
  currentModel?: string;
  currentThinking?: string;
  thinkingLevels?: string[];
  canSwitchThinking?: boolean;
  thinkingLabel?: string;
  canSwitch: boolean;
  reason?: string;
  modelRoles?: Record<string, string>;
  models: AgentModelOption[];
}

/** Compare only the dimensions selected by the user, preserving provider, variant and role. */
export function isModelSelectionCurrent(
  request: { modelId?: string; thinkingLevel?: string },
  current: { currentModel?: string; currentThinking?: string },
): boolean {
  const model = request.modelId?.trim();
  if (model?.startsWith("@")) return false;
  // Hyphen suffixes (e.g. carbon-high) can name a variant, not a separate effort.
  const explicit = (id?: string) => id && stripModelEffortSuffix(id) !== id.trim() ? extractModelExplicitEffort(id) : undefined;
  const effort = request.thinkingLevel?.trim().toLowerCase() || explicit(model);
  if (!model && !effort) return false;
  if (model && (!current.currentModel || !sameModelId(model, current.currentModel))) return false;
  const actual = current.currentThinking?.trim().toLowerCase() || explicit(current.currentModel);
  return !effort || effort === actual;
}

/** A picker submission can precede the terminal repaint. Never echo the request as evidence. */
export function isModelSwitchConfirmed(
  request: Pick<RpcParams<"agent.setModel">, "modelId" | "thinkingLevel">,
  result: Pick<RpcResult<"agent.setModel">, "application" | "currentModel" | "currentThinking" | "status" | "appliedModel" | "appliedEffort" | "outcome">,
): boolean {
  const status = result.status ?? result.outcome?.status;
  if (status == null) return result.application === "observed" && isModelSelectionCurrent(request, result);
  return status === "confirmed" && result.outcome?.ok !== false && isModelSelectionCurrent(request, {
    currentModel: result.appliedModel ?? result.outcome?.appliedModel ?? result.currentModel,
    currentThinking: result.appliedEffort ?? result.outcome?.appliedEffort ?? result.currentThinking,
  });
}

type QueuedSwitch = { agentKey: string; modelId?: string; thinkingLevel?: string };
type WriteSelection = (params: RpcParams<"agent.setModel">) => Promise<RpcResult<"agent.setModel">>;
type LiveSelection = Pick<AgentModelsResult, "currentModel" | "currentThinking" | "stale" | "pending">;

function terminalFailure(result: RpcResult<"agent.setModel">) {
  const status = result.status ?? result.outcome?.status;
  if (status === "failed" || status === "rejected" || status === "fallback") {
    return result.reason || result.outcome?.reason || "未能应用所选模型或思考等级";
  }
}

function matchesRefresh(request: Pick<QueuedSwitch, "modelId" | "thinkingLevel">, value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const sample = value as LiveSelection;
  if (sample.stale || sample.pending ||
    (sample.currentModel !== undefined && typeof sample.currentModel !== "string") ||
    (sample.currentThinking !== undefined && typeof sample.currentThinking !== "string")) return false;
  return isModelSelectionCurrent(request, sample);
}

/** A lost acknowledgement can be recovered by one exact read. The caller still
 * fences the recipient before releasing a prompt. Never repeat the write. */
export async function runQueuedCodexSwitch(
  sw: PendingSwitchState & QueuedSwitch,
  write: WriteSelection,
  refresh: () => Promise<unknown>,
): Promise<string | undefined> {
  const { agentKey: agent, modelId, thinkingLevel, target } = sw;
  const request = { modelId: modelId ?? target?.model, thinkingLevel };
  let failure = "切换未确认";
  try {
    const result = await write({ agent, modelId, thinkingLevel, target });
    if (isModelSwitchConfirmed(request, result)) return;
    const rejected = terminalFailure(result);
    if (rejected) return rejected;
  } catch (error) {
    failure = (error as Error)?.message || "切换失败";
    if (isDefinitiveRefusal(error)) return failure;
  }
  const sample = await refresh().catch(() => undefined);
  return matchesRefresh(request, sample) ? undefined : failure;
}

function isDefinitiveRefusal(error: unknown) {
  const failure = error as { code?: string; uncertain?: boolean } | undefined;
  // A pre-dispatch offline error is not an acknowledgement lost after forwarding.
  if (failure?.code === "offline") return failure.uncertain === false;
  return ["conflict", "unauthorized", "forbidden", "bad_request", "not_found", "unsupported"].includes(failure?.code ?? "");
}

/** A pending verification is a display state, not a queue failure. The
 * legacy return channel contains only blocking errors; newer clients can
 * consume the separate status and use later host observations to update it. */
export async function runQueuedHarnessSwitch(
  sw: QueuedSwitch & { harness: string },
  write: WriteSelection,
  _legacySend: (text: string) => Promise<unknown>,
  read: () => Promise<LiveSelection>,
  onStatus?: (status: ModelSwitchVerificationStatus) => void,
): Promise<string | undefined> {
  const { agentKey: agent, modelId, thinkingLevel } = sw;
  let response: RpcResult<"agent.setModel">;
  try {
    response = await write({ agent, modelId, thinkingLevel });
  } catch (error) {
    // A slash fallback can consume an existing draft or address a replacement
    // thread. Only the host has the information needed to submit safely.
    const refused = isDefinitiveRefusal(error);
    if (!refused && matchesRefresh(sw, await read().catch(() => undefined))) {
      onStatus?.("confirmed");
      return;
    }
    onStatus?.(refused ? "rejected" : "failed");
    return (error as Error)?.message || "切换失败";
  }
  const failure = terminalFailure(response);
  if (failure) {
    onStatus?.(response.status ?? response.outcome!.status);
    return failure;
  }
  if (isModelSwitchConfirmed(sw, response)) {
    onStatus?.("confirmed");
    return;
  }
  const observed = await read().catch(() => undefined);
  // A legacy host may claim a specific current selection even though an
  // independent read returns a different one. That is contradictory evidence,
  // not a pending receipt. Do not send the dependent prompt to the wrong model.
  if (!response.status && !response.outcome && observed && !observed.stale && !observed.pending &&
    isModelSelectionCurrent(sw, response) &&
    ((sw.modelId && observed.currentModel && !sameModelId(sw.modelId, observed.currentModel)) ||
     (sw.thinkingLevel && observed.currentThinking &&
       canonicalEffort(sw.thinkingLevel) !== canonicalEffort(observed.currentThinking)))) {
    onStatus?.("failed");
    return "终端报告的模型或思考等级与切换回执不一致";
  }
  onStatus?.(matchesRefresh(sw, observed) ? "confirmed" : "dispatched_unconfirmed");
}
