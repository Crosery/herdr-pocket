import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  phoneTeamIdentity, phoneTeamBadgePath, phoneTeamPath, samePhoneTeamIdentity,
  type PhoneTeamBadges, type PhoneTeamCommand, type PhoneTeamContact, type PhoneTeamIdentity, type PhoneTeamOverview, type PhoneTeamPage,
} from "@herdr-pocket/protocol";
import { assistantPhoneStore, type AssistantPhoneIdentityOption } from "./assistantPhoneState";
import { BOT_ROOM_POLL_INTERVAL_MS } from "./botRoomGuards";
import { isMockServer } from "./mock";
import { phoneSyncEpoch, phoneSyncFailure, phoneSyncStore } from "./phoneSyncState";
import { getActiveToken, restRequest } from "./relay";
import { liveStore, settingsStore } from "./store";
import { PhoneTeamDemo } from "./phoneTeamDemo";
import {
  TeamDrafts, checkedTeamOverview, checkedTeamPage, rememberTeamPage, restrictTeamHistory, teamName, teamSummary, type TeamHistory,
} from "./phoneTeamState";

export type { PhoneTeamSummary } from "@herdr-pocket/protocol";
type Option = AssistantPhoneIdentityOption;
type Snapshot = { owner: symbol; overview?: PhoneTeamOverview; badges?: PhoneTeamBadges; history?: TeamHistory; error?: string };
type Session = { id: number; workspace: string; demo: PhoneTeamDemo; drafts: TeamDrafts; unsupportedEpoch?: number };
const noMessages: TeamHistory = new Map();
let sessionId = 0;
let lastSession: Session | undefined;
// Keep unsent edits through an ordinary socket outage, not a logout or revoked viewer.
let previousLink = liveStore.get().link;
liveStore.subscribe(() => {
  const link = liveStore.get().link;
  if (link === previousLink) return;
  previousLink = link;
  if (link === "idle" || link === "unauthorized") lastSession = undefined;
});
function workspaceSession(workspace: string) {
  if (lastSession?.workspace !== workspace) lastSession = { id: ++sessionId, workspace, demo: new PhoneTeamDemo(), drafts: new TeamDrafts() };
  return lastSession;
}

function identity(a: Option, demo: boolean): PhoneTeamIdentity {
  if (a.id === "main") return { id: a.id };
  return { id: a.id, generationUid: a.generationUid ?? (demo ? String(a.generation ?? a.id) : undefined) };
}

export function teamFailure(error: unknown) {
  const status = (error as { httpStatus?: number } | null)?.httpStatus;
  if (status === 409 || status === 403) return "内部会话已变更，请返回通讯录重新选择。";
  if (status === 400) return "请检查会话成员或消息内容。";
  return phoneSyncFailure(error);
}

/** The only shared state is a scoped, in-memory draft cache. A server never falls back
 * to the offline adapter, and stale requests cannot replace another phone's view. */
