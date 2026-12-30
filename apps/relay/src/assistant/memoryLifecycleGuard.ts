/**
 * Memory Full-Lifecycle Authorization, Scope Resolution, Outcome Verification,
 * Superseded-Evolution Purging, and Direct-Bot Memory Claim Guard.
 *
 * Single source of truth for five structural memory invariants:
 *   1. Fact-Specific Resurrection Permission: explicitly asking to remember fact B
 *      NEVER authorizes resurrecting an unrelated previously forgotten fact A.
 *   2. Explicit Project-Scoped Memory: phrases like "只在画室项目记住..." bind to
 *      `project:<spaceName>` even when `temporal_kind` is omitted (default preference).
 *   3. Honest Tool-Outcome Reply Guard: when `remember_about_user` / `update_memory` /
 *      `forget_about_user` / `memory_rule_upsert` rejects or finds no match, the final
 *      reply MUST NEVER claim "已记住 / 已经忘记了".
 *   4. Superseded-Evolution Forgetting: forgetting a superseded keyword strips matching
 *      `evolution[].previousFact` entries and records dismissals while keeping the current fact.
 *   5. Direct Collaboration Anti-False-Claim: when a direct bot room has no cross-topic
 *      memory write tool, never let the bot claim "我记住了。" across topics.
 */
import type { AssistantMemoryEvolution, AssistantMemorySource } from "@herdr-pocket/protocol";
import { projectMemoryScope } from "./memoryMetadata.ts";
import { computeSemanticOverlap } from "./memoryPolicy.ts";

export interface MemoryToolOutcomeRecord {
  readonly toolName: string;
  readonly ok: boolean;
  readonly output: string;
  readonly fact?: string;
}

const MEMORY_OUTCOME_TOOL_NAMES = new Set([
  "remember_about_user",
  "update_memory",
  "forget_about_user",
  "memory_rule_upsert",
  "memory_profile_upsert",
]);

/** Leading negation or forget intent that MUST NEVER count as explicit remember authorization. */
const NEGATED_REMEMBER_PREFIX_RE =
  /^\s*(?:请|麻烦|帮我|你|现在|务必|一定|以后|先|暂时|\s)*(?:不要|别再|别|不用|不必|禁止|停止|取消)(?:再)?(?:记住|记下|记牢|记|保存|写入)/i;

/** Explicit affirmative owner remember directive prefix (including project-scoped lead-ins). */
const EXPLICIT_REMEMBER_PREFIX_RE =
  /^(?:(?:请|麻烦|帮我|你|再|重新|现在|把这条|务必|一定要|要|\s)|(?:(?:只在|仅在|只对|仅对|仅限)[^\s，,。；;:：]{1,20}))*(?:记住|记下|记牢|记一下|记到|存入记忆)(?:[：:，,\s]*)|^(?:please\s+)?remember\b[:,\s]*/i;

/** Explicit project-only scoping language in the owner's turn query. */
const PROJECT_ONLY_SCOPE_RE =
  /(?:(?:只|仅)(?:在|对|限|适用于|用于)[^\n，,。；;]{1,20}(?:项目|仓库|工作区|空间)|(?:这个|本|当前)项目(?:里|中|内)?(?:有效|生效|专用|记住|使用)|(?:only\s+(?:in|for)\s+this\s+project|project[- ]only))/i;

const WRITE_SUCCESS_CLAIM_RE =
  /(?:(?:我|已经|已)(?:帮你|替你|为你)?(?:记住|记下|记牢|记下来|保存|写入|更新|记录)|记住了|记下来了|已记住|已记下|已保存|已更新|好的[，,。！!]?\s*(?:我)?(?:已)?记[住下])/u;

const FORGET_SUCCESS_CLAIM_RE =
  /(?:(?:我|已经|已)(?:帮你|替你|为你)?(?:忘掉|忘记|删除|清理|移除了?)|忘掉了|忘记了|删掉了|已忘掉|已忘记|已删除)/u;

const DIRECT_MEMORY_REQUEST_RE =
  /(?:记住|记下|记牢|存入记忆|写入记忆|忘掉|忘记|删除记忆|请记住|帮我记)/u;

const DIRECT_MEMORY_SUCCESS_CLAIM_RE =
  /(?:(?:我|已经|已)(?:帮你|替你|为你)?(?:记住|记下|记牢|记下来|保存|写入|存好|更新|忘掉|忘记|删掉)|记住了|记下来了|已记住|已记下|已忘掉|已经忘了)/u;

const FORGET_NO_MATCH_OUTPUT_RE = /(?:没找到对应的记忆条目|未找到|没有找到)/;

function normalizeForMatch(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[。.!！?？]+$/u, "");
}

/**
 * Checks whether `userQuery` explicitly authorizes writing/re-adding memory.
 * When `fact` is provided, permission is strictly fact-specific: authorizing a new fact
 * NEVER unlocks resurrection of an unrelated previously forgotten fact.
 */
