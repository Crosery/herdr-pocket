import assert from "node:assert/strict";
import { it } from "node:test";
import {
  MOBILE_FAST_INITIAL_EVENTS_LIMIT,
  clearMobileSessionEventsCache,
  getCachedMobileSessionEvents,
  prefetchMobileSessionEvents,
  setMobileSessionEventsCacheScope,
  type MobileSessionEventsPage,
} from "../src/lib/mobileSessionEventsCache.ts";

it("a bound session transport deduplicates requests and ignores results after disconnect", async (t) => {
  const server = "https://pocket.example.com";
  const device = "demo-host";
  const agent = "demo-host/hc:demo";
  const session = "chat:demo";
  const fetch = () => prefetchMobileSessionEvents(device, agent, session);
  const read = () => getCachedMobileSessionEvents(agent, null, session);
  const disconnect = () => {
    clearMobileSessionEventsCache();
    setMobileSessionEventsCacheScope(null);
  };
  t.after(disconnect);
  const page = (text: string): MobileSessionEventsPage => ({
    events: [{ id: text, session, ts: Date.now(), pos: text, kind: "user_message", text }],
  });
  let resolve!: (value: MobileSessionEventsPage) => void;
  const pending = new Promise<MobileSessionEventsPage>((done) => { resolve = done; });
  const calls: unknown[] = [];
  setMobileSessionEventsCacheScope(server);
  assert.equal(await fetch(), false);
  setMobileSessionEventsCacheScope(server, async (host, params) => {
    calls.push({ host, params });
    return pending;
  });
  const request = fetch();
  assert.equal(fetch(), request);
  assert.deepEqual(calls, [{ host: device, params: { agent, limit: MOBILE_FAST_INITIAL_EVENTS_LIMIT } }]);
  disconnect();
  resolve(page("stale"));
  assert.equal(await request, false);
  setMobileSessionEventsCacheScope(server, async () => page("fresh"));
  assert.ok(!read());
  assert.equal(await fetch(), true);
  assert.equal(read()?.events[0]?.id, "fresh");
  disconnect();
  assert.equal(await fetch(), false);
});
