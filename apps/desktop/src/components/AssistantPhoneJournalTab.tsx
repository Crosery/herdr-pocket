import { useMemo } from "react";
import { ArrowLeft } from "lucide-react";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { assistantSourcesStore } from "../lib/assistantSourcesStore";
import { briefKey } from "../lib/phoneInbox";
import { taskBoardStore, type UpstreamFeed } from "../lib/taskBoardStore";
import { PocketIconButton } from "./PocketUI";
import "../styles/phone-sources.css";

type Source = { id: string; name: string; enabled: boolean; linkedFeedId?: string; lastError?: string };

/** A source can be disabled while cached entries remain on the device. Do
 * not promote those entries or manufacture dates for untimed items. */
export function journalFeed(sources: readonly Source[], feeds: readonly UpstreamFeed[]) {
  const linked = new Map(feeds.filter(feed => feed.enabled).map(feed => [feed.id, feed]));
  const channels = sources.filter(s => s.enabled).map(source => ({
    source,
    items: source.linkedFeedId
      ? (linked.get(source.linkedFeedId)?.items ?? []).filter(item => item.feedId === source.linkedFeedId)
      : [],
  }));
  const news = channels.flatMap(({ source, items }) => items.map(item => ({ source, item })))
    .sort((a, b) => (b.item.publishedAt ?? 0) - (a.item.publishedAt ?? 0));
  return { channels, news };
}

export function usePhoneBriefs(assistantId: string): ReturnType<typeof journalFeed>["news"] {
  const sources = assistantSourcesStore.use(s => assistantId === "main" ? s.sources : null);
  const feeds = taskBoardStore.use(s => assistantId === "main" ? s.feeds : null);
  return useMemo(() => sources && feeds ? journalFeed(sources, feeds).news : [], [sources, feeds]);
}

export function PhoneBriefDetail({ brief, onBack }: {
  brief: ReturnType<typeof journalFeed>["news"][number];
  onBack: () => void;
}) {
  // The object retained by a route can outlive an account switch, unsubscribe or feed refresh.
  const assistantId = assistantPhoneStore.use(s => s.activeAssistantId);
  const key = briefKey(brief);
  const current = usePhoneBriefs(assistantId).find(entry => briefKey(entry) === key);
  const item = current?.item;
  return (
    <section className="ap-page rd-panel phone-brief" data-testid="phone-brief-detail">
      <div className="ap-page-head">
        <PocketIconButton size="sm" aria-label="返回消息" data-testid="phone-brief-back" onClick={onBack}>
          <ArrowLeft size={16} />
        </PocketIconButton>
        <strong className="truncate">{current?.source.name || "消息订阅"}</strong>
      </div>
      <div className="ap-page-scroll">
        {item ? (
          <article className="phone-brief-copy">
            <h3>{item.title}</h3>
            {item.publishedAt != null && Number.isFinite(item.publishedAt) && (
              <time>{new Date(item.publishedAt).toLocaleString()}</time>
            )}
            {item.summary && <p>{item.summary}</p>}
          </article>
        ) : <p className="ap-note">这条订阅已不可用</p>}
      </div>
    </section>
  );
}
