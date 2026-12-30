import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Native from "react-native";
import type { SocialPhoneAccount, SocialPhoneActivityEvent, SocialPhoneAssistantIdentity, SocialPhoneThread } from "@herdr-pocket/protocol";
import * as auth from "../lib/auth";
import { isDemoRelayAddress } from "../lib/mobilePhoneSourceConnectHelpers";
import { fetchMobileSocialPhoneState, type MobileSocialPhoneCapabilityStatus } from "../lib/mobilePhoneSources";

interface Snapshot {
  owner: string;
  status: MobileSocialPhoneCapabilityStatus;
  error?: string;
  threads: readonly SocialPhoneThread[];
  accounts?: readonly SocialPhoneAccount[];
  assistants?: readonly SocialPhoneAssistantIdentity[];
  recentActivity?: readonly SocialPhoneActivityEvent[];
}

const noAssistants: readonly SocialPhoneAssistantIdentity[] = [];
const noActivity: readonly SocialPhoneActivityEvent[] = [];

/** An older fetch or optimistic thread update cannot cross a pairing change. */
export function useMobilePhoneSnapshot(
  visible: boolean,
  server: string | null | undefined,
  deviceId: string | null | undefined,
  link: string,
  fetchImpl?: typeof fetch,
) {
  const epoch = auth.getMobileTokenEpoch?.();
  const owner = JSON.stringify([server, deviceId, epoch]);
  const empty = useMemo<Snapshot>(() => ({ owner, status: "idle", threads: [] }), [owner]);
  const [snapshot, setSnapshot] = useState(empty);
  const session = useRef<{ owner: string; seq: number } | null>(null);
  const syncSocialPhoneState = useCallback(async () => {
    const current = session.current;
    if (!current || current.owner !== owner) return;
    const seq = ++current.seq;
    const valid = () => current === session.current && seq === current.seq && auth.getMobileTokenEpoch?.() === epoch;
    if (!server || isDemoRelayAddress(server) || link !== "online") {
      setSnapshot({ ...empty, status: "offline" });
      return;
    }
    setSnapshot(prev => prev.owner === owner && prev.status === "ready" ? prev : { ...empty, status: "loading" });
    const token = await auth.loadToken().catch(() => null);
    if (!valid()) return;
    const result = await fetchMobileSocialPhoneState({ server, token, fetchImpl });
    if (!valid()) return;
    // Clear the complete snapshot atomically. A stale assistant generation
    // must never outlive its authorization or pair with another account list.
    setSnapshot({ ...result, owner, accounts: result.status === "offline" ? [] : result.accounts });
  }, [owner, empty, server, link, fetchImpl, epoch]);

  const sync = useRef(syncSocialPhoneState);
  useEffect(() => { sync.current = syncSocialPhoneState; }, [syncSocialPhoneState]);
  useEffect(() => {
    if (!visible) return;
    const snapshotSession = { owner, seq: 0 };
    session.current = snapshotSession;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const foreground = () => !Native.AppState?.currentState || Native.AppState.currentState === "active";
    const refresh = async () => {
      clearTimeout(timer);
      if (running || !foreground() || session.current !== snapshotSession) return;
      running = true;
      try { await sync.current(); } finally { running = false; }
      if (session.current !== snapshotSession || !foreground() || link !== "online" || !server || isDemoRelayAddress(server)) return;
      timer = setTimeout(refresh, 15_000);
      (timer as { unref?: () => void }).unref?.();
    };
    const subscription = Native.AppState?.addEventListener?.("change", refresh);
    void refresh();
    return () => {
      session.current = null;
      clearTimeout(timer);
      subscription?.remove();
      setSnapshot({ owner, status: "idle", threads: [] });
    };
  }, [owner, link, fetchImpl, visible, server]);

  const setRemoteSocialThreads = useCallback((update: (prev: readonly SocialPhoneThread[]) => SocialPhoneThread[]) => {
    if (session.current?.owner !== owner || auth.getMobileTokenEpoch?.() !== epoch) return;
    ++session.current.seq;
    setSnapshot(prev => prev.owner === owner && prev.status === "ready" ? { ...prev, threads: update(prev.threads) } : prev);
  }, [owner, epoch]);
  const markUnsupported = useCallback(() => {
    const current = session.current;
    if (!current || current.owner !== owner) return;
    ++current.seq;
    setSnapshot({ owner, status: "unsupported", threads: [], accounts: [] });
  }, [owner]);
  const active: Snapshot = !visible || snapshot.owner !== owner ? empty :
    link === "online" ? snapshot : { ...empty, status: "offline" };
  return {
    remoteSocialThreads: active.threads, remoteAccounts: active.accounts,
    remoteAssistants: active.assistants ?? noAssistants, recentActivity: active.recentActivity ?? noActivity,
    socialPhoneStatus: active.status, socialPhoneSyncError: active.error ?? null,
    syncSocialPhoneState, setRemoteSocialThreads, markUnsupported,
  };
}
