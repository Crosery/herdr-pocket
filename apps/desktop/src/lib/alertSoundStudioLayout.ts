/**
 * Pure filtering, scene, and volume helpers for NotificationSoundGallery.
 * Keeps sound-studio behavior testable without reading TSX or CSS source text.
 */

import type { AlertSoundCategory } from "./alertSound";

export type SoundFilterTab = "all" | "featured" | "system" | "custom";

export interface SoundCardDescriptor {
  readonly id: string;
  readonly category: "featured" | "system" | "custom";
}

export const ALERT_VOLUME_STEPS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "25%", value: 0.25 },
  { label: "50%", value: 0.5 },
  { label: "75%", value: 0.75 },
  { label: "100%", value: 1.0 },
];

export const ALERT_SOUND_SCENES: ReadonlyArray<{
  id: AlertSoundCategory;
  title: string;
  shortDesc: string;
  settingKey: "alertSoundBlocked" | "alertSoundDone" | "alertSoundError";
}> = [
  { id: "blocked", title: "审批 / 提问", shortDesc: "等待授权或输入", settingKey: "alertSoundBlocked" },
  { id: "done", title: "任务完成", shortDesc: "后台任务结束", settingKey: "alertSoundDone" },
  { id: "error", title: "异常报错", shortDesc: "运行中断告警", settingKey: "alertSoundError" },
];

export function nearestAlertVolumeStep(vol: number): number {
  const safe = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 0.75;
  let best = 0.75;
  let minDiff = Number.POSITIVE_INFINITY;
  for (const step of ALERT_VOLUME_STEPS) {
    const diff = Math.abs(safe - step.value);
    if (diff < minDiff) {
      minDiff = diff;
      best = step.value;
    }
  }
  return best;
}

export function filterAlertSoundCards<T extends SoundCardDescriptor>(
  cards: readonly T[],
  filterTab: SoundFilterTab,
): T[] {
  if (filterTab === "all") return [...cards];
  return cards.filter((card) => card.category === filterTab);
}

export function shouldShowCustomAlertSoundCard(filterTab: SoundFilterTab): boolean {
  return filterTab === "all" || filterTab === "custom";
}
