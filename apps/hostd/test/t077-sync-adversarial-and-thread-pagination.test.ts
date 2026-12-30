import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Agent, ConvEvent, PeerAgentRef } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { PeerInbox } from "../src/peers.ts";
import {
  SessionDiscoveryCoalescer,
  UnboundAgentBindEscalator,
  computeStreamCatchupDelivery,
  encodeThreadWindowCursor,
  isUserFacingMessageToolName,
  mergeLiveRootsIntoFetchedRoots,
  unwrapThreadWindowCursor,
} from "../src/sessionSyncHelpers.ts";
import { assertHcTargetAcceptsInput } from "../src/hcTargetGuard.ts";
import { formatBudgetedThreadEvents, parseThreadCursor } from "../src/spatialLayout.ts";
import { UnifloAdapter, toConvEvent, type UnifloSession } from "../src/uniflo.ts";

const BASE_CLOCK_MS = 1_800_000_000_000;

function makeConvEvent(id: string, pos: string, session: string, text: string, partial = false): ConvEvent {
  return {
    id,
    pos,
    session,
    kind: "assistant_message",
    text,
    ts: BASE_CLOCK_MS + Number(pos),
    partial,
  };
}

test("Uniflo explicit hint ownership prevents order-dependent hijack even when another window shares a stale PID", () => {
  const cwd = "/workspace/demo";
  const pm: Agent = { key: "d/hc:pane-pm", deviceId: "d", source: "hc", localId: "pane-pm", harness: "codex", cwd, status: "working", isShell: false, updatedAt: 0, programPid: 11101 };
  const dev: Agent = { key: "d/hc:pane-dev", deviceId: "d", source: "hc", localId: "pane-dev", harness: "codex", cwd, status: "working", isShell: false, updatedAt: 0, programPid: 22202 };
  const rootB: UnifloSession = { key: "codex:root-b", harness: "codex", cwd, status: "work", pid: 11101, started_at: BASE_CLOCK_MS, updated_at: BASE_CLOCK_MS + 100 };

  for (const order of [[pm, dev], [dev, pm]]) {
    const u = new UnifloAdapter("https://pocket.example.com");
    u.asyncTranscriptMeta = true;
    u.sessions = [rootB];
    const pids = new Map([[pm.key, 11101], [dev.key, 22202]]);
    const hints = new Map([[pm.key, "codex:root-a-unindexed"], [dev.key, rootB.key]]);
    const created = new Map([[pm.key, BASE_CLOCK_MS - 1_000], [dev.key, BASE_CLOCK_MS - 1_000]]);
    const enriched = u.enrich(order, pids, hints, created);
    const byId = Object.fromEntries(enriched.map((a) => [a.localId, a.sessionKey ?? null]));
    assert.deepEqual(byId, { "pane-pm": null, "pane-dev": "codex:root-b" });
  }
});

test("PeerInbox handles sender-first monotonic session bind with early status() and rejects cleared/wrong instances", () => {
  const senderInitial: PeerAgentRef = { agent: "dev/hc:sender", programPid: 1001, sessionKey: undefined };
  const senderBound: PeerAgentRef = { agent: "dev/hc:sender", programPid: 1001, sessionKey: "codex:s-sender-1" };
  const senderCleared: PeerAgentRef = { agent: "dev/hc:sender", programPid: 1001, sessionKey: "codex:s-sender-2", sessionClearedAt: BASE_CLOCK_MS };
  const workerInitial: PeerAgentRef = { agent: "dev/hc:worker", programPid: 2002, sessionKey: undefined };
  const workerBound: PeerAgentRef = { agent: "dev/hc:worker", programPid: 2002, sessionKey: "codex:s-worker-1" };
  const workerWrong: PeerAgentRef = { agent: "dev/hc:worker", programPid: 2002, sessionKey: "codex:s-worker-other" };

  const inbox = new PeerInbox();
  const id = inbox.start(senderInitial, workerInitial);
  inbox.store(id, senderInitial, workerInitial);

  // Sender binds first and calls status() before worker replies -> ratchets sent.from!
  assert.equal(inbox.status(id, senderBound), undefined);
  // Worker looks up original inbound envelope (whose from still has sessionKey: undefined) and replies -> MUST succeed!
  const replyTo = inbox.lookup(id, workerBound);
  assert.equal(replyTo.agent, senderInitial.agent);
  inbox.receiveReply(id, replyTo, workerBound, "dev", "verified");
  assert.equal(inbox.status(id, senderBound), "verified");

  // Cleared sender or foreign worker MUST be rejected.
  assert.throws(() => inbox.status(id, senderCleared), /unknown peer request/);
  assert.throws(() => inbox.lookup(id, workerWrong), /unknown peer message/);
});

