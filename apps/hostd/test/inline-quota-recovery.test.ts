import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { ConvEvent, EventBody } from "@herdr-pocket/protocol";
import { type HcTerminal, HcAdapter } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { assertHcTargetAcceptsInput } from "../src/hcTargetGuard.ts";
import { ownerHost } from "./ownerOperationsHarness.ts";

const limit = "■ You've hit your usage limit.";
const prompt = "› Ask Codex to do anything\n  ? for shortcuts";
const idleScreen = limit + "\n" + prompt;
const success: EventBody[] = [
  { kind: "turn_start" },
  { kind: "assistant_message", text: "已检查，三个任务都完成了。" },
  { kind: "turn_end", reason: "completed" },
];

async function observed(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { host, deviceId, base } = ownerHost(t);
  const address = randomUUID(), session = "codex:" + randomUUID();
  const term: HcTerminal = {
    address, pid: process.ppid, created_ms: Date.now(), state: "live", turn: 1,
    status: { app: "codex", state: "idle" }, status_ms: Date.now(),
    foreground: { pid: process.pid, argv: ["codex"], cwd: base },
  };
  host.hc.terminals.set(address, term);
  const raw = HcAdapter.toAgent(term, deviceId);
  raw.sessionKey = session;
  host.agents = [raw];
  host.collect = Host.prototype.collect.bind(host);
  host["uniflo"].enrich = agents => agents.map(a => ({ ...a, sessionKey: session }));
  host["scheduleInteractionRescan"] = () => {};
  host["publish"] = () => { host.agents = host.collect(); };
  const current = () => host.collect().find(a => a.key === raw.key)!;
  const scan = async (text = idleScreen) => {
    host.hc.snapshotWithMeta = async () => ({ text, ansi: text, cols: 80, rows: 24, altScreen: false });
    host["scannedIdleSigByAgent"].delete(raw.key);
    await host["refreshScreenQueues"]();
    host["publish"]();
    return current();
  };
  const began = Date.now();
  let sequence = 0;
  const event = (data: EventBody, options: Partial<ConvEvent> = {}) => {
    t.mock.timers.tick(1);
    host["observeLiveSessionEvent"](session, {
      ...data, session, id: randomUUID(), ts: Date.now(), pos: String(++sequence), ...options,
    } as ConvEvent);
  };
  const check = () => assertHcTargetAcceptsInput(current(), term);
  assert.equal((await scan()).errored, true);
  assert.equal(current().sessionKey, session);
  assert.throws(check, /blocked/);
  return { host, event, term, scan, check, began, current };
}

test("an unchanged idle composer is not recovery; one newer successful turn retires only that old screen", async t => {
  const f = await observed(t);
  f.event({ kind: "user_message", text: "/usage" });
  assert.equal((await f.scan()).status, "blocked");
  for (const e of success) f.event(e);
  for (const _ of success) {
    const a = await f.scan();
    assert.equal(a.status, "idle");
    assert.ok(!a.errored);
    assert.doesNotThrow(f.check);
  }
  await f.scan(limit + " Try again later.\n" + prompt);
  assert.throws(f.check, /blocked/);
});

test("a fresh typographic apostrophe limit is retained even after the previous banner was retired", async t => {
  const f = await observed(t);
  for (const e of success) f.event(e);
  assert.equal((await f.scan()).status, "idle");
  const a = await f.scan(idleScreen.replace("You've", "You’ve"));
  assert.equal(a.errored, true);
  assert.throws(f.check, /blocked/);
});

test("replay, incomplete or failed turns and another generation cannot overrule an active inline limit", async t => {
  const cases: Record<string, (f: Awaited<ReturnType<typeof observed>>) => void> = {
    idle: () => {},
    "old events": f => success.forEach(e => f.event(e, { ts: f.began })),
    "wrong session": f => success.forEach(e => f.event(e, { session: randomUUID() })),
    "no start": f => success.slice(1).forEach(e => f.event(e)),
    "aborted": f => { f.event(success[0]!); f.event(success[1]!); f.event({ kind: "turn_end", reason: "turn_aborted" }); },
    "partial": f => { f.event(success[0]!); f.event(success[1]!, { partial: true }); f.event(success[2]!); },
    "truncated": f => { f.event(success[0]!); f.event(success[1]!, { truncated: true }); f.event(success[2]!); },
    "limit message": f => { f.event(success[0]!); f.event({ kind: "assistant_message", text: limit }); f.event(success[2]!); },
    "pending approval": f => { success.forEach(e => f.event(e)); f.term.status!.kind = "permission"; },
    "replaced terminal": f => { success.forEach(e => f.event(e)); f.term.created_ms!++; },
    "out of order": f => success.forEach(e => f.event(e, { pos: "1" })),
    "server error": f => { f.event(success[0]!); f.event(success[1]!); f.event({ kind: "system", subtype: "error", text: limit }); f.event(success[2]!); },
    "new failure": f => { success.forEach(e => f.event(e)); f.event({ kind: "system", subtype: "quota", text: limit }); },
    "different PID": f => { success.forEach(e => f.event(e)); f.term.foreground!.pid!++; },
    "different turn": f => { success.forEach(e => f.event(e)); f.term.turn!++; },
    "new attempt": f => { success.forEach(e => f.event(e)); f.event(success[0]!); },
  };
  for (const [label, replay] of Object.entries(cases)) await t.test(label, async child => {
    const f = await observed(child);
    replay(f);
    assert.equal((await f.scan()).status, "blocked");
    assert.throws(f.check, /blocked/);
  });
});
