/**
 * External write action guard:
 * - Strips invisible / bidi-override / Unicode tag characters while preserving legitimate ZWJ.
 * - Computes canonical SHA-256 `payloadHash` for anti-tamper confirmation.
 * - Atomically claims pending actions via SQLite `BEGIN IMMEDIATE` (strictly single-winner).
 * - Transitions post-send ambiguous timeouts / crashes to `outcome_unknown` (never auto-retried).
 * - Supports atomic edit invalidation (cancel old by `payloadHash` -> propose new).
 */
import { createHash } from "node:crypto";
import type {
  Agent,
  AssistantAction,
  AssistantItem,
  LaunchOption,
  Reminder,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@herdr-pocket/protocol";
import { formatUserFacingAssistantError } from "./errorCopy.ts";
import { pickOne } from "./lookup.ts";
import { clip, noEmoji, oneLine } from "./speech.ts";

export function pickSpace<S extends { id: string; name: string; folder?: string }>(spaces: S[], ref: string): S {
  const r = ref.trim();
  const byId = spaces.find((s) => s.id === r) ?? spaces.find((s) => s.name === r);
  if (byId) return byId;
  const pick = pickOne(r, spaces, (s) => [s.name, s.folder?.split("/").filter(Boolean).pop()]);
  if ("hit" in pick) return pick.hit;
  if ("several" in pick) {
    throw new Error(`有 ${pick.several.length} 个空间都对得上「${r}」：${pick.several.map((s) => `${s.item.id}=${s.item.name}`).join("、")}，用 id 指定`);
  }
  const all = spaces.map((s) => s.name).join("、") || "一个空间都没有";
  const near = pick.none.map((s) => s.item.name);
  throw new Error(`没有叫「${r}」的空间${near.length ? `，最接近的是：${near.join("、")}` : ""}。现有：${all}`);
}

export function launchTaskNote(l: LaunchOption, typesTask: boolean | undefined): string {
  if (l.takesTask) return "启动时带任务";
  return typesTask ? "开好后把任务打进去" : "开好后要另发任务";
}

export function formatLauncherLine(l: LaunchOption, typesTask: boolean | undefined): string {
  const hasModelMeta =
    l.supportsLaunchModel !== undefined || l.supportsLaunchEffort !== undefined || (l.models?.length ?? 0) > 0;
  if (!hasModelMeta) return `${l.id}（${l.label}，${launchTaskNote(l, typesTask)}）`;
  const parts = [l.label, launchTaskNote(l, typesTask)];
  if (l.supportsLaunchModel && l.supportsLaunchEffort) parts.push("支持启动指定模型/强度");
  else if (l.supportsLaunchModel) parts.push("支持启动指定模型");
  if (l.models?.length) {
    const preview = l.models.slice(0, 6).map((m) => m.id).join("、");
    parts.push(`可选：${preview}${l.models.length > 6 ? "…" : ""}`);
  }
  return `${l.id}（${parts.join("，")}）`;
}

function compactModelLookupKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const LAUNCHER_MODEL_FAMILY_HINTS: ReadonlyArray<{ re: RegExp; launchers: readonly string[] }> = [
  { re: /(?:^|[-_\s])(?:helium|gemini[-_\s]?4[-_\s]?(?:neon|carbon|hydrogen)|orchestrator)(?:$|[-_\s])/i, launchers: ["antigravity"] },
  { re: /(?:^|[-_\s])(?:claude|opus|sonnet|haiku)(?:$|[-_\s0-9.])/i, launchers: ["claude", "antigravity", "omp", "pi"] },
  { re: /(?:^|[-_\s])(?:gpt[-_\s]?\d|o3|o4|codex)(?:$|[-_\s.])/i, launchers: ["codex", "omp", "pi"] },
  { re: /(?:^|[-_\s])gemini[-_\s]?[23]\./i, launchers: ["gemini", "omp", "pi"] },
  { re: /(?:^|[-_\s])kimi/i, launchers: ["kimi"] },
  { re: /(?:^|[-_\s])deepseek/i, launchers: ["dsh"] },
  { re: /(?:^|[-_\s])minimax/i, launchers: ["minimax"] },
  { re: /(?:^|[-_\s])mimo/i, launchers: ["mimocode"] },
];

export function inferLauncherFromModel(launchers: LaunchOption[], rawModel: string): LaunchOption {
  const progs = launchers.filter((l) => l.id !== "shell");
  const qCompact = compactModelLookupKey(rawModel);
  const qLow = rawModel.trim().toLowerCase();
  const cacheHits = progs.filter((l) =>
    (l.models ?? []).some((m) => {
      const idLow = m.id.toLowerCase();
      const labelLow = (m.label ?? "").toLowerCase();
      if (idLow === qLow || labelLow === qLow) return true;
      if (qCompact.length >= 3) {
        const idC = compactModelLookupKey(m.id);
        const labelC = compactModelLookupKey(m.label ?? "");
        if (idC === qCompact || labelC === qCompact || idC.includes(qCompact) || labelC.includes(qCompact)) return true;
      }
      return false;
    }),
  );
  if (cacheHits.length === 1) return cacheHits[0]!;
  if (cacheHits.length > 1) {
    throw new Error(`有多个已安装程序都提供「${rawModel}」：${cacheHits.map((l) => `${l.id}（${l.label}）`).join("、")}，请用一句话向对方确认要开哪一个。`);
  }
  for (const hint of LAUNCHER_MODEL_FAMILY_HINTS) {
    if (!hint.re.test(rawModel)) continue;
    const matched = progs.filter((l) => hint.launchers.includes(l.id));
    if (matched.length === 1) return matched[0]!;
    if (matched.length > 1) {
      throw new Error(`有多个已安装程序都可能支持「${rawModel}」：${matched.map((l) => `${l.id}（${l.label}）`).join("、")}，请用一句话向对方确认要开哪一个。`);
    }
  }
  throw new Error(`这台电脑已安装的程序里没找到直接匹配「${rawModel}」的项。当前能开：${progs.map((l) => `${l.id}（${l.label}）`).join("、") || "无"}；请先用 list_agent_models 查清或向对方确认。`);
}

const LAUNCHER_EXTRA_ALIASES: Readonly<Record<string, readonly string[]>> = {
  antigravity: ["agy"],
  minimax: ["mcode"],
  mimocode: ["mimo"],
};

export function pickLauncher<L extends { id: string; label: string }>(launchers: L[], ref: string): L {
  const low = ref.trim().toLowerCase();
  const aliasDirect = launchers.find((l) => (LAUNCHER_EXTRA_ALIASES[l.id] ?? []).includes(low));
  if (aliasDirect) return aliasDirect;
  const pick = pickOne(ref, launchers, (l) => [l.id, l.label, ...(LAUNCHER_EXTRA_ALIASES[l.id] ?? [])]);
  if ("hit" in pick) return pick.hit;
  throw new Error(`这台电脑上没有「${ref}」。能开的：${launchers.map((l) => `${l.id}（${l.label}）`).join("、") || "没有"}`);
}

/** Default pending action confirmation TTL (10 minutes). */
export const ASSISTANT_ACTION_TTL_MS = 10 * 60_000;

/**
 * Hidden/invisible Unicode characters stripped from external write payloads:
 * - Soft hyphen (`U+00AD`) and Arabic letter mark (`U+061C`)
 * - Zero-width space / non-joiner / word-joiner / BOM (`U+200B`, `U+200C`, `U+2060`, `U+FEFF`)
 * - Bidi directional controls & overrides (`U+200E..200F`, `U+202A..202E`, `U+2066..2069`)
 * - Invisible math operators (`U+2061..2064`)
 * - Unicode Tags block (`U+E0000..U+E007F`)
 * Deliberately preserves `U+200D` (ZWJ) so legitimate joined script sequences stay intact.
 */
const HIDDEN_UNICODE_RE = /[\u00AD\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

const AMBIGUOUS_WRITE_TIMEOUT_RE =
  /timed?[-_ ]?out|\btimeout\b|ETIMEDOUT|ECONNRESET|socket hang up|connection closed|disconnected|channel closed|断连|断开|超时/i;

/** Structured HTTP 409 conflict raised when a client confirms/edits with a stale `payloadHash`. */
export class ActionConflictError extends Error {
  readonly status = 409;
  readonly code = "conflict";
  readonly actionId: string;
  readonly expectedHash?: string;
  readonly actualHash?: string;

  constructor(actionId: string, expectedHash?: string, actualHash?: string) {
    super("待确认操作的内容已发生变化，请刷新确认卡片后再操作。");
    this.name = "ActionConflictError";
    this.actionId = actionId;
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
  }
}

/** Strips hidden zero-width, bidi-override, and Unicode tag characters while preserving ZWJ (`U+200D`). */
export function stripHiddenUnicode(input: string): string {
  if (!input) return input;
  return input.replace(HIDDEN_UNICODE_RE, "");
}

function sanitizeDeepValue(value: unknown): unknown {
  if (typeof value === "string") return stripHiddenUnicode(value);
  if (Array.isArray(value)) return value.map(sanitizeDeepValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeDeepValue(v);
    }
    return out;
  }
  return value;
}

/** Sanitizes ALL string fields (including nested arrays/records) in an action payload before hashing and persistence. */
export function sanitizeActionDraft<T extends Omit<AssistantAction, "id" | "state" | "createdAt">>(draft: T): T {
  return sanitizeDeepValue(draft) as T;
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalizeJson(v);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic SHA-256 hex digest over the canonical semantic payload of an
 * `AssistantAction` (excluding volatile lifecycle fields `id`, `state`, `result`, `createdAt`,
 * `payloadHash`, `expiresAt`).
 */
export function computeActionPayloadHash(
  action: Omit<AssistantAction, "id" | "state" | "createdAt" | "result" | "payloadHash" | "expiresAt"> &
    Partial<Pick<AssistantAction, "id" | "state" | "createdAt" | "result" | "payloadHash" | "expiresAt">>,
): string {
  const semantic = {
    kind: action.kind,
    agent: action.agent,
    device: action.device,
    text: action.text,
    said: action.said,
    keys: action.keys,
    launcher: action.launcher,
    folder: action.folder,
    model: action.model,
    effort: action.effort,
    space: action.space,
    spaceName: action.spaceName,
    tabName: action.tabName,
    command: action.command,
    args: action.args,
    session: action.session,
    ...(action.safetyActionId !== undefined ? { safetyActionId: action.safetyActionId } : {}),
    ...(action.toolName !== undefined ? { toolName: action.toolName } : {}),
    ...(action.safetyPayloadHash !== undefined ? { safetyPayloadHash: action.safetyPayloadHash } : {}),
    summary: action.summary,
  };
  return createHash("sha256").update(JSON.stringify(canonicalizeJson(semantic))).digest("hex");
}

/** Returns true when a post-dispatch RPC failure leaves remote execution outcome indeterminate. */
export function isAmbiguousWriteTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return AMBIGUOUS_WRITE_TIMEOUT_RE.test(msg);
}

export interface ActionExecutionDeps {
  now: () => number;
  agentByKey: (key: string) => Agent | undefined;
  callHostDirect: <M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs: number,
  ) => Promise<RpcResult<M>>;
  askHost: <M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs: number,
  ) => Promise<RpcResult<M>>;
  markTouched: (agentKey: string, ts: number) => void;
  addReminder: (r: Reminder) => void;
  hasSeenAgent: (agentKey: string) => boolean;
  watchFirstResult: (agent?: Agent) => void;
  newReminderId: () => string;
  approveSafetyAction?: (
    act: AssistantAction,
  ) => string | { state: AssistantAction["state"]; result: string } | Promise<string | { state: AssistantAction["state"]; result: string }>;
}

