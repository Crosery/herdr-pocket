import { useCallback, useEffect, useState } from "react";
import type { PairResponse } from "@herdr-pocket/protocol";
import { firstRunOverlayScopeKey, markFirstRunAutoOverlayHandled } from "../lib/firstRunOverlayCoordinator";
import { liveStore, settingsStore } from "../lib/store";
import { firstLesson, initialWorkspaceLesson, introductionDecision, nextLesson, pendingEnrollment, type LessonId } from "../lib/setupJourney";
import { isMockServer } from "../lib/mock";
import { setTutorialStatus } from "../lib/relay";
import { closeInteractiveTutorialReplay } from "../lib/tutorialReplay";

// Landing on a restored assistant tab is not an explicit first visit.
// An explicit lesson opens the manual modal without needing this latch.
export function useAssistantVisit(scope: string | null, inAssistant: boolean, blocked: boolean) {
  const [armed, setArmed] = useState<string | null>(null);
  useEffect(() => {
    if (blocked || !scope) setArmed(null);
    else if (!inAssistant) setArmed(scope);
    else setArmed(previous => previous === scope ? previous : null);
  }, [scope, inAssistant, blocked]);
  return !!scope && !blocked && inAssistant && armed === scope;
}

type Enrollment = NonNullable<ReturnType<typeof pendingEnrollment>>;
type Guide = { step: LessonId | "welcome"; scope: string | null; first?: boolean };
type Pending = { scope: string; progress: Enrollment };

// Only an explicit, successful enrollment can schedule an introduction. Restoring
// saved state, local login and delayed welcome packets cannot create a candidate.
export function useWorkspaceGuide(scope: string | null) {
  const [guide, setGuide] = useState<Guide | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const onboarding = settingsStore.use(s => s.onboarding);
  const lastServer = settingsStore.use(s => s.lastServer);
  const synced = liveStore.use(s => s.tutorialServerSynced && s.lifecycleServerSynced);

  function showPairingSteps(pair?: PairResponse) {
    const current = settingsStore.get();
    const key = firstRunOverlayScopeKey(current.server, current.deviceId);
    const progress = pendingEnrollment({ onboarding, lastServer }, pair, current.deviceId);
    if (key && progress && !isMockServer(current.server)) setPending({ scope: key, progress });
  }

  useEffect(() => {
    if (guide && scope !== guide.scope) setGuide(null);
    if (!pending) return;
    if (guide || pending.scope !== scope || onboarding === "done") {
      setPending(null);
      return;
    }
    const decision = introductionDecision(pending.progress, synced ? {
      tutorialStatus: settingsStore.get().tutorialStatus,
      lifecycle: liveStore.get().lifecycle,
    } : undefined);
    if (decision === "wait") return;
    setPending(null);
    if (decision === "show") setGuide({ step: initialWorkspaceLesson(liveStore.get()), scope, first: true });
  }, [scope, guide, pending, synced, onboarding]);

  const reopen = useCallback(() => {
    const { server, deviceId } = settingsStore.get();
    setGuide({ step: server ? firstLesson : "welcome", scope: firstRunOverlayScopeKey(server, deviceId) });
  }, []);

  function changeLesson(step: LessonId) {
    setGuide(current => current && current.scope === scope ? { ...current, step } : current);
  }

  function endTour(mode: "auto" | "replay", completed: boolean) {
    const demo = isMockServer(settingsStore.get().server);
    if (mode === "replay") {
      if (guide?.first && completed && !demo) void setTutorialStatus(2);
      if (guide?.step === "workbench" && completed) {
        const after = nextLesson(guide.step);
        if (after) changeLesson(after);
      }
      closeInteractiveTutorialReplay();
      return;
    }
    markFirstRunAutoOverlayHandled(scope, "tutorial", completed ? "completed" : "dismissed");
    if (!demo) void setTutorialStatus(completed ? 2 : 1);
  }

  return {
    guide: guide?.scope === scope ? guide : null,
    pending: !!pending,
    reopen,
    changeLesson,
    close: () => setGuide(null),
    showPairingSteps,
    endTour,
  };
}
