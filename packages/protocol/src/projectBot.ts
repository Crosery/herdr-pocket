import type { BotCollaborationFields } from "./botExecutionContracts.ts";

/**
 * Shared wire & validation contracts for Chief Assistant Attributed Proxy Card routing,
 * per-project Product Managers, 6-element alignment validation, and read-only Advisor tables.
 */

export const PROJECT_BOT_API_PREFIX = "/v1/assistant/project-bots";
export const PROJECT_BOT_OVERVIEW_PATH = "/v1/assistant/project-bots/overview";
/** Prefix placed in `AssistantItem.incidentKey` to link an inline routing receipt to a project item. */
export const PROJECT_BOT_PROXY_MARKER_PREFIX = "pbproxy:";
export const PROJECT_BOT_ROLE_LABEL = "项目经理";
export const ADVISOR_READ_ONLY_BADGE_LABEL = "只读参谋 · 不改代码不审批";

/** Centralized named limits & governance thresholds (zero scattered magic numbers). */
export const PROJECT_BOT_LIMITS = {
  maxBots: 64,
  maxItemsPerProject: 500,
  maxNameChars: 64,
  maxRepoPathChars: 260,
  maxSummaryChars: 1_200,
  maxFieldChars: 800,
  maxSecretGrants: 16,
  maxHandoverMessages: 200,
  maxAdvisorOptions: 6,
  maxAdvisorTokens: 700,
  maxAutoPremiseAttacksPerItem: 1,
  premiseAttackFailureThreshold: 2,
  circuitBreakerRoundThreshold: 3,
  overviewWindowSeconds: 60,
} as const;

export const PROJECT_BOT_DEFAULT_COLORS = ["#E11D48", "#D97706", "#059669", "#2563EB", "#7C3AED", "#0891B2"] as const;
export const PROJECT_BOT_STATUS_VALUES = ["needs_you", "working", "waiting", "planned", "done", "canceled"] as const;
export type ProjectItemStatus = (typeof PROJECT_BOT_STATUS_VALUES)[number];

export const PROJECT_ITEM_STATUS_LABELS: Record<ProjectItemStatus, string> = {
  needs_you: "需要你", working: "工作中", waiting: "等待中", planned: "待规划", done: "已完成", canceled: "已取消",
};

export const PROJECT_BOT_CARD_KINDS = ["pm_alignment", "advisor_options", "circuit_breaker", "final_delivery"] as const;
export type ProjectItemCardKind = (typeof PROJECT_BOT_CARD_KINDS)[number];

export const PROJECT_CARD_KIND_LABELS: Record<ProjectItemCardKind, string> = {
  pm_alignment: "需求对齐", advisor_options: "方案选型", circuit_breaker: "熔断升级", final_delivery: "交付验收",
};

export const PROJECT_ALIGNMENT_REQUIRED_FIELDS = ["goal", "users", "happyPath", "constraints", "acceptance", "outOfScope"] as const;
export type ProjectAlignmentField = (typeof PROJECT_ALIGNMENT_REQUIRED_FIELDS)[number];

export const PROJECT_ALIGNMENT_FIELD_LABELS: Record<ProjectAlignmentField, string> = {
  goal: "目标", users: "使用人群", happyPath: "核心主路径", constraints: "关键约束", acceptance: "验收标准", outOfScope: "不做范围",
};

export interface ProjectAlignmentSpec {
  goal: string;
  users: string;
  happyPath: string;
  constraints: string;
  acceptance: string;
  outOfScope: string;
}

export interface ProjectAlignmentValidationResult {
  ok: boolean;
  missingFields: ProjectAlignmentField[];
  pseudoConfirmedFields: ProjectAlignmentField[];
  completedCount: number;
  totalCount: number;
  errorMessage?: string;
}

export const ADVISOR_TABLE_COLUMNS = ["option", "pros", "cons", "blastRadiusAndComplexity", "conditionalRecommendation"] as const;
export type AdvisorTableColumn = (typeof ADVISOR_TABLE_COLUMNS)[number];

export const ADVISOR_COLUMN_LABELS: Record<AdvisorTableColumn, string> = {
  option: "方案", pros: "优点", cons: "缺点", blastRadiusAndComplexity: "影响面与复杂度", conditionalRecommendation: "条件推荐",
};

export type AdvisorTriggerKind = "direct_mention" | "pm_tradeoff" | "circuit_breaker" | "one_way_door" | "attack_premise";
export type AdvisorRiskTier = "T0" | "T1" | "T2" | "T3";

export interface AdvisorOptionRow {
  option: string;
  pros: string;
  cons: string;
  blastRadiusAndComplexity: string;
  conditionalRecommendation: string;
}

export interface AdvisorRecommendationTable {
  columns: readonly ["option", "pros", "cons", "blastRadiusAndComplexity", "conditionalRecommendation"];
  rows: AdvisorOptionRow[];
  preferredOption: string;
  plainLanguageSummary: string;
  trigger: AdvisorTriggerKind;
  readOnly: true;
  badgeLabel: string;
  tokenEstimate: number;
  premiseAttackCount?: number;
}