/**
 * Executes a claimed `AssistantAction` against the target host and returns the terminal
 * `{ state, result }`. Ambiguous post-send timeouts/disconnects settle as `outcome_unknown`
 * rather than `failed` so callers never automatically retry an external side effect.
 */
export async function runAssistantActionExecution(
  act: AssistantAction,
  deps: ActionExecutionDeps,
): Promise<{ state: AssistantAction["state"]; result: string }> {
  let result: string;
  let state: AssistantAction["state"] = "done";
  try {
    if (act.kind === "send") {
      const before = deps.agentByKey(act.agent!);
      const r = await deps.callHostDirect(
        act.device!,
        "terminal.send",
        { agent: act.agent!, text: act.text!, enter: true },
        20_000,
      );
      const waiting = r.waiting ?? (r.agentStatus === undefined && before?.status === "working");
      const ahead = before?.queued ?? 0;
      if (waiting) {
        result = `发了，它正在忙这一轮，消息先排在它的输入框里，这一轮完了才会处理${ahead ? `（它前面还排着 ${ahead} 条）` : ""}`;
      } else if ((r.agentStatus ?? before?.status) === "blocked") {
        result = "发了，不过它正停在一个确认提示上，这段字可能落进了提示里，最好看一眼它的终端";
      } else {
        result = r.position ? `排上了，前面还有 ${r.position} 条` : "发了";
      }
      deps.markTouched(act.agent!, deps.now());
    } else if (act.kind === "keys") {
      await deps.callHostDirect(act.device!, "terminal.keys", { agent: act.agent!, keys: act.keys! }, 20_000);
      result = "按了";
      deps.markTouched(act.agent!, deps.now());
    } else if (act.kind === "interrupt") {
      const r = await deps.askHost(act.device!, "terminal.interrupt", { agent: act.agent! }, 25_000);
      result = r.report ? `按了停止键：${clip(oneLine(r.report), 80)}` : "按了停止键";
    } else if (act.kind === "close") {
      await deps.askHost(act.device!, "terminal.kill", { agent: act.agent! }, 25_000);
      result = "关了";
    } else if (act.kind === "herdr") {
      await deps.askHost(act.device!, "herdr.command", { command: act.command!, args: act.args }, 25_000);
      result = "办了";
    } else if (act.kind === "resume") {
      await deps.askHost(act.device!, "sessions.resume", { session: act.session!, space: act.space }, 30_000);
      result = "重新打开了";
    } else if (act.kind === "set_model") {
      const r = await deps.askHost(
        act.device!,
        "agent.setModel",
        {
          agent: act.agent!,
          ...(act.model ? { modelId: act.model } : {}),
          ...(act.effort ? { thinkingLevel: act.effort } : {}),
        },
        30_000,
      );
      const appliedModel = r.currentModel ?? act.model;
      const appliedEffort = r.currentThinking ?? act.effort;
      const spec = appliedModel
        ? appliedEffort
          ? `${appliedModel}（${appliedEffort}）`
          : appliedModel
        : appliedEffort
          ? `思考等级 ${appliedEffort}`
          : "";
      if (r.application === "observed" || r.application === "configured") {
        result = spec ? `已切换到 ${spec}` : "已切换完成";
      } else if (spec) {
        result = `已提交切换到 ${spec}${r.note ? `（${r.note}）` : ""}`;
      } else {
        result = r.note ? `已提交切换（${r.note}）` : "已提交模型切换";
      }
      if (act.agent) deps.markTouched(act.agent, deps.now());
    } else if (act.kind === "safety_boundary") {
      if (!act.safetyActionId || !deps.approveSafetyAction) {
        throw new Error("缺少系统安全审批执行器，无法批准高风险操作");
      }
      const outcome = await deps.approveSafetyAction(act);
      if (typeof outcome === "string") {
        result = outcome;
      } else {
        state = outcome.state;
        result = outcome.result;
      }
    } else {
      const createParams = {
        launcher: act.launcher!,
        ...(act.folder !== undefined ? { folder: act.folder } : {}),
        ...(act.text !== undefined ? { task: act.text } : {}),
        ...(act.space !== undefined ? { space: act.space } : {}),
        ...(act.spaceName !== undefined ? { spaceName: act.spaceName } : {}),
        ...(act.tabName !== undefined ? { tabName: act.tabName } : {}),
        ...(act.model !== undefined ? { model: act.model } : {}),
        ...(act.effort !== undefined ? { effort: act.effort } : {}),
      };
      const r = await deps.callHostDirect(
        act.device!,
        "agent.create",
        createParams,
        act.text || act.model || act.effort ? 90_000 : 30_000,
      );
      result = !act.text
        ? "开好了"
        : r?.task === "typed"
          ? "开好了，等它启动好后把任务打进去了（它还没回复）"
          : r?.task === "failed"
            ? `开好了，但任务没交给它：${r.taskNote ?? "原因不明"}。它现在空着，没在做这件事`
            : "开好了，任务随启动一起交给它了";
      if (act.model || act.effort) {
        const shownModel = r?.resolvedModel ?? act.model;
        const shownEffort = r?.resolvedEffort ?? act.effort;
        const shownSpec = shownModel
          ? shownEffort
            ? `${shownModel}（${shownEffort}）`
            : shownModel
          : shownEffort
            ? `思考等级 ${shownEffort}`
            : "";
        if (r?.modelApplied === "argv") {
          const sep = shownSpec && /[A-Za-z0-9]$/.test(shownSpec) ? " " : "";
          result += shownSpec ? `，已按 ${shownSpec}${sep}启动` : "，已按指定模型参数启动";
        } else if (r?.modelApplied === "switched") {
          result += shownSpec ? `，启动后已自动切换到 ${shownSpec}` : "，启动后已自动切换模型";
        } else if (r?.modelApplied === "unsupported") {
          result += `；但未能指定所请求的模型或思考等级（${r.modelNote ?? "该程序不支持指定模型"}）`;
        } else if (r?.modelApplied === "failed") {
          result += `；但指定的模型或思考等级未能生效（${r.modelNote ?? "启动后切换失败"}）`;
        } else {
          result += "；但该电脑未回报模型是否生效，请核实后再考虑切换模型";
        }
      }
      if (r?.agent) deps.markTouched(r.agent, deps.now());
      if (act.text && act.args?.watch === true && r?.task !== "failed") {
        if (!r?.agent?.startsWith(`${act.device}/`)) {
          result += "。电脑没有返回可跟踪的任务标识，未开启提醒";
        } else {
          try {
            deps.addReminder({
              id: deps.newReminderId(),
              agent: r.agent,
              until: "finished",
              createdAt: deps.now(),
              text: `汇报后台任务的进展：${clip(noEmoji(oneLine(act.text)), 60)}`,
            });
            if (deps.hasSeenAgent(r.agent)) deps.watchFirstResult(deps.agentByKey(r.agent));
            result += "。已开启提醒，完成或需要你确认时会主动告诉你";
          } catch {
            result += "。提醒未能保存，请稍后单独设置提醒，不要重复派发任务";
          }
        }
      }
    }
  } catch (e) {
    if (isAmbiguousWriteTimeoutError(e)) {
      state = "outcome_unknown";
      result = "操作发出后连接中断或超时，结果暂不确定；请先查看目标状态后再决定是否重做，系统不会自动重试。";
    } else {
      state = "failed";
      const rawMsg = e instanceof Error ? e.message : String(e ?? "");
      const hasSafeChineseReason = /[\u4e00-\u9fff]/.test(rawMsg) && !/SQLITE_|Bearer\s|sk-|https?:\/\/|\n\s*at\s/i.test(rawMsg);
      result = hasSafeChineseReason ? clip(oneLine(rawMsg), 160) : formatUserFacingAssistantError(e);
    }
  }
  return { state, result };
}

