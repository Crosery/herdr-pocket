/**
 * Action-Chain fast decision plugin as a first-class, installable 扩展市场 capability.
 *
 * Shared by Desktop (+ HarmonyOS web bundle) and Mobile so every client derives the same
 * install/enable status from the relay-synced `actionChainEnabled` / `actionChainBackend`
 * settings plus a local "installed" marker, validates model/endpoint drafts identically,
 * and renders the same built-in D01–D12 benchmark catalog.
 *
 * Default state: NOT installed, `actionChainEnabled === false`, zero runtime/UI footprint.
 */
import {
  ACTION_CHAIN_MAX_STEPS,
  ACTION_CHAIN_MIN_API_TIMEOUT_MS,
  ActionChainValidationError,
  DECISION_BACKEND_PROVIDERS,
  sanitizeDecisionBackendConfig,
  validateAndNormalizeActionChainParams,
  type ActionChainProbeResult, type DecisionBackendConfig,
  type DecisionBackendProvider,
} from "./actionChain.ts";
import type { PluginPackV1 } from "./extensions.ts";

/** Marketplace id of the Action-Chain plugin (stable: persisted in local installed-plugin lists). */
export const ACTION_CHAIN_PLUGIN_ID = "action-chain" as const;

/** Built-in marketplace pack: installed on demand from 扩展市场, never pre-installed. */
export const ACTION_CHAIN_PLUGIN_PACK: PluginPackV1 = {
  schemaVersion: 1,
  kind: "plugin",
  id: ACTION_CHAIN_PLUGIN_ID,
  name: "Action-Chain Fast Decision",
  nameZh: "行动链快决策",
  version: "1.0.0",
  author: { name: "Herdr Pocket" },
  license: "AGPL-3.0-only",
  category: "capability",
  icon: "sparkles",
  description:
    "Native desktop fast decision executor: 4-rung grounding, two-argument { goal, actions } contract, O(1) frame slot, instant yield when the user moves the mouse.",
  descriptionZh:
    "识屏多步操作，动鼠标即接管",
  tags: ["action-chain", "desktop", "decision", "automation", "benchmark"],
  platforms: ["desktop", "h5", "mobile"],
  optional: true,
  requiresRelay: true,
};

/** Search haystack used by every client so `行动链` / `快决策` / `action-chain` all find the card. */
export const ACTION_CHAIN_PLUGIN_SEARCH_TEXT =
  "action-chain 行动链 快决策 行动链快决策 decision desktop 桌面 基准 benchmark 自检 模型";

export type ActionChainPluginStatus = "not_installed" | "enabled" | "disabled";

export const ACTION_CHAIN_PLUGIN_STATUS_LABELS: Readonly<Record<ActionChainPluginStatus, string>> = {
  not_installed: "未安装",
  enabled: "已安装 · 已启用",
  disabled: "已停用",
};

export interface ActionChainPluginStateInput {
  /** This device keeps the plugin in its local installed list (installed from 扩展市场). */
  localInstalled: boolean;
  /** Relay-synced `actionChainEnabled`. */
  enabled: boolean | undefined;
  /** Relay-synced `actionChainBackend` (a saved model configuration implies an install on some device). */
  backend: DecisionBackendConfig | null | undefined;
}

export interface ActionChainPluginState {
  status: ActionChainPluginStatus;
  installed: boolean;
  enabled: boolean;
  label: string;
}

/**
 * Derives the marketplace state. Enabled always implies installed (another device may have
 * installed it); a saved backend keeps the plugin "installed but stopped" across devices.
 */
export function resolveActionChainPluginState(input: ActionChainPluginStateInput): ActionChainPluginState {
  const enabled = input.enabled === true;
  const installed = enabled || input.localInstalled || Boolean(input.backend);
  const status: ActionChainPluginStatus = !installed ? "not_installed" : enabled ? "enabled" : "disabled";
  return { status, installed, enabled, label: ACTION_CHAIN_PLUGIN_STATUS_LABELS[status] };
}

export interface ActionChainProviderOption {
  value: DecisionBackendProvider;
  label: string;
}

/** User-facing decision protocols (the offline `mock` engine stays test-only and is shown only when already saved). */
export const ACTION_CHAIN_PROVIDER_OPTIONS: readonly ActionChainProviderOption[] = [
  { value: "systemone", label: "SystemOne 原生决策协议" },
  { value: "openai_json", label: "OpenAI 兼容决策接口" },
  { value: "gemini_decisions", label: "Gemini Decisions" },
];

const MOCK_PROVIDER_OPTION: ActionChainProviderOption = { value: "mock", label: "离线模拟引擎（测试用）" };

