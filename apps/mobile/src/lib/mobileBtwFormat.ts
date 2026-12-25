/**
 * Pure formatting helpers for Mobile `/btw` side-question context assembly.
 */
import type { ConvEvent } from "@herdr-pocket/protocol";

const BTW_DEFAULT_MAX_CHARS = 40_000;
const BTW_MESSAGE_CLIP_CHARS = 4_000;
const BTW_TOOL_DETAIL_CLIP_CHARS = 300;
const BTW_DEFAULT_TAIL_LINES = 180;
const MS_PER_SECOND = 1_000;

export function formatBtwDuration(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < MS_PER_SECOND) return `${Math.round(ms)}ms`;
  return `${(ms / MS_PER_SECOND).toFixed(1)}s`;
}

export function clipBtwText(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

export function formatMobileBtwTranscript(
  events: readonly ConvEvent[],
  maxChars = BTW_DEFAULT_MAX_CHARS,
): string {
  const lines: string[] = [];
  for (const ev of events) {
    if (ev.partial) continue;
    if (ev.kind === "user_message" && !ev.synthetic && ev.text?.trim()) {
      lines.push(`USER: ${clipBtwText(ev.text, BTW_MESSAGE_CLIP_CHARS)}`);
    } else if (ev.kind === "assistant_message" && ev.text?.trim()) {
      lines.push(`ASSISTANT: ${clipBtwText(ev.text, BTW_MESSAGE_CLIP_CHARS)}`);
    } else if (ev.kind === "tool_call" && ev.name?.trim()) {
      let detail = "";
      try {
        detail = clipBtwText(
          typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input ?? ""),
          BTW_TOOL_DETAIL_CLIP_CHARS,
        );
      } catch {
        detail = "";
      }
      lines.push(detail ? `TOOL: ${ev.name} ${detail}` : `TOOL: ${ev.name}`);
    } else if (ev.kind === "tool_result" && ev.is_error) {
      lines.push("TOOL RESULT: failed");
    }
  }
  const picked: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    size += line.length + 1;
    if (size > maxChars) {
      picked.push("[earlier conversation omitted]");
      break;
    }
    picked.push(line);
  }
  return picked.reverse().join("\n");
}

export function stripMobileAnsiTail(raw: string, maxLines = BTW_DEFAULT_TAIL_LINES): string {
  if (!raw) return "";
  const clean = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
  return clean
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim().length > 0)
    .slice(-maxLines)
    .join("\n");
}
