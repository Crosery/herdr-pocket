/**
 * Independent first-entry seen state for the Assistant page onboarding overlay.
 *
 * Strictly decoupled from global workbench tutorial (`tutorialStatus`), pairing (`guide`),
 * and server `lifecycle.onboarding` so a user who already skipped workbench onboarding or paired
 * earlier STILL gets a clean single-layer, skippable, replayable onboarding on their first entry
 * into the Assistant page — and NEVER auto-opens the companion phone.
 */
import { ASSISTANT_ONBOARDING_FLOW_VERSION, shouldEnterAssistantOnboarding, type UserLifecycleState } from "@herdr-pocket/protocol";
import { createStore } from "./store";

export const ASSISTANT_PAGE_ONBOARDING_SEEN_KEY = "herdr-pocket-assistant-page-onboarding-seen-v1";

export type AssistantPageOnboardingOutcome = "completed" | "dismissed";

interface AssistantPageOnboardingState {
  version: number;
  seenByScope: Readonly<Record<string, AssistantPageOnboardingOutcome>>;
}

function getStorage(): Storage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

function readSeenMap(): Record<string, AssistantPageOnboardingOutcome> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(ASSISTANT_PAGE_ONBOARDING_SEEN_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, AssistantPageOnboardingOutcome> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k && (v === "completed" || v === "dismissed")) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeSeenMap(map: Readonly<Record<string, AssistantPageOnboardingOutcome>>): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (Object.keys(map).length === 0) storage.removeItem(ASSISTANT_PAGE_ONBOARDING_SEEN_KEY);
    else storage.setItem(ASSISTANT_PAGE_ONBOARDING_SEEN_KEY, JSON.stringify(map));
  } catch {
    // ignore quota / private mode
  }
}

export const assistantPageOnboardingStore = createStore<AssistantPageOnboardingState>({
  version: 0,
  seenByScope: readSeenMap(),
});

export function isAssistantPageOnboardingSeen(scopeKey: string | null | undefined): boolean {
  if (!scopeKey) return true;
  const map = assistantPageOnboardingStore.get().seenByScope;
  return Boolean(map[scopeKey]);
}

export function markAssistantPageOnboardingSeen(
  scopeKey: string | null | undefined,
  outcome: AssistantPageOnboardingOutcome,
): void {
  if (!scopeKey) return;
  const cur = assistantPageOnboardingStore.get();
  if (cur.seenByScope[scopeKey] === outcome) return;
  const next = { ...cur.seenByScope, [scopeKey]: outcome };
  writeSeenMap(next);
  assistantPageOnboardingStore.set({ version: cur.version + 1, seenByScope: next });
}

export function resetAssistantPageOnboardingSeen(scopeKey?: string | null): void {
  const cur = assistantPageOnboardingStore.get();
  if (!scopeKey) {
    writeSeenMap({});
    assistantPageOnboardingStore.set({ version: cur.version + 1, seenByScope: {} });
    return;
  }
  if (!cur.seenByScope[scopeKey]) return;
  const next = { ...cur.seenByScope };
  delete next[scopeKey];
  writeSeenMap(next);
  assistantPageOnboardingStore.set({ version: cur.version + 1, seenByScope: next });
}

export function shouldAutoOpenAssistantPageFirstEntry(params: {
  bootReady: boolean;
  scopeKey: string | null | undefined;
  inAssistantView: boolean;
  guideOpen: boolean;
  phoneOpen: boolean;
  partnerIntent: boolean;
  seenByScope?: Readonly<Record<string, AssistantPageOnboardingOutcome>>;
  server?: string | null;
  lifecycleServerSynced?: boolean;
  lifecycle?: UserLifecycleState | null;
  configLoaded?: boolean;
  legacyOnboardingCompleted?: boolean;
  hasExistingMessages?: boolean;
  localDismissed?: boolean;
}): boolean {
  if (!params.bootReady || !params.scopeKey || !params.inAssistantView) return false;
  if (params.guideOpen || params.phoneOpen || params.partnerIntent) return false;
  if (params.localDismissed || params.hasExistingMessages) return false;
  if (params.server && params.server.startsWith("demo://")) return false;
  if (params.lifecycle !== undefined && params.lifecycle !== null) {
    if (!shouldEnterAssistantOnboarding(params.lifecycle.onboarding, ASSISTANT_ONBOARDING_FLOW_VERSION)) return false;
  } else if (params.configLoaded && params.legacyOnboardingCompleted === true) {
    return false;
  } else if (params.lifecycleServerSynced === false && !params.configLoaded) {
    return false;
  }
  const map = params.seenByScope ?? assistantPageOnboardingStore.get().seenByScope;
  return !map[params.scopeKey];
}
