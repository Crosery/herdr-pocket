import type { AssistantMemoryNode, AssistantMemorySource } from "@herdr-pocket/protocol";
import { ConfigError } from "./configContract.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import { inMemoryScope, isActiveMemory, memoryScope, projectMemoryScope } from "./memoryMetadata.ts";
import {
  explicitMemoryRequestForFact,
  isMemoryOutcomeToolName,
  resolveMemoryOutcomeReplyGuard,
  resolveTurnExplicitMemoryScope,
  type MemoryToolOutcomeRecord,
} from "./memoryLifecycleGuard.ts";
import type { StructuredMemoryStore } from "./structuredMemory.ts";

export {
  isMemoryOutcomeToolName,
  resolveMemoryOutcomeReplyGuard,
  resolveTurnExplicitMemoryScope,
  type MemoryToolOutcomeRecord,
};

/** Only actual workspace metadata grants access to a scoped partition; never interpret a model argument as a scope. */
export function turnMemoryScopes(source?: AssistantMemorySource): string[] {
  const scopes = ["global"];
  // A terminal key is provenance, not authority to read a private bot partition.
  if (source?.spaceName?.trim()) {
    try {
      scopes.push(projectMemoryScope(source.spaceName));
    } catch {
      /* malformed source: no project access */
    }
  }
  return scopes;
}

export function withActiveProject(source: AssistantMemorySource | undefined, project: string | null) {
  if (!source || !project || source.spaceName || (source.kind !== "chat" && source.kind !== "voice")) return source;
  return { ...source, spaceName: project };
}

export function canUseTurnMemory(node: AssistantMemoryNode | undefined | null, source?: AssistantMemorySource) {
  return !!node && isActiveMemory(node, turnMemoryScopes(source));
}

export function explicitMemoryRequest(userQuery: string | undefined, fact?: string): boolean {
  return explicitMemoryRequestForFact(userQuery, fact);
}

/**
 * Keeps standalone `owner_rules` in `StructuredMemoryStore` synchronized when a global
 * mesh fact evolves (e.g. via `update_memory` or canonical `topicKey` evolution) so no
 * stale standalone rule for the superseded fact survives alongside the updated memory.
 */
export function syncStructuredRulesOnFactChange(
  structured: StructuredMemoryStore,
  opts: { previousFact: string; nextFact: string; topicKey?: string; scope?: string },
): number {
  if (opts.scope && opts.scope !== "global") return 0;
  const prevKey = memoryFactKey(opts.previousFact);
  const nextKey = memoryFactKey(opts.nextFact);
  if (!prevKey || !nextKey || prevKey === nextKey) return 0;
  const topicKeyLower = opts.topicKey?.trim().toLowerCase();
  const rules = structured.list({ tier: "owner_rules" });
  let alreadyHasNext = rules.some((r) => memoryFactKey(r.content) === nextKey);
  let touched = 0;
  for (const rule of rules) {
    const contentKey = memoryFactKey(rule.content);
    const matchesOld =
      contentKey === prevKey ||
      (Boolean(topicKeyLower) && rule.key.toLowerCase() === topicKeyLower && contentKey !== nextKey);
    if (!matchesOld) continue;
    if (alreadyHasNext) {
      if (structured.delete(rule.id)) touched += 1;
    } else if (structured.replaceEntryContent(rule.id, opts.nextFact)) {
      alreadyHasNext = true;
      touched += 1;
    }
  }
  return touched;
}

export function memoryFactKey(fact: string): string {
  // Preserve punctuation inside identifiers (for example, different tool names).
  return fact
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/[。.!！]+$/u, "");
}

/** Keep whole facts only. The core has a 3K-token envelope; recall and project context share a separate 2K. */
export const STATIC_MEMORY_BYTES = 12 * 1024;
export const TURN_MEMORY_BYTES = 8 * 1024;

export function fitMemoryLines(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  const result: string[] = [];
  for (const line of text.split("\n")) {
    const cost = Buffer.byteLength(line) + (result.length ? 1 : 0);
    if (cost > bytes) break;
    result.push(line);
    bytes -= cost;
  }
  return result.join("\n");
}

