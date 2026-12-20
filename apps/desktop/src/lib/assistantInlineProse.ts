import {
  channelDisplayLabel,
  type AssistantAnchorStatus,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";

const ANCHOR_TOKEN_RE = /\[\[anchor:([^\]]+)\]\]/g;
const INLINE_MD_TOKEN_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;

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

/**
 * Parses safe inline Markdown spans (`**bold**`, `*italic*`, `` `code` ``, `[label](https://...)`)
 * without inserting block elements, so prose interleaved with clickable `[[anchor:...]]` capsules
 * stays on one natural flowing line while rendering Markdown formatting cleanly.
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
      runs.push({ kind: "text", text: input.slice(cursor, idx) });
    }
    if (raw.startsWith("`") && raw.endsWith("`")) {
      runs.push({ kind: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      runs.push({ kind: "bold", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      runs.push({ kind: "italic", text: raw.slice(1, -1) });
    } else if (m[2] && m[3]) {
      runs.push({ kind: "link", text: m[2], href: m[3] });
    } else {
      runs.push({ kind: "text", text: raw });
    }
    cursor = idx + raw.length;
  }
  if (cursor < input.length) {
    runs.push({ kind: "text", text: input.slice(cursor) });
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

/** Builds a concise monochrome source/delivery label for mirrored cross-channel messages. */
export function formatOriginSourceBadge(origin: AssistantOrigin | undefined | null): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const chLabel = origin.channelLabel || channelDisplayLabel(origin.channel);
  const groupSuffix = origin.chatType === "group" && !chLabel.includes("群") ? "群" : "";
  if (origin.direction === "outbound_reply") {
    return `已通过${chLabel}${groupSuffix}回复`;
  }
  if (origin.direction === "outbound_reachout") {
    return origin.sender ? `来自 ${chLabel}${groupSuffix} · ${origin.sender}` : `来自 ${chLabel}${groupSuffix}`;
  }
  return origin.sender ? `来自 ${chLabel}${groupSuffix} · ${origin.sender}` : `来自 ${chLabel}${groupSuffix}`;
}

/** Formats delivered reachout channel names into a single calm footer label. */
export function formatDeliveredChannelsLabel(
  channels: readonly AssistantReachoutChannel[] | undefined,
): string | null {
  if (!channels || channels.length === 0) return null;
  const labels = [...new Set(channels.map((c) => channelDisplayLabel(c)))];
  return `已同步 ${labels.join(" · ")}`;
}
