import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { PortalInputAction } from "@herdr-pocket/protocol";
import * as browserUx from "../src/lib/browserUx.ts";
import { mockApi, DEMO_URL } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";
import { resetPortalClientStateForTest, subscribePortalFrames } from "../src/lib/portalClient.ts";

type Wheel = Extract<PortalInputAction, { type: "wheel" }>;
const wheel = (i: number): Wheel => ({ type: "wheel", nx: i / 8192, ny: 0.25, deltaX: 0.125, deltaY: -0.5 });

test("LAN browser wheel starts before rAF, preserves subpixels at the latest pointer and bounds outstanding RPCs", async () => {
  let tick: (() => void) | undefined;
  const q = browserUx.createStageWheelQueue(
    (cb) => {
      tick = cb;
      return 1;
    },
    () => {
      tick = undefined;
    },
  );
  const sent: Wheel[] = [];
  const acks: Array<(ok: boolean) => void> = [];
  const send = (input: Wheel) => {
    sent.push(input);
    return new Promise<void>((resolve, reject) => acks.push((ok) => (ok ? resolve() : reject(new Error("uncertain")))));
  };
  for (let i = 1; i <= 8192; i++) {
    q.push(wheel(i), send, "lan-p2p", true);
    if (i === 1) assert.equal(sent.length, 1);
    const cb = tick;
    tick = undefined;
    cb?.();
  }
  assert.equal(sent.length, 4);
  acks.shift()!(false);
  await settle();
  assert.equal(sent.length, 5, "failed writes may have reached the page, do not replay");
  assert.deepEqual(sent.at(-1), { ...wheel(8192), deltaX: 1023.5, deltaY: -4094 });
  q.push(wheel(1), send, "lan-p2p", true);
  q.clear();
  q.push(wheel(2), send, "lan-p2p", true);
  assert.deepEqual(sent.at(-1), wheel(2), "a new tab does not wait on any retired RPC");
  for (const ack of acks) ack(true);
  await settle();
  assert.equal(sent.length, 6);
});

test("a pending relay tick merges into a LAN promotion once, preserves non-browser pacing and cancels on close", () => {
  const ticks = new Map<number, () => void>();
  let id = 0;
  const q = browserUx.createStageWheelQueue(
    (cb) => {
      ticks.set(++id, cb);
      return id;
    },
    (key) => {
      ticks.delete(key);
    },
  );
  const sent: Wheel[] = [];
  const send = (input: Wheel) => {
    sent.push(input);
  };
  for (let i = 0; i < 1024; i++) q.push(wheel(i), send, "relay", true);
  assert.equal(ticks.size, 1);
  assert.equal(sent.length, 0);
  q.push(wheel(8192), send, "lan-p2p", true);
  assert.equal(ticks.size, 1);
  assert.deepEqual(sent, [{ ...wheel(8192), deltaX: 128.125, deltaY: -512.5 }]);
  q.push(wheel(10), send, "lan-p2p", false);
  assert.equal(ticks.size, 1);
  assert.equal(sent.length, 1);
  q.clear();
  assert.equal(ticks.size, 0);
});

test("LAN frame ACK is immediate, single-flight and cumulative across an outstanding RPC", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 0, 1) });
  const previous = settingsStore.get().server;
  settingsStore.set({ server: DEMO_URL });
  resetPortalClientStateForTest();
  let push!: (ev: unknown) => void;
  const calls: number[] = [];
  const releases: Array<() => void> = [];
  t.mock.method(
    mockApi,
    "subscribe",
    (_h: string, _s: string, _p: unknown, deliver: typeof push, notify: (ev: unknown) => void) => {
      push = deliver;
      notify({ kind: "live" });
      return () => {};
    },
  );
  t.mock.method(mockApi, "call", async (_h: string, method: string, p: { input: { seq: number } }) => {
    assert.equal(method, "portal.input");
    calls.push(p.input.seq);
    await new Promise<void>((resolve) => releases.push(resolve));
    return { ok: true };
  });
  const stop = subscribePortalFrames("remote", "view");
  t.after(() => {
    stop();
    resetPortalClientStateForTest();
    settingsStore.set({ server: previous });
  });
  const emit = (seq: number) =>
    push({
      kind: "portal_frame",
      seq,
      portalId: "view",
      width: 800,
      height: 600,
      transport: "lan-p2p",
      mime: "image/jpeg",
      rawBytes: new Uint8Array([1]),
      data: "",
      at: seq,
    });
  emit(1);
  await settle();
  assert.deepEqual(calls, [1]);
  emit(2);
  await settle();
  assert.deepEqual(calls, [1]);
  releases.shift()!();
  await settle();
  assert.deepEqual(calls, [1, 2]);
  for (let i = 3; i <= 2048; i++) emit(i);
  assert.deepEqual(calls, [1, 2]);
  releases.shift()!();
  await settle();
  assert.deepEqual(calls, [1, 2, 2048]);
  emit(2049);
  stop();
  releases.shift()!();
  await settle();
  t.mock.timers.tick(6000);
  assert.deepEqual(calls, [1, 2, 2048]);
});

test("a 120Hz trackpad cannot trigger two full LAN encodes per display frame", async () => {
  let next: (() => void) | undefined;
  const q = browserUx.createStageWheelQueue(
    (cb) => {
      assert.equal(next, undefined);
      next = cb;
      return 1;
    },
    () => {
      next = undefined;
    },
  );
  const tick = () => {
    const cb = next;
    next = undefined;
    cb?.();
  };
  const delivered: number[] = [];
  for (let i = 0; i < 600; i++) {
    q.push(
      wheel(i),
      (input) => {
        delivered.push(input.deltaY);
      },
      "lan-p2p",
      true,
    );
    if (i % 2 === 1) {
      tick();
      await settle();
    }
  }
  tick();
  assert.equal(next, undefined);
  assert.equal(delivered.length, 301, "leading edge then one write per animation tick");
  assert.equal(
    delivered.reduce((a, b) => a + b, 0),
    -300,
  );
});
