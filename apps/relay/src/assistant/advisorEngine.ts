/**
 * Strictly Read-Only Advisor Engine (`只读参谋 · 不改代码不审批`).
 * Zero write tools, zero exec tools, zero ticket/approval powers; supports 5 targeted triggers,
 * zero auto-trigger on low-risk tiers, hard cap 1 `attack_premise` per item (`<= 700` budget),
 * deterministic budget compression for 1..6 options, and always emits a validated 5-column table
 * with zero time estimates.
 */
import {
  ADVISOR_READ_ONLY_BADGE_LABEL, ADVISOR_TABLE_COLUMNS, PROJECT_BOT_LIMITS,
  TIME_ESTIMATE_FORBIDDEN_RE, containsTimeEstimate, validateAdvisorRecommendationTable,
  type AdvisorOptionRow, type AdvisorRecommendationTable, type AdvisorRiskTier,
  type AdvisorTriggerKind, type ProjectBotRecord, type ProjectItemRecord,
} from "@herdr-pocket/protocol";
import type { Llm } from "./llmTypes.ts";

export const MAX_AUTO_PREMISE_ATTACKS = PROJECT_BOT_LIMITS.maxAutoPremiseAttacksPerItem;
export const ADVISOR_MAX_TOKEN_BUDGET = PROJECT_BOT_LIMITS.maxAdvisorTokens;

export const ADVISOR_CAPABILITIES = Object.freeze({
  readOnly: true as const,
  canWriteFiles: false as const,
  canExecuteCommands: false as const,
  canEditTickets: false as const,
  canApproveVerdicts: false as const,
  allowedTools: Object.freeze([] as readonly string[]),
});

const FORBIDDEN_ADVISOR_TOOL_RE =
  /(?:write|edit|patch|delete|remove|rm|exec|shell|bash|run|terminal|send_to_agent|press_keys|create_agent|verdict|approve|merge|ticket|commit|push|deploy)/i;
const TIME_ESTIMATE_SCRUB_GLOBAL_RE = new RegExp(TIME_ESTIMATE_FORBIDDEN_RE.source, "gi");

const DEFAULT_OPTION_MAX_CHARS = 72;
const DEFAULT_CELL_MAX_CHARS = 140;
const DEFAULT_SUMMARY_MAX_CHARS = 180;
const DENSE_OPTIONS_THRESHOLD = 4;
const DENSE_OPTION_MAX_CHARS = 32;
const DENSE_CELL_MAX_CHARS = 40;
const DENSE_SUMMARY_MAX_CHARS = 88;
const MAX_BUDGET_COMPRESS_PASSES = 12;
const SCOPE_HINT_TITLE_MAX_CHARS = 24;
const SUMMARY_QUESTION_MAX_CHARS = 36;
const MIN_COMPRESSED_CELL_CHARS = 12;
const MIN_COMPRESSED_OPTION_CHARS = 12;
const MIN_COMPRESSED_SUMMARY_CHARS = 36;
const COMPRESS_STEP_RATIO = 0.82;

export class AdvisorReadOnlyError extends Error {
  readonly code = "advisor_read_only_violation" as const;
  readonly toolName: string;
  constructor(toolName: string) {
    super(`只读顾问禁止调用「${toolName}」：参谋角色零写文件、零命令执行、零改票与审批权限`);
    this.toolName = toolName;
  }
}

/** Deterministic capability gate: blocks any write/exec/ticket/approval tool call from the Advisor. */
export function assertAdvisorToolAllowed(toolName: string): never {
  const clean = toolName.trim() || "unknown_tool";
  if (FORBIDDEN_ADVISOR_TOOL_RE.test(clean) || !ADVISOR_CAPABILITIES.allowedTools.includes(clean)) {
    throw new AdvisorReadOnlyError(clean);
  }
  throw new AdvisorReadOnlyError(clean);
}

export interface AdvisorTriggerContext {
  trigger: AdvisorTriggerKind;
  riskTier: AdvisorRiskTier;
  explicitUserAsk: boolean;
  premiseAttackCount: number;
  sameErrorFailureCount: number;
  reviewRounds: number;
}

export interface AdvisorTriggerPolicyDecision {
  allowed: boolean;
  reason?: "t0_t1_no_auto_trigger" | "premise_attack_cap_reached" | "same_error_threshold_not_met" | "circuit_breaker_threshold_not_met";
  message?: string;
}