export function explicitMemoryRequestForFact(userQuery: string | undefined, fact?: string): boolean {
  const text = userQuery?.trim() ?? "";
  if (!text) return false;
  if (NEGATED_REMEMBER_PREFIX_RE.test(text)) return false;
  const match = EXPLICIT_REMEMBER_PREFIX_RE.exec(text);
  if (!match) return false;
  if (fact === undefined) return true;

  const normFact = normalizeForMatch(fact);
  if (!normFact) return false;
  const bodyRaw = text.slice(match[0].length).trim();
  const normBody = normalizeForMatch(bodyRaw);
  const normFull = normalizeForMatch(text);
  if (!normBody) return false;

  if (normBody.includes(normFact) || normFull.includes(normFact)) return true;
  if (normBody.length >= 4 && normFact.includes(normBody)) return true;

  const overlap = computeSemanticOverlap(normBody, normFact);
  if (overlap.conflictingIdentifiers) return false;
  return overlap.sharedCount >= 2 && (overlap.containment >= 0.45 || overlap.jaccard >= 0.3);
}

/**
 * Resolves an explicit project memory scope (`project:<spaceName>`) when the user's
 * turn query explicitly scopes the fact to the current project (e.g. "只在画室项目记住...").
 */
export function resolveTurnExplicitMemoryScope(
  userQuery: string | undefined,
  source?: AssistantMemorySource,
): string | undefined {
  const text = userQuery?.trim() ?? "";
  const spaceName = source?.spaceName?.trim() ?? "";
  if (!text || !spaceName) return undefined;
  if (!PROJECT_ONLY_SCOPE_RE.test(text)) return undefined;
  try {
    return projectMemoryScope(spaceName);
  } catch {
    return undefined;
  }
}

export function isMemoryOutcomeToolName(toolName: string): boolean {
  return MEMORY_OUTCOME_TOOL_NAMES.has(toolName);
}

/**
 * Code-enforced post-turn reply guard preventing false memory success claims when a
 * memory write/update/forget tool failed or found no matching entry in the current turn.
 */
export function resolveMemoryOutcomeReplyGuard(
  replyText: string,
  records?: readonly MemoryToolOutcomeRecord[],
): string | null {
  if (!records?.length) return null;
  const cleanReply = replyText.trim();
  if (!cleanReply) return null;

  const writeRecords = records.filter((r) => r.toolName !== "forget_about_user");
  const rejectedWrites = writeRecords.filter((r) => !r.ok);
  const succeededWrites = writeRecords.filter((r) => r.ok);
  const hasUnrecoveredWriteRejection = rejectedWrites.some((rej) => {
    const rejKey = rej.fact ? normalizeForMatch(rej.fact) : "";
    if (!rejKey) return succeededWrites.length === 0;
    return !succeededWrites.some((ok) => ok.fact && normalizeForMatch(ok.fact) === rejKey);
  });

  if (hasUnrecoveredWriteRejection && WRITE_SUCCESS_CLAIM_RE.test(cleanReply)) {
    return "这条记忆已被你删除或未通过写入校验，本次没有写入长期记忆。";
  }

  const forgetRecords = records.filter((r) => r.toolName === "forget_about_user");
  if (forgetRecords.length > 0) {
    const anyForgetSucceeded = forgetRecords.some((r) => r.ok && !FORGET_NO_MATCH_OUTPUT_RE.test(r.output));
    if (!anyForgetSucceeded && FORGET_SUCCESS_CLAIM_RE.test(cleanReply)) {
      return "未找到对应的记忆条目，因此本次没有执行删除。";
    }
  }

  return null;
}

/**
 * Splits a memory node's evolution trail into kept vs query-matched entries for
 * targeted purging of a forgotten superseded preference/word.
 */
export function partitionEvolutionByQuery(
  evolution: readonly AssistantMemoryEvolution[] | undefined,
  queryLower: string,
): { kept: AssistantMemoryEvolution[]; purged: AssistantMemoryEvolution[] } {
  if (!evolution?.length || !queryLower) {
    return { kept: evolution ? [...evolution] : [], purged: [] };
  }
  const kept: AssistantMemoryEvolution[] = [];
  const purged: AssistantMemoryEvolution[] = [];
  for (const entry of evolution) {
    if (entry.previousFact.toLowerCase().includes(queryLower)) {
      purged.push(entry);
    } else {
      kept.push(entry);
    }
  }
  return { kept, purged };
}

/**
 * Guards direct collaboration bot replies when no persistent memory-write tool is
 * available in the room, blocking false "我记住了。" claims that vanish on new topics.
 */
export function guardDirectBotUnbackedMemoryClaim(input: {
  question: string;
  answer: string;
  hasMemoryWriteTool: boolean;
}): string {
  if (input.hasMemoryWriteTool) return input.answer;
  const q = input.question.trim();
  const a = input.answer.trim();
  if (!q || !a) return input.answer;
  if (!DIRECT_MEMORY_REQUEST_RE.test(q)) return input.answer;
  if (!DIRECT_MEMORY_SUCCESS_CLAIM_RE.test(a)) return input.answer;
  return "当前协作助理直聊没有长期记忆写入工具，我只能在当前话题内参考这条信息，换新话题后不会自动保留。如需跨话题长期生效，请直接编辑该协作助理的资料记忆，或在主助理对话中记录。";
}