test("SSE discovery coalescer and live-root merge prevent 16x partial storms and stale HTTP list overwrites", () => {
  let now = BASE_CLOCK_MS;
  const coalescer = new SessionDiscoveryCoalescer(() => now);
  let notifications = 0;
  for (let i = 0; i < 16; i += 1) {
    if (coalescer.shouldNotify("codex:burst-sess")) notifications += 1;
    now += 20;
  }
  assert.equal(notifications, 1, "16 rapid partial frames for one unknown session must trigger only 1 discovery");

  let probes = 0;
  const escalator = new UnboundAgentBindEscalator(() => { probes += 1; }, () => now);
  escalator.sync([{ agentKey: "d/hc:a1", pid: 101 }, { agentKey: "d/hc:a2", pid: 102 }]);
  for (let i = 0; i < 10; i += 1) {
    escalator.triggerNow();
    now += 10;
  }
  assert.equal(probes, 1, "rapid burst triggerNow calls must coalesce into 1 bind probe");
  escalator.dispose();

  const liveSession: UnifloSession = { key: "codex:live-abc", harness: "codex", cwd: "/workspace/demo", status: "work", updated_at: BASE_CLOCK_MS + 50 };
  const liveMap = new Map([[liveSession.key, { session: liveSession, seq: 2 }]]);
  const merged = mergeLiveRootsIntoFetchedRoots([], liveMap, 1);
  assert.deepEqual(merged.map((s) => s.key), ["codex:live-abc"], "stale pre-SSE HTTP list must never erase live SSE root session");
});

