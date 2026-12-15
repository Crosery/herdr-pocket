/**
 * Single-slot iOS native `<Modal>` presenter coordinator.
 *
 * iOS UIKit (`RCTModalHostViewController`) silently drops or touch-deadlocks when a second
 * `<Modal>` is presented while another `<Modal>` is still active or mid-dismissal.
 * Serializing native modal ownership through one slot guarantees:
 *   1. At most one native `<Modal>` is presented at any instant on iOS.
 *   2. Transitioning from a `PocketSheet` to a `PocketDialog` (or another sheet) waits for
 *      the outgoing modal to unmount + settle before presenting the incoming modal.
 *   3. Cancelling a queued modal before its turn removes it cleanly without leaking slots.
 */

export const IOS_MODAL_DISMISS_SETTLE_MS = 180;

export interface IosModalCoordinator {
  request(id: number, onGranted: () => void): void;
  release(id: number, immediate?: boolean): void;
  getActiveId(): number | null;
  getPendingCount(): number;
  reset(): void;
}

export function createIosModalCoordinator(opts?: {
  settleMs?: number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (handle: ReturnType<typeof setTimeout>) => void;
}): IosModalCoordinator {
  const settleMs = opts?.settleMs ?? IOS_MODAL_DISMISS_SETTLE_MS;
  const schedule = opts?.schedule ?? setTimeout;
  const cancel = opts?.cancel ?? clearTimeout;

  let activeId: number | null = null;
  let settlingTimer: ReturnType<typeof setTimeout> | null = null;
  const queue: Array<{ id: number; onGranted: () => void }> = [];

  const grantNext = () => {
    if (activeId !== null || settlingTimer !== null) return;
    const next = queue.shift();
    if (!next) return;
    activeId = next.id;
    next.onGranted();
  };

  const clearSettle = () => {
    if (settlingTimer !== null) {
      cancel(settlingTimer);
      settlingTimer = null;
    }
  };

  return {
    request(id, onGranted) {
      if (activeId === id) {
        onGranted();
        return;
      }
      const existingIdx = queue.findIndex((entry) => entry.id === id);
      if (existingIdx >= 0) {
        queue[existingIdx]!.onGranted = onGranted;
        return;
      }
      if (activeId === null && settlingTimer === null) {
        activeId = id;
        onGranted();
        return;
      }
      queue.push({ id, onGranted });
    },
    release(id, immediate = false) {
      const queuedIdx = queue.findIndex((entry) => entry.id === id);
      if (queuedIdx >= 0) {
        queue.splice(queuedIdx, 1);
      }
      if (activeId !== id) return;
      activeId = null;
      clearSettle();
      if (queue.length === 0) return;
      if (immediate || settleMs <= 0) {
        grantNext();
        return;
      }
      settlingTimer = schedule(() => {
        settlingTimer = null;
        grantNext();
      }, settleMs);
    },
    getActiveId() {
      return activeId;
    },
    getPendingCount() {
      return queue.length;
    },
    reset() {
      clearSettle();
      activeId = null;
      queue.length = 0;
    },
  };
}

export const sharedIosModalCoordinator = createIosModalCoordinator();
