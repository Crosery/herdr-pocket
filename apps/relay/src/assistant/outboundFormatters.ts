/**
 * Pure outbound prose sanitization, secret redaction, group thread classification,
 * and inline anchor label formatting helpers shared by `SingleOutboundGateway`.
 */
import { createHash } from "node:crypto";
import {
  channelDisplayLabel,
  stripModelToolCallMarkup,
  type AssistantInlineAction,
  type AssistantInlineAnchor,
  type AssistantOriginChannel,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";
import { redact } from "../eventlog.ts";
import { timeZone, zonedParts } from "./timezone.ts";

/** Structural group thread ID patterns across WeChat, Feishu, QQ, and generic IM channels. */
export const GROUP_THREAD_ID_RE =
  /(?:@chatroom$|^oc_|^(?:group|gid|grp)[:_-]|(?:^|[_:-])(?:grp|group|chatroom)(?:[_:-]|$))/i;

/** Returns true when a threadId structurally identifies a group chat (cannot be downgraded to DM). */
export function isStructuralGroupThreadId(threadId: string | undefined): boolean {
  return Boolean(threadId && GROUP_THREAD_ID_RE.test(threadId.trim()));
}

/**
 * Collapses consecutive repeated words/phrases (e.g. "VOD开发 VOD开发" -> "VOD开发",
 * "VOD 开发 VOD 开发" -> "VOD 开发", "VOD开发 · VOD开发" -> "VOD开发").
 */
export function dedupeConsecutiveAnchorSegments(input: string): string {
  let text = input.replace(/\s+/g, " ").trim();
  if (!text) return "";
  for (const sep of [
    { re: /\s*[·•]\s*/, joiner: " · " },
    { re: /\s*\/\s*/, joiner: " / " },
  ]) {
    const parts = text.split(sep.re).map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      const deduped: string[] = [];
      for (const part of parts) {
        const prev = deduped[deduped.length - 1];
        if (!prev || prev.toLowerCase() !== part.toLowerCase()) {
          deduped.push(part);
        }
      }
      if (deduped.length < parts.length) {
        text = deduped.join(sep.joiner);
      }
    }
  }
  const tokens = text.split(" ").filter(Boolean);
  if (tokens.length > 1) {
    let changed = true;
    let cur = tokens;
    while (changed) {
      changed = false;
      for (let n = Math.min(4, Math.floor(cur.length / 2)); n >= 1; n -= 1) {
        let collapsed: string[] | null = null;
        for (let i = 0; i <= cur.length - 2 * n; i += 1) {
          let match = true;
          for (let k = 0; k < n; k += 1) {
            if (cur[i + k]!.toLowerCase() !== cur[i + n + k]!.toLowerCase()) {
              match = false;
              break;
            }
          }
          if (match) {
            collapsed = [...cur.slice(0, i + n), ...cur.slice(i + 2 * n)];
            break;
          }
        }
        if (collapsed) {
          cur = collapsed;
          changed = true;
          break;
        }
      }
    }
    text = cur.join(" ");
  }
  return text;
}

/**
 * Formats a concise, human-friendly anchor label:
 * - Strips redundant "终端 " / "终端 · " prefix and trailing "(设备名)" / "（设备名）" tail for terminal/agent anchors.
 * - Deduplicates consecutive repeated segments.
 */
export function formatInlineAnchorLabel(
  raw: string,
  channel?: AssistantOriginChannel,
  targetKind?: AssistantInlineAnchor["targetKind"],
): string {
  let text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const isTerminalLike = channel === "terminal" || channel === "agent" || targetKind === "agent";
  if (isTerminalLike) {
    const withoutPrefix = text.replace(/^(?:终端(?:\s*[·•:：\-]\s*|\s+))+/, "").trim();
    if (withoutPrefix) text = withoutPrefix;
    const withoutDeviceTail = text.replace(/\s*[（(][^()（）]{2,48}[)）]\s*$/, "").trim();
    if (withoutDeviceTail) text = withoutDeviceTail;
  }
  const deduped = dedupeConsecutiveAnchorSegments(text);
  return deduped || text;
}

/**
 * Full-spectrum secret & credential redaction applied before any outbound gateway dispatch.
 */
export function redactOutboundSecrets(raw: string): string {
  return redact(raw)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, "sk-ant-***")
    .replace(/\bsk-proj-[A-Za-z0-9_-]{8,}\b/g, "sk-proj-***")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-***")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "AIza***")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "github_pat_***")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "gh***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "xox***")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA***")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{10,}=*/gi, "Bearer ***")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt.***");
}

export function sanitizeOutboundProse(raw: string): string {
  return redactOutboundSecrets(stripModelToolCallMarkup(raw)).replace(/\r\n?/g, "\n").trim();
}

export const EXPLICIT_ACK_PHRASE_RE =
  /^(?:知道了|收到[了啦]?|好[的了]?，?(?:我来?处理|我去处理|马上看|我来看看|先这样|收到)|我来处理|我去处理|已处理|已解决|不用提醒了|停止提醒|ok(?:ay)?|got it|ack(?:ed)?|handled)[\s!！。.,，~]*$/i;

