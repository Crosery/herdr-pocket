/**
 * Permanent P0 behavioral regression suite for hc atomic turn-advance completion (`working@N -> done@N+1`):
 *  - Verifies real `hc` completion turns (`0 -> 1`, `96 -> 97`) resolve accurate host same-clock elapsedMs and ring ONCE when >= 45s.
 *  - Verifies 1s work delayed 60s in delivery is NOT treated as a long task (0 chimes, 0 sounds).
 *  - Verifies `working@N -> working@N+1` starts a fresh span (strict turn equality while working).
 *  - Rejects non-hc increments (`uniflo`, `claude`, etc.), cross-2 (`1 -> 3`), regression (`2 -> 1`, `1 -> 0`),
 *    one-sided missing turns, owner swaps (`source`, `harness`, `programPid`, `sessionKey`, `sessionClearedAt`),
 *    mid-work `unknown` / removed agent, subagent completions, and focused completions.
 *  - Verifies bidirectional Relay <-> attention single-gate deduplication rings strictly ONCE regardless of arrival order.
 *  - Uses 100% fake audio / Notification harness (zero real audio output).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { noticeIdentity, type Agent } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    const pathname = url.startsWith("file:") ? new URL(url).pathname : url;
    if (pathname.endsWith(".css")) return { format: "module", shortCircuit: true, source: "" };
    if (/\.(?:png|webp|svg|jpg|jpeg|mp4)$/.test(pathname)) return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (
      (pathname.endsWith(".tsx") || pathname.endsWith(".ts")) &&
      !pathname.includes("/node_modules/") &&
      !pathname.endsWith("v0346b19-hc-turn-advance-sound-gate.test.ts")
    ) {
      const filePath = fileURLToPath(url);
      const out = ts.transpileModule(readFileSync(filePath, "utf8"), {
        fileName: filePath,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { resetSoundCatalogCacheForTest } = await import("../src/lib/alertSound.ts");
const {
  attentionStore,
  createAttentionTracker,
  reconcileAttentionSnapshot,
  resetAttentionRuntimeForTest,
  startAttentionCenter,
} = await import("../src/lib/attentionCenter.ts");
const { resetNotificationDedupForTest } = await import("../src/lib/bridge.ts");
const { dispatchRelayNoticeNotification } = await import("../src/lib/relay.ts");
const {
  normalizeSoundGateScope,
  resetSoundEventGateForTest,
} = await import("../src/lib/soundEventGate.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

function makeAgent(patch: Partial<Agent> & Pick<Agent, "key">): Agent {
  return {
    deviceId: "host-hc",
    source: "hc",
    localId: patch.key.split(":").pop() ?? patch.key,
    harness: "codex",
    status: "idle",
    isShell: false,
    updatedAt: 100_000,
    ...patch,
  };
}

interface FakeAudioHarness {
  readonly chimePlays: number;
  readonly audibleOsBanners: number;
  readonly totalSoundTriggers: number;
  setFocused(next: boolean): void;
  restore(): void;
}

function installFakeAudioHarness(opts?: { focused?: boolean }): FakeAudioHarness {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origNotification = (globalThis as Record<string, unknown>).Notification;
  let focused = opts?.focused ?? false;
  let chimePlays = 0;
  const osBanners: Array<{ silent: boolean }> = [];

  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    private burst = false;
    resume() { this.state = "running"; return Promise.resolve(); }
    suspend() { this.state = "suspended"; return Promise.resolve(); }
    createOscillator() {
      if (!this.burst) {
        this.burst = true;
        chimePlays += 1;
        queueMicrotask(() => { this.burst = false; });
      }
      return {
        type: "sine",
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
    createGain() {
      return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
  }

  function FakeNotification(_title: string, init?: { silent?: boolean }) {
    osBanners.push({ silent: Boolean(init?.silent) });
  }
  Object.assign(FakeNotification, { permission: "granted", requestPermission: async () => "granted" });

  (globalThis as Record<string, unknown>).window = {
    AudioContext: FakeAudioContext,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as Record<string, unknown>).document = {
    get hidden() { return !focused; },
    get visibilityState() { return focused ? "visible" : "hidden"; },
    hasFocus: () => focused,
    addEventListener() {},
    removeEventListener() {},
  };
  (globalThis as Record<string, unknown>).Notification = FakeNotification;

  return {
    get chimePlays() { return chimePlays; },
    get audibleOsBanners() { return osBanners.filter((b) => !b.silent).length; },
    get totalSoundTriggers() { return chimePlays + osBanners.filter((b) => !b.silent).length; },
    setFocused(next: boolean) {
      focused = next;
      attentionStore.set((prev) => ({ ...prev, windowFocused: next }));
    },
    restore() {
      if (origWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = origWindow;
      if (origDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = origDocument;
      if (origNotification === undefined) delete (globalThis as Record<string, unknown>).Notification;
      else (globalThis as Record<string, unknown>).Notification = origNotification;
    },
  };
}

const flush = () => new Promise<void>((r) => setImmediate(r));

function resetAll() {
  resetSoundCatalogCacheForTest();
  resetSoundEventGateForTest();
  resetNotificationDedupForTest();
  resetAttentionRuntimeForTest();
}

describe("P0 hc turn-advance completion sound gate (0->1 / 96->97, strict guards, and Relay<->attention single-ring)", () => {
  test("1. hc working@0->done@1 and working@96->done@97 resolve exact 65s duration and chime once; 1s delayed 60s never chimes", () => {
    const t0 = 500_000;
    for (const [startTurn, endTurn] of [[0, 1], [96, 97]] as const) {
      const tracker = createAttentionTracker();
      const base = makeAgent({
        key: `host-hc/hc:turn-${startTurn}`,
        title: `Turn ${startTurn} -> ${endTurn}`,
        source: "hc",
        harness: "codex",
        sessionKey: `codex:s-${startTurn}`,
        programPid: 7100 + startTurn,
        sessionClearedAt: 1,
        turn: startTurn,
        status: "working",
        statusSince: t0,
      });
      reconcileAttentionSnapshot(tracker, [], [base], new Set(), false, t0 + 100);
      const res = reconcileAttentionSnapshot(
        tracker,
        [],
        [{ ...base, status: "done", turn: endTurn, statusSince: t0 + 65_000 }],
        new Set(),
        false,
        t0 + 65_100,
      );
      assert.equal(res.systemAlerts.length, 1);
      assert.equal(res.systemAlerts[0]?.durationKnown, true, `hc ${startTurn}->${endTurn} must preserve known duration`);
      assert.equal(res.systemAlerts[0]?.elapsedMs, 65_000);
      assert.equal(res.chimes.length, 1, `hc ${startTurn}->${endTurn} >=45s must chime once`);
    }

    // 1s hc work delayed 60s in transit -> still 1,000ms (NOT treated as a long task)
    const lagTracker = createAttentionTracker();
    const lagAgent = makeAgent({
      key: "host-hc/hc:short-lag",
      title: "Short Delayed hc Task",
      source: "hc",
      harness: "codex",
      sessionKey: "codex:lag",
      programPid: 7201,
      turn: 96,
      status: "working",
      statusSince: t0,
    });
    reconcileAttentionSnapshot(lagTracker, [], [lagAgent], new Set(), false, t0 + 200);
    const lagDone = reconcileAttentionSnapshot(
      lagTracker,
      [],
      [{ ...lagAgent, status: "done", turn: 97, statusSince: t0 + 1_000 }],
      new Set(),
      false,
      t0 + 61_000,
    );
    assert.equal(lagDone.systemAlerts[0]?.durationKnown, true);
    assert.equal(lagDone.systemAlerts[0]?.elapsedMs, 1_000);
    assert.equal(lagDone.chimes.length, 0, "1s delayed hc completion must never chime as long task");
  });

  test("2. working->working enforces strict turn equality while non-hc increments, cross-2, regression, one-sided missing, owner swaps, unknown & removal are rejected", () => {
    const t0 = 600_000;

    // working@1 -> working@2 must reset start time so a 1s finish on turn 2->3 does not borrow turn 1's 65s
    const wTracker = createAttentionTracker();
    const wAgent = makeAgent({
      key: "host-hc/hc:work-advance",
      source: "hc",
      harness: "codex",
      sessionKey: "codex:w",
      programPid: 7301,
      turn: 1,
      status: "working",
      statusSince: t0,
    });
    reconcileAttentionSnapshot(wTracker, [], [wAgent], new Set(), false, t0 + 100);
    reconcileAttentionSnapshot(
      wTracker,
      [],
      [{ ...wAgent, turn: 2, status: "working", statusSince: t0 + 64_000 }],
      new Set(),
      false,
      t0 + 64_100,
    );
    const wDone = reconcileAttentionSnapshot(
      wTracker,
      [],
      [{ ...wAgent, turn: 3, status: "done", statusSince: t0 + 65_000 }],
      new Set(),
      false,
      t0 + 65_100,
    );
    assert.equal(wDone.systemAlerts[0]?.durationKnown, true);
    assert.equal(wDone.systemAlerts[0]?.elapsedMs, 1_000, "working@1->working@2 must start a fresh span");
    assert.equal(wDone.chimes.length, 0);

    // Reject matrix at working -> done edge
    const rejectCases: Array<{
      label: string;
      startPatch: Partial<Agent>;
      endPatch: Partial<Agent>;
    }> = [
      { label: "non-hc uniflo increment 1->2", startPatch: { source: "uniflo", turn: 1 }, endPatch: { source: "uniflo", turn: 2 } },
      { label: "non-hc claude increment 0->1", startPatch: { source: "claude", turn: 0 }, endPatch: { source: "claude", turn: 1 } },
      { label: "hc cross-2 1->3", startPatch: { source: "hc", turn: 1 }, endPatch: { source: "hc", turn: 3 } },
      { label: "hc regression 2->1", startPatch: { source: "hc", turn: 2 }, endPatch: { source: "hc", turn: 1 } },
      { label: "hc one-sided missing end", startPatch: { source: "hc", turn: 1 }, endPatch: { source: "hc", turn: undefined } },
      { label: "hc one-sided missing start", startPatch: { source: "hc", turn: undefined }, endPatch: { source: "hc", turn: 1 } },
      { label: "source swap hc->uniflo", startPatch: { source: "hc", turn: 1 }, endPatch: { source: "uniflo", turn: 1 } },
      { label: "harness swap codex->claude-code", startPatch: { source: "hc", harness: "codex", turn: 1 }, endPatch: { source: "hc", harness: "claude-code", turn: 2 } },
      { label: "programPid swap", startPatch: { source: "hc", programPid: 8001, turn: 1 }, endPatch: { source: "hc", programPid: 8002, turn: 2 } },
      { label: "sessionClearedAt swap", startPatch: { source: "hc", sessionClearedAt: 10, turn: 1 }, endPatch: { source: "hc", sessionClearedAt: 20, turn: 2 } },
      { label: "sessionKey swap", startPatch: { source: "hc", sessionKey: "codex:a", turn: 1 }, endPatch: { source: "hc", sessionKey: "codex:b", turn: 2 } },
    ];

    for (const c of rejectCases) {
      const tr = createAttentionTracker();
      const start = makeAgent({
        key: `host-hc/hc:rej-${c.label.replace(/\s+/g, "-")}`,
        source: "hc",
        harness: "codex",
        sessionKey: "codex:rej",
        programPid: 8001,
        sessionClearedAt: 10,
        turn: 1,
        status: "working",
        statusSince: t0,
        ...c.startPatch,
      });
      reconcileAttentionSnapshot(tr, [], [start], new Set(), false, t0 + 100);
      const done = reconcileAttentionSnapshot(
        tr,
        [],
        [{ ...start, status: "done", statusSince: t0 + 70_000, ...c.endPatch }],
        new Set(),
        false,
        t0 + 70_100,
      );
      assert.equal(done.systemAlerts[0]?.durationKnown, false, `${c.label} must yield durationKnown=false`);
      assert.equal(done.chimes.length, 0, `${c.label} must never chime`);
    }

    // Legacy both-undefined turn stays valid on same owner
    const legacyTracker = createAttentionTracker();
    const legacyAgent = makeAgent({
      key: "host-hc/hc:legacy-undef",
      source: "hc",
      harness: "codex",
      sessionKey: "codex:legacy",
      programPid: 8100,
      turn: undefined,
      status: "working",
      statusSince: t0,
    });
    reconcileAttentionSnapshot(legacyTracker, [], [legacyAgent], new Set(), false, t0 + 100);
    const legacyDone = reconcileAttentionSnapshot(
      legacyTracker,
      [],
      [{ ...legacyAgent, status: "done", statusSince: t0 + 65_000 }],
      new Set(),
      false,
      t0 + 65_100,
    );
    assert.equal(legacyDone.systemAlerts[0]?.durationKnown, true);
    assert.equal(legacyDone.chimes.length, 1);

    // Mid-work removal clears span and suppresses done on re-appearance
    const rmTracker = createAttentionTracker();
    const rmAgent = makeAgent({
      key: "host-hc/hc:removed",
      source: "hc",
      harness: "codex",
      sessionKey: "codex:rm",
      programPid: 8200,
      turn: 4,
      status: "working",
      statusSince: t0,
    });
    reconcileAttentionSnapshot(rmTracker, [], [rmAgent], new Set(), false, t0 + 100);
    reconcileAttentionSnapshot(rmTracker, [], [], new Set(), false, t0 + 20_000);
    assert.equal(rmTracker.workSpans?.has(rmAgent.key), false);
    const rmDone = reconcileAttentionSnapshot(
      rmTracker,
      [],
      [{ ...rmAgent, status: "done", turn: 5, statusSince: t0 + 65_000 }],
      new Set(),
      false,
      t0 + 65_100,
    );
    assert.equal(rmDone.chimes.length, 0);
    assert.equal(rmDone.systemAlerts.length, 0);
  });

  test("3. End-to-end fake-audio single gate: 65s hc 96->97 rings strictly once in both Relay->attention and attention->Relay orders, while subagent and focused stay silent", async () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    const prevShell = shellStore.get();
    const harness = installFakeAudioHarness({ focused: false });
    const stopCenter = startAttentionCenter();
    try {
      const server = "https://pocket.example.com";
      const deviceId = "viewer-hc-turn";
      const scope = normalizeSoundGateScope(server, deviceId);
      settingsStore.set({
        ...prevSettings,
        server,
        deviceId,
        notifications: true,
        alertSound: true,
        alertChimeOnlyLongTasks: true,
        notifySuppressWhenFocused: true,
      });
      shellStore.set({ ...prevShell, tabs: [], active: null });

      const pushSnapshot = (agents: Agent[]) => {
        liveStore.set((prev) => ({
          ...prev,
          hasSnapshot: true,
          devices: { "host-hc": { id: "host-hc", name: "Host", kind: "host", online: true, lastSeenAt: Date.now() } },
          agents: { "host-hc": agents },
          spaces: {},
        }));
      };

      const t0 = Date.now() - 70_000;

      // (a) Relay arrives first, then attention snapshot arrives -> strictly 1 total sound trigger
      resetAll();
      harness.setFocused(false);
      const a1Start = makeAgent({
        key: "host-hc/hc:pair-a",
        title: "Pair A",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:pair-a",
        programPid: 9101,
        turn: 96,
        status: "working",
        statusSince: t0,
      });
      const a1Done: Agent = { ...a1Start, status: "done", turn: 97, statusSince: t0 + 65_000 };
      const a1Id = noticeIdentity(a1Done);
      assert.ok(a1Id, "expected frozen noticeIdentity for done@97");
      pushSnapshot([a1Start]);
      await flush();

      const beforeA = harness.totalSoundTriggers;
      const relayFirst = await dispatchRelayNoticeNotification(
        { id: "notice-pair-a", kind: "done", verdict: "ok", title: "Pair A", body: "done", agent: a1Done.key, targetIdentity: a1Id, elapsedMs: 65_000 },
        { windowFocused: false, now: t0 + 65_100, scope },
      );
      await flush();
      assert.equal(relayFirst, true);
      assert.equal(harness.totalSoundTriggers - beforeA, 1, "Relay first must trigger exactly 1 sound");

      pushSnapshot([a1Done]);
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeA, 1, "subsequent attention working@96->done@97 must be deduped");

      // (b) Attention snapshot arrives first, then Relay notice arrives -> strictly 1 total sound trigger
      resetAll();
      harness.setFocused(false);
      const a2Start = makeAgent({
        key: "host-hc/hc:pair-b",
        title: "Pair B",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:pair-b",
        programPid: 9102,
        turn: 0,
        status: "working",
        statusSince: t0,
      });
      const a2Done: Agent = { ...a2Start, status: "done", turn: 1, statusSince: t0 + 65_000 };
      const a2Id = noticeIdentity(a2Done);
      pushSnapshot([a2Start]);
      await flush();

      const beforeB = harness.totalSoundTriggers;
      pushSnapshot([a2Done]);
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeB, 1, "attention working@0->done@1 (65s) must trigger exactly 1 sound");

      const relaySecond = await dispatchRelayNoticeNotification(
        { id: "notice-pair-b", kind: "done", verdict: "ok", title: "Pair B", body: "done", agent: a2Done.key, targetIdentity: a2Id, elapsedMs: 65_000 },
        { windowFocused: false, now: t0 + 65_200, scope },
      );
      await flush();
      assert.equal(relaySecond, false, "subsequent Relay notice with same targetIdentity must be deduped");
      assert.equal(harness.totalSoundTriggers - beforeB, 1);

      // (c) Subagent hc working@0->done@1 (65s) stays silent in both attention and Relay
      resetAll();
      harness.setFocused(false);
      const subStart = makeAgent({
        key: "host-hc/hc:sub-1",
        title: "Subagent Worker",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:subagent:worker-1",
        programPid: 9103,
        turn: 0,
        status: "working",
        statusSince: t0,
      });
      const subDone: Agent = { ...subStart, status: "done", turn: 1, statusSince: t0 + 65_000 };
      pushSnapshot([subStart]);
      await flush();
      const beforeSub = harness.totalSoundTriggers;
      pushSnapshot([subDone]);
      await flush();
      await dispatchRelayNoticeNotification(
        { id: "notice-sub-1", kind: "done", verdict: "ok", title: "Subagent", body: "done", agent: subDone.key, targetIdentity: noticeIdentity(subDone), elapsedMs: 65_000, isSubagent: true },
        { windowFocused: false, now: t0 + 65_300, scope },
      );
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeSub, 0, "subagent completion must never play audio");

      // (d) Window focused hc working@96->done@97 (65s) stays silent in both attention and late Relay
      resetAll();
      harness.setFocused(true);
      const focStart = makeAgent({
        key: "host-hc/hc:foc-1",
        title: "Focused Task",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:foc-1",
        programPid: 9104,
        turn: 96,
        status: "working",
        statusSince: t0,
      });
      const focDone: Agent = { ...focStart, status: "done", turn: 97, statusSince: t0 + 65_000 };
      pushSnapshot([focStart]);
      await flush();
      const beforeFoc = harness.totalSoundTriggers;
      pushSnapshot([focDone]);
      await flush();
      const lateRelayWhileBlurred = await dispatchRelayNoticeNotification(
        { id: "notice-foc-1", kind: "done", verdict: "ok", title: "Focused Task", body: "done", agent: focDone.key, targetIdentity: noticeIdentity(focDone), elapsedMs: 65_000 },
        { windowFocused: false, now: t0 + 65_400, scope },
      );
      await flush();
      assert.equal(lateRelayWhileBlurred, false, "focused completion must suppress late Relay replay");
      assert.equal(harness.totalSoundTriggers - beforeFoc, 0);
    } finally {
      stopCenter();
      resetAll();
      harness.restore();
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      shellStore.set(prevShell);
    }
  });

  test("4. Transient subagent evidence (first or mid-turn working frame) suppresses renamed done@N+1 while next normal turn on same key rings and errors/approvals never suppress", async () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    const prevShell = shellStore.get();
    const harness = installFakeAudioHarness({ focused: false });
    const stopCenter = startAttentionCenter();
    try {
      const server = "https://pocket.example.com";
      const deviceId = "viewer-transient-sub";
      const scope = normalizeSoundGateScope(server, deviceId);
      settingsStore.set({
        ...prevSettings,
        server,
        deviceId,
        notifications: true,
        alertSound: true,
        alertChimeOnlyLongTasks: true,
        notifySuppressWhenFocused: true,
      });
      shellStore.set({ ...prevShell, tabs: [], active: null });

      const pushSnapshot = (agents: Agent[]) => {
        liveStore.set((prev) => ({
          ...prev,
          hasSnapshot: true,
          devices: { "host-hc": { id: "host-hc", name: "Host", kind: "host", online: true, lastSeenAt: Date.now() } },
          agents: { "host-hc": agents },
          spaces: {},
        }));
      };

      const t0 = Date.now() - 180_000;

      // (a) First working@96 carries title="子代理 · 编译", done@97 reverts to normal title (65s):
      // attention arrives first -> MUST stay silent (chimes=0, audio=0), and late Relay notice stays silent too!
      resetAll();
      harness.setFocused(false);
      const transKey = "host-hc/hc:transient-sub";
      const transStart = makeAgent({
        key: transKey,
        title: "子代理 · 编译",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:transient",
        programPid: 9301,
        turn: 96,
        status: "working",
        statusSince: t0,
      });
      const transDone: Agent = { ...transStart, title: "常规主会话", status: "done", turn: 97, statusSince: t0 + 65_000 };
      const transDoneId = noticeIdentity(transDone);
      pushSnapshot([transStart]);
      await flush();

      const beforeTrans = harness.totalSoundTriggers;
      pushSnapshot([transDone]);
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeTrans, 0, "transient subagent working@96 -> renamed done@97 must not ring via attention");

      const lateRelay = await dispatchRelayNoticeNotification(
        { id: "notice-trans-1", kind: "done", verdict: "ok", title: "常规主会话", body: "done", agent: transKey, targetIdentity: transDoneId, elapsedMs: 65_000, isSubagent: true },
        { windowFocused: false, now: t0 + 65_200, scope },
      );
      await flush();
      assert.equal(lateRelay, false);
      assert.equal(harness.totalSoundTriggers - beforeTrans, 0);

      // (b) Same key starts NEXT normal turn working@97 -> done@98 (65s): span cleared -> MUST ring ONCE!
      const nextTurnStart: Agent = { ...transDone, title: "常规主会话", status: "working", turn: 97, statusSince: t0 + 70_000 };
      const nextTurnDone: Agent = { ...nextTurnStart, status: "done", turn: 98, statusSince: t0 + 135_000 };
      pushSnapshot([nextTurnStart]);
      await flush();
      pushSnapshot([nextTurnDone]);
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeTrans, 1, "subsequent normal long turn on same key must ring once");

      // (c) Mid-turn only subagent frame: normal working@10 -> subagent working@10 -> normal working@10 -> normal done@11 (65s) -> MUST stay silent (chimes=0, audio=0)
      resetAll();
      harness.setFocused(false);
      const midKey = "host-hc/hc:mid-sub";
      const midF1 = makeAgent({
        key: midKey,
        title: "正常标题",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:mid",
        programPid: 9302,
        turn: 10,
        status: "working",
        statusSince: t0,
      });
      const midF2: Agent = { ...midF1, title: "子代理 · 检索" };
      const midF3: Agent = { ...midF1, title: "正常标题" };
      const midDone: Agent = { ...midF3, status: "done", turn: 11, statusSince: t0 + 65_000 };

      const pureTracker = createAttentionTracker();
      reconcileAttentionSnapshot(pureTracker, [], [midF1], new Set(), false, t0 + 100);
      reconcileAttentionSnapshot(pureTracker, [], [midF2], new Set(), false, t0 + 5_000);
      reconcileAttentionSnapshot(pureTracker, [], [midF3], new Set(), false, t0 + 10_000);
      const pureRes = reconcileAttentionSnapshot(pureTracker, [], [midDone], new Set(), false, t0 + 65_100);
      assert.equal(pureRes.systemAlerts[0]?.isSubagent, true, "mid-turn subagent evidence must propagate to completed alert");
      assert.equal(pureRes.chimes.length, 0, "mid-turn subagent completion must not emit done chime");

      const beforeMid = harness.totalSoundTriggers;
      pushSnapshot([midF1]);
      await flush();
      pushSnapshot([midF2]);
      await flush();
      pushSnapshot([midF3]);
      await flush();
      pushSnapshot([midDone]);
      await flush();
      assert.equal(harness.totalSoundTriggers - beforeMid, 0, "mid-turn subagent evidence must silence audio on renamed done");

      // (d) Subagent marker on working span NEVER suppresses error or approval/question alerts
      const errTracker = createAttentionTracker();
      const errStart = makeAgent({
        key: "host-hc/hc:sub-err",
        title: "子代理 · 编译",
        source: "hc",
        harness: "codex",
        sessionKey: "codex:sub-err",
        programPid: 9303,
        turn: 20,
        status: "working",
        statusSince: t0,
      });
      reconcileAttentionSnapshot(errTracker, [], [errStart], new Set(), false, t0 + 100);
      const errRes = reconcileAttentionSnapshot(
        errTracker,
        [],
        [{
          ...errStart,
          status: "blocked",
          statusKind: "permission",
          statusNote: "Allow command?",
          interaction: { kind: "permission", source: "terminal", prompt: "Allow command?" },
        }],
        new Set(),
        false,
        t0 + 2_000,
      );
      assert.equal(errRes.chimes.length, 1, "approval request must never be suppressed by subagent span");
      assert.equal(errRes.systemAlerts[0]?.category, "approval");

      const failRes = reconcileAttentionSnapshot(
        errTracker,
        [],
        [{ ...errStart, status: "done", errored: true, statusNote: "build failed" }],
        new Set(),
        false,
        t0 + 3_000,
      );
      assert.equal(failRes.chimes.length, 1, "error alert must never be suppressed by subagent span");
      assert.equal(failRes.systemAlerts[0]?.category, "error");
    } finally {
      stopCenter();
      resetAll();
      harness.restore();
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      shellStore.set(prevShell);
    }
  });
});
