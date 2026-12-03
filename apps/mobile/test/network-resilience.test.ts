import test from "node:test";
import assert from "node:assert/strict";
import {
  computeMobileBackoffMs,
  createMobileHeartbeatPolicy,
  createMobileReadCoalescer,
  isTransientRetryableRpc,
  orderDirectOfferAddrs,
} from "../src/lib/netResilience.ts";

test("B-NET-05: computeMobileBackoffMs starts fast (<600ms) with jitter and caps at 30s", () => {
  const firstMin = computeMobileBackoffMs(0, { rng: () => 0 });
  const firstMax = computeMobileBackoffMs(0, { rng: () => 1 });
  assert.ok(firstMin >= 200 && firstMax <= 600, `first retry should be fast (got ${firstMin}..${firstMax}ms)`);
  assert.ok(firstMax > firstMin, "jitter must spread concurrent reconnects");

  const maxDelay = computeMobileBackoffMs(12, { rng: () => 1 });
  assert.equal(maxDelay, 30_000);
});

test("B-NET-06: mobile heartbeat resets on ANY inbound frame and tolerates 1 transient slow pong before reconnecting", () => {
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let seq = 1;
  let pingsSent = 0;
  let reconnects = 0;

  const hb = createMobileHeartbeatPolicy({
    pongWaitMs: 9_000,
    maxMissedPongs: 2,
    sendPing: () => {
      pingsSent += 1;
      return true;
    },
    onDead: () => {
      reconnects += 1;
    },
    setTimeoutFn: (fn, ms) => {
      const entry = { id: seq++, fn, ms, cleared: false };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id) => {
      const found = timers.find((t) => t.id === (id as unknown as number));
      if (found) found.cleared = true;
    },
  });

  // 1. Ping -> inbound stream_event arrives before timeout -> timer cleared, 0 reconnects!
  hb.ping();
  assert.equal(pingsSent, 1);
  hb.onInboundActivity();
  assert.equal(timers[0]!.cleared, true, "inbound activity must cancel pending pong timeout");
  assert.equal(reconnects, 0);

  // 2. Weak network: 1st pong misses -> retries ping instead of killing socket immediately!
  hb.ping();
  assert.equal(pingsSent, 2);
  const t1 = timers[timers.length - 1]!;
  t1.fn();
  assert.equal(reconnects, 0, "1st missed pong must NOT drop mobile connection");
  assert.equal(pingsSent, 3, "1st missed pong must issue immediate retry probe");

  // 3. 2nd consecutive pong misses -> dead connection detected & reconnect triggered!
  const t2 = timers[timers.length - 1]!;
  t2.fn();
  assert.equal(reconnects, 1, "2nd consecutive missed pong must trigger reconnect");

  // 4. Reset on reconnect clears state cleanly.
  hb.reset();
  hb.ping();
  const t3 = timers[timers.length - 1]!;
  t3.fn();
  assert.equal(reconnects, 1, "after reset, 1st miss again retries instead of dying");
});

test("B-NET-07: orderDirectOfferAddrs puts last-known-good IP first, then LAN/Tailscale ahead of slow fallbacks", () => {
  const ordered = orderDirectOfferAddrs(
    ["fe80::1", "100.77.32.10", "192.168.1.42", "10.0.0.5"],
    "100.77.32.10",
  );
  assert.equal(ordered[0], "100.77.32.10", "last-known-good address must be tried first");
  assert.equal(new Set(ordered).size, 4, "must preserve all unique addresses without duplication");

  // Without last-known-good, prefers RFC1918 LAN & Tailscale over IPv6 link-local.
  const fresh = orderDirectOfferAddrs(["fe80::1", "192.168.1.42", "100.77.32.10"], null);
  assert.equal(fresh[0], "192.168.1.42");
  assert.equal(fresh[1], "100.77.32.10");
});

test("B-NET-08: mobile read coalescer deduplicates in-flight reads and isTransientRetryableRpc guards mutating calls", async () => {
  let execCount = 0;
  const coalescer = createMobileReadCoalescer();
  const exec = async () => {
    execCount += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { ok: true, n: execCount };
  };

  const [r1, r2] = await Promise.all([
    coalescer.run("h1", "session.events", { agent: "a1", limit: 80 }, exec),
    coalescer.run("h1", "session.events", { limit: 80, agent: "a1" }, exec),
  ]);
  assert.equal(execCount, 1, "identical concurrent mobile reads must coalesce");
  assert.deepEqual(r1, r2);

  // Mutating methods NEVER coalesce and NEVER auto-retry on uncertain disconnect.
  await Promise.all([
    coalescer.run("h1", "terminal.send", { agent: "a1", text: "hi" }, exec),
    coalescer.run("h1", "terminal.send", { agent: "a1", text: "hi" }, exec),
  ]);
  assert.equal(execCount, 3, "mutating RPCs must never coalesce");

  assert.equal(isTransientRetryableRpc("session.events", { code: "offline" }), true);
  assert.equal(isTransientRetryableRpc("agents.list", { code: "timeout" }), true);
  assert.equal(isTransientRetryableRpc("terminal.send", { code: "offline" }), false);
  assert.equal(isTransientRetryableRpc("agent.create", { code: "offline" }), false);
  assert.equal(isTransientRetryableRpc("session.events", { code: "not_found" }), false);
});
