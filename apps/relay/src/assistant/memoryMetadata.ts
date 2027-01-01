/** Model-facing meaning and lifecycle, distinct from decay, evidence and attention. */
import {
  isMemoryNodeActive, type AssistantMemoryKind, type AssistantMemoryMetadata,
  type AssistantMemoryNode, type AssistantMemoryTemporalKind, type AssistantMemoryValidity,
} from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";

type Context = AssistantMemoryMetadata & Partial<Pick<AssistantMemoryNode, "sources" | "category" | "temporalKind" | "validity">>;
type Stored = Omit<AssistantMemoryNode, "attention" | "tier">;
const TEMPORAL_BY_KIND: Readonly<Record<AssistantMemoryKind, AssistantMemoryTemporalKind>> = {
  profile: "stable_preference", preference: "stable_preference", rule: "commitment",
  fact: "current_state", reference: "understanding", procedure: "understanding", episode: "episodic",
};
const KIND_BY_TEMPORAL: Readonly<Record<AssistantMemoryTemporalKind, AssistantMemoryKind>> = {
  commitment: "rule", stable_preference: "preference", recent_pattern: "fact",
  understanding: "reference", current_state: "fact", episodic: "episode",
};

export function projectMemoryScope(key: string): string {
  const project = key.normalize("NFKC").trim().toLowerCase().replace(/^project:/, "").trim()
    .replace(/\s+/g, "-").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!project || /[\p{Cc}]/u.test(project)) throw new ConfigError(400, "bad_request", "项目记忆范围不能为空");
  return `project:${project}`;
}

export function normalizeMemoryScope(scope: string): string {
  const value = typeof scope === "string" ? scope.trim() : "";
  if (/^global$/i.test(value)) return "global";
  if (/^project:/i.test(value)) return projectMemoryScope(value);
  if (/^agent:/i.test(value) && value.slice("agent:".length).trim() && !/[\p{Cc}]/u.test(value)) {
    // Opaque bot identifiers are case sensitive.
    return "agent:" + value.slice("agent:".length).trim();
  }
  throw new ConfigError(400, "bad_request", "无效的记忆作用域");
}

export function memoryKind(node: Context): AssistantMemoryKind {
  if (node.memoryKind !== undefined) {
    if (!Object.hasOwn(TEMPORAL_BY_KIND, node.memoryKind)) throw new ConfigError(400, "bad_request", "无效的记忆语义类型");
    return node.memoryKind;
  }
  const category = node.category?.trim().toLowerCase();
  if (category && /^(?:规则|约定|红线|原则|约束|rule)$/.test(category)) return "rule";
  if (category && /^(?:档案|身份|个人资料|称呼|profile)$/.test(category)) return "profile";
  if (category && /^(?:流程|工作流|步骤|procedure)$/.test(category)) return "procedure";
  if (node.temporalKind) return KIND_BY_TEMPORAL[node.temporalKind];
  if (node.sources?.some(s => s.kind === "agent_turn" || s.kind === "calendar_task")) return "fact";
  return "preference";
}

const EXPLICIT_PROJECT_ONLY_EXCERPT_RE =
  /(?:(?:只|仅)(?:在|对|限|适用于|用于)[^\n，,。；;]{1,20}(?:项目|仓库|工作区|空间)|(?:这个|本|当前)项目(?:里|中|内)?(?:有效|生效|专用|记住|使用)|(?:only\s+(?:in|for)\s+this\s+project|project[- ]only))/i;

export function memoryScope(node: Context): string {
  if (node.scope !== undefined) return normalizeMemoryScope(node.scope);
  const explicitProject = node.sources?.find(
    (s) => Boolean(s.spaceName?.trim()) && Boolean(s.excerpt?.trim()) && EXPLICIT_PROJECT_ONLY_EXCERPT_RE.test(s.excerpt!),
  )?.spaceName;
  if (explicitProject) return projectMemoryScope(explicitProject);
  if (["profile", "preference", "rule"].includes(memoryKind(node))) return "global";
  const project = node.sources?.find(s => s.spaceName?.trim())?.spaceName;
  if (project) return projectMemoryScope(project);
  // A legacy agentKey identifies a source terminal, not the bot that owns the memory.
  // Bot-private material must carry its authenticated agent:<botId> explicitly.
  return "global";
}

export function inMemoryScope(node: Context, scopes?: readonly string[]): boolean {
  return !scopes || scopes.some(scope => normalizeMemoryScope(scope) === memoryScope(node));
}

export function isActiveMemory(node: Stored, scopes?: readonly string[]): boolean {
  return isMemoryNodeActive(node) && inMemoryScope(node, scopes);
}

export function isSilentMemoryRule(node: Stored): boolean {
  return isActiveMemory(node) && node.validity !== "disputed" &&
    (node.pinned || (memoryKind(node) === "rule" && (node.authority === "owner" || node.authority === "assistant")));
}

/** Preserve a supplied decay class: V2 snapshots and commitments need not share the same half-life as an inferred default. */
export function resolveMemoryMetadata(node: Context) {
  const kind = memoryKind(node);
  const status = node.memoryStatus ?? (node.validity === "historical" || node.supersededBy ? "superseded" : "active");
  if (!["active", "candidate", "superseded", "forgotten"].includes(status)) {
    throw new ConfigError(400, "bad_request", "无效的记忆生命周期");
  }
  const archived = status === "superseded" || status === "forgotten";
  const validity: AssistantMemoryValidity = archived ? "historical" : status === "candidate" ? "needs_review"
    : node.validity === "historical" || node.validity === undefined ? "current" : node.validity;
  return {
    scope: memoryScope(node), memoryKind: kind, memoryStatus: status, validity,
    temporalKind: node.temporalKind ?? TEMPORAL_BY_KIND[kind],
    ...(status === "superseded" && node.supersededBy ? { supersededBy: node.supersededBy } : {}),
  };
}