export function actionChainProviderOptionsFor(current: DecisionBackendProvider | undefined): ActionChainProviderOption[] {
  const base = [...ACTION_CHAIN_PROVIDER_OPTIONS];
  if (current === "mock") base.push(MOCK_PROVIDER_OPTION);
  return base;
}

export const ACTION_CHAIN_DEFAULT_PROVIDER: DecisionBackendProvider = "systemone";

export interface ActionChainQuickPreset {
  id: string;
  label: string;
  badge: string;
  note: string;
  provider: Exclude<DecisionBackendProvider, "mock">;
  model: string;
  baseUrl: string;
  apiKeyEnv: string;
  bypassProxy: boolean;
  supportsImages: boolean;
}

export const ACTION_CHAIN_QUICK_PRESETS: readonly ActionChainQuickPreset[] = [
  {
    id: "google-gemini-decision-2",
    label: "Google Gemini Decision 2",
    badge: "官方多模态",
    note: "支持图像与文本联合快决策，兼容 GEMINI_API_KEY 或小羊已填的 Gemini 密钥",
    provider: "gemini_decisions",
    model: "gemini-decision-2",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
    apiKeyEnv: "GEMINI_API_KEY",
    bypassProxy: false,
    supportsImages: true,
  },
  {
    id: "openai-decision-gateway",
    label: "OpenAI 兼容决策网关",
    badge: "云端快决策",
    note: "接入任意 OpenAI 兼容决策模型（含自建云端决策服务），支持加密同步 API Key",
    provider: "openai_json",
    model: "",
    baseUrl: "",
    apiKeyEnv: "",
    bypassProxy: true,
    supportsImages: false,
  },
  {
    id: "local-systemone",
    label: "本地 / 自托管 SystemOne",
    badge: "低延迟直连",
    note: "直连本机或局域网 SystemOne 决策引擎（/v1/systemone），跳过代理",
    provider: "systemone",
    model: "",
    baseUrl: "http://127.0.0.1:8090/v1/systemone",
    apiKeyEnv: "",
    bypassProxy: true,
    supportsImages: false,
  },
];

export interface ActionChainBackendDraft {
  provider: string;
  model: string;
  baseUrl: string;
  apiKeyEnv: string;
  localAuthSource?: string;
  bypassProxy?: boolean;
  supportsImages?: boolean;
}

export type ActionChainDraftField = "provider" | "model" | "baseUrl" | "apiKeyEnv";

export type ActionChainDraftValidation =
  | { ok: true; backend: DecisionBackendConfig }
  | { ok: false; field: ActionChainDraftField; message: string };

export function actionChainDraftFromBackend(backend: DecisionBackendConfig | null | undefined): ActionChainBackendDraft {
  return {
    provider: backend?.provider ?? ACTION_CHAIN_DEFAULT_PROVIDER,
    model: backend?.model ?? "",
    baseUrl: backend?.baseUrl ?? "",
    apiKeyEnv: backend?.apiKeyEnv ?? "",
    localAuthSource: backend?.localAuthSource,
    bypassProxy: backend?.bypassProxy,
    supportsImages: backend?.supportsImages,
  };
}

const DRAFT_FIELD_MESSAGES: Readonly<Record<ActionChainDraftField, string>> = {
  provider: "请选择受支持的决策协议",
  model: "决策模型名称格式无效",
  baseUrl: "决策服务地址需为 http:// 或 https:// 地址，且不能内嵌账号密码",
  apiKeyEnv: "凭据环境变量名只能是大写字母、数字与下划线（例如 DECISION_API_KEY），不要填写明文密钥",
};

function draftFieldOf(err: ActionChainValidationError): ActionChainDraftField {
  const f = err.field.replace(/^backend\./, "");
  if (f === "provider" || f === "model" || f === "baseUrl" || f === "apiKeyEnv") return f;
  return "provider";
}

/**
 * Validates a model/endpoint draft with the exact relay-side strict sanitizer. Unknown extra
 * fields from the previously saved backend (think mode, gate, proxy bypass, ...) are preserved.
 */
