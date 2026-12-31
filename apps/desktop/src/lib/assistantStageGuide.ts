/**
 * Progressive 3-step first-entry Assistant Stage Guide store.
 *
 * Defaults to visible (`status === "unseen"`) for every first-time user so nobody
 * lands on a silent blank canvas wondering what to do, yet stays completely non-blocking,
 * 1-click skippable, persisted in localStorage, and replayable anytime from Settings or `···`.
 */
import { createStore, settingsStore } from "./store";

const GUIDE_STORAGE_PREFIX = "atmamis-assistant-stage-guide-v2:";

export type AssistantStageGuideStatus = "unseen" | "done" | "skipped";
export type AssistantStageGuideStep = 0 | 1 | 2;

export const ASSISTANT_STAGE_GUIDE_TOTAL_STEPS = 3;

export interface AssistantStageGuideState {
  scopeKey: string;
  open: boolean;
  replayed: boolean;
  step: AssistantStageGuideStep;
  status: AssistantStageGuideStatus;
}

function resolveGuideScope(): string {
  const s = settingsStore.get();
  return `${s.server ?? "local"}|${s.deviceId ?? "viewer"}`;
}

function readGuideStatus(scopeKey: string): AssistantStageGuideStatus {
  if (typeof localStorage === "undefined") return "unseen";
  try {
    const raw = localStorage.getItem(GUIDE_STORAGE_PREFIX + scopeKey);
    if (raw === "done" || raw === "skipped") return raw;
    return "unseen";
  } catch {
    return "unseen";
  }
}

function writeGuideStatus(scopeKey: string, status: AssistantStageGuideStatus): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (status === "unseen") localStorage.removeItem(GUIDE_STORAGE_PREFIX + scopeKey);
    else localStorage.setItem(GUIDE_STORAGE_PREFIX + scopeKey, status);
  } catch {
    // Ignore restricted storage contexts.
  }
}

function buildState(scopeKey: string): AssistantStageGuideState {
  const status = readGuideStatus(scopeKey);
  return {
    scopeKey,
    open: status === "unseen",
    replayed: false,
    step: 0,
    status,
  };
}

export const assistantStageGuideStore = createStore<AssistantStageGuideState>(
  buildState(resolveGuideScope()),
);

function syncScope(): AssistantStageGuideState {
  const scopeKey = resolveGuideScope();
  const cur = assistantStageGuideStore.get();
  if (cur.scopeKey === scopeKey) return cur;
  const fresh = buildState(scopeKey);
  assistantStageGuideStore.set(fresh);
  return fresh;
}

export function goToAssistantGuideStep(step: AssistantStageGuideStep): void {
  const cur = syncScope();
  assistantStageGuideStore.set({ ...cur, open: true, replayed: true, step });
}

export function nextAssistantGuideStep(): void {
  const cur = syncScope();
  if (cur.step >= 2) {
    completeAssistantStageGuide();
    return;
  }
  assistantStageGuideStore.set({
    ...cur,
    open: true,
    replayed: true,
    step: (cur.step + 1) as AssistantStageGuideStep,
  });
}

export function prevAssistantGuideStep(): void {
  const cur = syncScope();
  if (cur.step <= 0) return;
  assistantStageGuideStore.set({
    ...cur,
    open: true,
    replayed: true,
    step: (cur.step - 1) as AssistantStageGuideStep,
  });
}

export function skipAssistantStageGuide(): void {
  const cur = syncScope();
  writeGuideStatus(cur.scopeKey, "skipped");
  assistantStageGuideStore.set({ ...cur, open: false, replayed: false, status: "skipped" });
}

export function completeAssistantStageGuide(): void {
  const cur = syncScope();
  writeGuideStatus(cur.scopeKey, "done");
  assistantStageGuideStore.set({ ...cur, open: false, replayed: false, status: "done" });
}

export function replayAssistantStageGuide(): void {
  const cur = syncScope();
  assistantStageGuideStore.set({ ...cur, open: true, replayed: true, step: 0 });
}

export function resetAssistantStageGuideForTest(): void {
  const scopeKey = resolveGuideScope();
  writeGuideStatus(scopeKey, "unseen");
  assistantStageGuideStore.set({ scopeKey, open: true, replayed: false, step: 0, status: "unseen" });
}

settingsStore.subscribe(() => {
  syncScope();
});