export const ACK_INTENT_FRAGMENT_RE =
  /(?:知道了|收到|我来处理|我去处理|我去查|我去看|我看过了|已看过了|我已处理|已确认|先切|重启|让店长|联系|退一下|已经处理|放行|同意|我来看|马上处理|别再提醒)/i;

/**
 * Enforces strict `(channel, threadId)` 2-tuple isolation for thread-scoped ack matching:
 * a threadId on one platform (e.g. `wechat:local`) must NEVER match or ack a different
 * platform sharing the same opaque room/thread ID (e.g. `qq:local`).
 */
export function matchesScopedThread(
  incident: { sourceChannel?: AssistantOriginChannel; threadId?: string },
  activity: { channel: AssistantOriginChannel; threadId?: string },
): boolean {
  if (!activity.threadId || !incident.threadId || incident.threadId !== activity.threadId) {
    return false;
  }
  if (
    incident.sourceChannel &&
    incident.sourceChannel !== "system" &&
    incident.sourceChannel !== "app" &&
    activity.channel !== "app"
  ) {
    return incident.sourceChannel === activity.channel;
  }
  return true;
}

export interface ScopedAckMatchCandidate {
  incidentKey: string;
  dedupKey: string;
  sourceChannel?: AssistantOriginChannel;
  threadId?: string;
  sender?: string;
  agent?: string;
  keywords?: string[];
  deliveredChannels: ReadonlySet<AssistantReachoutChannel>;
}

/**
 * Selects strictly the open incidents matched by owner activity metadata:
 * 1. Scoped matches by `(channel, threadId)`, `agentKey`, explicit key mention, or keyword/sender/agent mention.
 * 2. Otherwise, only when explicit ack phrasing is present, selects the single unambiguous candidate on that channel.
 */
export function selectScopedAckIncidents<T extends ScopedAckMatchCandidate>(
  openIncidents: readonly T[],
  meta: { channel: AssistantOriginChannel; threadId?: string; agentKey?: string; text?: string },
): { matched: T[]; hasAckIntent: boolean } {
  const cleanText = (meta.text ?? "").trim();
  const lowerText = cleanText.toLowerCase();
  const cleanAgentKey = (meta.agentKey ?? "").trim().toLowerCase();
  const hasAckIntent =
    Boolean(cleanText) && (EXPLICIT_ACK_PHRASE_RE.test(cleanText) || ACK_INTENT_FRAGMENT_RE.test(cleanText));
  if (openIncidents.length === 0) return { matched: [], hasAckIntent };

  const matchedByScope: T[] = [];
  for (const rec of openIncidents) {
    if (meta.threadId && matchesScopedThread(rec, meta)) {
      matchedByScope.push(rec);
      continue;
    }
    if (cleanAgentKey && rec.agent && rec.agent.trim().toLowerCase() === cleanAgentKey) {
      matchedByScope.push(rec);
      continue;
    }
    if (cleanText) {
      if (lowerText.includes(rec.incidentKey.toLowerCase()) || lowerText.includes(rec.dedupKey.toLowerCase())) {
        matchedByScope.push(rec);
        continue;
      }
      const keywordHit =
        (rec.keywords ?? []).some((kw) => kw.length >= 2 && lowerText.includes(kw.toLowerCase())) ||
        (Boolean(rec.sender) && rec.sender!.length >= 2 && lowerText.includes(rec.sender!.toLowerCase())) ||
        (Boolean(rec.agent) && lowerText.includes(rec.agent!.toLowerCase()));
      if (keywordHit) {
        matchedByScope.push(rec);
      }
    }
  }
  if (matchedByScope.length > 0) return { matched: matchedByScope, hasAckIntent };

  if (hasAckIntent) {
    const channelCandidates = openIncidents.filter(
      (rec) =>
        openIncidents.length === 1 ||
        meta.channel === "app" ||
        rec.sourceChannel === meta.channel ||
        rec.deliveredChannels.has(meta.channel as AssistantReachoutChannel),
    );
    if (channelCandidates.length === 1) {
      return { matched: [channelCandidates[0]!], hasAckIntent };
    }
  }
  return { matched: [], hasAckIntent };
}

export interface SerializedPendingWave {
  delayMs: number;
  channels: AssistantReachoutChannel[];
  dueAt?: number;
}

export interface SerializedPendingDelivery {
  pendingWaves: SerializedPendingWave[];
  pendingDeliveryPayload: { notice: Notice; plainText: string; actionHint?: string };
  allowEmergencyMultiChannelChase?: boolean;
}