test("Cross-window thread pagination walks >2 upstream windows cleanly without looping, drops, or HEAD fallback on anchor miss", async (t) => {
  // Construct 300 events across 3 upstream windows (120 per window) including oversized message & same-pos sibling events.
  const total = 300;
  const allEvents: ConvEvent[] = [];
  for (let i = 1; i <= total; i += 1) {
    allEvents.push(makeConvEvent(`ev-${i}`, String(i), "codex:hist-1", `msg-${i} ` + "x".repeat(480)));
  }
  // Add an extra sibling event sharing numeric pos "300" to verify canonical ev: preserves same-pos siblings!
  allEvents.push(makeConvEvent("ev-300-peer", "300", "codex:hist-1", "same-pos-sibling"));

  const sessionRef = { deviceId: "d", agentKey: "d/hc:t1", sessionKey: "codex:hist-1", harness: "codex", threadPointer: "thread:demo" };
  const sliceUpstream = (before?: string) => {
    const endIdx = before ? allEvents.findIndex((e) => e.pos === before) : allEvents.length;
    const clampedEnd = endIdx < 0 ? allEvents.length : endIdx;
    const startIdx = Math.max(0, clampedEnd - 120);
    const slice = allEvents.slice(startIdx, clampedEnd);
    return {
      events: slice,
      more: startIdx > 0,
      nextBefore: startIdx > 0 ? slice[0]!.pos! : null,
    };
  };

  const isoHome = mkdtempSync(join(tmpdir(), "pocket-thread-home-"));
  const savedEnv = { HOME: process.env.HOME, HERDR_POCKET_HOME: process.env.HERDR_POCKET_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = isoHome;
  process.env.HERDR_POCKET_HOME = isoHome;
  process.env.XDG_CONFIG_HOME = isoHome;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(isoHome, { recursive: true, force: true });
  });
  const host = new Host({ config: { server: "https://pocket.example.com", token: "tok", deviceId: "d", name: "dev" }, autoStartUniflo: false, readOnly: true, log: () => {} });
  t.after(() => host.stop());
  const agent: Agent = { key: "d/hc:t1", deviceId: "d", source: "hc", localId: "t1", harness: "codex", cwd: "/workspace/demo", status: "idle", isShell: false, updatedAt: 0, programPid: 901, sessionKey: "codex:hist-1" };
  host.agents = [agent];
  t.mock.method(host as unknown as { readSessionPage(k: string, lim: number, before?: string): Promise<unknown> }, "readSessionPage", async (_k: string, _lim: number, before?: string) => sliceUpstream(before));

  const readThread = (host as unknown as { handleReadThreadControl(req: Record<string, unknown>): Promise<{ events: Array<{ eventId: string }>; truncated: boolean; nextBefore: string | null }> }).handleReadThreadControl.bind(host);

  // Walk ALL pages backward using canonical `nextBefore` (maxBytes: 12000 -> forces many pages across all 3 upstream windows!).
  const seen = new Set<string>();
  let before: string | undefined;
  let pages = 0;
  let sawCompoundWinCursor = false;
  while (pages < 80) {
    pages += 1;
    const res = await readThread({ target: agent.key, maxBytes: 12_000, ...(before ? { before } : {}) });
    assert.ok(res.events.length > 0, `page ${pages} must make forward progress`);
    for (const ev of res.events) {
      assert.equal(seen.has(ev.eventId), false, `duplicate event ${ev.eventId} on page ${pages}`);
      seen.add(ev.eventId);
    }
    if (!res.truncated || !res.nextBefore) break;
    if (res.nextBefore.startsWith("win:")) sawCompoundWinCursor = true;
    before = res.nextBefore;
  }
  assert.equal(seen.size, allEvents.length, "must walk 100% of events across >2 upstream windows with zero duplicates and zero drops");
  assert.equal(sawCompoundWinCursor, true, "non-HEAD intra-window pages must encode upstream window anchor");

  // Compound cursor round-trips cleanly for both ev: and msg: oversized slices.
  const compoundMsg = encodeThreadWindowCursor("181", "msg:ev-180:4096");
  assert.deepEqual(unwrapThreadWindowCursor(compoundMsg), { upstreamBefore: "181", inner: "msg:ev-180:4096" });
  const parsedMsg = parseThreadCursor(compoundMsg);
  assert.deepEqual(parsedMsg, { kind: "message", raw: compoundMsg, eventId: "ev-180", charOffset: 4096, upstreamBefore: "181" });

  // Anchor miss MUST NEVER silently return HEAD events!
  const miss = formatBudgetedThreadEvents({ sessionRef, rawEvents: allEvents.slice(-20), hasMoreUpstream: true, upstreamNextBefore: "281", before: "ev:nonexistent-anchor" });
  assert.deepEqual(miss.events, []);
  assert.equal(miss.truncated, false);
  assert.equal(miss.nextBefore, null);
});

test("computeStreamCatchupDelivery forces replace on rotation, rewind, and clear rather than empty delta", () => {
  const shortA = [makeConvEvent("codex:rootA#1", "1", "codex:rootA", "one"), makeConvEvent("codex:rootA#2", "2", "codex:rootA", "two")];
  // Rotation from longer session B#51 -> shorter A#1..2
  assert.equal(computeStreamCatchupDelivery(shortA, { resync: true, afterPos: "51", afterId: "codex:rootB#51" }, false).mode, "replace");
  // Rewind within same session A#51 -> A#1..2
  assert.equal(computeStreamCatchupDelivery(shortA, { resync: true, afterPos: "51", afterId: "codex:rootA#51" }, false).mode, "replace");
  // Clear to empty session while client holds prior cursor
  assert.equal(computeStreamCatchupDelivery([], { resync: true, afterPos: "51", afterId: "codex:rootA#51" }, false).mode, "replace");
  // Rotation to another session with same numeric pos ("2") but different event ID
  assert.equal(computeStreamCatchupDelivery(shortA, { resync: true, afterPos: "2", afterId: "codex:rootB#2" }, false).mode, "replace");
});

