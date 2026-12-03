import test from "node:test";
import assert from "node:assert/strict";
import {
  computeMobileBackoffMs,
  createMobileHeartbeatPolicy,
  createMobileReadCoalescer,
  isTransientRetryableRpc,
  orderDirectOfferAddrs,
} from "../src/lib/netResilience.ts";

function makeRng(seed0: number) {
  let s = seed0 >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test("CHAOS-MOB-01: 500-cycle cellular flapping (Wi-Fi <-> 5G <-> tunnel blackout) never false-drops active stream and always detects real blackout", () => {
  const rand = makeRng(0x55aa33cc);
  const timers = new Map<number, () => void>();
  let seq = 1;
  let deadCount = 0;
  let pings = 0;

  const hb = createMobileHeartbeatPolicy({
    pongWaitMs: 9_000,
    maxMissedPongs: 2,
    sendPing: () => {
      pings += 1;
      return true;
    },
    onDead: () => {
      deadCount += 1;
    },
    setTimeoutFn: (fn) => {
      const id = seq++;
      timers.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (id) => {
      timers.delete(id as unknown as number);
    },
  });

  const fireOldestTimer = () => {
    const first = timers.entries().next().value;
    if (!first) return false;
    timers.delete(first[0]);
    first[1]();
    return true;
  };

  let expectedDeads = 0;
  for (let cycle = 0; cycle < 500; cycle += 1) {
    const scenario = Math.floor(rand() * 3);
    if (scenario === 0) {
      // Heavy stream activity arrives while pong is delayed -> ZERO false disconnects!
      hb.ping();
      hb.onInboundActivity();
      assert.equal(timers.size, 0);
      assert.equal(hb.getMissedPongs(), 0);
    } else if (scenario === 1) {
      // Transient 1-packet loss on 4G/5G -> 1st timeout retries -> recovery frame arrives -> ZERO disconnects!
      hb.ping();
      assert.equal(fireOldestTimer(), true);
      assert.equal(deadCount, expectedDeads, "single cellular pong miss must NEVER kill connection");
      assert.equal(timers.size, 1, "must immediately arm retry probe");
      hb.onInboundActivity();
      assert.equal(timers.size, 0);
      assert.equal(hb.getMissedPongs(), 0);
    } else {
      // Real tunnel blackout: 2 consecutive missed pongs -> deterministic dead detection!
      hb.ping();
      assert.equal(fireOldestTimer(), true);
      assert.equal(deadCount, expectedDeads);
      assert.equal(fireOldestTimer(), true);
      expectedDeads += 1;
      assert.equal(deadCount, expectedDeads, "2 consecutive misses must always detect dead link");
      hb.reset();
    }
  }
  assert.ok(pings >= 500 && expectedDeads > 100);
});

test("CHAOS-MOB-02: 200-way mobile read stampede, 50-failure cleanup & strict mutating write barrier", async () => {
  const coalescer = createMobileReadCoalescer();
  let readExecs = 0;
  let writeExecs = 0;

  // 1. 200 simultaneous identical reads across 4 methods -> strictly 4 wire RPCs!
  const methods = ["session.events", "agents.list", "portal.list", "browser.status"];
  const readResults = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      coalescer.run("host-1", methods[i % 4]!, { a: 1, b: 2 }, async () => {
        readExecs += 1;
        await new Promise((r) => setTimeout(r, 8));
        return { m: methods[i % 4], seq: readExecs };
      }),
    ),
  );
  assert.equal(readResults.length, 200);
  assert.equal(readExecs, 4, `200 concurrent mobile reads should coalesce to 4, got ${readExecs}`);
  assert.equal(coalescer.inflightCount(), 0);

  // 2. 50 failing reads must never leak inflight entries or jam future reads
  await Promise.allSettled(
    Array.from({ length: 50 }, (_, i) =>
      coalescer.run("host-1", "session.events", { agent: `fail-${i % 5}` }, async () => {
        await new Promise((r) => setTimeout(r, 2));
        throw new Error("5G drop");
      }),
    ),
  );
  assert.equal(coalescer.inflightCount(), 0, "failed reads must clean up inflight map completely");

  // 3. 50 concurrent mutating writes MUST NEVER coalesce and NEVER be retryable
  const mutating = ["terminal.input", "terminal.send", "terminal.keys", "terminal.kill", "agent.create", "portal.input"];
  await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      coalescer.run("host-1", mutating[i % mutating.length]!, { same: true }, async () => {
        writeExecs += 1;
        await new Promise((r) => setTimeout(r, 2));
        return { ok: true };
      }),
    ),
  );
  assert.equal(writeExecs, 50, "mutating writes must NEVER coalesce");
  for (const m of mutating) {
    assert.equal(isTransientRetryableRpc(m, { code: "offline" }), false, `${m} must NEVER auto-retry`);
    assert.equal(isTransientRetryableRpc(m, { code: "timeout" }), false, `${m} must NEVER auto-retry on timeout`);
  }
});

test("CHAOS-MOB-03: 500 randomized multi-homed offer matrices & 5,000 backoff jitter checks", () => {
  const rand = makeRng(0xabc12345);
  const pool = [
    "", "  ", "fe80::1", "fe80::abcd:1234", "100.77.32.10", "100.100.1.5",
    "fd7a:115c:a1e0::1", "192.168.1.42", "10.0.0.8", "172.20.10.2", "203.0.113.9", "127.0.0.1",
  ];

  for (let i = 0; i < 500; i += 1) {
    const sample = Array.from({ length: 8 }, () => pool[Math.floor(rand() * pool.length)]!);
    const nonEmpty = sample.filter((x) => x.trim().length > 0);
    const lastGood = nonEmpty.length > 0 && rand() < 0.7 ? nonEmpty[Math.floor(rand() * nonEmpty.length)]! : null;
    const ordered = orderDirectOfferAddrs(sample, lastGood);

    assert.equal(ordered.length, new Set(nonEmpty.map((x) => x.trim())).size, "must deduplicate cleanly");
    if (lastGood) {
      assert.equal(ordered[0], lastGood.trim(), "last-known-good IP must always be #1");
    } else if (ordered.includes("192.168.1.42") && ordered.includes("fe80::1")) {
      assert.ok(
        ordered.indexOf("192.168.1.42") < ordered.indexOf("fe80::1"),
        "LAN IPv4 must always outrank link-local IPv6",
      );
    }
  }

  // 5,000 backoff bounds + adversarial attempts
  for (let i = 0; i < 5_000; i += 1) {
    const attempt = Math.floor(rand() * 40) - 5; // includes negatives & huge numbers
    const d = computeMobileBackoffMs(attempt, { rng: rand });
    assert.ok(Number.isFinite(d) && d >= 200 && d <= 30_000, `out-of-range backoff ${d} at attempt ${attempt}`);
  }
});
