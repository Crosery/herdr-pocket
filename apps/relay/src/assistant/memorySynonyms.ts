import type { MemoryMeshNodeInput } from "./memoryMeshEngine.ts";

/** ABI 1 built-ins. The fallback must mirror the embedded engine's original lexical weights. */
export const SYNONYM_CLUSTERS: Readonly<Record<string, string>> = {
  熬夜: "sleep_fatigue",
  失眠: "sleep_fatigue",
  睡眠: "sleep_fatigue",
  通宵: "sleep_fatigue",
  困倦: "sleep_fatigue",
  疲惫: "sleep_fatigue",
  疲倦: "sleep_fatigue",
  好累: "sleep_fatigue",
  很累: "sleep_fatigue",
  sleep: "sleep_fatigue",
  insomnia: "sleep_fatigue",
  tired: "sleep_fatigue",
  fatigue: "sleep_fatigue",
  exhausted: "sleep_fatigue",
  sleepy: "sleep_fatigue",
  日程: "schedule",
  排期: "schedule",
  会议: "schedule",
  开会: "schedule",
  提醒: "schedule",
  待办: "schedule",
  截止: "schedule",
  闹钟: "schedule",
  schedule: "schedule",
  calendar: "schedule",
  meeting: "schedule",
  deadline: "schedule",
  reminder: "schedule",
  todo: "schedule",
  喜欢: "preference",
  偏好: "preference",
  习惯: "preference",
  讨厌: "preference",
  忌口: "preference",
  过敏: "preference",
  prefer: "preference",
  preference: "preference",
  favorite: "preference",
  habit: "preference",
  dislike: "preference",
  allergy: "preference",
  焦虑: "mood_stress",
  压力: "mood_stress",
  崩溃: "mood_stress",
  烦躁: "mood_stress",
  低落: "mood_stress",
  紧张: "mood_stress",
  anxious: "mood_stress",
  anxiety: "mood_stress",
  stress: "mood_stress",
  stressed: "mood_stress",
  burnout: "mood_stress",
  跑步: "health_fitness",
  健身: "health_fitness",
  运动: "health_fitness",
  锻炼: "health_fitness",
  减肥: "health_fitness",
  workout: "health_fitness",
  fitness: "health_fitness",
  running: "health_fitness",
  exercise: "health_fitness",
};

/** Shared ABI 1 extension. A real canonical term is added once to an index-only copy of
 * each summary and query. The same bytes reach both engines without changing the graph
 * encoding, stored facts, model prompts, or introducing fabricated internal match IDs.
 * Require whole ASCII words and multi-character CJK phrases to avoid single-glyph noise.
 */
const DOMAIN_CLUSTERS = {
  engineering: /工程|研发|开发|编程|代码|\b(?:developer|development|coding|engineering)\b/i,
  product: /产品|需求|原型|\b(?:product|requirements?|prototype|prd)\b/i,
  design: /界面|视觉|排版|样式|配色|设计稿|\b(?:ui|ux|design|layout|typography)\b/i,
  deployment: /部署|上线|上产|投产|\b(?:deployment|deploy|rollout)\b/i,
  server: /服务器|主机|服务端|云机|\b(?:servers?|host|vps)\b/i,
  release: /发版|发布|预发布|发行|打包|\b(?:release|releases|publish|shipping)\b/i,
  mobile: /移动端|手机|移动应用|安卓|掌上端|\b(?:mobile|phone|android|ios)\b/i,
  community: /飞书|群聊|社群|群组|群消息|\b(?:feishu|lark|community|groupchat)\b/i,
  memory: /记忆|记住|召回|遗忘|蒸馏|\b(?:memory|memories|remember|recall|forget)\b/i,
  workflow: /工作流|流程|操作步骤|流水线|工序|\b(?:workflow|pipeline|procedure|runbook)\b/i,
  testing: /测试|验收|回归|单测|\b(?:qa|tests?|testing|regression)\b/i,
} as const;

const groups = Object.entries(DOMAIN_CLUSTERS);

function aliases(text: string): string {
  const terms: string[] = [];
  for (const [canonical, pattern] of groups) {
    if (pattern.test(text) && !text.toLowerCase().includes(canonical)) terms.push(canonical);
  }
  return terms.join(" ");
}

export function expandMemoryQuery(query: string): string {
  const extra = aliases(query);
  return extra ? query + " " + extra : query;
}

export function indexMemorySynonyms(node: MemoryMeshNodeInput): MemoryMeshNodeInput {
  const extra = aliases([node.fact, node.summary, node.category, ...node.tags].join(" "));
  return extra ? { ...node, summary: (node.summary ? node.summary + " " : "") + extra } : node;
}
