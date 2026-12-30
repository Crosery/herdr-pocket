/**
 * A small ring of this computer's own log lines, uploaded to the relay in
 * batches (`log` frames) so the person running the relay can see what went
 * wrong here. Never tokens: lines are redacted before they are kept.
 */
import { clipCodePoints as clipChars, type ClientLogEntry, type LogLevel } from "@herdr-pocket/protocol";

/** Maximum recursion depth when redacting nested structured log `data` fields. */
const LOG_DATA_REDACT_MAX_DEPTH = 4;

export function redactLine(s: string): string {
  return s
    // URL-encoded home paths (%2FUsers%2F<user>, %2Fhome%2F<user>, C%3A%5CUsers%5C<user>, double-encoded %252F/%255C)
    .replace(/%252[fF](?:Users|home)%252[fF](?:(?!%252[fF])[^&\s"'`/?#])+/g, "~")
    .replace(/[A-Za-z](?:%253[aA]|%3[aA]|:)%255[cC]Users%255[cC](?:(?!%255[cC])[^&\s"'`/?#])+/g, "~")
    .replace(/%2[fF](?:Users|home)%2[fF](?:(?!%2[fF])[^&\s"'`/?#])+/g, "~")
    .replace(/[A-Za-z](?:%3[aA]|:)(?:%5[cC]|%2[fF])Users(?:%5[cC]|%2[fF])(?:(?!%5[cC]|%2[fF])[^&\s"'`/?#])+/g, "~")
    // Plaintext macOS, Linux, and Windows home paths (forward and backslash forms)
    .replace(/\/Users\/[^/\s"'`?#&]+/g, "~")
    .replace(/\/home\/[^/\s"'`?#&]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`?#&]+/g, "~")
    .replace(/[A-Za-z]:\/Users\/[^/\s"'`?#&]+/g, "~")
    // Credentials & tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\bhp_[A-Za-z0-9_-]{8,}/g, "hp_***")
    .replace(/\bsk[-_](?:ant-)?[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***")
    .replace(/\b(?:gh[pousr]|github_pat|xox[baprs])_[0-9A-Za-z_-]{8,}/gi, "***")
    .replace(/\bxox[baprs]-[0-9A-Za-z_-]{8,}/gi, "***")
    .replace(/([?&](?:token|ticket|key|api_?key|secret|password|auth|sig|signature)=)[^&\s"']+/gi, "$1***");
}

function redactDataValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return clipChars(redactLine(value), 500);
  if (depth >= LOG_DATA_REDACT_MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactDataValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = redactDataValue(v, depth + 1);
  }
  return out;
}

export { clipChars };

/** Level of a plain log line, from its words. */
export function levelOf(line: string): LogLevel {
  if (/\b(error|exception|crash)\b|失败|出错/i.test(line)) return "error";
  if (/\b(fail(ed|ure)?|rejected|refused|timeout|stopped answering|retrying|disconnected|revoked|removed|✗)\b/i.test(line)) return "warn";
  return "info";
}

export class LogBuffer {
  private items: ClientLogEntry[] = [];
  private max: number;
  dropped = 0;

  constructor(max = 500) {
    this.max = max;
  }

  get size(): number {
    return this.items.length;
  }

  push(level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>): void {
    let packed: Record<string, unknown> | undefined;
    if (data) {
      packed = {};
      for (const [k, v] of Object.entries(data)) if (v !== undefined) packed[k] = redactDataValue(v, 0);
    }
    this.items.push({ ts: Date.now(), level, kind, msg: clipChars(redactLine(msg.replace(/\s+/g, " ").trim()), 500), data: packed });
    if (this.items.length > this.max) {
      this.dropped += this.items.length - this.max;
      this.items.splice(0, this.items.length - this.max);
    }
  }

  /** The oldest `n` lines, removed from the ring. */
  take(n = 200): ClientLogEntry[] {
    return this.items.splice(0, n);
  }

  /** Puts lines back in front (a send that could not go out). */
  putBack(entries: ClientLogEntry[]): void {
    this.items.unshift(...entries);
    if (this.items.length > this.max) this.items.splice(this.max);
  }
}
