import { canonicalUnifloHarnessId } from "../harnessRegistry.ts";
import type { Agent } from "../agentIdentity.ts";
import type { SubSession, SubSessionKind } from "../sessionContracts.ts";
import type { HarnessModeBadge, HarnessModuleAdapter } from "./types.ts";

/** Strict Antigravity Swarm worker roster slug (`^[a-z0-9][a-z0-9_-]{0,23}$`), blocking reserved targets. */
export const SWARM_ROSTER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Validates a swarm worker roster slug and explicitly blocks `@all` / `coordinator` / `coordinator-*` spoofing. */
export function sanitizeSwarmRosterName(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (!clean || !SWARM_ROSTER_NAME_RE.test(clean)) return null;
  if (clean === "all" || clean === "coordinator" || clean.startsWith("coordinator-")) return null;
  return clean;
}

/** Explicit Antigravity Swarm worker summary / role prefix emitted for `/swarm` workers. */
const SWARM_WORKER_ROLE_RE = /^swarm\s+worker\s*\(([a-z0-9][a-z0-9_-]{0,23})\)$/i;

/** Extracts a sanitized Swarm roster name from `"Swarm Worker (<name>)"`, returning `null` otherwise. */
export function extractSwarmWorkerName(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const match = SWARM_WORKER_ROLE_RE.exec(raw.trim());
  return match?.[1] ? sanitizeSwarmRosterName(match[1]) : null;
}

/**
 * Built-in & standard `invoke_subagent` type slugs that must NEVER be mistaken for `/swarm` board
 * workers when `SubSession.kind` is absent. When `SubSession.kind` IS explicitly provided by hostd
 * (`"swarm_worker"` | `"subagent"`), that authoritative metadata ALWAYS wins.
 */
export const ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS: ReadonlySet<string> = new Set([
  "self",
  "subagent",
  "research",
  "researcher",
  "explore",
  "explorer",
  "coder",
  "code",
  "qa",
  "pm",
  "advisor",
  "strict-leader",
  "image-generator",
  "planner",
  "plan",
  "reviewer",
  "review",
  "tester",
  "test",
  "general",
  "agent",
  "task",
]);

const SUBAGENT_ROLE_DISPLAY: Readonly<Record<string, { roleLabel: string; roleTone: "lav" | "sky" | "mint" | "pink" | "warn" }>> = {
  self: { roleLabel: "子会话", roleTone: "sky" },
  subagent: { roleLabel: "子会话", roleTone: "sky" },
  research: { roleLabel: "调研", roleTone: "lav" },
  researcher: { roleLabel: "调研", roleTone: "lav" },
  explore: { roleLabel: "探索", roleTone: "sky" },
  explorer: { roleLabel: "探索", roleTone: "sky" },
  coder: { roleLabel: "编码", roleTone: "mint" },
  code: { roleLabel: "编码", roleTone: "mint" },
  qa: { roleLabel: "质检", roleTone: "warn" },
  pm: { roleLabel: "产品", roleTone: "lav" },
  advisor: { roleLabel: "顾问", roleTone: "sky" },
  "strict-leader": { roleLabel: "监督", roleTone: "warn" },
  "image-generator": { roleLabel: "生图", roleTone: "pink" },
  planner: { roleLabel: "规划", roleTone: "lav" },
  plan: { roleLabel: "规划", roleTone: "lav" },
  reviewer: { roleLabel: "审核", roleTone: "warn" },
  review: { roleLabel: "审核", roleTone: "warn" },
  tester: { roleLabel: "测试", roleTone: "sky" },
  test: { roleLabel: "测试", roleTone: "sky" },
  general: { roleLabel: "子 Agent", roleTone: "sky" },
  agent: { roleLabel: "子 Agent", roleTone: "sky" },
  task: { roleLabel: "子任务", roleTone: "mint" },
};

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

type SubKindInput = Partial<Pick<SubSession, "title" | "role" | "harness" | "kind" | "swarmRosterName">>;

/**
 * Returns true when an Antigravity child session represents a regular `invoke_subagent` subagent
 * rather than a `/swarm` board worker. Authoritative `sub.kind` always takes precedence.
 */
export function isAntigravityRegularSubagent(sub: SubKindInput): boolean {
  if (sub.kind === "subagent") return true;
  if (sub.kind === "swarm_worker") return false;
  if (sanitizeSwarmRosterName(sub.swarmRosterName)) return false;
  if (extractSwarmWorkerName(sub.role) || extractSwarmWorkerName(sub.title)) return false;

  const r = (sub.role ?? "").trim().toLowerCase();
  const t = (sub.title ?? "").trim().toLowerCase();
  if (!r && !t) return true;
  if (r && ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(r) && (!t || t === r || ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(t))) {
    return true;
  }
  if (!r && t && ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(t)) {
    return true;
  }
  return false;
}

/**
 * Single source of truth classifying a child session as `"swarm_worker"` vs `"subagent"`.
 * - Respects explicit `sub.kind` from hostd (`members.json` / `swarm` add / `invoke_subagent` metadata).
 * - Recognizes `"Swarm Worker (<name>)"` and `swarmRosterName`.
 * - Prevents Antigravity `invoke_subagent` built-in/custom subagents from being misclassified as Swarm workers.
 */