/** Enforces strict trigger boundaries: 0 auto-trigger on low-risk tasks and hard cap 1 for `attack_premise`. */
export function evaluateAdvisorTriggerPolicy(ctx: AdvisorTriggerContext): AdvisorTriggerPolicyDecision {
  if (!ctx.explicitUserAsk && (ctx.riskTier === "T0" || ctx.riskTier === "T1")) {
    return { allowed: false, reason: "t0_t1_no_auto_trigger", message: "低风险常规任务不自动拉起顾问，仅支持用户显式点名咨询" };
  }
  if (ctx.trigger === "attack_premise") {
    if (ctx.premiseAttackCount >= MAX_AUTO_PREMISE_ATTACKS) {
      return { allowed: false, reason: "premise_attack_cap_reached", message: `单事项自动前提质疑已达上限（${MAX_AUTO_PREMISE_ATTACKS} 次），请交由人工拍板` };
    }
    if (!ctx.explicitUserAsk && ctx.sameErrorFailureCount < PROJECT_BOT_LIMITS.premiseAttackFailureThreshold) {
      return { allowed: false, reason: "same_error_threshold_not_met", message: `同报错连续失败需满 ${PROJECT_BOT_LIMITS.premiseAttackFailureThreshold} 次才自动触发前提质疑` };
    }
  }
  if (ctx.trigger === "circuit_breaker" && !ctx.explicitUserAsk && ctx.reviewRounds < PROJECT_BOT_LIMITS.circuitBreakerRoundThreshold) {
    return { allowed: false, reason: "circuit_breaker_threshold_not_met", message: `评审需满 ${PROJECT_BOT_LIMITS.circuitBreakerRoundThreshold} 轮未收口才触发熔断会诊` };
  }
  return { allowed: true };
}

/** Deterministic token estimator guarding the <= 700 budget ceiling. */
export function estimateAdvisorTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = text.replace(/[\u4e00-\u9fff]/g, " ").trim();
  const asciiWords = nonCjk ? nonCjk.split(/\s+/).length : 0;
  return cjk + Math.ceil(asciiWords * 1.3);
}

function scrubTimeEstimates(raw: string, maxChars: number): string {
  const cleaned = raw.replace(TIME_ESTIMATE_SCRUB_GLOBAL_RE, "按步骤分阶段").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, maxChars).trim();
}

function clipForBudget(raw: string, maxChars: number, fallback: string): string {
  const safe = scrubTimeEstimates(raw, maxChars);
  return safe || fallback;
}

function measureTableTokens(rows: readonly AdvisorOptionRow[], preferred: string, summary: string): number {
  const parts = [preferred, summary];
  for (const r of rows) parts.push(r.option, r.pros, r.cons, r.blastRadiusAndComplexity, r.conditionalRecommendation);
  return estimateAdvisorTokens(parts.join(" "));
}

/** Deterministically compresses 1..6 option tables so `tokenEstimate <= 700` always holds with all 5 columns intact. */
function fitAdvisorTableToBudget(
  rowsInput: readonly AdvisorOptionRow[],
  preferredInput: string,
  summaryInput: string,
  maxTokens = ADVISOR_MAX_TOKEN_BUDGET,
): { rows: AdvisorOptionRow[]; preferredOption: string; plainLanguageSummary: string; tokenEstimate: number } {
  let optionCap = rowsInput.length >= DENSE_OPTIONS_THRESHOLD ? DENSE_OPTION_MAX_CHARS : DEFAULT_OPTION_MAX_CHARS;
  let cellCap = rowsInput.length >= DENSE_OPTIONS_THRESHOLD ? DENSE_CELL_MAX_CHARS : DEFAULT_CELL_MAX_CHARS;
  let summaryCap = rowsInput.length >= DENSE_OPTIONS_THRESHOLD ? DENSE_SUMMARY_MAX_CHARS : DEFAULT_SUMMARY_MAX_CHARS;

  const preferredIndex = Math.max(0, rowsInput.findIndex((r) => r.option === preferredInput));
  const compactOnce = () => {
    const rows: AdvisorOptionRow[] = rowsInput.map((r, idx) => ({
      option: clipForBudget(r.option, optionCap, `方案 ${idx + 1}`),
      pros: clipForBudget(r.pros, cellCap, "局部路径清晰"),
      cons: clipForBudget(r.cons, cellCap, "需补齐边界验证"),
      blastRadiusAndComplexity: clipForBudget(r.blastRadiusAndComplexity, cellCap, "影响面可控"),
      conditionalRecommendation: clipForBudget(r.conditionalRecommendation, cellCap, "按边界条件择优"),
    }));
    const preferredOption = rows[preferredIndex]?.option || clipForBudget(preferredInput, optionCap, rows[0]?.option || "方案 1");
    const plainLanguageSummary = clipForBudget(summaryInput, summaryCap, "本建议仅供只读参考，不改代码不审批。");
    return { rows, preferredOption, plainLanguageSummary, tokenEstimate: measureTableTokens(rows, preferredOption, plainLanguageSummary) };
  };

  let state = compactOnce();
  for (let pass = 0; pass < MAX_BUDGET_COMPRESS_PASSES && state.tokenEstimate > maxTokens; pass += 1) {
    optionCap = Math.max(MIN_COMPRESSED_OPTION_CHARS, Math.floor(optionCap * COMPRESS_STEP_RATIO));
    cellCap = Math.max(MIN_COMPRESSED_CELL_CHARS, Math.floor(cellCap * COMPRESS_STEP_RATIO));
    summaryCap = Math.max(MIN_COMPRESSED_SUMMARY_CHARS, Math.floor(summaryCap * COMPRESS_STEP_RATIO));
    state = compactOnce();
  }
  return state;
}

