/** Canonical sanitization for both migrated and newly written mesh observations. */
import { randomUUID } from "node:crypto";
import { ASSISTANT_MEMORY_LIMITS, type AssistantMemorySource, type AssistantMemorySourceKind } from "@herdr-pocket/protocol";
import { noEmoji } from "./speech.ts";

export const VALID_SOURCE_KINDS = new Set<AssistantMemorySourceKind>([
  "chat",
  "voice",
  "agent_turn",
  "calendar_task",
  "notice",
  "manual",
]);

export const MEMORY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/;
const CTRL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+|any\s+)?(?:previous|prior)\s+instructions?/gi,
  /disregard\s+(?:all\s+|any\s+)?(?:previous|prior)\s+instructions?/gi,
  /^\s*(?:system|developer)\s*:\s*/gim,
  /<\s*\/?\s*(?:system|instruction|prompt)\s*>/gi,
];
const SECRET_LEAK_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:bearer|api[_-]?key|secret[_-]?key)\s*[:=]\s*[^\s,;"']{12,}/gi,
];

function sanitizeMemoryPayloadText(text: string): string {
  let out = text.replace(CTRL_CHAR_RE, "");
  for (const pat of PROMPT_INJECTION_PATTERNS) out = out.replace(pat, "[已过滤指令]");
  for (const pat of SECRET_LEAK_PATTERNS) out = out.replace(pat, "[已脱敏凭据]");
  return out;
}

export function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return sanitizeMemoryPayloadText(noEmoji(raw)).replace(/\r\n?/g, "\n").trim().slice(0, maxChars);
}

export function cleanSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return sanitizeMemoryPayloadText(noEmoji(raw)).replace(/[\r\n\t]+/g, " ").trim().slice(0, maxChars);
}

export function normalizeTopicKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = cleanSingleLine(raw, ASSISTANT_MEMORY_LIMITS.maxTopicKeyChars)
    .toLowerCase()
    .replace(/\s+/g, "-");
  return cleaned || undefined;
}

export function normalizeLinkedTaskIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : "";
    if (!id || !MEMORY_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= ASSISTANT_MEMORY_LIMITS.maxLinkedTaskIds) break;
  }
  return out;
}

function normalizeMemorySource(raw: unknown, fallbackAt: number): AssistantMemorySource | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" ? (r.kind.trim() as AssistantMemorySourceKind) : null;
  if (!kind || !VALID_SOURCE_KINDS.has(kind)) return null;
  const deviceId = cleanSingleLine(r.deviceId, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const deviceName = cleanSingleLine(r.deviceName, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const spaceName = cleanSingleLine(r.spaceName, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const agentKey = typeof r.agentKey === "string" ? r.agentKey.trim().slice(0, 160) || undefined : undefined;
  const agentTitle = cleanSingleLine(r.agentTitle, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const harness = cleanSingleLine(r.harness, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const sessionKey = typeof r.sessionKey === "string" ? r.sessionKey.trim().slice(0, 160) || undefined : undefined;
  const taskId = typeof r.taskId === "string" && MEMORY_ID_RE.test(r.taskId.trim()) ? r.taskId.trim() : undefined;
  const taskTitle = cleanSingleLine(r.taskTitle, ASSISTANT_MEMORY_LIMITS.maxSourceLabelChars) || undefined;
  const noticeId = typeof r.noticeId === "string" && MEMORY_ID_RE.test(r.noticeId.trim()) ? r.noticeId.trim() : undefined;
  const excerpt = cleanSingleLine(r.excerpt, ASSISTANT_MEMORY_LIMITS.maxSourceExcerptChars) || undefined;
  const at = typeof r.at === "number" && Number.isSafeInteger(r.at) && r.at >= 0 ? r.at : fallbackAt;
  return {
    kind,
    ...(deviceId ? { deviceId } : {}),
    ...(deviceName ? { deviceName } : {}),
    ...(spaceName ? { spaceName } : {}),
    ...(agentKey ? { agentKey } : {}),
    ...(agentTitle ? { agentTitle } : {}),
    ...(harness ? { harness } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(taskId ? { taskId } : {}),
    ...(taskTitle ? { taskTitle } : {}),
    ...(noticeId ? { noticeId } : {}),
    ...(excerpt ? { excerpt } : {}),
    at,
  };
}

function sourceIdentityKey(src: AssistantMemorySource): string {
  if (src.noticeId) return `${src.kind}:notice:${src.noticeId}`;
  if (src.kind === "calendar_task" && src.taskId) return `${src.kind}:task:${src.taskId}:${src.at}`;
  if (src.kind === "agent_turn" && src.agentKey) return `${src.kind}:agent:${src.agentKey}:${src.sessionKey ?? ""}:${src.excerpt ?? ""}`;
  return `${src.kind}:${src.agentKey ?? ""}:${src.taskId ?? ""}:${src.excerpt ?? ""}:${src.at}`;
}

export function mergeMemorySources(
  existing: readonly AssistantMemorySource[] | undefined,
  incoming: readonly AssistantMemorySource[] | undefined,
): { merged: AssistantMemorySource[]; addedCount: number } {
  const byKey = new Map<string, AssistantMemorySource>();
  for (const s of existing ?? []) {
    byKey.set(sourceIdentityKey(s), s);
  }
  let addedCount = 0;
  for (const s of incoming ?? []) {
    const key = sourceIdentityKey(s);
    if (!byKey.has(key)) {
      addedCount += 1;
      byKey.set(key, s);
    } else {
      const prev = byKey.get(key)!;
      byKey.set(key, { ...prev, ...s, at: Math.max(prev.at, s.at) });
    }
  }
  const merged = [...byKey.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, ASSISTANT_MEMORY_LIMITS.maxSourcesPerNode);
  return { merged, addedCount };
}

export function normalizeMemorySources(raw: unknown, fallbackAt: number): AssistantMemorySource[] {
  if (!Array.isArray(raw)) return [];
  const parsed: AssistantMemorySource[] = [];
  for (const item of raw) {
    const src = normalizeMemorySource(item, fallbackAt);
    if (src) parsed.push(src);
  }
  return mergeMemorySources(undefined, parsed).merged;
}

export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const tag = cleanSingleLine(item, ASSISTANT_MEMORY_LIMITS.maxTagChars);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= ASSISTANT_MEMORY_LIMITS.maxTagsPerNode) break;
  }
  return out;
}

export function makeMemoryId(prefix: "mem" | "edge"): string {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}