export function usePhoneTeam(current: Option, assistants: readonly Option[], active: boolean) {
  const server = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const preview = assistantPhoneStore.use(s => s.previewActive);
  const phase = phoneSyncStore.use(s => s.phase);
  const demo = isMockServer(server) || preview;
  const link = liveStore.use(s => s.link);
  // Reuse the existing socket heartbeat for a count-only refresh when the phone is folded.
  const pulse = liveStore.use(s => active || demo ? undefined : s.lastPongAt);
  const epoch = phoneSyncEpoch();
  const workspace = JSON.stringify([server, deviceId, preview]);
  const session = useMemo(() => workspaceSession(workspace), [workspace, epoch]);
  const self = useMemo(() => identity(current, demo), [current.id, current.generationUid, current.generation, demo]);
  const scope = JSON.stringify([workspace, session.id, self]);
  const token = demo ? null : getActiveToken(server);
  const ready = demo || Boolean(server && token && link === "online" && (self.id === "main" || self.generationUid));
  const recipient = useMemo(() => Symbol(), [scope, epoch, token]);
  const [snapshot, setSnapshot] = useState<Snapshot>({ owner: recipient });
  // An object, not just matching ids, also fences a rapid A -> B -> A view change.
  const view = useMemo(() => ({ scope }), [scope, epoch, token, active, ready]);
  const owner = useRef<typeof view | null>(null);
  const version = useRef(0);
  const roster = JSON.stringify(assistants.map(a => ({
    ...identity(a, demo), name: a.name, specialty: a.roleLabel, enabled: true,
  })));
  const members = useMemo(() => JSON.parse(roster) as PhoneTeamContact[], [roster]);
  useLayoutEffect(() => {
    owner.current = view;
    if (demo) session.demo.setRoster(members);
    return () => { owner.current = null; version.current++; };
  }, [view, session, demo, members]);

  const currentOwner = useCallback(() => owner.current === view && phoneSyncEpoch() === epoch
    && (demo || Boolean(token && token === getActiveToken(server))), [view, epoch, demo, server, token]);

  const refresh = useCallback(async () => {
    if (!ready || !currentOwner()) return;
    const request = ++version.current;
    try {
      if (active) {
        const data = demo ? session.demo.overview(self) :
          await restRequest<PhoneTeamOverview>(server!, phoneTeamPath(self), { token: token! });
        if (!currentOwner() || request !== version.current) return;
        const overview = checkedTeamOverview(self, data);
        setSnapshot(old => ({ owner: recipient, overview,
          history: old.owner === recipient ? restrictTeamHistory(old.history, overview.rooms) : undefined }));
      } else {
        const badges = demo ? session.demo.badges(self) :
          await restRequest<PhoneTeamBadges>(server!, phoneTeamBadgePath(self), { token: token! });
        if (!currentOwner() || request !== version.current) return;
        if (!samePhoneTeamIdentity(self, badges.self)) throw new Error("手机身份已变更");
        setSnapshot(old => ({ owner: recipient, badges, history: old.owner === recipient ? old.history : undefined }));
      }
      session.unsupportedEpoch = undefined;
    } catch (error) {
      if (!currentOwner() || request !== version.current) return;
      const status = (error as { httpStatus?: number } | null)?.httpStatus;
      if (status === 404 || status === 405) session.unsupportedEpoch = epoch;
      setSnapshot({ owner: recipient, error: teamFailure(error) });
    }
  }, [ready, currentOwner, demo, session, self, server, recipient, token, active, epoch]);
  useEffect(() => {
    if (!ready) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sync = async () => {
      clearTimeout(timer);
      if (document.hidden || gone || session.unsupportedEpoch === epoch) return;
      await refresh();
      if (!gone && active && !demo && !document.hidden) timer = setTimeout(sync, BOT_ROOM_POLL_INTERVAL_MS);
    };
    void sync();
    document.addEventListener("visibilitychange", sync);
    return () => { gone = true; clearTimeout(timer); document.removeEventListener("visibilitychange", sync); };
  }, [active, ready, demo, refresh, phase, roster, pulse, epoch, session]);

  const page = useCallback(async (roomId: string, before?: number) => {
    if (!currentOwner() || !ready) throw new Error("手机身份已变更");
    const data = demo ? session.demo.page(self, roomId) :
      await restRequest<PhoneTeamPage>(server!, phoneTeamPath(self, roomId, before), { token: token! });
    if (!currentOwner()) throw new Error("手机身份已变更");
    const checked = checkedTeamPage(self, data, roomId);
    setSnapshot(old => old.owner === recipient && old.overview?.rooms.some(r => r.roomId === roomId)
      ? { ...old, history: rememberTeamPage(old.history, checked) } : old);
    return checked;
  }, [currentOwner, ready, demo, session, self, server, token, recipient]);

  const command = useCallback(async (input: PhoneTeamCommand) => {
    if (!currentOwner() || !ready) throw new Error("手机身份已变更");
    const data = demo ? session.demo.command(self, input) :
      await restRequest<PhoneTeamPage>(server!, phoneTeamPath(self), {
        token: token!, method: "POST", body: JSON.stringify(input),
      });
    if (!currentOwner()) throw new Error("手机身份已变更");
    const page = checkedTeamPage(self, data, "roomId" in input ? input.roomId : undefined);
    if (input.action === "direct" && (page.room.kind !== "dm" ||
      !page.room.members.some(m => samePhoneTeamIdentity(m, input.peer)))) throw new Error("联系人已变更");
    version.current++;
    setSnapshot(old => {
      if (old.owner !== recipient || !old.overview) return old;
      const rooms = [...old.overview.rooms];
      const index = rooms.findIndex(r => r.roomId === page.room.roomId);
      if (index < 0) rooms.unshift(page.room);
      else if (rooms[index]!.sequence <= page.room.sequence) rooms[index] = page.room;
      return { owner: recipient, overview: { ...old.overview, rooms }, history: rememberTeamPage(old.history, page) };
    });
    void refresh();
    return page;
  }, [currentOwner, ready, demo, session, self, server, recipient, token, refresh]);

  const matched = snapshot.owner === recipient && ready;
  const visible = matched && active ? snapshot.overview : undefined;
  const unreadById = matched ? (snapshot.badges ?? snapshot.overview)?.unreadById ?? {} : {};
  const mainName = assistants.find(a => a.id === "main")?.name ?? "主助理";
  const displayName = (peer: PhoneTeamContact) => teamName(peer, members, mainName);
  const rooms = useMemo(() => visible?.rooms.map(r => teamSummary(self, r, mainName, members)) ?? [], [visible, self, mainName, members]);
  const contacts = useMemo(() => visible?.contacts.map(peer =>
    peer.id === "main" ? { ...peer, name: mainName } : peer) ?? [], [visible, mainName]);
  const avatar = (contact: PhoneTeamContact) =>
    assistants.find(a => samePhoneTeamIdentity(identity(a, demo), phoneTeamIdentity(contact)))?.avatarSrc;
  const error = !ready && active ? "正在等待同步手机身份" : session.unsupportedEpoch === epoch
    ? phoneSyncFailure({ httpStatus: 404 }) : snapshot.owner === recipient ? snapshot.error : undefined;
  return {
    scope, self, name: current.name, mainName, demo, contacts, rooms, error,
    messagesByRoom: visible ? snapshot.history ?? noMessages : noMessages,
    unread: unreadById[self.id] ?? 0, unreadById, displayName,
    loading: active && !visible && !error, currentOwner, avatar, command, refresh, page, drafts: session.drafts,
  };
}

export type PhoneTeamClient = ReturnType<typeof usePhoneTeam>;
