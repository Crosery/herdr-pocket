import { createStore } from "./store";

/**
 * The terminal focus guard and UI overlays must observe one depth. Keeping
 * this owner outside the component barrel also permits non-visual consumers
 * to read the depth without importing the dialog or tooltip renderers.
 */
export const overlayStore = createStore<{ open: number }>({ open: 0 });

export interface ModalStackState {
  stack: string[];
}

export const modalStackStore = createStore<ModalStackState>({ stack: [] });

const transientToastDismissListeners = new Set<() => void>();
const scopedToastDismissListeners = new Set<(scopeKey: string) => void>();

/**
 * Clears transient informational toasts (`info` / `hangup` without interactive actions)
 * on navigation, tab switches, and modal/overlay transitions so stale status pills never
 * follow the user onto the next screen or cover its action bar. Error, warning, and
 * actionable toasts are intentionally preserved.
 */
export function dismissTransientToasts(): void {
  for (const listener of transientToastDismissListeners) listener();
}

/** Dismisses any active toast tagged with `scopeKey` (including actionable toasts bound to a specific pane/tab). */
export function dismissScopedToasts(scopeKey: string): void {
  if (!scopeKey) return;
  for (const listener of scopedToastDismissListeners) listener(scopeKey);
}

export function subscribeTransientToastDismiss(listener: () => void): () => void {
  transientToastDismissListeners.add(listener);
  return () => {
    transientToastDismissListeners.delete(listener);
  };
}

export function subscribeScopedToastDismiss(listener: (scopeKey: string) => void): () => void {
  scopedToastDismissListeners.add(listener);
  return () => {
    scopedToastDismissListeners.delete(listener);
  };
}

export function registerOpenModal(id: string): void {
  if (!id) return;
  let changed = false;
  modalStackStore.set((prev) => {
    if (prev.stack.length > 0 && prev.stack[prev.stack.length - 1] === id) return prev;
    changed = true;
    const filtered = prev.stack.filter((entry) => entry !== id);
    return { stack: [...filtered, id] };
  });
  if (changed) dismissTransientToasts();
}

export function unregisterOpenModal(id: string): void {
  if (!id) return;
  let changed = false;
  modalStackStore.set((prev) => {
    if (!prev.stack.includes(id)) return prev;
    changed = true;
    return { stack: prev.stack.filter((entry) => entry !== id) };
  });
  if (changed) dismissTransientToasts();
}

interface SubscribableStore<T> {
  get: () => T;
  subscribe: (fn: () => void) => () => void;
}

/**
 * Synchronously dismisses transient informational toasts whenever the in-phone route/view
 * or open/thread state changes, without coupling `phoneNavigation.ts` to `overlayStore.ts`.
 */
export function bindTransientToastNavigationSync(
  phoneNav: SubscribableStore<{
    route: string;
    page: unknown;
    briefKey: string | null;
    teamRoom: string | null;
    filter: string;
  }>,
  phoneState: SubscribableStore<{
    open: boolean;
    activeThreadId: string | null;
    activeAssistantId: string;
  }>,
): () => void {
  const navSig = () => {
    const n = phoneNav.get();
    const p = n.page && typeof n.page === "object" ? JSON.stringify(n.page) : "";
    return `${n.route}|${p}|${n.briefKey ?? ""}|${n.teamRoom ?? ""}|${n.filter}`;
  };
  const phoneSig = () => {
    const s = phoneState.get();
    return `${s.open ? 1 : 0}|${s.activeAssistantId}|${s.activeThreadId ?? ""}`;
  };
  let lastNav = navSig();
  let lastPhone = phoneSig();
  const unsubNav = phoneNav.subscribe(() => {
    const next = navSig();
    if (next === lastNav) return;
    lastNav = next;
    dismissTransientToasts();
  });
  const unsubPhone = phoneState.subscribe(() => {
    const next = phoneSig();
    if (next === lastPhone) return;
    lastPhone = next;
    dismissTransientToasts();
  });
  return () => {
    unsubNav();
    unsubPhone();
  };
}
