export const POST_SWITCH_MODEL_REFRESH_DELAYS_MS = [800, 2000] as const;

export interface PostSwitchModelRefreshTimers<T = ReturnType<typeof setTimeout>> {
  setTimeout: (fn: () => void, ms: number) => T;
  clearTimeout: (timer: T) => void;
}

export interface PostSwitchModelRefresher {
  schedule: (refresh: () => void, isCurrent: () => boolean, delaysMs?: readonly number[]) => void;
  clear: () => void;
  pendingCount: () => number;
}

/**
 * Schedules an immediate model metadata refresh plus bounded delayed follow-ups
 * after `agent.setModel` returns an unconfirmed (`"submitted"`) receipt.
 * Generic over the timer handle so browser (`number`), React Native, and Node
 * timer implementations all satisfy strict TypeScript checking.
 */
export function createPostSwitchModelRefresher<T = ReturnType<typeof setTimeout>>(
  timers?: PostSwitchModelRefreshTimers<T>,
): PostSwitchModelRefresher {
  const scheduleTimer =
    timers?.setTimeout ??
    ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms) as unknown as T);
  const cancelTimer =
    timers?.clearTimeout ??
    ((timer: T) => globalThis.clearTimeout(timer as unknown as ReturnType<typeof setTimeout>));
  const pending = new Set<T>();

  const clear = (): void => {
    for (const timer of pending) cancelTimer(timer);
    pending.clear();
  };

  const schedule = (
    refresh: () => void,
    isCurrent: () => boolean,
    delaysMs: readonly number[] = POST_SWITCH_MODEL_REFRESH_DELAYS_MS,
  ): void => {
    clear();
    if (!isCurrent()) return;
    refresh();
    if (!isCurrent()) return;
    for (const delayMs of delaysMs) {
      let fired = false;
      let timerRef: { value: T } | null = null;
      const timer = scheduleTimer(() => {
        fired = true;
        if (timerRef) pending.delete(timerRef.value);
        if (!isCurrent()) return;
        refresh();
      }, delayMs);
      timerRef = { value: timer };
      if (!fired) pending.add(timer);
    }
  };

  return {
    schedule,
    clear,
    pendingCount: () => pending.size,
  };
}
