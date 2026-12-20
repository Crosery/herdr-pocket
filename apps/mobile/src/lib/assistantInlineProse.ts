/**
 * Pure formatting & anchor-splitting helpers for Mobile natural-prose assistant timeline items.
 * Zero React Native runtime dependency so Node tests verify 100% of logic deterministically.
 */
import {
  channelDisplayLabel,
  verdictToAnchorStatus,
  type AssistantAnchorStatus,
  type AssistantInlineAnchor,
  type AssistantOrigin,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";

const ANCHOR_TOKEN_RE = /\[\[anchor:([^\]]+)\]\]/g;

export interface MobileProseSegment {
  kind: "text" | "anchor";
  text?: string;
  anchor?: AssistantInlineAnchor;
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
  if (list.length === 0) {
    return { segments: text ? [{ kind: "text", text }] : [], unreferencedAnchors: [] };
  }
  const byId = new Map(list.map((a) => [a.id, a]));
  const used = new Set<string>();
  const segments: MobileProseSegment[] = [];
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
  return { segments, unreferencedAnchors: list.filter((a) => !used.has(a.id)) };
}

export function formatMobileOriginBadge(origin: AssistantOrigin | undefined | null): string | null {
  if (!origin) return null;
  if (origin.channel === "app" && origin.direction !== "outbound_reachout") return null;
  const chLabel = origin.channelLabel || channelDisplayLabel(origin.channel);
  const groupSuffix = origin.chatType === "group" && !chLabel.includes("群") ? "群" : "";
  if (origin.direction === "outbound_reply") {
    return `已通过${chLabel}${groupSuffix}回复`;
  }
  return origin.sender ? `来自 ${chLabel}${groupSuffix} · ${origin.sender}` : `来自 ${chLabel}${groupSuffix}`;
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