function buildDeterministicRows(
  trigger: AdvisorTriggerKind,
  question: string,
  rawOptions: readonly string[] | undefined,
  bot: ProjectBotRecord,
  item?: ProjectItemRecord,
): { rows: AdvisorOptionRow[]; preferredOption: string; plainLanguageSummary: string } {
  const cleanedOpts = (rawOptions ?? [])
    .map((o) => scrubTimeEstimates(String(o ?? ""), DEFAULT_OPTION_MAX_CHARS))
    .filter(Boolean)
    .slice(0, PROJECT_BOT_LIMITS.maxAdvisorOptions);
  const scopeHint = item?.title ? `围绕「${item.title.slice(0, SCOPE_HINT_TITLE_MAX_CHARS)}」` : `围绕项目「${bot.name}」`;

  if (cleanedOpts.length >= 2) {
    const dense = cleanedOpts.length >= DENSE_OPTIONS_THRESHOLD;
    const rows: AdvisorOptionRow[] = cleanedOpts.map((opt, idx) =>
      idx === 0
        ? {
            option: opt,
            pros: dense ? "沿用契约、验证快、易回滚" : "沿用既有契约与边界，局部增量验证路径清晰，回滚成本低",
            cons: dense ? "受限于旧假设，或需二次调整" : "受限于现有结构假设，若上游前提已失真可能仍需二次返工",
            blastRadiusAndComplexity: dense ? "低影响面 / 低复杂度" : "低影响面 / 低复杂度（仅限当前模块边界）",
            conditionalRecommendation: dense ? "假设已验且求稳时优先" : "若核心假设已验证且需稳妥收敛，优先选此方案",
          }
        : idx === 1
          ? {
              option: opt,
              pros: dense ? "根因统一边界，长期更稳" : "从根因重构关键抽象与隔离边界，长期维护一致性更强",
              cons: dense ? "跨调用方广，回归面较大" : "改动跨越多个调用方，需要补齐回归测试与双端联调验收",
              blastRadiusAndComplexity: dense ? "中影响面 / 中复杂度" : "中影响面 / 中复杂度（涉及跨层接口与状态同步）",
              conditionalRecommendation: dense ? "同类问题复发时建议采用" : "若同类故障反复出现或边界持续泄漏，建议采用此方案",
            }
          : {
              option: opt,
              pros: dense ? "风险隔离好，可灰度验证" : "隔离风险较高，可先通过独立开关或旁路路径验证可行性",
              cons: dense ? "短期存在双轨维护成本" : "会临时引入双轨维护负担，收口前需明确清理退出条件",
              blastRadiusAndComplexity: dense ? "可控影响面 / 中高复杂度" : "可控影响面 / 中高复杂度（需额外状态过渡层）",
              conditionalRecommendation: dense ? "单向门或难回退时作过渡" : "仅在现有路径无法安全回退或属单向门变更时作为过渡选择",
            },
    );
    const preferredOption = rows[trigger === "attack_premise" || trigger === "circuit_breaker" ? 1 : 0]!.option;
    const plainLanguageSummary = scrubTimeEstimates(
      `${scopeHint}针对「${question.slice(0, SUMMARY_QUESTION_MAX_CHARS)}」，倾向选「${preferredOption}」：先锁清不做范围与回滚路径，本建议只读不改代码不审批。`,
      DEFAULT_SUMMARY_MAX_CHARS,
    );
    return { rows, preferredOption, plainLanguageSummary };
  }

  if (trigger === "attack_premise") {
    const rows: AdvisorOptionRow[] = [
      {
        option: "A. 更换根因假设并最小隔离复现",
        pros: "跳出同报错死循环，先用独立最小复现核实真正触发条件",
        cons: "需暂停继续修补原补丁，先补一条确定性回归用例定位边界",
        blastRadiusAndComplexity: "低影响面 / 低复杂度（先止损验证，不扩散改动）",
        conditionalRecommendation: "已连续两次出现同一报错时强烈建议立即切换为此方案",
      },
      {
        option: "B. 继续在原实现路径上叠加补丁",
        pros: "无需推翻既有代码框架，表面改动集中",
        cons: "极易掩盖底层状态竞态或契约失配，导致同类问题反复复发",
        blastRadiusAndComplexity: "中影响面 / 中高复杂度（补丁叠加增加隐性耦合）",
        conditionalRecommendation: "仅当明确抓到单点笔误且与前两次失败根因不同时才考虑",
      },
    ];
    return {
      rows,
      preferredOption: rows[0]!.option,
      plainLanguageSummary: scrubTimeEstimates(`${scopeHint}同类报错已连续复现，先质疑原前提比继续叠补丁更稳妥，优先用最小复现锁定真实根因。`, DEFAULT_SUMMARY_MAX_CHARS),
    };
  }

  const rows: AdvisorOptionRow[] = [
    {
      option: "A. 最小增量闭环（先保主路径与回滚）",
      pros: "改动边界清晰、回归面小、容易验证且支持一键回退",
      cons: "暂不顺手重构外围历史代码，需明确把扩展项放进不做范围",
      blastRadiusAndComplexity: "低影响面 / 低复杂度（单模块闭环）",
      conditionalRecommendation: "若目标边界已清楚且希望先拿到可验证闭环，优先选 A",
    },
    {
      option: "B. 边界重构升级（一次性统一契约）",
      pros: "彻底理顺底层数据结构与多端契约，减少后续分叉",
      cons: "影响范围覆盖多个端和调用点，需更充分的端到端验收",
      blastRadiusAndComplexity: "中高影响面 / 中高复杂度（跨模块契约调整）",
      conditionalRecommendation: "若当前属于单向门变更或已有 3 轮评审卡点，优先选 B",
    },
  ];
  const preferredOption = trigger === "one_way_door" || trigger === "circuit_breaker" ? rows[1]!.option : rows[0]!.option;
  return {
    rows,
    preferredOption,
    plainLanguageSummary: scrubTimeEstimates(`${scopeHint}已按 5 列条件表拆解利弊，当前更倾向「${preferredOption}」。所有结论均为只读参谋建议，不改代码、不执行命令、不替代审批。`, DEFAULT_SUMMARY_MAX_CHARS),
  };
}