export function classifySubSessionKind(sub: SubKindInput, parentHarness?: string | null): SubSessionKind {
  if (sub.kind === "swarm_worker") return "swarm_worker";
  if (sub.kind === "subagent") return "subagent";

  const rawHarness = (sub.harness ?? "").trim() || (parentHarness ?? "").trim();
  const canonical = rawHarness ? (canonicalUnifloHarnessId(rawHarness) ?? rawHarness.toLowerCase()) : "";
  if (canonical && canonical !== "antigravity") return "subagent";

  if (sanitizeSwarmRosterName(sub.swarmRosterName)) return "swarm_worker";
  if (extractSwarmWorkerName(sub.role) || extractSwarmWorkerName(sub.title)) return "swarm_worker";
  if (isAntigravityRegularSubagent(sub)) return "subagent";

  const role = (sub.role ?? "").trim();
  const title = (sub.title ?? "").trim();
  if (role && SWARM_ROSTER_SLUG_RE.test(role) && sanitizeSwarmRosterName(role)) return "swarm_worker";
  if (title && SWARM_ROSTER_SLUG_RE.test(title) && sanitizeSwarmRosterName(title)) return "swarm_worker";
  return "subagent";
}

/**
 * Resolves the safe, authoritative Swarm roster handle for routing `@<roster>` board messages.
 * Returns `null` for all regular `invoke_subagent` subagents and for reserved/spoofed names.
 */
export function resolveAntigravitySwarmRosterName(sub: SubKindInput, parentHarness?: string | null): string | null {
  if (classifySubSessionKind(sub, parentHarness) !== "swarm_worker") return null;
  const fromExplicit = sanitizeSwarmRosterName(sub.swarmRosterName);
  if (fromExplicit) return fromExplicit;
  const fromRolePattern = extractSwarmWorkerName(sub.role) ?? extractSwarmWorkerName(sub.title);
  if (fromRolePattern) return fromRolePattern;
  const fromTitle = sanitizeSwarmRosterName(sub.title);
  if (fromTitle && (sub.kind === "swarm_worker" || !ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(fromTitle))) {
    return fromTitle;
  }
  const fromRole = sanitizeSwarmRosterName(sub.role);
  if (fromRole && (sub.kind === "swarm_worker" || !ANTIGRAVITY_BUILTIN_SUBAGENT_SLUGS.has(fromRole))) {
    return fromRole;
  }
  return null;
}

export function isSwarmWorkerSub(sub: SubKindInput): boolean {
  return classifySubSessionKind(sub, sub.harness) === "swarm_worker";
}

/** Clean, non-hive Chinese role label for regular Antigravity `invoke_subagent` children. */
export function classifySubagentRoleLabel(
  sub: Pick<SubSession, "title" | "role">,
): { roleLabel: string; roleTone: "lav" | "sky" | "mint" | "pink" | "warn" } {
  const r = (sub.role ?? "").trim().toLowerCase();
  const t = (sub.title ?? "").trim().toLowerCase();
  const matched = SUBAGENT_ROLE_DISPLAY[r] ?? SUBAGENT_ROLE_DISPLAY[t];
  if (matched) return matched;
  return { roleLabel: "子 Agent", roleTone: "sky" };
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
    agent: Pick<
      Agent,
      "harness" | "model" | "thinkingLevel" | "title" | "status" | "subagents" | "swarmWorkers" | "swarmWorkersWorking"
    >,
    subs: readonly SubSession[] = [],
  ): HarnessModeBadge[] {
    const badges: HarnessModeBadge[] = [];
    if (subs.length > 0) {
      const swarmSubs = subs.filter((s) => !isAntigravityRegularSubagent(s));
      if (swarmSubs.length > 0) {
        const activeCount = swarmSubs.filter((s) => s.status === "working").length;
        const totalSwarm =
          typeof agent.swarmWorkers === "number" ? Math.max(agent.swarmWorkers, swarmSubs.length) : swarmSubs.length;
        badges.push({
          id: "agy-swarm",
          label: activeCount > 0 ? `蜂群 ${activeCount}/${totalSwarm}` : `蜂群 ${totalSwarm}`,
          title: "Antigravity /swarm 多工蜂并行协作模式",
          tone: "hive",
        });
      }
      return badges;
    }

    if (typeof agent.swarmWorkers === "number") {
      if (agent.swarmWorkers > 0) {
        const activeCount = agent.swarmWorkersWorking ?? 0;
        badges.push({
          id: "agy-swarm",
          label: activeCount > 0 ? `蜂群 ${activeCount}/${agent.swarmWorkers}` : `蜂群 ${agent.swarmWorkers}`,
          title: "Antigravity /swarm 多工蜂并行协作模式",
          tone: "hive",
        });
      }
      return badges;
    }

    const subCount = agent.subagents ?? 0;
    if (subCount > 0) {
      badges.push({
        id: "agy-swarm",
        label: `蜂群 ${subCount}`,
        title: "Antigravity /swarm 多工蜂并行协作模式",
        tone: "hive",
      });
    }
    return badges;
  },

  classifyWorkerRole(sub: Pick<SubSession, "key" | "title" | "role" | "preview" | "kind" | "swarmRosterName">) {
    if (isAntigravityRegularSubagent(sub)) {
      return classifySubagentRoleLabel(sub);
    }
    const roster = extractSwarmWorkerName(sub.role) ?? sub.swarmRosterName ?? "";
    const haystack = `${roster} ${sub.role ?? ""} ${sub.title ?? ""}`.trim();
    if (!haystack) return { roleLabel: "工蜂", roleTone: "mint" as const };
    for (const rule of SWARM_ROLE_RULES) {
      if (rule.pattern.test(haystack)) {
        return { roleLabel: rule.label, roleTone: rule.tone };
      }
    }
    return { roleLabel: "工蜂", roleTone: "mint" as const };
  },
};
