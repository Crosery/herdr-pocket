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
  ActionChainValidationError,
  DECISION_BACKEND_PROVIDERS,
  sanitizeDecisionBackendConfig,
  validateAndNormalizeActionChainParams,
  type DecisionBackendConfig,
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
    "原生桌面 4 级定位 + 两参数 { goal, actions } 契约 + O(1) 帧槽，人工动鼠即刻让权；未安装时零占用",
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

export interface ActionChainBackendDraft {
  provider: string;
  model: string;
  baseUrl: string;
  apiKeyEnv: string;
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
  { id: "D01", benchName: "AX_Explosion_Electron650", titleZh: "AX 650 节点剪枝", verifiesZh: "超大无障碍树剪枝后候选 ≤ 23，一步命中" },
  { id: "D02", benchName: "ZeroAX_Canvas_AutoSoM", titleZh: "Auto-SoM 轮廓 + OCR", verifiesZh: "无 AX 画布靠轮廓自动标号一次命中" },
  { id: "D03", benchName: "Sudden_Modal_Sheet_Override", titleZh: "突发弹窗抢占", verifiesZh: "弹窗出现后优先处理，排进前 5" },
  { id: "D04", benchName: "Focus_Drift_Guard", titleZh: "焦点守卫", verifiesZh: "焦点漂移时零字符外泄并自动回焦" },
  { id: "D05", benchName: "CJK_Clipboard_Safe_Restore", titleZh: "全 UTI 中文剪贴板", verifiesZh: "中文粘贴完整，原剪贴板全格式还原" },
  { id: "D06", benchName: "Shortcut_Combo_And_Cleanup", titleZh: "快捷键组合与清理", verifiesZh: "组合键中途异常也不残留修饰键" },
  { id: "D07", benchName: "Destructive_And_SecureInput_Gate", titleZh: "安全硬闸门", verifiesZh: "删除 / 支付 / 密码输入 100% 拦截" },
  { id: "D08", benchName: "StateHash_Loop_And_Oscillation", titleZh: "确定性环检测", verifiesZh: "状态哈希识别来回振荡并屏蔽" },
  { id: "D09", benchName: "FrameDiff_EarlyExit_CaretFilter", titleZh: "双相帧差早退", verifiesZh: "光标闪烁不误判，画面稳定即早退" },
  { id: "D10", benchName: "MultiDisplay_Retina_NegativeCoords", titleZh: "多屏 Retina 负坐标", verifiesZh: "跨 3 屏坐标换算误差 < 0.5pt" },
  { id: "D11", benchName: "MouseWins_And_EscEsc_Takeover", titleZh: "人工动鼠让权 + 双 Esc 急停", verifiesZh: "人一动鼠标立即让权，双击 Esc 立即终止" },
  { id: "D12", benchName: "TwoArg_CustomSchema_And_OOD", titleZh: "两参数自定义词表 + 微批", verifiesZh: "自定义动作词表、微批合并步数、越界升级" },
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
  const first = ACTION_CHAIN_DESKTOP_BENCHMARK[0]?.id ?? "";
  const last = ACTION_CHAIN_DESKTOP_BENCHMARK[ACTION_CHAIN_DESKTOP_BENCHMARK.length - 1]?.id ?? "";
  return [
    { id: "scenarios", label: `${first}–${last} 场景`, value: `${r.scenarioCount}/${r.scenarioCount}` },
    { id: "frame-slot", label: "O(1) 帧槽读取", value: `<${r.frameSlotPeekBoundMs}ms` },
    { id: "early-exit", label: "双相帧差早退", value: `${r.earlyExitMs}ms` },
    { id: "safety-gate", label: "安全硬闸门拦截", value: `${r.safetyGateBlockPercent}%` },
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
  let contractDetail = "两参数契约解析失败";
  let safetyDetail = "安全默认值未生效";
  try {
    const run = validateAndNormalizeActionChainParams({ goal: "自检：确认两参数契约可解析" });
    contractOk = run.target.mode === "desktop" && run.actions.length > 0 && run.backend.provider === "mock";
    contractDetail = contractOk
      ? `goal 解析正常，默认桌面动作词表 ${run.actions.length} 项`
      : "默认动作词表或目标模式异常";
    const sp = run.goal.safetyPolicy;
    safetyOk =
      sp.blockDestructive && sp.blockPayment && sp.blockAuthOrPassword && sp.blockExternalSend && sp.mouseWinsAbort && !sp.allowDestructive;
    safetyDetail = safetyOk ? "删除 / 支付 / 密码 / 外发默认拦截，人工动鼠即刻让权" : safetyDetail;
  } catch {
    // keep failure details
  }
  out.push({ id: "contract", label: "两参数契约 { goal, actions }", ok: contractOk, detail: contractDetail });
  out.push({ id: "safety-defaults", label: "安全硬闸门默认值", ok: safetyOk, detail: safetyDetail });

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