export interface ConsultAdvisorInput {
  bot: ProjectBotRecord;
  item?: ProjectItemRecord;
  trigger: AdvisorTriggerKind;
  riskTier?: AdvisorRiskTier;
  explicitUserAsk?: boolean;
  question: string;
  options?: string[];
  contextSummary?: string;
  premiseAttackCountOverride?: number;
  llm?: Llm;
}

export interface ConsultAdvisorResult {
  table: AdvisorRecommendationTable;
  isolated: true;
  pollutedExecutionThread: false;
  readOnly: true;
}

function tryParseLlmTable(rawText: string, trigger: AdvisorTriggerKind, nextPremiseCount: number | undefined): AdvisorRecommendationTable | null {
  const match = /\{[\s\S]*\}/.exec(rawText);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { rows?: Array<Partial<AdvisorOptionRow>>; preferredOption?: string; plainLanguageSummary?: string };
    if (!Array.isArray(parsed.rows) || parsed.rows.length === 0) return null;
    const rawRows: AdvisorOptionRow[] = parsed.rows.slice(0, PROJECT_BOT_LIMITS.maxAdvisorOptions).map((r) => ({
      option: scrubTimeEstimates(String(r.option ?? ""), DEFAULT_OPTION_MAX_CHARS),
      pros: scrubTimeEstimates(String(r.pros ?? ""), DEFAULT_CELL_MAX_CHARS),
      cons: scrubTimeEstimates(String(r.cons ?? ""), DEFAULT_CELL_MAX_CHARS),
      blastRadiusAndComplexity: scrubTimeEstimates(String(r.blastRadiusAndComplexity ?? ""), DEFAULT_CELL_MAX_CHARS),
      conditionalRecommendation: scrubTimeEstimates(String(r.conditionalRecommendation ?? ""), DEFAULT_CELL_MAX_CHARS),
    }));
    const fitted = fitAdvisorTableToBudget(
      rawRows,
      String(parsed.preferredOption ?? rawRows[0]?.option ?? ""),
      String(parsed.plainLanguageSummary ?? ""),
    );
    const candidate: AdvisorRecommendationTable = {
      columns: ADVISOR_TABLE_COLUMNS, rows: fitted.rows, preferredOption: fitted.preferredOption,
      plainLanguageSummary: fitted.plainLanguageSummary, trigger, readOnly: true,
      badgeLabel: ADVISOR_READ_ONLY_BADGE_LABEL, tokenEstimate: fitted.tokenEstimate,
      ...(nextPremiseCount !== undefined ? { premiseAttackCount: nextPremiseCount } : {}),
    };
    return validateAdvisorRecommendationTable(candidate).ok ? candidate : null;
  } catch {
    return null;
  }
}

