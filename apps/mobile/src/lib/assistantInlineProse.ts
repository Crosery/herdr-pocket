/**
 * Pure formatting & anchor-splitting helpers for Mobile natural-prose assistant timeline items.
 * Zero React Native runtime dependency so Node tests verify 100% of logic deterministically.
 */
import {
  channelDisplayLabel,
  isOpaqueProtocolSender,
  verdictToAnchorStatus,
  type AssistantAnchorStatus,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";

const ANCHOR_TOKEN_RE = /\[\[anchor:([^\]]+)\]\]/g;
const MOBILE_INLINE_MD_RE =
  /(`[^`\n]+`|\*\*(?:[^*\n]|\*(?!\*))+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\))/g;
const MOBILE_SAFE_HTTP_URL_RE = /^https?:\/\//i;
const MOBILE_TRAILING_UNCLOSED_BOLD_RE = /\*\*([^\s*][^*\n]*)$/;
const MOBILE_HEADING_LINE_RE = /^#{1,6}\s+(.+)$/;

const MOBILE_INTERNAL_ID_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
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

/** Replaces raw internal IDs (`feishu-group:oc_*`, `<host>/hc:*`, `hc:*`, `desktop:*`, `host:*`) with friendly labels. */
export function sanitizeMobileInlineText(input: string): string {
  if (!input) return "";
  let out = input;
  for (const [pattern, label] of MOBILE_INTERNAL_ID_PATTERNS) {
    out = out.replace(pattern, label);
  }
  return out;
}

/** Collapses consecutive repeated words/phrases (e.g. "VOD开发 VOD开发" -> "VOD开发"). */
function dedupeMobileConsecutiveSegments(input: string): string {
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
 * Formats a clean inline anchor label on Mobile (1:1 parity with Desktop & Relay):
 * sanitizes raw IDs, strips redundant "终端 " prefix and trailing "(设备名)" tail, and dedupes consecutive words.
 */
export function formatMobileAnchorLabel(
  raw: string,
  channel?: AssistantOrigin["channel"],
  targetKind?: AssistantInlineAnchor["targetKind"],
): string {
  let text = sanitizeMobileInlineText(raw).replace(/\s+/g, " ").trim();
  if (!text) return "";
  const isTerminalLike = channel === "terminal" || channel === "agent" || targetKind === "agent";
  if (isTerminalLike) {
    const withoutPrefix = text.replace(/^(?:终端(?:\s*[·•:：\-]\s*|\s+))+/, "").trim();
    if (withoutPrefix) text = withoutPrefix;
    const withoutDeviceTail = text.replace(/\s*[（(][^()（）]{2,48}[)）]\s*$/, "").trim();
    if (withoutDeviceTail) text = withoutDeviceTail;
  }
  const deduped = dedupeMobileConsecutiveSegments(text);
  return deduped || text;
}

/** Formats a raw target ID into a user-friendly Chinese label for source peek rows. */
export function formatMobileFriendlyTarget(
  targetId: string | undefined,
  channel?: AssistantOrigin["channel"],
): string | null {
  if (!targetId?.trim()) return null;
  const cleaned = sanitizeMobileInlineText(targetId.trim());
  if (cleaned !== targetId.trim()) return cleaned;
  if (channel && channel !== "app" && channel !== "system") {
    return `${channelDisplayLabel(channel)}会话`;
  }
  return "已关联会话";
}

export interface MobileProseSegment {
  kind: "text" | "anchor";
  text?: string;
  anchor?: AssistantInlineAnchor;
}

export interface MobileInlineMarkdownRun {
  kind: "text" | "bold" | "italic" | "code" | "link";
  text: string;
  href?: string;
}

function pushMobilePlainOrUnclosedBold(runs: MobileInlineMarkdownRun[], segment: string): void {
  if (!segment) return;
  const unclosed = MOBILE_TRAILING_UNCLOSED_BOLD_RE.exec(segment);
  if (unclosed && unclosed[1]) {
    if (unclosed.index > 0) runs.push({ kind: "text", text: segment.slice(0, unclosed.index) });
    runs.push({ kind: "bold", text: unclosed[1] });
    return;
  }
  runs.push({ kind: "text", text: segment });
}

function parseMobileInlineLineRuns(line: string): MobileInlineMarkdownRun[] {
  if (!line) return [];
  const runs: MobileInlineMarkdownRun[] = [];
  let cursor = 0;
  MOBILE_INLINE_MD_RE.lastIndex = 0;
  for (const m of line.matchAll(MOBILE_INLINE_MD_RE)) {
    const idx = m.index ?? 0;
    const raw = m[0]!;
    if (idx > cursor) {
      pushMobilePlainOrUnclosedBold(runs, line.slice(cursor, idx));
    }
    if (raw.startsWith("`") && raw.endsWith("`")) {
      runs.push({ kind: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      runs.push({ kind: "bold", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      runs.push({ kind: "italic", text: raw.slice(1, -1) });
    } else if (m[2] && m[3]) {
      if (MOBILE_SAFE_HTTP_URL_RE.test(m[3])) {
        runs.push({ kind: "link", text: m[2], href: m[3] });
      } else {
        runs.push({ kind: "text", text: m[2] });
      }
    } else {
      runs.push({ kind: "text", text: raw });
    }
    cursor = idx + raw.length;
  }
  if (cursor < line.length) {
    pushMobilePlainOrUnclosedBold(runs, line.slice(cursor));
  }
  return runs;
}

/**
 * Parses safe inline Markdown spans and ATX heading lines (`## ` / `### `) for React Native
 * nested `<Text>` rendering without raw markers, matching Desktop inline parsing parity.
 */
