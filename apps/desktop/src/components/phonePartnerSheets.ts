import { createStore } from "../lib/store";
import * as tea from "../lib/teaHouse";
import "../styles/phone-partner-sheets.css";

type Sheet = "invite" | "confirm" | "sync" | "reset";
type Snapshot = ReturnType<typeof tea.teaHouseStore.get>;
const visible = {
  invite: (s: Snapshot) => s.inviteModalOpen,
  confirm: (s: Snapshot) => !!s.confirmInvite,
  sync: (s: Snapshot) => s.e2eeModalOpen,
  reset: (s: Snapshot) => s.resetConfirmOpen,
};
const dismiss = {
  invite: tea.closeTeaInviteModal,
  confirm: tea.dismissPendingTeaInvite,
  sync: () => tea.setTeaE2eeModalOpen(false),
  reset: () => tea.setTeaResetConfirmOpen(false),
};

// A visible phone isn't sufficient: only actions started on this surface may use its screen.
// Routing is transient; neither a link nor any confidential payload is stored in this layer.
const surface = createStore<{ host: HTMLElement | null }>({ host: null });
const owners = new Map<Sheet, symbol>();

export function attachPhoneSheetHost(host: HTMLDivElement | null) {
  surface.set({ host });
  if (host) return;
  // A dock ↔ compact layout change can move the screen within one commit.
  queueMicrotask(() => {
    if (surface.get().host) return;
    for (const sheet of owners.keys()) {
      if (visible[sheet](tea.teaHouseStore.get())) dismiss[sheet]();
    }
  });
}

let last = tea.teaHouseStore.get();
tea.teaHouseStore.subscribe(() => {
  const next = tea.teaHouseStore.get();
  for (const sheet of owners.keys()) {
    if (visible[sheet](last) && !visible[sheet](next)) owners.delete(sheet);
  }
  last = next;
});

// undefined = ordinary desktop dialog; null = its phone is temporarily detached.
// Never let a pending phone request fall back to the desktop portal.
export function usePhoneSheetHost(sheet: Sheet) {
  const host = surface.use(s => s.host);
  return owners.has(sheet) ? host : undefined;
}

async function present<T>(sheet: Sheet, action: () => Promise<T>): Promise<T> {
  const ticket = Symbol(sheet);
  owners.set(sheet, ticket);
  try {
    return await action();
  } finally {
    if (owners.get(sheet) === ticket) {
      if (!visible[sheet](tea.teaHouseStore.get())) owners.delete(sheet);
      else if (!surface.get().host) dismiss[sheet]();
    }
  }
}

export function openTeaInviteModal(...args: Parameters<typeof tea.openTeaInviteModal>) {
  return present("invite", () => tea.openTeaInviteModal(...args));
}

export function previewTeaInviteLink(link: string) {
  return present("confirm", () => tea.previewTeaInviteLink(link));
}

export function triggerDemoIncomingTeaInvite() {
  return present("confirm", tea.triggerDemoIncomingTeaInvite);
}

export function setTeaE2eeModalOpen(open: boolean) {
  if (open) owners.set("sync", Symbol("sync"));
  tea.setTeaE2eeModalOpen(open);
}

export function openReset() {
  owners.set("reset", Symbol("reset"));
  tea.setTeaResetConfirmOpen(true);
}
