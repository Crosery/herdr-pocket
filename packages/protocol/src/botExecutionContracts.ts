import type { CollabBotLinkedSpace } from "./collabBotSpaces.ts";

export const BOT_ROLE_KINDS = ["project", "specialist", "reviewer", "ops"] as const;
export type BotRoleKind = typeof BOT_ROLE_KINDS[number];

/** Bundled collaboration assets only. These ids are not paths or remote URLs. */
export const BOT_AVATAR_IDS = [
  "xiaoyang-color", "xiaoyang-night", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops",
  "bunny-pm", "owl-research", "otter-qa", "deer-design", "hamster-release", "penguin-sec",
  "corgi-frontend", "calico-writer", "redpanda-data", "alpaca-cloud", "husky-debug", "bear-mentor",
  "duck-helper", "koala-calm", "squirrel-fast", "dolphin-flow", "hedgehog-guard", "dragon-chief",
] as const;
export type BotAvatarId = typeof BOT_AVATAR_IDS[number];
export function isBotAvatarId(value: unknown): value is BotAvatarId {
  return typeof value === "string" && BOT_AVATAR_IDS.some(id => id === value);
}

export const BOT_PRESET_TEMPLATES = [
  { id: "project_pm", label: "项目推进", roleKind: "project", description: "把目标拆成可验收的任务，跟进进度并提醒你做决定。",
    specialty: "明确目标、分工和验收条件，跟进阻塞与交付。", skills: ["需求梳理", "进度跟踪", "验收"] },
  { id: "code_reviewer", label: "代码审查", roleKind: "reviewer", description: "检查改动，列出可复现的问题和缺少的测试。",
    specialty: "独立检查正确性、边界条件与回归风险。", skills: ["代码审查", "回归分析"] },
  { id: "deep_researcher", label: "调研分析", roleKind: "specialist", description: "核对资料和出处，比较方案并标明未证实的部分。",
    specialty: "交叉验证证据，区分观察、假设和结论。", skills: ["资料核实", "方案对比"] },
  { id: "ops_watcher", label: "日常巡检", roleKind: "ops", description: "检查服务和任务是否正常，汇总需要你处理的异常。",
    specialty: "整理运行指标、定位故障并核对恢复结果。", skills: ["运行巡检", "故障定位"] },
] as const;
export type BotTemplateId = typeof BOT_PRESET_TEMPLATES[number]["id"];

export const BOT_EXECUTION_MODES = ["follow_main", "cloud", "acp"] as const;
export const BOT_THINKING_EFFORTS = ["default", "low", "medium", "high", "xhigh"] as const;
export const BOT_ALLOWED_TOOLS = ["read_project_progress"] as const;
export type BotThinkingEffort = typeof BOT_THINKING_EFFORTS[number];
export type BotAllowedTool = typeof BOT_ALLOWED_TOOLS[number];

export interface BotExecutionFields {
  executionMode?: typeof BOT_EXECUTION_MODES[number];
  providerId?: string;
  model?: string;
  thinkingEffort?: BotThinkingEffort;
  acpDeviceId?: string;
  acpHarness?: string;
  acpModel?: string;
  enabled?: boolean;
  /** Model turns per UTC day. Zero means unlimited; retries within one turn are not separate turns. */
  dailyTurnLimit?: number;
  /** Omission on a legacy record retains its one read-only capability. [] explicitly denies all tools. */
  allowedTools?: BotAllowedTool[];
}

export const BOT_EXECUTION_KEYS = [
  "executionMode", "providerId", "model", "thinkingEffort", "acpDeviceId", "acpHarness", "acpModel",
  "enabled", "dailyTurnLimit", "allowedTools",
] as const satisfies readonly (keyof BotExecutionFields)[];

export interface BotCollaborationFields extends BotExecutionFields {
  avatarId?: string;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  linkedSpaces?: CollabBotLinkedSpace[];
  roleKind?: BotRoleKind;
  specialty?: string;
  skills?: string[];
  handoffGrants?: string[];
  boundAgentKey?: string;
  templateId?: BotTemplateId;
}
