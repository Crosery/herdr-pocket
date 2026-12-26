import type { AgentModelOption } from "@herdr-pocket/protocol";

/** Same model-selector length and context grammar as the wire model metadata. */
export const MAX_LAUNCH_MODEL_CHARS = 120;
const contextTag = String.raw`\[\d+(?:\.\d+)?[kmg]\]`;
const CONTEXT_SUFFIX = new RegExp(contextTag + "$", "i");
export const SAFE_RESOLVED_MODEL_ID_RE = new RegExp(
  `^(?=.{1,${MAX_LAUNCH_MODEL_CHARS}}$)[a-z0-9][a-z0-9._/:@+-]*(?:${contextTag})?$`, "i",
);

export function stripModelContextTag(id: string): string {
  return id.replace(CONTEXT_SUFFIX, "");
}

export function isSafeLaunchModelId(launcher: string, id: string): boolean {
  return (launcher === "claude" || !id.includes("[")) && SAFE_RESOLVED_MODEL_ID_RE.test(id);
}

/** After exact IDs and exact provider leaves, a cached provider/base[1m]
 * must not redirect a request for base to that provider or larger context. */
export function hasClaudeContextVariant(key: string, catalog: readonly AgentModelOption[]): boolean {
  return catalog.some(({ id }) => {
    const leaf = id.slice(id.lastIndexOf("/") + 1);
    return CONTEXT_SUFFIX.test(leaf) && stripModelContextTag(leaf).toLowerCase() === key;
  });
}
