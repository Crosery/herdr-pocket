import type { Agent, SubSession } from "../index.ts";
import type { HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

const SWARM_ROLE_RULES: ReadonlyArray<{
  pattern: RegExp;
  label: string;
  tone: "lav" | "sky" | "mint" | "pink" | "warn";
}> = [
  { pattern: /\b(?:monitor|watchdog|whip|patrol|guard)\b/i, label: "巡检", tone: "warn" },
  { pattern: /\b(?:verify|verifier|audit|qa|test|check)\b/i, label: "质检", tone: "warn" },
  { pattern: /\b(?:arch|anchor|design|ui|ux|spec|plan)\b/i, label: "架构", tone: "lav" },
  { pattern: /\b(?:research|explore|reader|survey|scout)\b/i, label: "侦察", tone: "sky" },
  { pattern: /\b(?:dev|code|coder|build|builder|fix|worker|impl)\b/i, label: "工蜂", tone: "mint" },
  { pattern: /\b(?:webhook|watcher|sync|relay|ops|deploy)\b/i, label: "联络", tone: "sky" },
  { pattern: /\b(?:image|media|visual|gen)\b/i, label: "视觉", tone: "pink" },
];

const SWARM_ROSTER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,28}$/;

export function isSwarmWorkerSub(sub: Pick<SubSession, "title" | "role" | "harness">): boolean {
  const title = (sub.title ?? "").trim();
  const role = (sub.role ?? "").trim();
  if (role && SWARM_ROSTER_SLUG_RE.test(role) && role !== "self" && role !== "subagent") {
    return true;
  }
  if (title && SWARM_ROSTER_SLUG_RE.test(title) && title !== "self" && title !== "subagent") {
    return true;
  }
  return false;
}

export const antigravityHarnessAdapter: HarnessModuleAdapter = {
  id: "antigravity",
  displayName: "Antigravity",
  subagentParadigm: "hive",
  subagentUnitLabel: "工蜂",
  subagentTriggerPrefix: "蜂群",
  subagentPanelTitle: "Antigravity 工蜂群",
  coordinatorLabel: "蜂王 · Coordinator",
  activeStatusLabel: "作业中",
  hasNativeSubagents: true,

  detectSpecialModes(
    agent: Pick<Agent, "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagentCount">,
    subs: readonly SubSession[] = [],
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [];
    const subCount = Math.max(agent.subagentCount ?? 0, subs.length);
    const hasRosterWorkers = subs.some((s) => isSwarmWorkerSub(s));
    if (subCount > 0 || hasRosterWorkers) {
      const activeCount = subs.filter((s) => s.status === "working").length;
      badges.push({
        id: "agy-swarm",
        label: activeCount > 0 ? `蜂群 ${activeCount}/${subCount}` : `蜂群 ${subCount}`,
        title: "Antigravity /swarm 多工蜂并行协作模式",
        tone: "hive",
      });
    }
    return badges;
  },

  classifyWorkerRole(sub: Pick<SubSession, "key" | "title" | "role" | "preview">) {
    const haystack = `${sub.role ?? ""} ${sub.title ?? ""}`.trim();
    if (!haystack) return { roleLabel: "工蜂", roleTone: "mint" as const };
    for (const rule of SWARM_ROLE_RULES) {
      if (rule.pattern.test(haystack)) {
        return { roleLabel: rule.label, roleTone: rule.tone };
      }
    }
    return { roleLabel: "工蜂", roleTone: "mint" as const };
  },
};
