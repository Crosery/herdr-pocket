/**
 * Permanent regression & chaos stress suite for Track 3.1:
 * - Non-destructive multi-channel SQLite `TurnMailbox` (`main`, `im:*`, `goal:*`, `routine:*`)
 * - 50-concurrent `enqueue` storm + `saveHash` idempotency + strict FIFO preservation
 * - HTTP `GET/POST /v1/assistant/queue` (`enqueue | edit | reorder | remove | pause | resume | steer_now`)
 * - Crash-safe restart recovery (`recoverInFlight()`) + 10-minute `editId` lock auto-expiration
 * - `TurnSlots` strict foreground user priority + explicit slot yield while parked awaiting confirmation
 * - `busyMessageMode: "queue"` non-destructive queuing vs default `"steer"` preemption compatibility
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { Device, RpcResult } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import {
  MAILBOX_EDIT_LOCK_TTL_MS,
  MailboxError,
  TurnMailbox,
} from "../src/assistant/turnMailbox.ts";
import { TurnSlotError, TurnSlots } from "../src/assistant/turnSlots.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const ADMIN_TOKEN = "admin-token-mailbox-stress-0123456789";
const WAIT_POLL_MS = 10;
const WAIT_TIMEOUT_MS = 3_000;
const STEER_SLA_MS = 1_000;

async function waitUntil(pred: () => boolean, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function makeDirectHost(dev: Device) {
  return {
    devices: () => [dev],
    agents: () => [],
    call: async () => ({}) as RpcResult<never>,
    toViewers: () => {},
    log: () => {},
  };
}

function lastUserText(req: LlmRequest): string {
  const last = [...req.messages].reverse().find((m) => m.role === "user");
  return typeof last?.content === "string" ? last.content : "";
}

async function apiJson(base: string, path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const raw = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { status: res.status, json, raw };
}

describe("Track 3.1: Non-destructive multi-channel TurnMailbox & TurnSlots stress", () => {
  test("50-concurrent enqueue storm + saveHash idempotency + multi-channel isolation preserve strict FIFO", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-mbx-storm-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: ADMIN_TOKEN,
      log: () => {},
      llm: async () => ({ content: [{ type: "text", text: "收到" }], stopReason: "end_turn", model: "test" }),
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const code = (await apiJson(base, "/v1/pair/codes", { token: ADMIN_TOKEN, body: { kind: "viewer" } })).json.code;
    const viewer = (await apiJson(base, "/v1/pair", { body: { code, name: "Phone", kind: "viewer" } })).json as { token: string };

    // Pause main so all 50 concurrent enqueues accumulate deterministically in SQLite.
    const paused = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "pause", channel: "main" },
    });
    assert.equal(paused.status, 200);
    assert.equal(paused.json.paused, true);

    // Fire 50 concurrent enqueue requests: 25 unique saveHash keys x 2 duplicates each.
    const UNIQUE_COUNT = 25;
    const stormRequests = Array.from({ length: UNIQUE_COUNT * 2 }, (_, idx) => {
      const bucket = idx % UNIQUE_COUNT;
      return apiJson(base, "/v1/assistant/queue", {
        token: viewer.token,
        body: {
          action: "enqueue",
          channel: "main",
          text: `storm-message-${bucket}`,
          saveHash: `hash-bucket-${bucket}`,
        },
      });
    });
    const responses = await Promise.all(stormRequests);
    assert.ok(responses.every((r) => r.status === 200 && r.json.ok === true));

    const createdCount = responses.filter((r) => r.json.deduplicated === false).length;
    const dedupedCount = responses.filter((r) => r.json.deduplicated === true).length;
    assert.equal(createdCount, UNIQUE_COUNT, "strictly 1 row created per unique saveHash");
    assert.equal(dedupedCount, UNIQUE_COUNT, "all 25 duplicate submissions must deduplicate");

    const listed = await apiJson(base, "/v1/assistant/queue?channel=main", { token: viewer.token });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.totalQueued, UNIQUE_COUNT);
    assert.equal(listed.json.items.length, UNIQUE_COUNT);
    const positions = listed.json.items.map((it: { position: number }) => it.position);
    for (let i = 1; i < positions.length; i += 1) {
      assert.ok(positions[i] > positions[i - 1], "FIFO positions must be strictly increasing");
    }

    // Multi-channel isolation: im:*, goal:*, routine:* stay isolated from main and from each other.
    for (const ch of ["im:feishu-dm", "goal:g-alpha", "routine:morning-brief"] as const) {
      const res = await apiJson(base, "/v1/assistant/queue", {
        token: viewer.token,
        body: { action: "enqueue", channel: ch, text: `msg-for-${ch}`, saveHash: `same-hash-across-channels` },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.deduplicated, false, `saveHash is scoped per channel (${ch})`);
      assert.equal(res.json.entry.channel, ch);
    }
    const imList = await apiJson(base, "/v1/assistant/queue?channel=im:feishu-dm", { token: viewer.token });
    assert.equal(imList.json.totalQueued, 1);
    assert.equal(imList.json.items[0].text, "msg-for-im:feishu-dm");

    // Malformed channel rejected with 400.
    const badCh = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "enqueue", channel: "invalid:channel", text: "nope" },
    });
    assert.equal(badCh.status, 400);
  });

  test("HTTP POST /v1/assistant/queue supports edit (with editId lock), reorder, remove, pause, resume, and steer_now", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-mbx-http-"));
    const handledPrompts: string[] = [];
    let releaseSlowTurn: (() => void) | null = null;
    let slowTurnEntered = false;

    const llm: Llm = async (req): Promise<LlmResult> => {
      const txt = lastUserText(req);
      const latestLine = txt.split("\n").map((s) => s.trim()).filter(Boolean).at(-1) ?? txt;
      handledPrompts.push(latestLine);
      if (latestLine === "SLOW_HOLD_TURN") {
        slowTurnEntered = true;
        await new Promise<void>((resolve) => {
          releaseSlowTurn = resolve;
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "slow-done" }], stopReason: "end_turn", model: "test" };
      }
      return { content: [{ type: "text", text: `reply:${latestLine}` }], stopReason: "end_turn", model: "test" };
    };

    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: ADMIN_TOKEN,
      log: () => {},
      llm,
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
      releaseSlowTurn?.();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const code = (await apiJson(base, "/v1/pair/codes", { token: ADMIN_TOKEN, body: { kind: "viewer" } })).json.code;
    const viewer = (await apiJson(base, "/v1/pair", { body: { code, name: "Desktop", kind: "viewer" } })).json as { token: string };

    // Pause, enqueue A / B / C
    await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "pause" } });
    const eA = (await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "enqueue", text: "task-A" } })).json.entry;
    const eB = (await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "enqueue", text: "task-B" } })).json.entry;
    const eC = (await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "enqueue", text: "task-C" } })).json.entry;

    // 2-phase crash-safe editId lock on B
    const locked = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "edit", id: eB.id, lock: true },
    });
    assert.equal(locked.status, 200);
    assert.ok(typeof locked.json.editId === "string" && locked.json.editId.length > 0);
    assert.ok(typeof locked.json.lockExpiresAt === "number");

    // Foreign edit & remove must be rejected with 409 edit_locked
    const badEdit = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "edit", id: eB.id, text: "hijack", editId: "wrong-editor" },
    });
    assert.equal(badEdit.status, 409);
    assert.equal(badEdit.json.error.code, "edit_locked");
    const badRemove = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "remove", id: eB.id },
    });
    assert.equal(badRemove.status, 409);

    // Matching editId commits cleanly and releases lock
    const committed = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "edit", id: eB.id, editId: locked.json.editId, text: "task-B-edited" },
    });
    assert.equal(committed.status, 200);
    assert.equal(committed.json.entry.text, "task-B-edited");
    assert.equal(committed.json.entry.editId, undefined);

    // Reorder: [C, B-edited, A] then move A to index 0 -> [A, C, B-edited]
    const reordered1 = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "reorder", ids: [eC.id, eB.id, eA.id] },
    });
    assert.deepEqual(reordered1.json.items.map((x: { id: string }) => x.id), [eC.id, eB.id, eA.id]);

    const reordered2 = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "reorder", id: eA.id, toIndex: 0 },
    });
    assert.deepEqual(reordered2.json.items.map((x: { id: string }) => x.id), [eA.id, eC.id, eB.id]);

    // Remove C -> leaves [A, B-edited]
    const removed = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "remove", id: eC.id },
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.removed, true);
    assert.deepEqual(removed.json.items.map((x: { text: string }) => x.text), ["task-A", "task-B-edited"]);

    // Resume drains [task-A, task-B-edited] in exact FIFO order
    const resumed = await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "resume" } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.paused, false);
    await waitUntil(() => handledPrompts.includes("task-B-edited") && !relay.assistant.state().busy);
    assert.deepEqual(handledPrompts.slice(0, 2), ["task-A", "task-B-edited"]);

    // Enable queue mode, start a slow turn, queue Q1 & Q2, then steer_now Q2 (< 1s preemption)
    const setMode = await apiJson(base, "/v1/assistant/settings", {
      token: viewer.token,
      body: { busyMessageMode: "queue" },
    });
    assert.equal(setMode.status, 200);
    assert.equal(setMode.json.busyMessageMode, "queue");

    await apiJson(base, "/v1/assistant/messages", { token: viewer.token, body: { text: "SLOW_HOLD_TURN" } });
    await waitUntil(() => slowTurnEntered);

    const q1 = (await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "enqueue", text: "queued-Q1" } })).json.entry;
    const q2 = (await apiJson(base, "/v1/assistant/queue", { token: viewer.token, body: { action: "enqueue", text: "urgent-Q2" } })).json.entry;
    assert.equal(q1.status, "queued");
    assert.equal(q2.status, "queued");

    const t0 = Date.now();
    const steered = await apiJson(base, "/v1/assistant/queue", {
      token: viewer.token,
      body: { action: "steer_now", id: q2.id },
    });
    assert.equal(steered.status, 200);
    assert.equal(steered.json.steered, true);
    await waitUntil(() => handledPrompts.includes("urgent-Q2") && handledPrompts.includes("queued-Q1") && !relay.assistant.state().busy, STEER_SLA_MS);
    assert.ok(Date.now() - t0 < STEER_SLA_MS, "steer_now must preempt slow turn in < 1s");

    const idxQ2 = handledPrompts.indexOf("urgent-Q2");
    const idxQ1 = handledPrompts.indexOf("queued-Q1");
    assert.ok(idxQ2 > 0 && idxQ1 > idxQ2, `urgent-Q2 must run before queued-Q1 (got ${JSON.stringify(handledPrompts)})`);
  });

  test("crash recovery restores in_flight entry to FIFO head, encrypts payload at rest, and auto-releases expired 10m editId locks", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-mbx-crash-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = `${dbPath}.key`;
    let clockMs = Date.parse("2026-12-23T00:00:00Z");

    try {
      const store1 = new Store(dbPath);
      const sealer1 = new Sealer(keyPath);
      const mbx1 = store1.turnMailbox(sealer1, { now: () => clockMs });

      const m1 = mbx1.enqueue({ channel: "main", text: "secret-plan-alpha", saveHash: "h-alpha" }).entry;
      const m2 = mbx1.enqueue({ channel: "main", text: "secret-plan-beta", saveHash: "h-beta" }).entry;
      const m3 = mbx1.enqueue({ channel: "main", text: "secret-plan-gamma" }).entry;

      // Claim M1 (now in_flight) and acquire edit lock on M2
      const claimed = mbx1.claimNext("main");
      assert.equal(claimed?.id, m1.id);
      assert.equal(claimed?.status, "in_flight");

      const lockRes = mbx1.edit({ id: m2.id, lock: true, editId: "editor-crashed" });
      assert.equal(lockRes.editId, "editor-crashed");

      // While M2 is edit-locked, claimNext skips M2 and would claim M3; do not claim M3 yet.
      // Verify AES-256-GCM ciphertext at rest: plaintext must NEVER appear in raw SQLite row.
      const rawDb = new DatabaseSync(dbPath, { readOnly: true });
      const rawRows = rawDb.prepare("SELECT payload FROM assistant_mailbox").all() as Array<{ payload: string }>;
      rawDb.close();
      assert.equal(rawRows.length, 3);
      for (const r of rawRows) {
        assert.equal(r.payload.includes("secret-plan"), false, "mailbox payload must be AES-256-GCM sealed at rest");
      }

      // Simulate hard crash: close store1 without completing M1 or releasing M2's edit lock.
      store1.close();

      // Restart 5 minutes later (within 10m TTL): M1 recovers to queued at head, M2 lock still live.
      clockMs += Math.floor(MAILBOX_EDIT_LOCK_TTL_MS / 2);
      const store2 = new Store(dbPath);
      const sealer2 = new Sealer(keyPath);
      const mbx2 = store2.turnMailbox(sealer2, { now: () => clockMs });

      const afterRestart = mbx2.list({ channel: "main" });
      assert.equal(afterRestart.totalQueued, 3);
      assert.deepEqual(
        afterRestart.items.map((x) => [x.id, x.status, x.text]),
        [
          [m1.id, "queued", "secret-plan-alpha"],
          [m2.id, "queued", "secret-plan-beta"],
          [m3.id, "queued", "secret-plan-gamma"],
        ],
      );
      assert.equal(afterRestart.items[1]?.editId, "editor-crashed", "live edit lock stays protected before 10m TTL");
      assert.throws(
        () => mbx2.edit({ id: m2.id, text: "unauthorized-override" }),
        (err: unknown) => err instanceof MailboxError && err.code === "edit_locked",
      );

      // Advance clock past the 10-minute TTL: lock auto-releases on read/claim/edit!
      clockMs += MAILBOX_EDIT_LOCK_TTL_MS;
      const unlockedList = mbx2.list({ channel: "main" });
      assert.equal(unlockedList.items[1]?.editId, undefined, "expired 10m editId lock must auto-release");

      // Now M2 can be edited without the dead editor's editId, and FIFO claims M1 -> M2 -> M3.
      mbx2.edit({ id: m2.id, text: "secret-plan-beta-v2" });
      assert.equal(mbx2.claimNext("main")?.text, "secret-plan-alpha");
      assert.equal(mbx2.claimNext("main")?.text, "secret-plan-beta-v2");
      assert.equal(mbx2.claimNext("main")?.text, "secret-plan-gamma");
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("TurnSlots enforces strict foreground priority over goal:*/routine:* and yields active slot while parked for human approval", async () => {
    const slots = new TurnSlots({ maxSlots: 1 });
    try {
      // 1. Strict priority ordering under contention
      const holder = await slots.acquire({ channel: "main", priority: "foreground", label: "initial" });
      const order: string[] = [];

      const runQueued = (channel: string, tag: string, priority?: "foreground" | "interactive" | "background") =>
        slots.acquire({ channel, ...(priority ? { priority } : {}), label: tag }).then((lease) => {
          order.push(tag);
          lease.release();
        });

      const pGoal1 = runQueued("goal:g1", "goal-1");
      const pRoutine1 = runQueued("routine:r1", "routine-1");
      const pIm1 = runQueued("im:feishu", "im-1");
      const pFg1 = runQueued("main", "fg-1");
      const pGoal2 = runQueued("goal:g2", "goal-2");
      const pFg2 = runQueued("main", "fg-2");

      assert.deepEqual(slots.snapshot().queuedByPriority, { foreground: 2, interactive: 1, background: 3 });
      holder.release();
      await Promise.all([pGoal1, pRoutine1, pIm1, pFg1, pGoal2, pFg2]);
      assert.deepEqual(order, ["fg-1", "fg-2", "im-1", "goal-1", "routine-1", "goal-2"]);

      // 2. Explicit slot yield while parked awaiting human approval -> zero deadlock!
      const timeline: string[] = [];
      let approveHuman!: () => void;
      const approvalGate = new Promise<string>((resolve) => {
        approveHuman = () => resolve("approved-by-owner");
      });

      const turnA = (async () => {
        const leaseA = await slots.acquire({ channel: "main", priority: "foreground", label: "turn-A" });
        timeline.push("A:acquired");
        try {
          const decision = await slots.withYieldedSlot(leaseA, "awaiting_human_approval", async () => {
            timeline.push(`A:parked(${leaseA.state})`);
            assert.equal(slots.snapshot().parkedCount, 1);
            assert.equal(slots.snapshot().activeCount, 0);
            return await approvalGate;
          });
          timeline.push(`A:resumed(${leaseA.state}:${decision})`);
        } finally {
          leaseA.release();
          timeline.push("A:released");
        }
      })();

      await waitUntil(() => timeline.includes("A:parked(parked)"));

      // Turn B (queued foreground) runs completely while Turn A is parked!
      const leaseB = await slots.acquire({ channel: "main", priority: "foreground", label: "turn-B" });
      timeline.push("B:acquired");
      assert.equal(slots.snapshot().activeCount, 1);
      assert.equal(slots.snapshot().parkedCount, 1);
      leaseB.release();
      timeline.push("B:released");

      // Now grant human approval so Turn A cleanly re-acquires and finishes
      approveHuman();
      await turnA;

      assert.deepEqual(timeline, [
        "A:acquired",
        "A:parked(parked)",
        "B:acquired",
        "B:released",
        "A:resumed(active:approved-by-owner)",
        "A:released",
      ]);
      assert.equal(slots.snapshot().activeCount, 0);
      assert.equal(slots.snapshot().parkedCount, 0);

      // 3. Abortable acquisition never leaks or blocks subsequent waiters
      const holdForAbort = await slots.acquire({ channel: "main" });
      const ac = new AbortController();
      const abortedWait = slots.acquire({ channel: "goal:cancel-me", signal: ac.signal });
      ac.abort();
      await assert.rejects(
        () => abortedWait,
        (err: unknown) => err instanceof TurnSlotError && err.code === "aborted",
      );
      holdForAbort.release();
    } finally {
      slots.close();
    }
  });

  test("busyMessageMode='queue' queues non-destructively while default no-arg say() preserves immediate 'steer' compatibility", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-mbx-modes-"));
    const storeQueue = new Store(join(dir, "queue.db"));
    const storeSteer = new Store(join(dir, "steer.db"));
    t.after(() => {
      storeQueue.close();
      storeSteer.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev: Device = { id: "host-1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() };

    // A. Queue mode: Turn 1 runs undisturbed while Turn 2 & Turn 3 queue in FIFO order
    const queueEvents: string[] = [];
    let releaseTurn1!: () => void;
    let turn1Started = false;
    let turn1Aborted = false;

    const queueAsst = new Assistant({
      store: storeQueue,
      host: makeDirectHost(hostDev),
      busyMessageMode: "queue",
      llm: async (req) => {
        const txt = lastUserText(req);
        queueEvents.push(`start:${txt}`);
        if (txt === "first-long") {
          turn1Started = true;
          req.signal?.addEventListener("abort", () => { turn1Aborted = true; }, { once: true });
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve;
            req.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        queueEvents.push(`end:${txt}`);
        return { content: [{ type: "text", text: `done:${txt}` }], stopReason: "end_turn", model: "test" };
      },
    });
    t.after(() => queueAsst.close());

    queueAsst.say("first-long");
    await waitUntil(() => turn1Started);
    queueAsst.say("second-queued");
    queueAsst.say("third-queued");
    assert.equal(turn1Aborted, false, "queue mode MUST NOT abort active Turn 1");
    assert.equal(queueAsst.listQueue().totalQueued, 2);

    releaseTurn1();
    await waitUntil(() => queueEvents.includes("end:third-queued") && !queueAsst.state().busy);
    assert.equal(turn1Aborted, false);
    assert.deepEqual(queueEvents, [
      "start:first-long",
      "end:first-long",
      "start:second-queued",
      "end:second-queued",
      "start:third-queued",
      "end:third-queued",
    ]);

    // B. Default no-arg say() (busyMessageMode defaults to "steer"): immediately preempts hung Turn 1 (< 1s)
    let steerTurn1Entered = false;
    let steerTurn1Aborted = false;
    let steerTurn2Done = false;

    const steerAsst = new Assistant({
      store: storeSteer,
      host: makeDirectHost(hostDev),
      llm: async (req) => {
        const txt = lastUserText(req);
        if (txt === "hung-turn") {
          steerTurn1Entered = true;
          await new Promise<void>((resolve) => {
            req.signal?.addEventListener("abort", () => {
              steerTurn1Aborted = true;
              resolve();
            }, { once: true });
          });
          return { content: [{ type: "text", text: "aborted" }], stopReason: "end_turn", model: "test" };
        }
        steerTurn2Done = true;
        return { content: [{ type: "text", text: "steered-ok" }], stopReason: "end_turn", model: "test" };
      },
    });
    t.after(() => steerAsst.close());

    steerAsst.say("hung-turn");
    await waitUntil(() => steerTurn1Entered);
    const t0 = Date.now();
    steerAsst.say("switch-now");
    await waitUntil(() => steerTurn2Done && !steerAsst.state().busy, STEER_SLA_MS);
    assert.equal(steerTurn1Aborted, true, "default say() must still preempt hung Turn 1");
    assert.ok(Date.now() - t0 < STEER_SLA_MS, "default steer must settle in < 1s");
  });
});