export function parseMobileInlineMarkdownRuns(input: string): MobileInlineMarkdownRun[] {
  if (!input) return [];
  const runs: MobileInlineMarkdownRun[] = [];
  const lines = input.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const suffix = i < lines.length - 1 ? "\n" : "";
    const heading = MOBILE_HEADING_LINE_RE.exec(rawLine.trimStart());
    if (heading && heading[1]) {
      const headingRuns = parseMobileInlineLineRuns(heading[1].trimEnd());
      for (const r of headingRuns) {
        runs.push(r.kind === "text" ? { kind: "bold", text: r.text } : r);
      }
    } else {
      runs.push(...parseMobileInlineLineRuns(rawLine));
    }
    if (suffix) runs.push({ kind: "text", text: suffix });
  }
  return runs;
}

export function isMobileInlineProseNotice(n: Notice | undefined | null): boolean {
  if (!n) return false;
  return (
    n.presentation === "inline_prose" ||
    Boolean(n.anchors && n.anchors.length > 0) ||
    Boolean(n.origin) ||
    n.triageTier !== undefined
  );
}

export function splitMobileProseWithAnchors(
  text: string,
  anchors?: readonly AssistantInlineAnchor[],
): { segments: MobileProseSegment[]; unreferencedAnchors: AssistantInlineAnchor[] } {
  const list = anchors ?? [];
  const byId = new Map(list.map((a) => [a.id, a]));
  const used = new Set<string>();
  const segments: MobileProseSegment[] = [];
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
    // Always advance past unknown `[[anchor:ghost_id]]` tokens so raw placeholders never leak to UI.
    cursor = idx + m[0].length;
  }
  if (cursor < text.length) {
    segments.push({ kind: "text", text: text.slice(cursor) });
  }
  return { segments, unreferencedAnchors: list.filter((a) => !used.has(a.id)) };
}