test("Stale HC blocked question/untyped state resumes to working after user reply while preserving real async ask, menu, permission, auth, and error gates", async (t) => {
  const isoHome = mkdtempSync(join(tmpdir(), "pocket-block-home-"));
  const savedEnv = { HOME: process.env.HOME, HERDR_POCKET_HOME: process.env.HERDR_POCKET_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = isoHome;
  process.env.HERDR_POCKET_HOME = isoHome;
  process.env.XDG_CONFIG_HOME = isoHome;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(isoHome, { recursive: true, force: true });
  });
  const host = new Host({
    config: { server: "https://pocket.example.com", token: "tok", deviceId: "d", name: "dev" },
    autoStartUniflo: false,
    readOnly: true,
    log: () => {},
  });
  t.after(() => host.stop());

  const sessionKey = "codex:stale-block-demo";
  const busyScreen = "• 已按你的答复继续处理\n• Working (esc to interrupt)\n› Ask Codex to do anything\n  ? for shortcuts · 91% context left";
  const menuScreen = "Do you want to run this command?\n› 1. Allow once\n  2. No\nEnter to select";
  const idleScreen = "• 已完成\n›\n  ? for shortcuts   91% context left";
  let screen = busyScreen;

  const term = {
    address: "pane-q",
    state: "live" as const,
    cwd: "/workspace/demo",
    title: "review",
    status: { app: "codex", state: "blocked", kind: "question" as string | undefined, msg: "可以新建任务并进入规划吗？" },
    status_ms: BASE_CLOCK_MS,
    turn: 1,
    labels: {},
    foreground: { pid: 5501, cwd: "/workspace/demo" },
  };
  (host as unknown as { hc: { terminals: Map<string, unknown>; snapshotWithMeta: () => Promise<unknown>; read: () => Promise<unknown> } }).hc.terminals.set(term.address, term);
  (host as unknown as { hc: { snapshotWithMeta: () => Promise<unknown>; read: () => Promise<unknown> } }).hc.snapshotWithMeta = async () => ({ text: screen, cols: 100, rows: 30, altScreen: false, ansi: "" });
  (host as unknown as { hc: { read: () => Promise<unknown> } }).hc.read = async () => ({ text: screen });
  (host as unknown as { uniflo: { sessions: UnifloSession[] } }).uniflo.sessions = [{ key: sessionKey, harness: "codex", cwd: "/workspace/demo", status: "work", updated_at: BASE_CLOCK_MS }];

  const refresh = () => {
    host.agents = (host as unknown as { collect(): Agent[] }).collect();
    return host.agents.find((a) => a.localId === term.address)!;
  };
  const emit = (ev: Partial<ConvEvent> & { kind: ConvEvent["kind"] }, pos: number, tsOffsetMs: number) => {
    (host as unknown as { observeLiveSessionEvent(k: string, e: ConvEvent): void }).observeLiveSessionEvent(sessionKey, {
      id: `e-${pos}`,
      pos: String(pos),
      session: sessionKey,
      ts: BASE_CLOCK_MS + tsOffsetMs,
      ...ev,
    } as ConvEvent);
    return refresh();
  };
  const scan = async (nextScreen: string) => {
    screen = nextScreen;
    await (host as unknown as { refreshScreenQueues(): Promise<void> }).refreshScreenQueues();
    return refresh();
  };

  assert.equal(refresh().sessionKey, sessionKey);
  // 1. Async question + {accepted:true} MUST remain blocked!
  emit({ kind: "tool_call", call_id: "ask-1", name: "functions.request_user_input_async", input: { questions: [{ question: "可以新建任务并进入规划吗？" }] } } as Partial<ConvEvent> & { kind: "tool_call" }, 1, 10);
  emit({ kind: "tool_result", call_id: "ask-1", output: '{"accepted":true}', is_error: false } as Partial<ConvEvent> & { kind: "tool_result" }, 2, 20);
  let cur = await scan(busyScreen);
  assert.equal(cur.status, "blocked");
  assert.equal(cur.statusKind, "question");
  assert.throws(() => assertHcTargetAcceptsInput(cur, term), /blocked/);

  // 2. Real user reply settles async ask & demotes stale HC blocked -> working, clearing stale note and unlocking guard!
  emit({ kind: "user_message", text: "按刚才的来。" }, 3, 1_000);
  cur = await scan(busyScreen);
  assert.equal(cur.status, "working");
  assert.equal(cur.statusKind, undefined);
  assert.equal(cur.statusNote, undefined);
  assert.equal(cur.interaction, undefined);
  assert.doesNotThrow(() => assertHcTargetAcceptsInput(cur, term));

  // 3. turn_end transitions to done without snapping back to stale blocked!
  cur = emit({ kind: "turn_end" }, 4, 2_000);
  assert.equal(cur.status, "done");
  assert.equal(cur.statusNote, undefined);

  // 4. Real permission menu on screen wins back to blocked/permission with fresh prompt!
  cur = await scan(menuScreen);
  assert.equal(cur.status, "blocked");
  assert.equal(cur.statusKind, "permission");
  assert.equal(cur.interaction?.source, "terminal");
  assert.throws(() => assertHcTargetAcceptsInput(cur, term), /blocked/);

  // 5. Clean idle screen demotes back to done.
  cur = await scan(idleScreen);
  assert.equal(cur.status, "done");
  assert.equal(cur.statusNote, undefined);

  // 6. Real permission without menu remains fail-closed even after user reply!
  term.status = { app: "codex", state: "blocked", kind: "permission", msg: "Do you want to run this command?" };
  term.status_ms = BASE_CLOCK_MS + 10_000;
  refresh();
  emit({ kind: "user_message", text: "continue" }, 5, 11_000);
  cur = await scan(busyScreen);
  assert.equal(cur.status, "blocked");
  assert.equal(cur.statusKind, "permission");
  assert.throws(() => assertHcTargetAcceptsInput(cur, term), /blocked/);
});

