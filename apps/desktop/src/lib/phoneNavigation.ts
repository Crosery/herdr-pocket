import { createStore, settingsStore } from "./store";
import {
  assistantPhoneStore,
  resetAssistantPhoneSession,
  selectAssistantPhoneIdentity,
  setAssistantPhoneOpen,
} from "./assistantPhoneState";

export type PhoneTab = "messages" | "contacts" | "partners" | "memo" | "journal" | "sources" | "settings";
export type PhoneRoute = PhoneTab | "dress";
export type PhoneSettingsSubPage = "reply" | "models" | "voice" | "guide";
export type AssistantConfigDeepLink = PhoneSettingsSubPage | "prompts" | "memories";
import type { InboxFilter } from "./phoneInbox";
export type { InboxFilter };
export type SourceFocus = "accounts" | "subscriptions";
export type PartnerPage =
  | { kind: "room"; id: string; from: "partners" | "messages" }
  | { kind: "profile"; id: string }
  | { kind: "add" | "group" | "self" };

interface Location {
  route: PhoneRoute;
  settingsPage: PhoneSettingsSubPage | null;
  page: PartnerPage | null;
  sourceFocus: SourceFocus | null;
  filter: InboxFilter;
  briefKey: string | null;
  teamRoom: string | null;
}
type Position = Pick<
  ReturnType<typeof assistantPhoneStore.get>,
  "activeThreadId" | "activeChannel" | "activeAccountId" | "accountSearchQuery"
>;
type Ticket = { key: string; position: Position; view: Location };
type View = Location & { dressing: Ticket | null };
interface PhoneNavigation extends View {
  // Shortcuts borrow the screen. The palette may temporarily cover a shortcut too.
  command: (Ticket & {
    view: View;
    setup?: SourceFocus;
    collapse: boolean;
    returnTo: { id: string; key: string } | null;
  }) | null;
}
const home: PhoneNavigation = {
  route: "messages", settingsPage: null, page: null, sourceFocus: null, filter: "all", briefKey: null, teamRoom: null, dressing: null, command: null,
};
export const phoneNavigationStore = createStore<PhoneNavigation>(home);
const positions = new Map<string, Position & { nav: PhoneNavigation }>();

function identityKey(id: string) {
  const state = assistantPhoneStore.get();
  const assistant = state.assistants.find((a) => a.id === id);
  const generation = assistant?.generationUid ?? assistant?.generation ?? 1;
  return JSON.stringify([settingsStore.get().server, settingsStore.get().deviceId, state.previewActive, id, generation]);
}

function position(): Position {
  const { activeThreadId, activeChannel, activeAccountId, accountSearchQuery } = assistantPhoneStore.get();
  return { activeThreadId, activeChannel, activeAccountId, accountSearchQuery };
}

/** A chat chooses a phone, not the reverse. Switching phones manually must never retarget the composer. */
export function followConversationPhone(id: string) {
  const { activeAssistantId } = assistantPhoneStore.get();
  if (activeAssistantId !== id) {
    positions.set(identityKey(activeAssistantId), { ...position(), nav: phoneNavigationStore.get() });
    selectAssistantPhoneIdentity(id);
    const pos = positions.get(identityKey(id));
    if (pos) {
      const { nav, ...saved } = pos;
      assistantPhoneStore.set(saved);
    }
    phoneNavigationStore.set(pos?.nav ?? home);
  }
  assistantPhoneStore.set({ accountRosterOpen: phoneNavigationStore.get().route === "sources" });
}

export function showAssistantPhone(id: string) {
  followConversationPhone(id);
  setAssistantPhoneOpen(true);
}

export function openInternalRoom(roomId: string) {
  const state = assistantPhoneStore.get();
  const { route } = phoneNavigationStore.get();
  if (!roomId || !state.open) return;
  if (route !== "messages" && route !== "contacts") openPhone("messages");
  assistantPhoneStore.set({ activeThreadId: null, lightboxImage: null, promotePreview: null });
  phoneNavigationStore.set({ teamRoom: roomId, briefKey: null, page: null });
}

/** The key resumes a conversation, not a utility page left open by a shortcut. */
export function resumePhoneInbox(id: string) {
  showAssistantPhone(id);
  const { route, page } = phoneNavigationStore.get();
  if (route !== "messages" && page?.kind !== "room") openPhone("messages");
}

function present(nav: PhoneNavigation, saved?: Partial<Position>) {
  assistantPhoneStore.set({
    activeThreadId: null,
    activeAccountId: null,
    activeChannel: "all",
    accountSearchQuery: "",
    ...saved,
    accountRosterOpen: nav.route === "sources",
    editingApprovalId: null,
    promotePreview: null,
    lightboxImage: null,
  });
  phoneNavigationStore.set(nav);
}

const destination = (route: PhoneTab | SourceFocus): PhoneNavigation =>
  route === "subscriptions" || route === "accounts"
    ? { ...home, route: "sources", sourceFocus: route }
    : { ...home, route };