function resolveMobileCleanOriginBaseChannel(origin: AssistantOrigin): { chLabel: string; baseChannel: string } {
  const rawLabel = origin.channelLabel ? sanitizeMobileInlineText(origin.channelLabel).trim() : "";
  const chLabel = rawLabel && !isOpaqueProtocolSender(rawLabel) ? rawLabel : channelDisplayLabel(origin.channel);
  const groupSuffix = origin.chatType === "group" && !chLabel.includes("群") ? "群" : "";
  return { chLabel, baseChannel: `${chLabel}${groupSuffix}` };
}

function resolveMobileCleanOriginSender(origin: AssistantOrigin, chLabel: string, baseChannel: string): string {
  const rawSender = origin.sender ? sanitizeMobileInlineText(origin.sender).trim() : "";
  if (!rawSender || isOpaqueProtocolSender(rawSender)) return "";
  if (rawSender === baseChannel || rawSender === `${baseChannel}聊` || rawSender === chLabel) return "";
  return rawSender;
}

export function formatMobileOriginBadge(origin: AssistantOrigin | undefined | null): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const { chLabel, baseChannel } = resolveMobileCleanOriginBaseChannel(origin);
  if (origin.direction === "outbound_reply") {
    return `已通过${baseChannel}回复`;
  }
  const cleanSender = resolveMobileCleanOriginSender(origin, chLabel, baseChannel);
  return cleanSender ? `来自 ${baseChannel} · ${cleanSender}` : `来自 ${baseChannel}`;
}

/**
 * Formats a quiet, borderless bottom-meta channel micro-indicator on Mobile (1:1 parity with Desktop):
 * - User inbound: `微信` / `微信群 · 张三` / `微信 · 酒馆店长` (opaque protocol IDs stripped).
 * - Assistant outbound reply: `同步回微信` / `同步回飞书`.
 * - Assistant outbound reachout: `发往 QQ` / `发往 微信`.
 * - Default Herdr Pocket (`app`) turns: `null`.
 */
export function formatMobileOriginMicroIndicator(
  origin: AssistantOrigin | undefined | null,
  role?: "user" | "assistant",
): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const { chLabel, baseChannel } = resolveMobileCleanOriginBaseChannel(origin);
  if (role === "assistant" || origin.direction === "outbound_reply" || origin.direction === "outbound_reachout") {
    if (origin.direction === "outbound_reachout") {
      return `发往 ${baseChannel}`;
    }
    return `同步回${baseChannel}`;
  }
  const cleanSender = resolveMobileCleanOriginSender(origin, chLabel, baseChannel);
  return cleanSender ? `${baseChannel} · ${cleanSender}` : baseChannel;
}

/** Maps an origin channel to a subtle semantic Mobile Palette dot color key. */
export function resolveMobileOriginDotColorKey(
  channel: AssistantOrigin["channel"] | string | undefined,
): "mint" | "sky" | "accentText" | "lavender" | "error" | "muted" {
  switch (channel) {
    case "wechat":
      return "mint";
    case "feishu":
    case "wecom":
      return "sky";
    case "qq":
      return "accentText";
    case "dingtalk":
      return "lavender";
    case "tea":
      return "error";
    default:
      return "muted";
  }
}

export function formatMobileDeliveredChannels(
  channels: readonly AssistantReachoutChannel[] | undefined,
): string | null {
  if (!channels || channels.length === 0) return null;
  const labels = [...new Set(channels.map((c) => channelDisplayLabel(c)))];
  return `已同步 ${labels.join(" · ")}`;
}

export function resolveMobileNoticeAnchorStatus(n: Notice): AssistantAnchorStatus {
  return verdictToAnchorStatus(n.verdict, {
    urgent: n.urgent,
    triageTier: n.triageTier,
    kind: n.kind,
  });
}

export function resolveMobileDotColorKey(
  status: AssistantAnchorStatus,
): "error" | "warn" | "mint" | "sky" | "faint" {
  switch (status) {
    case "urgent":
      return "error";
    case "waiting":
      return "warn";
    case "done":
      return "mint";
    case "running":
      return "sky";
    default:
      return "faint";
  }
}
