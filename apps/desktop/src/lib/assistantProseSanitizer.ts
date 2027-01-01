/**
 * Frontend defense-in-depth sanitizer for main assistant chat bubbles.
 *
 * Reuses the canonical `@herdr-pocket/protocol` `stripRawToolCallJson` purifier so
 * even legacy persisted items or unexpected raw `{"tool_calls":[...]}` fragments
 * can never render raw JSON to the user in `AssistantView`.
 */
import { stripRawToolCallJson } from "@herdr-pocket/protocol";

export const SANITIZED_TOOL_CALL_ONLY_PLACEHOLDER =
  "（已拦截未执行的内部工具调用指令）";

export function sanitizeAssistantBubbleText(
  raw: string,
  opts?: { streaming?: boolean },
): string {
  if (!raw) return "";
  const stripped = stripRawToolCallJson(raw);
  if (!stripped.strippedToolCall) return raw;
  if (stripped.text.trim()) return stripped.text;
  return opts?.streaming ? "" : SANITIZED_TOOL_CALL_ONLY_PLACEHOLDER;
}
