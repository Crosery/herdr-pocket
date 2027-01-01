import type { PairResponse, TutorialStatus, UserLifecycleState } from "@herdr-pocket/protocol";

type Enrollment = Pick<PairResponse, "tutorialStatus" | "lifecycle"> & { device: { id: string } };
type Progress = { tutorialStatus?: TutorialStatus; lifecycle?: UserLifecycleState | null };

export function pendingEnrollment(
  before: { onboarding: string; lastServer: string | null },
  pair: Enrollment | undefined,
  activeDevice: string | null,
): Progress | null {
  if (before.onboarding === "done" || before.lastServer || !activeDevice || pair?.device.id !== activeDevice) return null;
  // Never retain the device token. OAuth enrollment returns only identity;
  // its first authenticated welcome supplies actual progress.
  return { tutorialStatus: pair.tutorialStatus, lifecycle: pair.lifecycle };
}

export function introductionDecision(pair: Progress, welcome?: Progress): "wait" | "show" | "resume" {
  for (const progress of [pair, welcome]) {
    if (!progress) continue;
    const profile = progress.lifecycle?.onboarding;
    if (progress.tutorialStatus || (profile && (profile.completedVersion !== 0 || profile.status !== "pending"))) return "resume";
  }
  if (pair.tutorialStatus === 0 && pair.lifecycle?.onboarding) return "show";
  if (!welcome) return "wait";
  return welcome.tutorialStatus === 0 && welcome.lifecycle?.onboarding ? "show" : "resume";
}

// The same order drives progress, Back and forward navigation. Skipping a
// lesson changes the cursor, never the server's completion record.
export const lessons = ["computer", "workbench", "assistant", "phone"] as const;
export type LessonId = typeof lessons[number];
export const firstLesson = lessons[0];

export function previousLesson(id: LessonId): LessonId | undefined {
  return lessons[lessons.indexOf(id) - 1];
}

export function nextLesson(id: LessonId): LessonId | undefined {
  return lessons[lessons.indexOf(id) + 1];
}
