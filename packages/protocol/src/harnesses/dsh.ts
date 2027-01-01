import type { Agent } from "../agentIdentity.ts";
import type { SubSession } from "../sessionContracts.ts";
import type { DshTuiTelemetrySnapshot, HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

const DSH_TUI_MARKER_RE =
  /(?:dsh-tui|@deepseek-harness-tui\/dsh-tui|\bdst\b|deepseek\s+harness|像素鲸鱼|缓存命中|tok\/s)/i;
const DSH_MODEL_RE =
  /\b(deepseek-(?:chat|reasoner|r1|v[34](?:\.\d+)?(?:-[a-z0-9._-]+)?|flash|coder|pro))\b(?!\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|md|json|yml|yaml|toml|txt|log|sh)\b)/i;
const DSH_FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|md|json|yml|yaml|toml|txt|log|sh)$/i;
const DSH_EFFORT_RE =
  /(?:\b(?:effort|推理|思考)[:：\s]+(low|medium|high|xhigh|max|off|auto)\b|\((low|medium|high|xhigh|max|off|auto)\))/i;
const DSH_CTX_PCT_RE = /(?:ctx|上下文|context)[\s:：]*(\d{1,3}(?:\.\d+)?)\s*%/i;
const DSH_TPS_RE = /(\d+(?:\.\d+)?)\s*tok\/s/i;
const DSH_CACHE_HIT_RE = /(?:缓存命中|cache\s*hit)[\s:：]*(\d{1,3}(?:\.\d+)?)\s*%/i;
const DSH_TEAM_MARKER_RE = /(?:编队|agent\s*team|team-mode|squad|subagent)/i;

/**
 * Pure parser for DeepSeek Harness (`dsh` / `dsh-tui` / `dst`) terminal status lines and command metadata.
 * Extracts live model, reasoning effort, context %, TPS, cache hit %, and active team mode.
 */
export function parseDshTuiStatusLine(screenText: string, commandHint?: string): DshTuiTelemetrySnapshot {
  const text = typeof screenText === "string" ? screenText : "";
  const cmd = typeof commandHint === "string" ? commandHint : "";
  const combined = `${cmd}\n${text}`;

  const isDshTui =
    /(?:dsh-tui|\bdst\b|--profile\s+dsh-tui|@deepseek-harness-tui\/dsh-tui)/i.test(cmd) ||
    DSH_TUI_MARKER_RE.test(text);

  let profile: DshTuiTelemetrySnapshot["profile"] = isDshTui ? "dsh-tui" : undefined;
  if (!profile) {
    if (/\bdsh\s+(?:--profile\s+)?web\b/i.test(cmd)) profile = "web";
    else if (/\bdsh\s+(?:--profile\s+)?headless\b/i.test(cmd)) profile = "headless";
    else if (/\bdsh\b/i.test(cmd)) profile = "default";
  }

  const modelMatch = combined.match(DSH_MODEL_RE);
  const effortMatch = text.match(DSH_EFFORT_RE);
  const ctxMatch = text.match(DSH_CTX_PCT_RE);
  const tpsMatch = text.match(DSH_TPS_RE);
  const cacheMatch = text.match(DSH_CACHE_HIT_RE);

  const contextPct = ctxMatch ? Math.max(0, Math.min(100, Number(ctxMatch[1]))) : undefined;
  const tps = tpsMatch && Number.isFinite(Number(tpsMatch[1])) ? Number(tpsMatch[1]) : undefined;
  const cacheHitPct = cacheMatch ? Math.max(0, Math.min(100, Number(cacheMatch[1]))) : undefined;
  const teamActive = DSH_TEAM_MARKER_RE.test(text);

  const rawMatchedModel = modelMatch?.[1]?.toLowerCase();
  const safeModel = rawMatchedModel && !DSH_FILE_EXT_RE.test(rawMatchedModel) ? rawMatchedModel : undefined;

  return {
    isDshTui,
    ...(profile ? { profile } : {}),
    ...(safeModel ? { model: safeModel } : {}),
    ...(effortMatch ? { thinkingLevel: (effortMatch[1] ?? effortMatch[2] ?? "").toLowerCase() } : {}),
    ...(contextPct !== undefined && Number.isFinite(contextPct) ? { contextPct } : {}),
    ...(tps !== undefined ? { tps } : {}),
    ...(cacheHitPct !== undefined && Number.isFinite(cacheHitPct) ? { cacheHitPct } : {}),
    ...(teamActive ? { teamActive } : {}),
  };
}

export const dshHarnessAdapter: HarnessModuleAdapter = {
  id: "dsh",
  displayName: "DeepSeek Harness",
  subagentParadigm: "team",
  subagentUnitLabel: "编队成员",
  subagentTriggerPrefix: "编队",
  subagentPanelTitle: "DeepSeek Harness 编队",
  coordinatorLabel: "主会话 · Harness",
  activeStatusLabel: "执行中",
  hasNativeSubagents: true,

  detectSpecialModes(
    agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents">,
    subs: readonly SubSession[] = [],
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [
      {
        id: "dsh-tui",
        label: "DSH-TUI",
        title: "DeepSeek Harness TUI 模式（支持上下文条、TPS、缓存命中与原生编队）",
        tone: "sky",
      },
    ];
    const subCount = Math.max(agent.subagents ?? 0, subs.length);
    if (subCount > 0) {
      badges.push({
        id: "dsh-team",
        label: `编队 ${subCount}`,
        title: "DeepSeek Harness 原生编队子会话",
        tone: "lav",
      });
    }
    return badges;
  },

  classifyWorkerRole(sub: Pick<SubSession, "key" | "title" | "role" | "preview">) {
    const raw = `${sub.role ?? ""} ${sub.title ?? ""}`.toLowerCase();
    if (/review|audit|qa|test/.test(raw)) return { roleLabel: "验收", roleTone: "warn" as const };
    if (/research|search|read/.test(raw)) return { roleLabel: "调研", roleTone: "lav" as const };
    if (/code|dev|fix|build/.test(raw)) return { roleLabel: "编队", roleTone: "sky" as const };
    return { roleLabel: "编队", roleTone: "sky" as const };
  },
};
