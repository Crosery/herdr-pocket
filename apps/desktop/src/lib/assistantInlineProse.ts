import {
  channelDisplayLabel,
  isOpaqueProtocolSender,
  type AssistantAnchorStatus,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";

const ANCHOR_TOKEN_RE = /\[\[anchor:([^\]]+)\]\]/g;
const INLINE_MD_TOKEN_RE =
  /(`[^`\n]+`|\*\*(?:[^*\n]|\*(?!\*))+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\))/g;
const SAFE_HTTP_URL_RE = /^https?:\/\//i;
const TRAILING_UNCLOSED_BOLD_RE = /\*\*([^\s*][^*\n]*)$/;

const INTERNAL_ID_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bfeishu-group:[^\s，。；、）】」"']+/gi, "飞书群聊"],
  [/\bfeishu-dm:[^\s，。；、）】」"']+/gi, "飞书私聊"],
  [/\bfeishu:oc_[^\s，。；、）】」"']+/gi, "飞书群聊"],
  [/\bfeishu:(?:ou_|on_|om_)[^\s，。；、）】」"']+/gi, "飞书私聊"],
  [/\bfeishu:[a-z0-9_-]{6,}/gi, "飞书会话"],
  [/\bwechat-group:[^\s，。；、）】」"']+/gi, "微信群聊"],
  [/\bwechat-dm:[^\s，。；、）】」"']+/gi, "微信私聊"],
  [/\bwechat:[^\s，。；、）】」"']+/gi, "微信会话"],
  [/\bqq-group:[^\s，。；、）】」"']+/gi, "QQ 群聊"],
  [/\bqq-dm:[^\s，。；、）】」"']+/gi, "QQ 私聊"],
  [/\bqq:[a-z0-9_-]{4,}/gi, "QQ 会话"],
  [/\bwecom-group:[^\s，。；、）】」"']+/gi, "企业微信群聊"],
  [/\bwecom(?:-dm)?:[^\s，。；、）】」"']+/gi, "企业微信会话"],
  [/\bdingtalk-group:[^\s，。；、）】」"']+/gi, "钉钉群聊"],
  [/\bdingtalk(?:-dm)?:[^\s，。；、）】」"']+/gi, "钉钉会话"],
  [/\bslack:[^\s，。；、）】」"']+/gi, "Slack 会话"],
  [/\btelegram:[^\s，。；、）】」"']+/gi, "Telegram 会话"],
  [/\b[a-z0-9][a-z0-9._-]{1,48}\/hc:[a-z0-9._-]+/gi, "Agent 会话"],
  [/\bhc:[a-z0-9._-]+/gi, "Agent 会话"],
  [/\bdesktop:[a-z0-9._/-]+/gi, "桌面端"],
  [/\b(?:host|device):[a-z0-9._/-]+/gi, "主机节点"],
  [/\b(?:agent|session|thread|node):[a-z0-9._/-]+/gi, "Agent 会话"],
  [/\boc_[a-z0-9_-]{6,}\b/gi, "飞书群聊"],
  [/\bou_[a-z0-9_-]{6,}\b/gi, "飞书私聊"],
  [/\bwx_[a-z0-9_-]{4,}\b/gi, "微信会话"],
];

/**
 * Replaces raw internal transport/session IDs (`feishu-group:oc_*`, `<host>/hc:*`, `hc:*`,
 * `desktop:*`, `host:*`, etc.) with friendly Chinese labels so users never see opaque IDs.
 */
export function sanitizeInlineDisplayText(input: string): string {
  if (!input) return "";
  let out = input;
  for (const [pattern, label] of INTERNAL_ID_PATTERNS) {
    out = out.replace(pattern, label);
  }
  return out;
}

/** Collapses consecutive repeated words/phrases (e.g. "VOD开发 VOD开发" -> "VOD开发"). */
function dedupeConsecutiveAnchorSegments(input: string): string {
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
 * Formats a clean inline anchor label for both new and historically persisted notices:
 * - Sanitizes raw internal IDs first.
 * - Strips redundant "终端 " / "终端 · " prefixes and trailing "(设备名)" / "（设备名）" tails for terminal/agent anchors.
 * - Deduplicates consecutive repeated segments ("VOD开发 VOD开发 (Crosery 的 MacBook)" -> "VOD开发").
 */
export function formatInlineAnchorLabel(
  raw: string,
  channel?: AssistantOrigin["channel"],
  targetKind?: AssistantInlineAnchor["targetKind"],
): string {
  let text = sanitizeInlineDisplayText(raw).replace(/\s+/g, " ").trim();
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

/** Formats a raw anchor/thread target ID into a human-friendly Chinese context description. */
export function formatFriendlyInlineTarget(
  targetId: string | undefined,
  channel?: AssistantOrigin["channel"],
): string | null {
  if (!targetId?.trim()) return null;
  const cleaned = sanitizeInlineDisplayText(targetId.trim());
  if (cleaned !== targetId.trim()) return cleaned;
  if (channel && channel !== "app" && channel !== "system") {
    return `${channelDisplayLabel(channel)}会话`;
  }
  return "已关联会话";
}

export interface ProseSegment {
  kind: "text" | "anchor";
  text?: string;
  anchor?: AssistantInlineAnchor;
}

export interface InlineMarkdownRun {
  kind: "text" | "bold" | "italic" | "code" | "link";
  text: string;
  href?: string;
}

function pushPlainOrUnclosedBold(runs: InlineMarkdownRun[], segment: string): void {
  if (!segment) return;
  const lines = segment.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const suffix = i < lines.length - 1 ? "\n" : "";
    const unclosed = TRAILING_UNCLOSED_BOLD_RE.exec(line);
    if (unclosed && unclosed[1]) {
      if (unclosed.index > 0) runs.push({ kind: "text", text: line.slice(0, unclosed.index) });
      runs.push({ kind: "bold", text: unclosed[1] });
      if (suffix) runs.push({ kind: "text", text: suffix });
    } else if (line || suffix) {
      runs.push({ kind: "text", text: `${line}${suffix}` });
    }
  }
}

/**
 * Parses safe inline Markdown spans (`**bold**`, `*italic*`, `` `code` ``, `[label](https://...)`)
 * without inserting block elements, rejecting unsafe link schemes (`javascript:`, `data:`),
 * supporting one level of balanced parentheses in link URLs and single `*` inside bold, and
 * cleanly styling unclosed `**` tails across segments/lines so zero raw `**` markers leak.
 */
export function parseInlineMarkdownRuns(input: string): InlineMarkdownRun[] {
  if (!input) return [];
  const runs: InlineMarkdownRun[] = [];
  let cursor = 0;
  INLINE_MD_TOKEN_RE.lastIndex = 0;
  for (const m of input.matchAll(INLINE_MD_TOKEN_RE)) {
    const idx = m.index ?? 0;
    const raw = m[0]!;
    if (idx > cursor) {
      pushPlainOrUnclosedBold(runs, input.slice(cursor, idx));
    }
    if (raw.startsWith("`") && raw.endsWith("`")) {
      runs.push({ kind: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      runs.push({ kind: "bold", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      runs.push({ kind: "italic", text: raw.slice(1, -1) });
    } else if (m[2] && m[3]) {
      if (SAFE_HTTP_URL_RE.test(m[3])) {
        runs.push({ kind: "link", text: m[2], href: m[3] });
      } else {
        runs.push({ kind: "text", text: m[2] });
      }
    } else {
      runs.push({ kind: "text", text: raw });
    }
    cursor = idx + raw.length;
  }
  if (cursor < input.length) {
    pushPlainOrUnclosedBold(runs, input.slice(cursor));
  }
  return runs;
}

/**
 * Returns true when a proactive notice should render in the Wave 2 natural-prose
 * compromise layout (human prose + semantic status dot + clickable inline anchors)
 * instead of the legacy stacked card fallback.
 */
export function isInlineProseNotice(n: Notice | undefined | null): boolean {
  if (!n) return false;
  return (
    n.presentation === "inline_prose" ||
    Boolean(n.anchors && n.anchors.length > 0) ||
    Boolean(n.origin) ||
    n.triageTier !== undefined
  );
}

/** Old stop events have a bare status in place of a result. Only project
 * that exact form in the conversation; never edit stored prose or quotes. */
export function timelineNotice(notice: Notice): Notice {
  if (notice.kind !== "done" || notice.verdict !== "stopped" || !notice.agent) return notice;
  const lead = notice.anchors?.find(a => a.targetKind === "agent" && a.targetId === notice.agent);
  const handle = lead?.label || notice.title.split("·", 1)[0]?.trim();
  if (!handle) return notice;
  const prefix = lead && notice.body === `[[anchor:${lead.id}]]停了。` ? `[[anchor:${lead.id}]]` : handle;
  if (notice.body !== prefix + "停了。" && notice.body !== "停了。") return notice;
  return { ...notice, body: prefix + "已停止处理。" };
}

/** Maps semantic anchor status to a calm Chinese accessibility label. */
export function anchorStatusLabel(status: AssistantAnchorStatus): string {
  switch (status) {
    case "urgent":
      return "紧急需人工";
    case "waiting":
      return "等你确认";
    case "done":
      return "已自行处理";
    case "running":
      return "进行中";
    default:
      return "常规同步";
  }
}

/**
 * Splits prose containing optional `[[anchor:<id>]]` placeholders into ordered text & anchor
 * segments while cleanly stripping any unknown/orphaned `[[anchor:...]]` placeholders and
 * collecting any anchors not explicitly referenced in text so none are dropped.
 */
export function splitProseWithAnchors(
  text: string,
  anchors?: readonly AssistantInlineAnchor[],
): { segments: ProseSegment[]; unreferencedAnchors: AssistantInlineAnchor[] } {
  const list = anchors ?? [];
  const byId = new Map(list.map((a) => [a.id, a]));
  const used = new Set<string>();
  const segments: ProseSegment[] = [];
  let cursor = 0;

  ANCHOR_TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(ANCHOR_TOKEN_RE)) {
    const idx = m.index ?? 0;
    const id = m[1]!.trim();
    if (idx > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, idx) });
    }
    const anchor = byId.get(id);
    if (anchor) {
      segments.push({ kind: "anchor", anchor });
      used.add(id);
    }
    // Always advance past the token so unknown `[[anchor:ghost_id]]` placeholders are cleanly stripped.
    cursor = idx + m[0].length;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }
  const unreferencedAnchors = list.filter((a) => !used.has(a.id));
  return { segments, unreferencedAnchors };
}

function resolveCleanOriginBaseChannel(origin: AssistantOrigin): { chLabel: string; baseChannel: string } {
  const rawLabel = origin.channelLabel ? sanitizeInlineDisplayText(origin.channelLabel).trim() : "";
  const chLabel = rawLabel && !isOpaqueProtocolSender(rawLabel) ? rawLabel : channelDisplayLabel(origin.channel);
  const groupSuffix = origin.chatType === "group" && !chLabel.includes("群") ? "群" : "";
  return { chLabel, baseChannel: `${chLabel}${groupSuffix}` };
}

function resolveCleanOriginSender(origin: AssistantOrigin, chLabel: string, baseChannel: string): string {
  const rawSender = origin.sender ? sanitizeInlineDisplayText(origin.sender).trim() : "";
  if (!rawSender || isOpaqueProtocolSender(rawSender)) return "";
  if (rawSender === baseChannel || rawSender === `${baseChannel}聊` || rawSender === chLabel) return "";
  return rawSender;
}

/** Builds a concise monochrome source/delivery label for mirrored cross-channel messages. */
export function formatOriginSourceBadge(origin: AssistantOrigin | undefined | null): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const { chLabel, baseChannel } = resolveCleanOriginBaseChannel(origin);
  if (origin.direction === "outbound_reply") {
    return `已通过${baseChannel}回复`;
  }
  const cleanSender = resolveCleanOriginSender(origin, chLabel, baseChannel);
  return cleanSender ? `来自 ${baseChannel} · ${cleanSender}` : `来自 ${baseChannel}`;
}

