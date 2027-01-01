import { createStore } from "./store";

export const ONBOARDING_STATE_VERSION = 1 as const;
export const ONBOARDING_STATE_STORAGE_KEY = "atmamis:onboarding-state:v1";

export const ONBOARDING_STEPS = ["connect", "workspace", "phone"] as const;
export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingState {
  version: typeof ONBOARDING_STATE_VERSION;
  completedSteps: OnboardingStepId[];
  dismissedChecklist: boolean;
  replayCount: number;
}

export interface OnboardingChecklistItem {
  id: OnboardingStepId;
  title: string;
  description: string;
  completed: boolean;
  optional?: boolean;
}

const VALID_STEP_SET: ReadonlySet<string> = new Set(ONBOARDING_STEPS);

export function createDefaultOnboardingState(): OnboardingState {
  return {
    version: ONBOARDING_STATE_VERSION,
    completedSteps: [],
    dismissedChecklist: false,
    replayCount: 0,
  };
}

function normalizeSteps(raw: unknown): OnboardingStepId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<OnboardingStepId>();
  const out: OnboardingStepId[] = [];
  for (const item of raw) {
    if (typeof item === "string" && VALID_STEP_SET.has(item)) {
      const id = item as OnboardingStepId;
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function normalizeOnboardingState(raw: unknown): OnboardingState {
  if (!raw || typeof raw !== "object") return createDefaultOnboardingState();
  const obj = raw as Partial<Record<keyof OnboardingState, unknown>>;
  if (typeof obj.version !== "number" || obj.version !== ONBOARDING_STATE_VERSION) {
    return {
      version: ONBOARDING_STATE_VERSION,
      completedSteps: normalizeSteps(obj.completedSteps),
      dismissedChecklist: Boolean(obj.dismissedChecklist),
      replayCount:
        typeof obj.replayCount === "number" && Number.isFinite(obj.replayCount) && obj.replayCount >= 0
          ? Math.floor(obj.replayCount)
          : 0,
    };
  }
  return {
    version: ONBOARDING_STATE_VERSION,
    completedSteps: normalizeSteps(obj.completedSteps),
    dismissedChecklist: obj.dismissedChecklist === true,
    replayCount:
      typeof obj.replayCount === "number" && Number.isFinite(obj.replayCount) && obj.replayCount >= 0
        ? Math.floor(obj.replayCount)
        : 0,
  };
}

function safeReadStorage(): string | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(ONBOARDING_STATE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function safeWriteStorage(state: OnboardingState): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(ONBOARDING_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota or restricted storage errors.
  }
}

export function loadOnboardingState(): OnboardingState {
  const raw = safeReadStorage();
  if (!raw) return createDefaultOnboardingState();
  try {
    return normalizeOnboardingState(JSON.parse(raw));
  } catch {
    return createDefaultOnboardingState();
  }
}

export const onboardingStateStore = createStore<OnboardingState>(loadOnboardingState());

function commit(updater: (prev: OnboardingState) => OnboardingState): OnboardingState {
  const next = normalizeOnboardingState(updater(onboardingStateStore.get()));
  onboardingStateStore.set(next);
  safeWriteStorage(next);
  return next;
}

export function markOnboardingStepCompleted(step: OnboardingStepId): OnboardingState {
  return commit((prev) =>
    prev.completedSteps.includes(step)
      ? prev
      : { ...prev, completedSteps: [...prev.completedSteps, step] },
  );
}

export function setOnboardingChecklistDismissed(dismissed: boolean): OnboardingState {
  return commit((prev) =>
    prev.dismissedChecklist === dismissed ? prev : { ...prev, dismissedChecklist: dismissed },
  );
}

export function incrementOnboardingReplayCount(): OnboardingState {
  return commit((prev) => ({ ...prev, replayCount: prev.replayCount + 1 }));
}

export function resetOnboardingState(): OnboardingState {
  const next = createDefaultOnboardingState();
  onboardingStateStore.set(next);
  safeWriteStorage(next);
  return next;
}

export function syncOnboardingAutoChecks(signals: {
  hasConnectedComputer: boolean;
  hasOpenedWorkspace: boolean;
  hasPairedPhone: boolean;
}): OnboardingState {
  return commit((prev) => {
    const nextSteps = new Set<OnboardingStepId>(prev.completedSteps);
    if (signals.hasConnectedComputer) nextSteps.add("connect");
    if (signals.hasOpenedWorkspace) nextSteps.add("workspace");
    if (signals.hasPairedPhone) nextSteps.add("phone");
    if (nextSteps.size === prev.completedSteps.length) return prev;
    return {
      ...prev,
      completedSteps: ONBOARDING_STEPS.filter((id) => nextSteps.has(id)),
    };
  });
}

export function buildOnboardingChecklistItems(state: OnboardingState): OnboardingChecklistItem[] {
  const done = new Set(state.completedSteps);
  return [
    {
      id: "connect",
      title: "连接第一台电脑",
      description: "发现本机一键开始，或接入远端电脑",
      completed: done.has("connect"),
    },
    {
      id: "workspace",
      title: "打开首个工作区",
      description: "选择最近目录，或直接发起空白对话",
      completed: done.has("workspace"),
    },
    {
      id: "phone",
      title: "连接手机（可选）",
      description: "扫码后随时随地查看进度与回复",
      completed: done.has("phone"),
      optional: true,
    },
  ];
}

export function getOnboardingProgress(state: OnboardingState): {
  completed: number;
  total: number;
  percent: number;
  allRequiredDone: boolean;
  allDone: boolean;
} {
  const done = new Set(state.completedSteps);
  const completed = ONBOARDING_STEPS.filter((s) => done.has(s)).length;
  const total = ONBOARDING_STEPS.length;
  return {
    completed,
    total,
    percent: Math.round((completed / total) * 100),
    allRequiredDone: done.has("connect") && done.has("workspace"),
    allDone: completed === total,
  };
}
