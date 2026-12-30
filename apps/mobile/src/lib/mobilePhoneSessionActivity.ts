import { useCallback, useState } from "react";
import { useLive, useSettings } from "../lib/store";
import {
  activityOwner, PhoneVisitHistory, type ActivityContext,
} from "./mobilePhoneActivity.ts";
import {
  getCachedMobileSessionEvents, getMobileSessionEventsCacheScope,
} from "./mobileSessionEventsCache";
import type { Agent } from "@herdr-pocket/protocol";

const visits = new PhoneVisitHistory();
let observed: string | null = null;
let stopObserving: (() => void) | undefined;

export function currentActivityContext(): ActivityContext {
  const settings = useSettings.getState();
  const live = useLive.getState();
  return {
    server: settings.server, deviceId: settings.deviceId, hostFilter: settings.hostFilter,
    link: live.link, self: live.self, hasSnapshot: live.hasSnapshot,
    agents: live.agents, devices: live.devices,
  };
}

function observePair() {
  const ctx = currentActivityContext();
  const owner = activityOwner(ctx);
  if (!owner) return;
  if (owner !== observed) {
    stopObserving?.();
    visits.clear();
    observed = owner;
    const reset = () => {
      if (activityOwner(currentActivityContext()) === observed) return;
      visits.clear();
      observed = null;
      stopObserving?.();
      stopObserving = undefined;
    };
    const settings = useSettings.subscribe(reset);
    const live = useLive.subscribe(reset);
    stopObserving = () => { settings(); live(); };
  }
  return ctx;
}

export function recordPhoneSessionView(key: string) {
  const ctx = observePair();
  if (ctx) visits.session(ctx, key, Date.now());
}

export function recordPhoneProjectVisit(name: string | null) {
  if (!name) return;
  const ctx = observePair();
  if (ctx) visits.project(ctx, name, Date.now());
}

export function usePhoneProjectFilter() {
  const [space, setSpace] = useState<string | null>(null);
  const select = useCallback((name: string | null) => {
    if (name && name !== space) recordPhoneProjectVisit(name);
    setSpace(name);
  }, [space]);
  return [space, select] as const;
}

export function sessionActivity(ctx: ActivityContext) {
  const records = visits.read(ctx);
  return {
    visits: records,
    tools: (agent: Agent) => {
      if (!agent.sessionKey || !ctx.server ||
          ctx.server.trim().toLowerCase().replace(/\/+$/, "") !== getMobileSessionEventsCacheScope()) return;
      // This cache has no viewer field. Require a visit in the current pairing
      // and a matching cache write since that visit, not a cross-pair LRU hit.
      const visit = records.find(v => v.kind === "session" && v.target.id === agent.key &&
        v.target.sessionKey === agent.sessionKey && v.target.programPid === agent.programPid &&
        v.target.sessionClearedAt === agent.sessionClearedAt);
      if (!visit) return;
      const entry = getCachedMobileSessionEvents(agent.key, null, agent.sessionKey, ctx.server);
      if (!entry || entry.sessionKey !== agent.sessionKey || entry.updatedAt < visit.at) return;
      return entry.events;
    },
  };
}