/**
 * Formats a quiet, borderless bottom-meta channel micro-indicator:
 * - User inbound: `微信` / `微信群 · 张三` / `微信 · 酒馆店长` (opaque protocol IDs omitted).
 * - Assistant outbound reply: `同步回微信` / `同步回飞书`.
 * - Assistant outbound reachout: `发往 QQ` / `发往 微信`.
 * - Default Herdr Pocket (`app`) turns: `null` (0 channel label).
 */
export function formatOriginMicroIndicator(
  origin: AssistantOrigin | undefined | null,
  role?: "user" | "assistant",
): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const { chLabel, baseChannel } = resolveCleanOriginBaseChannel(origin);
  if (role === "assistant" || origin.direction === "outbound_reply" || origin.direction === "outbound_reachout") {
    if (origin.direction === "outbound_reachout") {
      return `发往 ${baseChannel}`;
    }
    return `同步回${baseChannel}`;
  }
  const cleanSender = resolveCleanOriginSender(origin, chLabel, baseChannel);
  return cleanSender ? `${baseChannel} · ${cleanSender}` : baseChannel;
}

/** Formats delivered reachout channel names into a single calm footer label. */
export function formatDeliveredChannelsLabel(
  channels: readonly AssistantReachoutChannel[] | undefined,
): string | null {
  if (!channels || channels.length === 0) return null;
  const labels = [...new Set(channels.map((c) => channelDisplayLabel(c)))];
  return `已同步 ${labels.join(" · ")}`;
}
