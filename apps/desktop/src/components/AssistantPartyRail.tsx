import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Activity, Smartphone } from "lucide-react";
import { PocketButton } from "./PocketUI";
import { observeAssistantLane } from "./useAssistantBannerSlot";
import type { AssistantPhoneIdentityOption } from "../lib/assistantPhoneTypes";
import { resolveAssistantParty } from "../lib/assistantStageState";

interface PartyRailProps {
  assistants: readonly AssistantPhoneIdentityOption[];
  activeAssistantId: string;
  onSelect: (id: string, trigger: HTMLButtonElement) => void;
  unreadById: Readonly<Record<string, number>>;
  liveAssistantId?: string;
}

export function AssistantPartyRail({
  assistants,
  activeAssistantId,
  onSelect,
  unreadById,
  liveAssistantId,
}: PartyRailProps) {
  const { current } = useMemo(
    () => resolveAssistantParty(assistants, activeAssistantId, unreadById),
    [assistants, activeAssistantId, unreadById],
  );
  const rail = useRef<HTMLElement>(null);
  const [overlaps, setOverlaps] = useState(false);
  useLayoutEffect(() => {
    const node = rail.current;
    const body = node?.closest(".v3-asst-body");
    if (!node || !body) return;
    return observeAssistantLane(
      body.querySelector(".v3-asst-center"),
      [node, body, body.querySelector(".asst-avatar-stage")],
      (chat) => {
        setOverlaps(!!chat && node.getBoundingClientRect().bottom > chat.getBoundingClientRect().top);
      },
    );
  }, [current?.assistant.id]);
  if (!current) return null;
  const { assistant, unread } = current;
  const live = assistant.id === liveAssistantId;
  const label = `打开${assistant.name}的手机${live ? "，处理中" : ""}${unread ? `，${unread} 条未读` : ""}`;
  return (
    <nav
      ref={rail}
      className="asst-party-rail is-phone-os-ear"
      aria-label="助理手机"
      data-overlap={overlaps || undefined}
      data-solo="1"
      data-testid="assistant-party-rail"
    >
      <PocketButton
        variant="ghost"
        className="asst-party-slot"
        aria-current="true"
        title={label}
        aria-label={label}
        data-live={live ? "1" : undefined}
        data-testid="assistant-phone-ear"
        data-tour="companion-ear"
        onClick={(event) => onSelect(assistant.id, event.currentTarget)}
      >
        <span className="ap-ear-mini-screen" aria-hidden="true">
          <span className={`ap-ear-mini-island${live ? " is-live" : ""}`} />
          <span className="asst-party-portrait">
            <Smartphone size={16} strokeWidth={1.75} />
          </span>
          <span className="ap-ear-mini-home" />
        </span>
        {live && (
          <span className="asst-party-state" aria-hidden="true">
            <Activity size={11} strokeWidth={2.5} />
          </span>
        )}
        <span hidden aria-hidden="true" className="asst-party-open-text">
          手机
        </span>
        {unread > 0 && (
          <span
            data-testid="assistant-phone-ear-badge"
            className="asst-party-count num"
            aria-hidden="true"
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </PocketButton>
    </nav>
  );
}