/** Serializes armed + queued unsent escalation waves for crash/restart recovery. */
export function serializePendingEscalationState(rec: {
  acknowledged: boolean;
  stopped?: boolean;
  superseded?: boolean;
  allowEmergencyMultiChannelChase?: boolean;
  armedWave?: SerializedPendingWave;
  pendingWaves?: SerializedPendingWave[];
  pendingDeliveryPayload?: { notice: Notice; plainText: string; actionHint?: string };
}): SerializedPendingDelivery | null {
  if (rec.acknowledged || rec.stopped || rec.superseded || !rec.pendingDeliveryPayload) return null;
  const waves: SerializedPendingWave[] = [
    ...(rec.armedWave ? [{ ...rec.armedWave, channels: [...rec.armedWave.channels] }] : []),
    ...(rec.pendingWaves ?? []).map((w) => ({
      delayMs: w.delayMs,
      channels: [...w.channels],
      ...(w.dueAt !== undefined ? { dueAt: w.dueAt } : {}),
    })),
  ];
  if (waves.length === 0) return null;
  return {
    pendingWaves: waves,
    pendingDeliveryPayload: rec.pendingDeliveryPayload,
    ...(rec.allowEmergencyMultiChannelChase ? { allowEmergencyMultiChannelChase: true } : {}),
  };
}

export function computeStateHash(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, 20);
}

export function normalizeFingerprintInput(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<t>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function extractIncidentKeywords(parts: Array<string | undefined>): string[] {
  const out = new Set<string>();
  const joined = parts.filter(Boolean).join(" ");
  for (const m of joined.matchAll(/[A-Za-z0-9_-]{3,}/g)) {
    const tok = m[0].toLowerCase();
    if (!["incident", "notify", "agent", "system", "urgent", "normal", "the", "and", "for"].includes(tok)) {
      out.add(tok);
    }
  }
  const stopWords = new Set(["紧急", "提醒", "通知", "主人", "老板", "请确认", "确认", "处理", "急找", "异常", "故障", "需要", "已经"]);
  for (const m of joined.matchAll(/[\u4e00-\u9fa5]{2,8}/g)) {
    const seg = m[0];
    if (!stopWords.has(seg)) out.add(seg);
    for (let i = 0; i + 2 <= seg.length && i < 6; i += 2) {
      const sub = seg.slice(i, i + 2);
      if (!stopWords.has(sub)) out.add(sub);
    }
  }
  return [...out].slice(0, 24);
}

export function isWithinQuietHours(nowMs: number, quiet?: { startHour: number; endHour: number }): boolean {
  if (!quiet) return false;
  const { hour } = zonedParts(nowMs, timeZone());
  if (quiet.startHour === quiet.endHour) return false;
  if (quiet.startHour < quiet.endHour) {
    return hour >= quiet.startHour && hour < quiet.endHour;
  }
  return hour >= quiet.startHour || hour < quiet.endHour;
}

export function buildReachoutAnchors(
  req: {
    anchors?: AssistantInlineAnchor[];
    sender?: string;
    threadId?: string;
    agent?: string;
    taskId?: string;
    title: string;
  },
  sourceChannel: AssistantOriginChannel | undefined,
  urgency: "normal" | "urgent",
): AssistantInlineAnchor[] {
  if (req.anchors?.length) return [...req.anchors];
  const anchors: AssistantInlineAnchor[] = [];
  const status = urgency === "urgent" ? "urgent" : "done";
  if (sourceChannel && sourceChannel !== "system" && sourceChannel !== "app") {
    anchors.push({
      id: "src",
      channel: sourceChannel,
      label: formatInlineAnchorLabel(
        req.sender ? `${channelDisplayLabel(sourceChannel)} · ${req.sender}` : channelDisplayLabel(sourceChannel),
        sourceChannel,
        req.threadId ? "channel_thread" : "none",
      ),
      status,
      targetKind: req.threadId ? "channel_thread" : "none",
      ...(req.threadId ? { targetId: req.threadId } : {}),
      detail: `来源渠道：${channelDisplayLabel(sourceChannel)}${req.sender ? `（${req.sender}）` : ""}`,
    });
  }
  if (req.agent) {
    const rawAgentLabel = req.agent.includes(":") ? req.agent.split(":").pop() || req.agent : req.agent;
    anchors.push({
      id: "agent",
      channel: "terminal",
      label: formatInlineAnchorLabel(rawAgentLabel, "terminal", "agent"),
      status,
      targetKind: "agent",
      targetId: req.agent,
      detail: "点击直达对应 Agent 会话",
    });
  } else if (req.taskId) {
    anchors.push({
      id: "task",
      label: formatInlineAnchorLabel(req.title, undefined, "task"),
      status,
      targetKind: "task",
      targetId: req.taskId,
      detail: "点击查看关联任务",
    });
  }
  return anchors;
}

export function buildReachoutActions(
  incidentKey: string,
  urgency: "normal" | "urgent",
): AssistantInlineAction[] {
  if (urgency !== "urgent") return [];
  return [
    {
      id: `ack:${incidentKey}`,
      label: "不再提醒",
      kind: "ack",
      targetId: incidentKey,
    },
  ];
}
