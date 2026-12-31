/**
 * Real-phone activity feed card component (`PhoneFeedCard`) for `PhoneFeedCardV2`.
 * Zero emoji, 100% Pocket primitives, low-saturation semantic status chips, Light + Dark tokens.
 */
import { memo } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  FolderKanban,
  ListPlus,
  MessageCircle,
  Rss,
  Sparkles,
} from "lucide-react";
import type { PhoneFeedActorIcon, PhoneFeedCardV2 } from "@herdr-pocket/protocol";
import { PocketButton } from "./PocketUI";
import "../styles/phone-feed-cards.css";

function ActorGlyph({ kind }: { kind: PhoneFeedActorIcon }) {
  switch (kind) {
    case "assistant":
      return <Sparkles size={13} aria-hidden="true" />;
    case "project":
      return <FolderKanban size={13} aria-hidden="true" />;
    case "partner":
      return <MessageCircle size={13} aria-hidden="true" />;
    case "calendar":
      return <CalendarClock size={13} aria-hidden="true" />;
    case "rss":
      return <Rss size={13} aria-hidden="true" />;
    case "alert":
      return <AlertTriangle size={13} aria-hidden="true" />;
  }
}

function formatCardClock(ts?: number): string {
  if (ts == null || !Number.isFinite(ts)) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export interface PhoneFeedCardProps {
  card: PhoneFeedCardV2;
  index: number;
  savedTask: boolean;
  busyAction: string | null;
  onSelect: (card: PhoneFeedCardV2) => void;
  onConvertToTask?: (card: PhoneFeedCardV2) => void;
  onAckNotice?: (card: PhoneFeedCardV2) => void;
  onOpenAgent?: (card: PhoneFeedCardV2) => void;
  onOpenPartnerRoom?: (roomId: string) => void;
}

export const PhoneFeedCard = memo(function PhoneFeedCard({
  card,
  index,
  savedTask,
  busyAction,
  onSelect,
  onConvertToTask,
  onAckNotice,
  onOpenAgent,
  onOpenPartnerRoom,
}: PhoneFeedCardProps) {
  const clock = formatCardClock(card.at);
  const canAck = Boolean(card.noticeId && !card.acknowledged && onAckNotice);

  return (
    <article
      className={`pfc-card is-tone-${card.statusChip.tone}`}
      data-testid={`phone-feed-card-${index}`}
      data-feed-kind={card.kind}
      data-entry-id={card.id}
    >
      <button
        type="button"
        className="pfc-body-btn"
        data-testid={`phone-journal-row-${index}`}
        data-entry-id={card.id}
        onClick={() => onSelect(card)}
      >
        <div className="pfc-head">
          <span className={`pfc-avatar is-${card.actor.iconKind}`} aria-hidden="true">
            {card.actor.avatarSrc ? (
              <img src={card.actor.avatarSrc} alt="" draggable={false} />
            ) : (
              <ActorGlyph kind={card.actor.iconKind} />
            )}
          </span>
          <span className="pfc-actor truncate">{card.actor.name}</span>
          <span
            className={`pfc-chip is-${card.statusChip.tone}`}
            data-testid={`phone-feed-chip-${index}`}
          >
            {card.statusChip.pulse ? <span className="pfc-chip-dot" aria-hidden="true" /> : null}
            <span>{card.statusChip.label}</span>
          </span>
          {clock ? <time className="pfc-time mono">{clock}</time> : null}
        </div>

        <strong className="pfc-title">{card.title}</strong>
        <p className="pfc-summary" data-testid={`phone-feed-summary-${index}`}>
          {card.summary}
        </p>
      </button>

      <footer className="pfc-foot">
        <div className="pfc-tags">
          {card.contextTags.map((tag) => (
            <span key={tag} className="pfc-tag truncate">
              {tag}
            </span>
          ))}
        </div>
        <div className="pfc-actions">
          {card.target && onOpenAgent ? (
            <PocketButton
              size="sm"
              variant="ghost"
              className="pfc-act-btn"
              data-testid={`phone-feed-locate-${index}`}
              onClick={() => onOpenAgent(card)}
            >
              <span>定位会话</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </PocketButton>
          ) : null}
          {card.partnerRoomId && onOpenPartnerRoom ? (
            <PocketButton
              size="sm"
              variant="ghost"
              className="pfc-act-btn"
              data-testid={`phone-feed-partner-open-${index}`}
              onClick={() => onOpenPartnerRoom(card.partnerRoomId!)}
            >
              <span>进入对话</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </PocketButton>
          ) : null}
          {canAck ? (
            <PocketButton
              size="sm"
              variant="ghost"
              className="pfc-act-btn"
              disabled={busyAction === `ack:${card.id}`}
              onClick={() => onAckNotice!(card)}
            >
              <CheckCircle2 size={12} aria-hidden="true" />
              <span>已读</span>
            </PocketButton>
          ) : null}
          {card.canConvertToTask && onConvertToTask ? (
            <PocketButton
              size="sm"
              variant="soft"
              className="pfc-act-btn"
              data-testid={`phone-feed-task-${index}`}
              disabled={savedTask || busyAction === `task:${card.id}`}
              onClick={() => onConvertToTask(card)}
            >
              <ListPlus size={12} aria-hidden="true" />
              <span>{savedTask ? "已转任务" : "转任务"}</span>
            </PocketButton>
          ) : null}
        </div>
      </footer>
    </article>
  );
});