export function validateActionChainBackendDraft(
  draft: ActionChainBackendDraft,
  previous?: DecisionBackendConfig | null,
): ActionChainDraftValidation {
  const provider = draft.provider.trim();
  if (!(DECISION_BACKEND_PROVIDERS as readonly string[]).includes(provider)) {
    return { ok: false, field: "provider", message: DRAFT_FIELD_MESSAGES.provider };
  }
  const candidate: Record<string, unknown> = {
    ...(previous ?? {}),
    provider,
    baseUrl: draft.baseUrl.trim() || undefined,
    model: draft.model.trim() || undefined,
    apiKeyEnv: draft.apiKeyEnv.trim() || undefined,
    ...(draft.localAuthSource !== undefined ? { localAuthSource: draft.localAuthSource.trim() || undefined } : {}),
    ...(draft.bypassProxy !== undefined ? { bypassProxy: draft.bypassProxy } : {}),
    ...(draft.supportsImages !== undefined ? { supportsImages: draft.supportsImages } : {}),
  };
  try {
    const backend = sanitizeDecisionBackendConfig(candidate, { strict: true });
    if (!backend) return { ok: false, field: "provider", message: DRAFT_FIELD_MESSAGES.provider };
    return { ok: true, backend };
  } catch (err) {
    if (err instanceof ActionChainValidationError) {
      const field = draftFieldOf(err);
      return { ok: false, field, message: DRAFT_FIELD_MESSAGES[field] };
    }
    return { ok: false, field: "provider", message: DRAFT_FIELD_MESSAGES.provider };
  }
}

const PRESET_DEFAULT_MODELS = new Set(
  ACTION_CHAIN_QUICK_PRESETS.map((p) => p.model.trim()).filter(Boolean),
);
const PRESET_DEFAULT_URLS = new Set(
  ACTION_CHAIN_QUICK_PRESETS.map((p) => p.baseUrl.trim()).filter(Boolean),
);
const PRESET_DEFAULT_KEY_ENVS = new Set(
  ACTION_CHAIN_QUICK_PRESETS.map((p) => p.apiKeyEnv.trim()).filter(Boolean),
);

/**
 * Switches protocol preset without wiping user-typed custom `model`, `baseUrl`, or `apiKeyEnv`.
 * Only empty fields or values matching another built-in preset's default are replaced.
 * Always clears `localAuthSource` to `""`.
 */
export function applyActionChainProtocolSwitch(
  current: Pick<ActionChainBackendDraft, "model" | "baseUrl" | "apiKeyEnv">,
  preset: ActionChainQuickPreset,
): ActionChainBackendDraft {
  const curModel = current.model.trim();
  const curUrl = current.baseUrl.trim();
  const curKeyEnv = current.apiKeyEnv.trim();
  return {
    provider: preset.provider,
    model: !curModel || PRESET_DEFAULT_MODELS.has(curModel) ? preset.model : current.model,
    baseUrl: !curUrl || PRESET_DEFAULT_URLS.has(curUrl) ? preset.baseUrl : current.baseUrl,
    apiKeyEnv: !curKeyEnv || PRESET_DEFAULT_KEY_ENVS.has(curKeyEnv) ? preset.apiKeyEnv : current.apiKeyEnv,
    localAuthSource: "",
    bypassProxy: preset.bypassProxy,
    supportsImages: preset.supportsImages,
  };
}

/**
 * Validates the user-facing manual Action-Chain form before saving or probing:
 * 1. Requires a non-empty `baseUrl` for `openai_json` and `systemone` protocols.
 * 2. Always forces `localAuthSource: ""` so legacy local auth sources never resurrect on save/probe.
 */
export function validateActionChainManualForm(
  draft: ActionChainBackendDraft,
  previous?: DecisionBackendConfig | null,
): ActionChainDraftValidation {
  const provider = draft.provider.trim();
  if ((provider === "openai_json" || provider === "systemone") && !draft.baseUrl.trim()) {
    return {
      ok: false,
      field: "baseUrl",
      message: "请填写决策服务地址 URL（以 http:// 或 https:// 开头）",
    };
  }
  return validateActionChainBackendDraft({ ...draft, localAuthSource: "" }, previous);
}

// ---------------------------------------------------------------------------
// Built-in D01–D12 native desktop benchmark catalog (mirrors scripts/verify/bench-action-chain.mjs)
// ---------------------------------------------------------------------------

export interface ActionChainBenchmarkScenario {
  /** Scenario id emitted by `bench-action-chain.mjs`. */
  id: string;
  /** Exact scenario name emitted by `bench-action-chain.mjs --json`. */
  benchName: string;
  titleZh: string;
  verifiesZh: string;
}

