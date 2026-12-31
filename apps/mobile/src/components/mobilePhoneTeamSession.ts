import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import * as Native from "react-native";
import {
  phoneTeamIdentity, rememberPhoneTeamPage, restrictPhoneTeamHistory,
  type CollabBotLinkedSpace, type PhoneTeamHistory, type PhoneTeamOverview, type PhoneTeamPage,
} from "@herdr-pocket/protocol";
import * as auth from "../lib/auth";
import * as projectClient from "../lib/mobileProjectBotClient";
import {
  MobilePhoneTeamDrafts, mobileTeamError, mobileTeamKey, requestMobileTeam,
  type MobilePhoneSeat, type MobileTeamExchange, type TeamTarget,
} from "../lib/mobilePhoneTeam";
import { MOBILE_BOT_ROOM_POLL_INTERVAL_MS } from "../lib/mobilePhoneTeamRequest";

interface Input {
  server?: string | null;
  deviceId?: string | null;
  visible: boolean;
  online: boolean;
  ready: boolean;
  seat: MobilePhoneSeat;
  fetchImpl?: typeof fetch;
  resync: () => Promise<void>;
}
type Session = MobileTeamExchange & { scope: string; revision: number; suspended: boolean };
type State = { recipient: Session; data?: PhoneTeamOverview; error?: string; history?: PhoneTeamHistory };
type Route = { kind: "contacts" } | { kind: "create" } | { kind: "group" }
  | { kind: "thread"; id: string; initial?: PhoneTeamPage; returnToContacts: boolean };

const noRooms: PhoneTeamOverview["rooms"] = [];
const noContacts: PhoneTeamOverview["contacts"] = [];
const active = () => !Native.AppState?.currentState || Native.AppState.currentState === "active";
// The native phone unmounts on dismiss. Preserve drafts, not tokens, pages or
// permissions. Any change of pairing retires the one in-memory draft owner.
let owner: { boundary: string; drafts: MobilePhoneTeamDrafts } | undefined;
function draftsForOwner(boundary: string) {
  return owner?.boundary === boundary ? owner : { boundary, drafts: new MobilePhoneTeamDrafts() };
}

async function refresh(s: Session, drafts: MobilePhoneTeamDrafts, setSnapshot: Dispatch<SetStateAction<State | undefined>>) {
  if (!s.current()) return;
  const seq = ++s.revision;
  try {
    const data = await requestMobileTeam(s);
    if (s.current() && s.revision === seq) setSnapshot(old => ({ recipient: s, data,
      history: old?.recipient === s ? restrictPhoneTeamHistory(old.history, data.rooms) : undefined }));
  } catch (err) {
    if (!s.current() || s.revision !== seq) return;
    const code = (err as { httpStatus?: number })?.httpStatus;
    s.suspended = !!code && [401, 403, 404, 405, 409].includes(code);
    if (code === 401) drafts.clear();
    setSnapshot(old => ({ recipient: s, error: mobileTeamError(err),
      ...(!s.suspended && old?.recipient === s ? { data: old.data, history: old.history } : {}) }));
  }
}

/** One foreground count/list refresh. Only the currently open thread can fetch
 * a page. Credentials and completed responses are both fenced against A→B→A. */
