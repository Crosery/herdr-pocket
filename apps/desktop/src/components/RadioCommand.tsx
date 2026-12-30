import { memo, useMemo } from "react";
import { LockKeyhole, Users } from "lucide-react";
import type { AssistantConnectorConfig } from "@herdr-pocket/protocol";
import { assistantPhoneStore, extractSocialPhoneAccounts } from "../lib/assistantPhoneState";
import { assistantSourcesStore, type AssistantSourcesState } from "../lib/assistantSourcesStore";
import { launchPhoneSection, phoneNavigationStore } from "../lib/phoneNavigation";
import { phoneSubscriptionEntries } from "../lib/phoneSubscriptionEntries";
import { taskBoardStore, type UpstreamFeed } from "../lib/taskBoardStore";
import { getTotalTeaUnread, resolveTeaAvatarSrc, selectPinnedTeaPeers, teaHouseStore } from "../lib/teaHouse";
import { PocketButton } from "./PocketUI";

// One optical weight and fixed footprint for leading glyphs throughout the profile.
export const PROFILE_ICON = { size: 15, strokeWidth: 1.75, "aria-hidden": true } as const;

// Use the same enabled, deduplicated source names as the phone, excluding unrelated schedule entries.
export function radioBulletin(
  sources: AssistantSourcesState, feeds: readonly UpstreamFeed[], connectors?: readonly AssistantConnectorConfig[],
) {
  const items = phoneSubscriptionEntries(sources, feeds, connectors).filter(entry => entry.enabled).map(entry => entry.name);
  const linked = new Set(sources.sources.filter(s => s.enabled && s.linkedFeedId).map(s => s.linkedFeedId));
  let headline = "";
  let newest = -Infinity;
  for (const feed of feeds) {
    if (!feed.enabled || !linked.has(feed.id)) continue;
    for (const item of feed.items) {
      if (item.feedId !== feed.id) continue;
      const time = item.publishedAt ?? 0;
      if (time > newest && item.title?.trim()) {
        newest = time;
        headline = item.title.trim();
      }
    }
  }
  const labels = items.join(" · ") || "尚未订阅";
  return { count: items.length, headline: headline || labels, labels };
}

export function useRadioSummary(connectors?: AssistantConnectorConfig[]) {
  const sources = assistantSourcesStore.use(s => s);
  const feeds = taskBoardStore.use(s => s.feeds);
  const bulletin = useMemo(() => radioBulletin(sources, feeds, connectors), [sources, feeds, connectors]);
  const bound = assistantPhoneStore.use(s => s.previewActive || s.serverBacked ? s.accounts : null);
  const mainOpen = assistantPhoneStore.use(s => s.open && s.activeAssistantId === "main");
  const sourceFocus = phoneNavigationStore.use(s => s.route === "sources" ? s.sourceFocus : null);
  const accounts = useMemo(() => {
    const main = bound ? bound.filter(a => a.assistantId === "main") : extractSocialPhoneAccounts(connectors, "main", []);
    // Older summaries carry only a label and enabled bit, never an online state.
    const legacy = bound ? 0 : (connectors ?? []).filter(c => !c.kind && c.enabled).length;
    const online = main.filter(a => a.enabled && a.liveState === "connected");
    return { count: main.length + legacy, online: online.length };
  }, [bound, connectors]);
  return { bulletin, accounts, selected: mainOpen ? sourceFocus : null };
}

export const RadioPartnersKey = memo(function RadioPartnersKey({ onOpenPartners }: { onOpenPartners?: () => void } = {}) {
  const ready = teaHouseStore.use(s => s.ready && !s.vaultLocked && !!s.identity);
  const locked = teaHouseStore.use(s => s.vaultLocked);
  const peers = teaHouseStore.use(s => ready ? s.peers : null);
  const selfId = teaHouseStore.use(s => s.identity?.identityId);
  const unread = teaHouseStore.use(s => ready ? getTotalTeaUnread(s) : 0);
  const shown = assistantPhoneStore.use(s => s.open);
  const partners = phoneNavigationStore.use(s => s.route === "partners");
  const photos = peers ? selectPinnedTeaPeers(peers, selfId) : [];
  return (
    <PocketButton variant="ghost" className="rc-key rc-partners" data-testid="dot-teahouse-row"
      aria-current={shown && partners ? "page" : undefined} onClick={() => (onOpenPartners ? onOpenPartners() : undefined)}>
      {locked ? <LockKeyhole {...PROFILE_ICON} /> : <Users {...PROFILE_ICON} />}
      <span className="rc-partners-caption">
        <strong>伙伴</strong>
        {locked && <small>已锁定</small>}
      </span>
      {photos.length > 0 && (
        <span className="rc-negative" aria-hidden="true">
          {photos.map(p => (
            <img key={p.peerIdentityId} src={resolveTeaAvatarSrc(p.avatarId)} alt="" decoding="async" />
          ))}
        </span>
      )}
      {unread > 0 && <span className="rc-unread mono" aria-label={`${unread} 条未读`}>{unread}</span>}
    </PocketButton>
  );
});