/** Runs an isolated, strictly read-only Advisor consultation returning a validated 5-column recommendation table. */
export async function consultAdvisorEngine(input: ConsultAdvisorInput): Promise<ConsultAdvisorResult> {
  const question = input.question.trim() || "请对比当前备选方案的优缺点与风险";
  const nextPremiseCount =
    input.premiseAttackCountOverride !== undefined
      ? input.premiseAttackCountOverride
      : input.trigger === "attack_premise"
        ? (input.item?.premiseAttackCount ?? 0) + 1
        : input.item?.premiseAttackCount;
  if (input.llm) {
    try {
      const prompt = [
        `项目：${input.bot.name}`, input.item ? `事项：${input.item.title}` : "", `触发原因：${input.trigger}`,
        `问题：${question}`, input.options?.length ? `候选方案：${input.options.join(" / ")}` : "",
        input.contextSummary ? `补充背景：${input.contextSummary.slice(0, 400)}` : "",
        "请只输出严格 JSON：{rows:[{option,pros,cons,blastRadiusAndComplexity,conditionalRecommendation}],preferredOption,plainLanguageSummary}。禁止估算工时。",
      ].filter(Boolean).join("\n");
      const res = await input.llm({
        system: "你是只读参谋顾问：不写代码、不执行命令、不改票不审批，用大白话输出固定 5 列条件推荐表 JSON，禁止估算工时。",
        messages: [{ role: "user", content: prompt }],
        tools: [],
        maxTokens: ADVISOR_MAX_TOKEN_BUDGET,
      });
      const text = res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");
      const parsed = tryParseLlmTable(text, input.trigger, nextPremiseCount);
      if (parsed && !containsTimeEstimate(JSON.stringify(parsed))) {
        return { table: parsed, isolated: true, pollutedExecutionThread: false, readOnly: true };
      }
    } catch { /* fall back deterministically */ }
  }
  const built = buildDeterministicRows(input.trigger, question, input.options, input.bot, input.item);
  const fitted = fitAdvisorTableToBudget(built.rows, built.preferredOption, built.plainLanguageSummary);
  const table: AdvisorRecommendationTable = {
    columns: ADVISOR_TABLE_COLUMNS, rows: fitted.rows, preferredOption: fitted.preferredOption,
    plainLanguageSummary: fitted.plainLanguageSummary, trigger: input.trigger, readOnly: true,
    badgeLabel: ADVISOR_READ_ONLY_BADGE_LABEL, tokenEstimate: fitted.tokenEstimate,
    ...(nextPremiseCount !== undefined ? { premiseAttackCount: nextPremiseCount } : {}),
  };
  const check = validateAdvisorRecommendationTable(table);
  if (!check.ok) throw new Error(`Advisor table invariant violated: ${check.errors.join("; ")}`);
  return { table, isolated: true, pollutedExecutionThread: false, readOnly: true };
}
