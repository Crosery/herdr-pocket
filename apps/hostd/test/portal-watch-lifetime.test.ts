import test from "node:test";
import assert from "node:assert/strict";
import { PortalManager } from "../src/portal/index.ts";

function makePortal() {
  return new PortalManager({
    hostId: () => "local",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ extraRoots: [] }),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
    captureDeps: { platform: "darwin", hasCmd: () => false },
  });
}

test("window polling belongs to live subscriptions or the host hook, including replaced stream IDs", (t) => {
  const pm = makePortal();
  t.after(() => pm.stop());
  const timer = () => (pm as unknown as { windowDeltaTimer: NodeJS.Timeout | null }).windowDeltaTimer;
  const listen = (id: string) => pm.subscribe(id, {}, () => {});
  for (let i = 0; i < 1000; ++i) {
    const stopFirst = listen("one");
    const running = timer();
    assert.ok(running);
    const stopLast = listen("two");
    stopFirst();
    assert.equal(timer(), running);
    stopLast();
    assert.equal(timer(), null);
  }
  const stale = listen("reused");
  const replacement = listen("reused");
  stale();
  assert.ok(pm.hasActiveWatchers());
  replacement();
  assert.equal(timer(), null);
  t.mock.method(pm, "isHookRunning", () => true);
  listen("hook")();
  assert.ok(timer());
  pm.stop();
  assert.equal(timer(), null);
});