/** User forgetting applies to both stores. Erase structured copies and retain only the mesh suppression signature. */
export function forgetAcrossStores(
  mesh: MemoryMeshStore,
  structured: StructuredMemoryStore,
  query: string,
  nowMs: number,
  scopes?: readonly string[],
): number {
  const key = query.trim();
  if (!key) return 0;
  const direct = mesh.get(key, nowMs);
  if (direct && !inMemoryScope(direct, scopes)) return 0;
  // A structured key or technical id is an exact reference, not a keyword in another scope.
  const entries =
    (!scopes || scopes.includes("global")) && (!direct || memoryScope(direct) === "global")
      ? structured.list({ includeArchived: true })
      : [];
  const byId = !direct && entries.find((e) => e.id === key || e.key === key);
  const globalFacts = new Set<string>();
  const matchedTopicKeys = new Set<string>();
  const nodes = mesh.list({ scopes, nowMs }).nodes;
  const matches = direct
    ? [direct]
    : byId
    ? []
    : nodes.filter((n) => n.id.toLowerCase() === key.toLowerCase() || n.fact.toLowerCase().includes(key.toLowerCase()));
  for (const n of matches) {
    if (memoryScope(n) === "global") {
      globalFacts.add(memoryFactKey(n.fact));
      for (const evo of n.evolution ?? []) globalFacts.add(memoryFactKey(evo.previousFact));
      if (n.topicKey?.trim()) matchedTopicKeys.add(n.topicKey.trim().toLowerCase());
    }
  }
  if (byId) globalFacts.add(memoryFactKey(byId.content));
  if (!direct && !byId)
    for (const entry of entries) {
      if (entry.content.toLowerCase().includes(key.toLowerCase())) globalFacts.add(memoryFactKey(entry.content));
    }
  const matchedIds = new Set(matches.map((node) => node.id));
  const removed = new Set<string>();
  const mark = (scope: string, fact: string) => removed.add(JSON.stringify([scope, memoryFactKey(fact)]));
  if (matches.length) {
    mesh.forgetByQuery(key, { nowMs, scopes });
    for (const node of matches) mark(memoryScope(node), node.fact);
  } else if (!byId) {
    // Keyword may match a superseded `evolution[].previousFact` on a surviving node (e.g. forgetting old color while keeping updated fact).
    const evoForget = mesh.forgetByQuery(key, { nowMs, scopes });
    if (evoForget.removed > 0) {
      for (let i = 0; i < evoForget.removed; i += 1) removed.add(`evo:${i}:${key.toLowerCase()}`);
    }
  }
  for (const node of nodes) {
    if (memoryScope(node) !== "global" || !globalFacts.has(memoryFactKey(node.fact)) || matchedIds.has(node.id))
      continue;
    mesh.forgetByQuery(node.id, { nowMs, scopes });
    mark("global", node.fact);
  }
  for (const entry of entries) {
    const matchesFact = globalFacts.has(memoryFactKey(entry.content));
    const matchesRuleTopic = entry.tier === "owner_rules" && matchedTopicKeys.has(entry.key.toLowerCase());
    if (!matchesFact && !matchesRuleTopic) continue;
    if (!mesh.isForgotten(entry.content, "global")) mesh.rememberForgotten(entry.content, "global", nowMs);
    if (structured.delete(entry.id)) mark("global", entry.content);
  }
  return removed.size;
}

/** The viewer endpoint only accepts an actual node id; never degrade a stale DELETE to substring matching. */
export function forgetViewerMemory(
  mesh: MemoryMeshStore,
  structured: StructuredMemoryStore,
  id: string,
  nowMs: number,
) {
  if (!mesh.get(id, nowMs)) throw new ConfigError(404, "not_found", "没有找到这条记忆");
  forgetAcrossStores(mesh, structured, id, nowMs);
  return { ok: true as const, removedId: id, stats: mesh.stats(nowMs) };
}