export function openPhone(route: PhoneRoute | SourceFocus, assistantId = assistantPhoneStore.get().activeAssistantId) {
  showAssistantPhone(assistantId);
  if (route === "sources") return present(destination(route), { activeAccountId: assistantPhoneStore.get().activeAccountId });
  if (route !== "dress") return present(destination(route));
  const { command, dressing, ...view } = phoneNavigationStore.get();
  if (view.route === route) return;
  present({
    ...home,
    route,
    command,
    dressing: dressing ?? { key: identityKey(assistantId), position: position(), view },
  });
}

/** Open the Companion Phone OS "设置" tab directly at its root or at a pushed subpage. */
export function openPhoneSettingsPage(
  settingsPage: PhoneSettingsSubPage | null = null,
  assistantId = "main",
) {
  showAssistantPhone(assistantId);
  present({ ...home, route: "settings", settingsPage });
}

export function filterInbox(filter: InboxFilter, accountId: string | null = null) {
  present({ ...home, filter }, { activeAccountId: filter === "social" ? accountId : null });
}

export function openPhoneBrief(briefKey: string) {
  const nav = phoneNavigationStore.get();
  if (nav.route === "messages" && !nav.page && !assistantPhoneStore.get().activeThreadId)
    phoneNavigationStore.set({ briefKey });
}

/** A right-card shortcut returns to the interrupted view, not a stack of shortcuts. */
export function launchPhoneSection(route: PhoneTab | SourceFocus, assistantId = assistantPhoneStore.get().activeAssistantId) {
  const { open, activeAssistantId } = assistantPhoneStore.get();
  const returnTo = open && activeAssistantId !== assistantId ? { id: activeAssistantId, key: identityKey(activeAssistantId) } : null;
  showAssistantPhone(assistantId);
  const { command, ...view } = phoneNavigationStore.get();
  const key = identityKey(assistantId);
  present({
    ...destination(route),
    command: command?.key === key && open && !returnTo
      ? command : { key, view, position: position(), collapse: !open, returnTo },
  });
}

/** Connection and subscription edits are owner-scoped. Borrow the main phone
 * explicitly and restore the caller and its scroll/draft context on Back. */
export function startPhoneSourceSetup(setup: SourceFocus) {
  launchPhoneSection(setup, "main");
  const { command } = phoneNavigationStore.get();
  if (command) phoneNavigationStore.set({ command: { ...command, setup } });
}

export function openPartnerPage(page: PartnerPage) {
  const route = page.kind === "room" ? page.from : "partners";
  const nav = phoneNavigationStore.get();
  if (route !== nav.route || assistantPhoneStore.get().activeThreadId || !assistantPhoneStore.get().open) {
    openPhone(route);
  }
  phoneNavigationStore.set({ page, briefKey: null });
}

export function backInPhone() {
  const { settingsPage, page, briefKey, teamRoom, dressing, command } = phoneNavigationStore.get();
  const key = identityKey(assistantPhoneStore.get().activeAssistantId);
  if (dressing) {
    if (dressing.key === key) present({ ...dressing.view, dressing: null, command }, dressing.position);
    else present(home);
  } else if (settingsPage) {
    phoneNavigationStore.set({ settingsPage: null });
  } else if (page || briefKey || teamRoom) {
    phoneNavigationStore.set({ page: null, briefKey: null, teamRoom: null });
  } else if (command) {
    if (command.key === key) present({ ...command.view, command: null }, command.position);
    else present(home);
    const back = command.returnTo;
    if (command.collapse) setAssistantPhoneOpen(false);
    else if (back && identityKey(back.id) === back.key && positions.has(back.key)) showAssistantPhone(back.id);
  } else return false;
  return true;
}

// A manual collapse ends the shortcut, even when it comes from the stage toolbar.
let lastPhone = assistantPhoneStore.get();
assistantPhoneStore.subscribe(() => {
  const current = assistantPhoneStore.get();
  const previous = lastPhone;
  lastPhone = current;
  if (previous.assistants !== current.assistants) {
    const before = previous.assistants.find(a => a.id === previous.activeAssistantId);
    const after = current.assistants.find(a => a.id === previous.activeAssistantId);
    if (before && (!after || (after.generationUid ?? after.generation) !== (before.generationUid ?? before.generation))) {
      // A stale shortcut or old DM must never be reused by a recreated assistant with the same public id.
      phoneNavigationStore.set(home);
    }
  }
  if (!assistantPhoneStore.get().open && phoneNavigationStore.get().command) {
    phoneNavigationStore.set({ command: null });
  }
});

export function resetPhoneNavigation() {
  positions.clear();
  phoneNavigationStore.set(home);
}

// Phone snapshots, nested routes and drafts belong to the viewer, not to the window.
let viewer = settingsStore.get();
settingsStore.subscribe(() => {
  const next = settingsStore.get();
  if (viewer.server === next.server && viewer.deviceId === next.deviceId) return;
  viewer = next;
  resetPhoneNavigation();
  resetAssistantPhoneSession();
});