test("toConvEvent preserves 4000+ user-facing async message bodies while bounding unrelated fields and ordinary tools at 4000", () => {
  assert.equal(isUserFacingMessageToolName("send_message_to_user_async"), true);
  assert.equal(isUserFacingMessageToolName("functions.send_message_to_user_async"), true);
  assert.equal(isUserFacingMessageToolName("mcp__codex__send_message_to_user_async"), true);
  assert.equal(isUserFacingMessageToolName("send_message_to_user"), true);
  assert.equal(isUserFacingMessageToolName("functions.request_user_input_async"), true);
  assert.equal(isUserFacingMessageToolName("send_message"), false);
  assert.equal(isUserFacingMessageToolName("other_send_message_to_user_async"), false);
  assert.equal(isUserFacingMessageToolName("read_file"), false);

  const longBody = "进".repeat(4_000) + "终";
  const hugeUnrelated = "z".repeat(6_000);

  // Object payload: preserves full 4001-char user message intact!
  const objEv = toConvEvent({
    id: "tc-obj",
    call_id: "c1",
    session: "codex:s1",
    pos: "1",
    ts: BASE_CLOCK_MS,
    kind: "tool_call",
    name: "functions.send_message_to_user_async",
    input: { message: longBody },
  });
  assert.equal(objEv?.truncated, undefined);
  assert.equal(((objEv as { input?: { message?: string } })?.input)?.message, longBody);

  // Serialized custom JSON payload: keeps valid JSON and full 4001-char message!
  const jsonEv = toConvEvent({
    id: "tc-json",
    call_id: "c2",
    session: "codex:s1",
    pos: "2",
    ts: BASE_CLOCK_MS + 1,
    kind: "tool_call",
    name: "send_message_to_user_async",
    input: JSON.stringify({ message: longBody }),
  });
  assert.equal(jsonEv?.truncated, undefined);
  const parsedJson = JSON.parse(String((jsonEv as { input?: unknown })?.input)) as { message: string };
  assert.equal(parsedJson.message, longBody);

  // Unrelated blob inside user-facing tool payload MUST still be clipped at 4000 without breaking JSON!
  const mixedEv = toConvEvent({
    id: "tc-mixed",
    call_id: "c3",
    session: "codex:s1",
    pos: "3",
    ts: BASE_CLOCK_MS + 2,
    kind: "tool_call",
    name: "send_message_to_user_async",
    input: JSON.stringify({ message: longBody, debugDump: hugeUnrelated }),
  });
  assert.equal(mixedEv?.truncated, true);
  const parsedMixed = JSON.parse(String((mixedEv as { input?: unknown })?.input)) as { message: string; debugDump: string };
  assert.equal(parsedMixed.message, longBody);
  assert.ok(parsedMixed.debugDump.length <= 4_002, "unrelated payload field must remain capped at TOOL_INPUT_MAX");

  // Ordinary / lookalike tools remain strictly capped at 4000!
  const ordinaryEv = toConvEvent({
    id: "tc-ord",
    call_id: "c4",
    session: "codex:s1",
    pos: "4",
    ts: BASE_CLOCK_MS + 3,
    kind: "tool_call",
    name: "other_send_message_to_user_async",
    input: { message: longBody },
  });
  assert.equal(ordinaryEv?.truncated, true);
  assert.ok((((ordinaryEv as { input?: { message?: string } })?.input)?.message?.length ?? 0) <= 4_002);
});