export interface ProjectBotRecord extends BotCollaborationFields {
  projectId: string;
  name: string;
  repoPath: string;
  color: string;
  soulSummary: string;
  memorySummary: string;
  secretGrants: string[];
  advisorEnabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateProjectBotRequest extends BotCollaborationFields {
  projectId?: string;
  name: string;
  repoPath: string;
  color?: string;
  soulSummary?: string;
  memorySummary?: string;
  secretGrants?: string[];
  advisorEnabled?: boolean;
}

export interface UpdateProjectBotRequest extends Partial<CreateProjectBotRequest> {
  setActive?: boolean;
}

export interface ProjectHandoverMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  ts: number;
}

export interface ProjectItemReply {
  id: string;
  actor: string;
  mode: "accept_all" | "custom_reply" | "advisor_decision" | "system";
  text: string;
  alignment?: Partial<ProjectAlignmentSpec>;
  createdAt: number;
}

export interface ProjectItemRecord {
  itemId: string;
  projectId: string;
  title: string;
  summary: string;
  status: ProjectItemStatus;
  cardKind: ProjectItemCardKind;
  alignment: Partial<ProjectAlignmentSpec>;
  advisorTable?: AdvisorRecommendationTable;
  sourceSessionKey?: string;
  sourceAgentKey?: string;
  handoverMessages?: ProjectHandoverMessage[];
  replies: ProjectItemReply[];
  premiseAttackCount: number;
  sameErrorFailureCount: number;
  reviewRounds: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectBotOverviewEntry {
  bot: ProjectBotRecord;
  counts: Record<ProjectItemStatus, number>;
  totalItems: number;
  latestNeedsYouItem?: ProjectItemRecord;
  latestUpdatedAt: number;
}

export interface ProjectBotOverviewSnapshot {
  generatedAt: number;
  llmCalls: 0;
  activeProjectId: string | null;
  totalProjects: number;
  totals: Record<ProjectItemStatus, number>;
  projects: ProjectBotOverviewEntry[];
}

export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const PROJECT_ITEM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,79}$/;
export const PROJECT_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
export const RESERVED_PROJECT_IDS: ReadonlySet<string> = new Set(["overview", "main"]);

const PSEUDO_CONFIRMATION_EXACT = new Set([
  "随便", "随便你", "都随便", "随意", "看着办", "你看着办", "都行", "都可以", "可以",
  "你定", "你决定", "你来定", "你拍板", "你说了算", "听你的", "全听你的",
  "无所谓", "随你", "随你便", "差不多", "差不多就行", "先这样", "先这样吧", "待定",
  "暂无", "没有", "无", "好", "好的", "行", "嗯",
  "ok", "okay", "whatever", "anything", "up to you", "your call", "you decide", "idk", "tbd", "none", "n/a",
]);

const PSEUDO_CONFIRMATION_PHRASE_RE =
  /^(?:都?随便(?:你|啦|吧)?|随意|你?看着办|都行|都可以|你来?定|你决定|你拍板|你说了算|全?听你的|无所谓|随你(?:便)?|差不多(?:就行)?|先这样|待定|whatever|up\s+to\s+you|you\s+decide|anything\s+is\s+fine)$/i;

const TRAILING_ZH_PARTICLES_RE = /[吧呀啊嘛呢啦咯呗哦哈]+$/u;

/** Blocks Arabic-numeral AND Chinese-numeral / vague hour/day/week/month effort estimates in Advisor output. */
export const TIME_ESTIMATE_FORBIDDEN_RE =
  /(?:\b\d+(?:\.\d+)?\s*(?:h|hr|hrs|hour|hours|d|day|days|wk|wks|week|weeks|mo|month|months)\b|(?:\d+(?:\.\d+)?|[一二两三四五六七八九十半几数]{1,3})\s*(?:个(?:小时|工作日|星期|月)|小时|工作日|人天|天|周|星期)|[半几数]\s*月)/i;

