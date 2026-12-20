import {
  channelDisplayLabel,
  type AssistantAnchorStatus,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";

const ANCHOR_TOKEN_RE = /\[\[anchor:([^\]]+)\]\]/g;

export interface ProseSegment {
  kind: "text" | "anchor";
  text?: string;
  anchor?: AssistantInlineAnchor;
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
 * segments while collecting any anchors not explicitly referenced in text so none are dropped.
 */
export function splitProseWithAnchors(
  text: string,
  anchors?: readonly AssistantInlineAnchor[],
): { segments: ProseSegment[]; unreferencedAnchors: AssistantInlineAnchor[] } {
  const list = anchors ?? [];
  if (list.length === 0) {
    return { segments: text ? [{ kind: "text", text }] : [], unreferencedAnchors: [] };
  }
  const byId = new Map(list.map((a) => [a.id, a]));
  const used = new Set<string>();
  const segments: ProseSegment[] = [];
  let cursor = 0;

  ANCHOR_TOKEN_RE.lastIndex = 0;
  for (const m of text.matchAll(ANCHOR_TOKEN_RE)) {
    const idx = m.index ?? 0;
    const id = m[1]!.trim();
    const anchor = byId.get(id);
    if (!anchor) continue;
    if (idx > cursor) {
      segments.push({ kind: "text", text: text.slice(cursor, idx) });
    }
    segments.push({ kind: "anchor", anchor });
    used.add(id);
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