/** Validates HTTP action-decision body: strictly rejects empty string / non-string `payloadHash`, allowing only `undefined` for legacy clients. */
export async function handleAssistantActionDecisionHttp(
  actionId: string,
  body: { decision?: unknown; payloadHash?: unknown } | null,
  decide: (id: string, decision: "confirm" | "cancel", opts?: { payloadHash?: string }) => Promise<AssistantItem>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const decision = body?.decision;
  if (decision !== "confirm" && decision !== "cancel") {
    return { status: 400, payload: { code: "bad_request", message: "decision 需要是 confirm 或 cancel" } };
  }
  let payloadHash: string | undefined;
  if (body && "payloadHash" in body && body.payloadHash !== undefined) {
    if (typeof body.payloadHash !== "string" || !body.payloadHash.trim()) {
      return { status: 400, payload: { code: "bad_request", message: "待确认操作的校验参数无效，请刷新确认卡片后再试。" } };
    }
    payloadHash = body.payloadHash.trim();
  }
  try {
    const item = await decide(actionId, decision, payloadHash ? { payloadHash } : undefined);
    return { status: 200, payload: { item } };
  } catch (e) {
    if (e instanceof ActionConflictError) {
      return { status: 409, payload: { code: "conflict", message: e.message } };
    }
    const rawMsg = e instanceof Error ? e.message : String(e ?? "");
    if (/没有这个操作/.test(rawMsg)) {
      return { status: 404, payload: { code: "not_found", message: "没有这个操作" } };
    }
    return { status: 500, payload: { code: "action_failed", message: formatUserFacingAssistantError(e) } };
  }
}

/** Helper building a freshly proposed `AssistantAction` with hidden Unicode stripped and SHA-256 hash sealed. */
export function buildGuardedAssistantAction(
  draft: Omit<AssistantAction, "id" | "state" | "createdAt">,
  opts: {
    id: string;
    state: "pending" | "running";
    createdAt: number;
    ttlMs?: number;
  },
): AssistantAction {
  const clean = sanitizeActionDraft(draft);
  const payloadHash = computeActionPayloadHash(clean);
  const expiresAt = opts.state === "pending" ? opts.createdAt + (opts.ttlMs ?? ASSISTANT_ACTION_TTL_MS) : undefined;
  return {
    ...clean,
    id: opts.id,
    state: opts.state,
    payloadHash,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    createdAt: opts.createdAt,
  };
}

/** Syncs a claimed/updated item back into an in-memory `items` array in place. */
export function syncActionItemInMemory(items: AssistantItem[], next: AssistantItem): AssistantItem {
  const idx = items.findIndex((x) => x.id === next.id);
  if (idx >= 0) items[idx] = next;
  else items.push(next);
  return next;
}
