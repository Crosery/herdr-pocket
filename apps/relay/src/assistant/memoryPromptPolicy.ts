import type { AssistantMemoryNode, AssistantMemorySource } from "@herdr-pocket/protocol";
import { ConfigError } from "./configstore.ts";
import type { MemoryMeshStore } from "./memoryStore.ts";
import { inMemoryScope, isActiveMemory, memoryScope, projectMemoryScope } from "./memoryMetadata.ts";
import type { StructuredMemoryStore } from "./structuredMemory.ts";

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

export function explicitMemoryRequest(userQuery: string | undefined): boolean {
  const text = userQuery?.trim() ?? "";
  return /^(?:请|麻烦|帮我|你|再|重新|现在|把这条|务必|一定要|要|\s)*(?:记住|记下|记牢|记一下|记到|存入记忆)|^(?:please\s+)?remember\b/i.test(
    text,
  );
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
  const nodes = mesh.list({ scopes, nowMs }).nodes;
  const matches = direct
    ? [direct]
    : byId
    ? []
    : nodes.filter((n) => n.id.toLowerCase() === key.toLowerCase() || n.fact.toLowerCase().includes(key.toLowerCase()));
  for (const n of matches) if (memoryScope(n) === "global") globalFacts.add(memoryFactKey(n.fact));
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
  }
  for (const node of nodes) {
    if (memoryScope(node) !== "global" || !globalFacts.has(memoryFactKey(node.fact)) || matchedIds.has(node.id))
      continue;
    mesh.forgetByQuery(node.id, { nowMs, scopes });
    mark("global", node.fact);
  }
  for (const entry of entries) {
    if (!globalFacts.has(memoryFactKey(entry.content))) continue;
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