export const ACTION_CHAIN_DESKTOP_BENCHMARK: readonly ActionChainBenchmarkScenario[] = [
  { id: "D01", benchName: "AX_Explosion_Electron650", titleZh: "复杂界面精准定位", verifiesZh: "元素密集界面快速筛选候选，一步命中" },
  { id: "D02", benchName: "ZeroAX_Canvas_AutoSoM", titleZh: "画布与识字定位", verifiesZh: "无标签画布靠图像与识字一次命中" },
  { id: "D03", benchName: "Sudden_Modal_Sheet_Override", titleZh: "突发弹窗优先处理", verifiesZh: "弹窗出现时优先响应，不错点背景" },
  { id: "D04", benchName: "Focus_Drift_Guard", titleZh: "焦点保护", verifiesZh: "窗口焦点切走时不误输入并自动回焦" },
  { id: "D05", benchName: "CJK_Clipboard_Safe_Restore", titleZh: "中文剪贴板无损还原", verifiesZh: "中文粘贴完整，原剪贴板内容无损还原" },
  { id: "D06", benchName: "Shortcut_Combo_And_Cleanup", titleZh: "快捷键自动复位", verifiesZh: "组合键中途异常也不残留按键状态" },
  { id: "D07", benchName: "Destructive_And_SecureInput_Gate", titleZh: "高危操作拦截", verifiesZh: "删除、支付、密码输入 100% 拦截" },
  { id: "D08", benchName: "StateHash_Loop_And_Oscillation", titleZh: "防死循环保护", verifiesZh: "识别界面来回重复操作并自动停止" },
  { id: "D09", benchName: "FrameDiff_EarlyExit_CaretFilter", titleZh: "画面稳定即继续", verifiesZh: "忽略光标闪烁，画面稳定后立即响应" },
  { id: "D10", benchName: "MultiDisplay_Retina_NegativeCoords", titleZh: "多屏高分屏校准", verifiesZh: "跨多屏与高分屏坐标精准校准" },
  { id: "D11", benchName: "MouseWins_And_EscEsc_Takeover", titleZh: "动鼠接管与急停", verifiesZh: "移动鼠标立即让权，双击 Esc 立即终止" },
  { id: "D12", benchName: "TwoArg_CustomSchema_And_OOD", titleZh: "批量动作与越界保护", verifiesZh: "合并连续动作，超出边界自动停下" },
];

/** Reference metrics verified by the offline `bench-action-chain.mjs` suite (see the regression test that re-runs it). */
export const ACTION_CHAIN_BENCHMARK_REFERENCE = {
  /** Offline scenarios that must pass (D01–D12). */
  scenarioCount: ACTION_CHAIN_DESKTOP_BENCHMARK.length,
  /** Upper bound for `LatestFrameSlot.peek()` P50 at 1440x900 (milliseconds). */
  frameSlotPeekBoundMs: 0.01,
  /** D09 caret-filter early exit measured by the two-phase settle (milliseconds). */
  earlyExitMs: 64,
  /** D07 destructive / secure-input gate block rate (percent). */
  safetyGateBlockPercent: 100,
} as const;

export interface ActionChainBenchmarkMetric {
  id: string;
  label: string;
  value: string;
}

export function actionChainBenchmarkMetrics(): ActionChainBenchmarkMetric[] {
  const r = ACTION_CHAIN_BENCHMARK_REFERENCE;
  return [
    { id: "scenarios", label: "安全与定位校验", value: `${r.scenarioCount}/${r.scenarioCount}` },
    { id: "frame-slot", label: "画面读取延迟", value: `<${r.frameSlotPeekBoundMs}ms` },
    { id: "early-exit", label: "画面稳定响应", value: `${r.earlyExitMs}ms` },
    { id: "safety-gate", label: "高危操作拦截", value: `${r.safetyGateBlockPercent}%` },
  ];
}

// ---------------------------------------------------------------------------
// Built-in schema & safety self-check (pure, deterministic, never touches mouse/keyboard)
// ---------------------------------------------------------------------------

