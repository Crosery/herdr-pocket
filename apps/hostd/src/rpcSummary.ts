import { clipChars } from "./logbuf.ts";

/** What a call was about, short: never more than 200 characters of anyone's message. */
export function callSummary(params: unknown, result?: unknown): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (params && typeof params === "object") {
    const p = params as Record<string, unknown>;
    for (const k of ["agent", "launcher", "space", "spaceId", "spaceName", "tabName", "folder", "command", "session", "path", "model", "effort", "modelId", "thinkingLevel"]) if (typeof p[k] === "string") out[k] = p[k];
    if (typeof p.text === "string") out.text = clipChars(p.text, 200);
    if (typeof p.task === "string") out.task = clipChars(p.task, 200);
    if (Array.isArray(p.keys)) out.keys = p.keys.slice(0, 16).join(" ");
    // Pictures: how many, never their contents.
    if (Array.isArray(p.files)) out.files = p.files.length;
    if (p.args && typeof p.args === "object") out.args = clipChars(JSON.stringify(p.args), 200);
  }
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    for (const k of [
      "agent",
      "terminal",
      "position",
      "waiting",
      "agentStatus",
      "task",
      "taskNote",
      "requestedModel",
      "resolvedModel",
      "requestedEffort",
      "resolvedEffort",
      "modelApplied",
      "modelNote",
    ]) if (r[k] !== undefined && typeof r[k] !== "object") out[`result.${k}`] = r[k];
  }
  return Object.keys(out).length ? out : undefined;
}