function normalizeConfirmationProbe(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s,，。！!？?~～、；;:：""''`()（）[\]【】]+/g, " ").trim();
}

/** Deterministically detects evasive pseudo-confirmations (including Chinese particle variants) that fail real alignment. */
export function isPseudoConfirmationText(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const normalized = normalizeConfirmationProbe(raw);
  if (!normalized) return false;
  const compact = normalized.replace(/\s+/g, "");
  const stripped = compact.replace(TRAILING_ZH_PARTICLES_RE, "");
  return (
    PSEUDO_CONFIRMATION_EXACT.has(normalized) ||
    PSEUDO_CONFIRMATION_EXACT.has(compact) ||
    (Boolean(stripped) && PSEUDO_CONFIRMATION_EXACT.has(stripped)) ||
    PSEUDO_CONFIRMATION_PHRASE_RE.test(normalized) ||
    PSEUDO_CONFIRMATION_PHRASE_RE.test(compact) ||
    (Boolean(stripped) && PSEUDO_CONFIRMATION_PHRASE_RE.test(stripped))
  );
}

/** Validates all 6 mandatory alignment elements, including non-empty `outOfScope` and anti-pseudo-confirmation checks. */
export function validateProjectAlignmentSpec(
  spec: Partial<ProjectAlignmentSpec> | null | undefined,
): ProjectAlignmentValidationResult {
  const missingFields: ProjectAlignmentField[] = [];
  const pseudoConfirmedFields: ProjectAlignmentField[] = [];
  for (const field of PROJECT_ALIGNMENT_REQUIRED_FIELDS) {
    const raw = spec?.[field];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) missingFields.push(field);
    else if (isPseudoConfirmationText(value)) pseudoConfirmedFields.push(field);
  }
  const totalCount = PROJECT_ALIGNMENT_REQUIRED_FIELDS.length;
  const completedCount = totalCount - missingFields.length - pseudoConfirmedFields.length;
  if (missingFields.length === 0 && pseudoConfirmedFields.length === 0) {
    return { ok: true, missingFields, pseudoConfirmedFields, completedCount, totalCount };
  }
  const reasons: string[] = [];
  if (missingFields.includes("outOfScope")) reasons.push("必须明确填写「不做范围」");
  const otherMissing = missingFields.filter((f) => f !== "outOfScope");
  if (otherMissing.length > 0) reasons.push(`缺少必填对齐要素：${otherMissing.map((f) => PROJECT_ALIGNMENT_FIELD_LABELS[f]).join("、")}`);
  if (pseudoConfirmedFields.length > 0) {
    reasons.push(`请给出明确边界而非模糊确认（${pseudoConfirmedFields.map((f) => PROJECT_ALIGNMENT_FIELD_LABELS[f]).join("、")}）`);
  }
  return { ok: false, missingFields, pseudoConfirmedFields, completedCount, totalCount, errorMessage: reasons.join("；") };
}

export function containsTimeEstimate(raw: string): boolean {
  return TIME_ESTIMATE_FORBIDDEN_RE.test(raw);
}

/** Validates strict 5-column Advisor table structure, read-only markers, <=700 budget ceiling, and 0 time estimates. */
export function validateAdvisorRecommendationTable(
  table: AdvisorRecommendationTable | null | undefined,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!table || typeof table !== "object") return { ok: false, errors: ["顾问方案表为空"] };
  if (table.readOnly !== true) errors.push("顾问结果必须显式标记为只读");
  if (!Array.isArray(table.columns) || table.columns.length !== ADVISOR_TABLE_COLUMNS.length || ADVISOR_TABLE_COLUMNS.some((c, i) => table.columns[i] !== c)) {
    errors.push("顾问对比表必须严格固定 5 列");
  }
  if (!Array.isArray(table.rows) || table.rows.length === 0) {
    errors.push("顾问对比表至少包含 1 个备选方案");
  } else {
    for (let i = 0; i < table.rows.length; i += 1) {
      const row = table.rows[i]!;
      for (const col of ADVISOR_TABLE_COLUMNS) {
        const val = typeof row[col] === "string" ? row[col].trim() : "";
        if (!val) errors.push(`第 ${i + 1} 行缺少列「${ADVISOR_COLUMN_LABELS[col]}」`);
        else if (containsTimeEstimate(val)) errors.push(`第 ${i + 1} 行「${ADVISOR_COLUMN_LABELS[col]}」禁止包含工时/天数估算`);
      }
    }
  }
  if (!table.preferredOption?.trim()) errors.push("缺少明确倾向建议");
  if (!table.plainLanguageSummary?.trim()) errors.push("缺少大白话总结");
  else if (containsTimeEstimate(table.plainLanguageSummary)) errors.push("大白话总结禁止包含工时/天数估算");
  if (typeof table.tokenEstimate !== "number" || table.tokenEstimate > PROJECT_BOT_LIMITS.maxAdvisorTokens) {
    errors.push(`顾问输出超过 ${PROJECT_BOT_LIMITS.maxAdvisorTokens} 字数预算`);
  }
  return { ok: errors.length === 0, errors };
}

export function createEmptyProjectStatusCounts(): Record<ProjectItemStatus, number> {
  return { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 };
}

export function isValidProjectItemStatus(value: unknown): value is ProjectItemStatus {
  return typeof value === "string" && (PROJECT_BOT_STATUS_VALUES as readonly string[]).includes(value);
}

export function isValidProjectItemCardKind(value: unknown): value is ProjectItemCardKind {
  return typeof value === "string" && (PROJECT_BOT_CARD_KINDS as readonly string[]).includes(value);
}

export function formatProjectProxyMarker(projectId: string, itemId: string): string {
  return `${PROJECT_BOT_PROXY_MARKER_PREFIX}${projectId}:${itemId}`;
}

export function parseProjectProxyMarker(marker: string | null | undefined): { projectId: string; itemId: string } | null {
  if (typeof marker !== "string" || !marker.startsWith(PROJECT_BOT_PROXY_MARKER_PREFIX)) return null;
  const rest = marker.slice(PROJECT_BOT_PROXY_MARKER_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const projectId = rest.slice(0, sep).trim();
  const itemId = rest.slice(sep + 1).trim();
  return projectId && itemId ? { projectId, itemId } : null;
}