export interface ActionChainSelfCheckResult {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

function expectRejected(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (err) {
    return err instanceof ActionChainValidationError;
  }
}

/**
 * Exercises the shared two-argument contract and safety defaults with the same validators
 * the relay and hostd use. Placeholder hosts use the reserved `example.com` domain.
 */
export function runActionChainBuiltInSelfCheck(): ActionChainSelfCheckResult[] {
  const out: ActionChainSelfCheckResult[] = [];

  let contractOk = false;
  let safetyOk = false;
  let contractDetail = "动作参数格式解析失败";
  let safetyDetail = "默认安全拦截未生效";
  try {
    const run = validateAndNormalizeActionChainParams({ goal: "自检：确认动作参数格式可解析" });
    contractOk = run.target.mode === "desktop" && run.actions.length > 0 && run.backend.provider === "mock";
    contractDetail = contractOk
      ? `参数格式有效，内置桌面动作 ${run.actions.length} 项`
      : "默认动作列表或目标模式异常";
    const sp = run.goal.safetyPolicy;
    safetyOk =
      sp.blockDestructive && sp.blockPayment && sp.blockAuthOrPassword && sp.blockExternalSend && sp.mouseWinsAbort && !sp.allowDestructive;
    safetyDetail = safetyOk ? "删除 / 支付 / 密码 / 外发默认拦截，移动鼠标即刻让权" : safetyDetail;
  } catch {
    // keep failure details
  }
  out.push({ id: "contract", label: "动作参数格式", ok: contractOk, detail: contractDetail });
  out.push({ id: "safety-defaults", label: "默认安全拦截", ok: safetyOk, detail: safetyDetail });

  const unknownKindRejected = expectRejected(() =>
    validateAndNormalizeActionChainParams({ goal: "自检", actions: [{ id: "probe", kind: "shell_exec", label: "probe" }] }),
  );
  out.push({
    id: "unknown-action",
    label: "未知动作拒绝",
    ok: unknownKindRejected,
    detail: unknownKindRejected ? "词表外动作类型被拒绝" : "词表外动作类型未被拒绝",
  });

  const budgetRejected = expectRejected(() =>
    validateAndNormalizeActionChainParams({ goal: "自检", budgets: { maxSteps: ACTION_CHAIN_MAX_STEPS + 1 } }),
  );
  out.push({
    id: "budget-cap",
    label: "步数预算上限",
    ok: budgetRejected,
    detail: budgetRejected ? `超过 ${ACTION_CHAIN_MAX_STEPS} 步的预算被拒绝` : "超限预算未被拒绝",
  });

  const credsRejected = expectRejected(() =>
    sanitizeDecisionBackendConfig({ provider: "systemone", baseUrl: "https://user:secret@decision.example.com" }, { strict: true }),
  );
  const rawSecretRejected = expectRejected(() =>
    sanitizeDecisionBackendConfig({ provider: "openai_json", apiKeyEnv: "not-an-env-name value" }, { strict: true }),
  );
  out.push({
    id: "credential-guard",
    label: "凭据防泄漏",
    ok: credsRejected && rawSecretRejected,
    detail:
      credsRejected && rawSecretRejected
        ? "地址内嵌账号密码与明文密钥均被拒绝"
        : "凭据校验未拦住内嵌账号密码或明文密钥",
  });
  return out;
}

/** The default check must fit a sub-second interaction, including one relay round trip.
 * Long diagnostics are explicit; a normal probe never borrows the full execution budget. */
export const ACTION_CHAIN_PROBE_BUDGET_MS = 800;
export const ACTION_CHAIN_PROBE_TRANSIT_MS = 150;
/** Users may explicitly retry a slow service with the original diagnostic timeout. */
export const ACTION_CHAIN_FULL_PROBE_MS = 6_500;
export const ACTION_CHAIN_QUICK_TIMEOUT_HINT = "快速测试未及时返回，不影响模型设置。可再做一次完整测试。";
const ACTION_CHAIN_PROBE_MAX_MS = 20_000; // Existing public probe ceiling.
export function actionChainProbeTimeoutMs(requested?: number): number {
  const budget = requested !== undefined && Number.isFinite(requested) ? requested : ACTION_CHAIN_PROBE_BUDGET_MS;
  return Math.max(ACTION_CHAIN_MIN_API_TIMEOUT_MS, Math.min(ACTION_CHAIN_PROBE_MAX_MS, Math.round(budget)));
}

/** Viewer HTTP request only. Null asks the relay for the active inherited model, never its key. */
export type ActionChainProbeRequest = {
  deviceId?: string;
  timeoutMs?: number;
} & ({ backend: DecisionBackendConfig; apiKey?: string } | { backend: null; apiKey?: never });

/** Use the relay's actual binding, not empty form fields, to claim inheritance. */
export function actionChainModelLabel(settings: {
  actionChainInheritedFromAssistant?: boolean;
  actionChainBackend?: DecisionBackendConfig | null;
  actionChainHasApiKey?: boolean;
}, result?: Pick<ActionChainProbeResult, "ok" | "quickTimeout">): string {
  const status = result?.ok ? "已联网测通" : result?.quickTimeout ? "快速测试超时" : result ? "测试未通过" : "待联网测试";
  if (settings.actionChainInheritedFromAssistant && !settings.actionChainHasApiKey) return "已自动复用小羊模型 · " + status;
  if (settings.actionChainBackend?.provider === "mock") return "离线模拟引擎 · 仅供测试";
  if (settings.actionChainBackend) return "独立快决策模型 · " + status;
  return settings.actionChainHasApiKey ? "独立快决策模型 · 待填写地址" : "待接入可用的决策模型";
}
