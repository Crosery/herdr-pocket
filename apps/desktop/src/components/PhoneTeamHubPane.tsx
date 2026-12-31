/**
 * Companion Phone "协作小队" Hub — absorbs `BotTeamRosterSection` (formerly on the removed
 * right-side floating card) alongside internal `PhoneTeamPane` rooms inside the phone's
 * 伙伴 → 协作小队 tab.
 */
import { memo } from "react";
import { openBotActivityPanel } from "../lib/botCollaborationClient";
import type { usePhoneTeam } from "../lib/phoneTeamClient";
import { BotTeamRosterSection } from "./BotTeamRosterSection";
import { PhoneTeamPane } from "./phoneTeamPane";

type PhoneTeamState = ReturnType<typeof usePhoneTeam>;

export interface PhoneTeamHubPaneProps {
  team: PhoneTeamState;
  roomId: string | null;
  onOpenRoom: (roomId: string) => void;
  onBack: () => void;
}

export const PhoneTeamHubPane = memo(function PhoneTeamHubPane({
  team,
  roomId,
  onOpenRoom,
  onBack,
}: PhoneTeamHubPaneProps) {
  if (roomId) {
    return (
      <PhoneTeamPane
        team={team}
        roomId={roomId}
        onOpenRoom={onOpenRoom}
        onBack={onBack}
      />
    );
  }

  return (
    <section
      className="ap-page pth-hub"
      data-testid="phone-team-hub"
      aria-label="协作小队与内部通讯"
    >
      <div className="ap-page-scroll pth-scroll">
        <div className="pth-roster-card" data-testid="phone-team-roster-card">
          <BotTeamRosterSection onManageTeam={() => openBotActivityPanel("overview")} />
        </div>
        {team.rooms.length > 0 || team.contacts.length > 0 ? (
          <div className="pth-internal-rooms" data-testid="phone-team-rooms-card">
            <PhoneTeamPane
              team={team}
              roomId={null}
              onOpenRoom={onOpenRoom}
              onBack={onBack}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
});