export function useMobilePhoneTeam({ server, deviceId, visible, online, ready, seat, fetchImpl, resync }: Input) {
  const { id, generationUid } = seat;
  const epoch = auth.getMobileTokenEpoch?.();
  const boundary = JSON.stringify([server, deviceId, epoch]);
  const scope = JSON.stringify([mobileTeamKey(server, deviceId, seat), epoch]);
  const enabled = Boolean(visible && server && deviceId && online && ready && seat.authorized);
  const session = useRef<Session | null>(null);
  const [snapshot, setSnapshot] = useState<State>();
  const [selection, setSelection] = useState<{ scope: string; route: Route }>();
  const selected = useRef(selection);
  useLayoutEffect(() => { selected.current = selection; }, [selection]);
  const [lease, setLease] = useState(() => draftsForOwner(boundary));
  if (lease.boundary !== boundary) setLease(draftsForOwner(boundary));
  const drafts = lease.drafts;
  const [revision, setRevision] = useState(0);
  const [foreground, setForeground] = useState(true);
  useLayoutEffect(() => {
    if (owner?.drafts !== drafts) owner?.drafts.clear();
    owner = lease;
  }, [lease, drafts]);
  const viewKey = JSON.stringify([scope, visible]);
  const [lastView, setLastView] = useState(viewKey);
  if (lastView !== viewKey) {
    setLastView(viewKey);
    setSelection(undefined);
  }
  const capability = JSON.stringify([viewKey, enabled, revision]);
  const [previous, setPrevious] = useState(capability);
  if (previous !== capability) {
    setPrevious(capability);
    setSnapshot(undefined);
    if (lastView === viewKey && selection?.route.kind === "thread") setSelection({ scope, route: { kind: "contacts" } });
  }

  useLayoutEffect(() => {
    if (!enabled || !server) {
      session.current = null;
      return;
    }
    let token: string | undefined;
    const s: Session = {
      scope, server, fetchImpl, self: phoneTeamIdentity({ id, generationUid }), revision: 0, suspended: false,
      current: () => session.current === s && owner?.drafts === drafts && auth.getMobileTokenEpoch?.() === epoch,
      getToken: async () => {
        const next = await auth.loadToken();
        if (!next || (token && token !== next)) return null;
        return token = next;
      },
    };
    session.current = s;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const sync = async () => {
      clearTimeout(timer);
      setForeground(active());
      if (running || !s.current() || !active() || s.suspended) return;
      running = true;
      await refresh(s, drafts, setSnapshot);
      running = false;
      if (s.current() && !s.suspended && active()) {
        timer = setTimeout(sync, MOBILE_BOT_ROOM_POLL_INTERVAL_MS);
        (timer as { unref?: () => void }).unref?.();
      }
    };
    const subscription = Native.AppState?.addEventListener?.("change", sync);
    void sync();
    return () => {
      session.current = null;
      clearTimeout(timer);
      subscription?.remove();
    };
  }, [enabled, server, scope, id, generationUid, fetchImpl, drafts, revision, epoch]);

  const expected = snapshot?.recipient;
  const current = useCallback((s: Session | null) =>
    Boolean(s && s === expected && s.current() && !s.suspended && s.scope === scope), [scope, expected]);
  const exchange = useCallback(async (target: TeamTarget) => {
    const s = session.current;
    if (!s || !current(s)) throw new Error("助理已变更");
    try {
      const page = await requestMobileTeam({ ...s, beforeSend: () =>
        current(s) && selected.current === selection && active() }, target);
      if (!current(s)) throw new Error("助理已变更");
      if ("action" in target) {
        ++s.revision;
        setSnapshot(old => {
          if (old?.recipient !== s || !old.data) return old;
          const room = page.room, data = old.data;
          const rooms = data.rooms.slice();
          const i = rooms.findIndex(r => r.roomId === room.roomId);
          if (i < 0) rooms.unshift(room);
          else if (rooms[i]!.sequence < room.sequence ||
            (rooms[i]!.sequence === room.sequence && rooms[i]!.unread >= room.unread)) rooms[i] = room;
          const count = rooms.reduce((n, r) => n + r.unread, 0);
          return { recipient: s, history: rememberPhoneTeamPage(old.history, page),
            data: { ...data, rooms, unreadById: { ...data.unreadById, [s.self.id]: count } } };
        });
      } else {
        setSnapshot(old => old?.recipient === s && old.data?.rooms.some(r => r.roomId === page.room.roomId)
          ? { ...old, history: rememberPhoneTeamPage(old.history, page) } : old);
      }
      return page;
    } catch (e) {
      if (s.current() && [401, 403, 409].includes((e as { httpStatus?: number })?.httpStatus ?? 0)) {
        s.suspended = true;
        if ((e as { httpStatus?: number })?.httpStatus === 401) drafts.clear();
        setSnapshot({ recipient: s, error: mobileTeamError(e) });
      }
      throw e;
    }
  }, [current, drafts, setSnapshot, selection]);
  const create = useCallback(async (input: { name: string; specialty: string; projectId: string; confirmed: boolean; linkedSpaces?: readonly CollabBotLinkedSpace[] }) => {
    const s = session.current;
    if (!s || !current(s) || s.self.id !== "main") throw new Error("助理已变更");
    const token = await s.getToken();
    if (!token || !current(s) || selected.current !== selection || !active()) throw new Error("设备授权已变更");
    const bot = await projectClient.createMobilePhoneSpecialist({ ...input, assistantId: s.self.id },
      { server: s.server, token, fetchImpl: s.fetchImpl, current: () => current(s) });
    if (current(s)) await Promise.all([resync(), refresh(s, drafts, setSnapshot)]);
    return bot;
  }, [current, resync, drafts, setSnapshot, selection]);

  const route = selection?.scope === scope && visible ? selection.route : undefined;
  const visit = (next?: Route) => {
    selected.current = next ? { scope, route: next } : undefined;
    setSelection(selected.current);
  };
  const back = () => {
    if (!route) return false;
    if (route.kind === "contacts" || (route.kind === "thread" && !route.returnToContacts)) visit();
    else visit({ kind: "contacts" });
    return true;
  };
  const state = enabled && previous === capability && snapshot?.recipient.scope === scope ? snapshot : undefined;
  const data = state?.data;
  return {
    scope, self: seat, data, drafts, route, visit, back, exchange, create, foreground,
    retry: () => { void resync(); setRevision(n => n + 1); },
    error: enabled ? state?.error : !online ? "请先连接中继，再使用内部通讯。" : "正在等待手机身份同步。",
    messagesByRoom: state?.history, rooms: data?.rooms ?? noRooms, contacts: data?.contacts ?? noContacts,
    unread: data?.unreadById[seat.id] ?? 0, unreadById: data?.unreadById ?? {},
  };
}

export type MobileTeam = ReturnType<typeof useMobilePhoneTeam>;
