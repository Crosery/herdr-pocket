import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { noticeIdentity, type Agent } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    const pathname = url.startsWith("file:") ? new URL(url).pathname : url;
    if (pathname.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg|mp4)$/.test(pathname)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (
      (pathname.endsWith(".tsx") || pathname.endsWith(".ts")) &&
      !pathname.includes("/node_modules/") &&
      !pathname.endsWith("v0347b1-wave4-sound-single-gate.test.ts")
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  LONG_TASK_ALERT_THRESHOLD_MS,
  UNIFIED_SOUND_COOLDOWN_MS,
  notifyWithSelectedSound,
  previewAlertSound,
  resetSoundCatalogCacheForTest,
} = await import("../src/lib/alertSound.ts");
const {
  attentionStore,
  resetAttentionRuntimeForTest,
  startAttentionCenter,
} = await import("../src/lib/attentionCenter.ts");
const { resetNotificationDedupForTest } = await import("../src/lib/bridge.ts");
const { logStore } = await import("../src/lib/log.ts");
const { dispatchRelayNoticeNotification } = await import("../src/lib/relay.ts");
const {
  clearSoundEventGateScope,
  normalizeSoundGateScope,
  resetSoundEventGateForTest,
} = await import("../src/lib/soundEventGate.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");

function makeAgent(patch: Partial<Agent> & Pick<Agent, "key">): Agent {
  return {
    deviceId: "host-a",
    source: "hc",
    localId: patch.key.split(":").pop() ?? patch.key,
    harness: "claude-code",
    status: "idle",
    isShell: false,
    updatedAt: 100_000,
    ...patch,
  };
}

interface FakeAudioNotifHarness {
  readonly chimePlays: number;
  readonly osBanners: Array<{ title: string; body: string; silent: boolean }>;
  readonly audibleOsBanners: number;
  readonly totalSoundTriggers: number;
  setFocused(next: boolean): void;
  restore(): void;
}

function installFakeHarness(opts?: { focused?: boolean }): FakeAudioNotifHarness {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origNotification = (globalThis as Record<string, unknown>).Notification;
  let focused = opts?.focused ?? false;
  let chimePlays = 0;
  const osBanners: Array<{ title: string; body: string; silent: boolean }> = [];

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

  function FakeNotification(title: string, init?: { body?: string; silent?: boolean }) {
    osBanners.push({ title, body: init?.body ?? "", silent: Boolean(init?.silent) });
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
    get osBanners() { return osBanners; },
    get audibleOsBanners() { return osBanners.filter((b) => !b.silent).length; },
    get totalSoundTriggers() { return chimePlays + osBanners.filter((b) => !b.silent).length; },
    setFocused(next: boolean) { focused = next; },
    restore() {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).Notification = origNotification;
    },
  };
}

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 15));
}

function resetEnv(): void {
  resetSoundCatalogCacheForTest();
  resetNotificationDedupForTest();
  resetAttentionRuntimeForTest();
  resetSoundEventGateForTest();
  logStore.set({ entries: [] });
  shellStore.set({ tabs: [], active: null, selectedSpace: null, activeBySpace: {} });
  liveStore.set({
    hasSnapshot: false,
    devices: { "host-a": { id: "host-a", name: "workstation", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
    agents: {},
    spaces: {},
  });
  settingsStore.set({
    server: "https://pocket.example.com",
    deviceId: "viewer-1",
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });
}

test("unknown_duration_pending from legacy relay does not poison subsequent verified long completion while blocking duplicate replays", async () => {
  const prev = settingsStore.get();
  const origNow = Date.now;
  let t = 2_000_000_000_000;
  Date.now = () => t;
  const harness = installFakeHarness({ focused: false });
  resetEnv();
  const stop = startAttentionCenter();

  try {
    attentionStore.set({ windowFocused: false });
    const key = "host-a/hc:long-upgrade";
    const working = makeAgent({ key, title: "Long Build", sessionKey: "claude:main-u1", turn: 1, status: "working", statusSince: t - 65_000 });
    const done = { ...working, status: "done" as const, statusSince: t };
    const id1 = noticeIdentity(done);
    assert.ok(id1, "noticeIdentity must be defined when sessionKey is set");

    liveStore.set({ hasSnapshot: true, agents: { "host-a": [working] } });

    // 1) Legacy relay arrives FIRST with missing elapsedMs -> muted (unknown_duration_pending)
    const firstAllowed = await dispatchRelayNoticeNotification(
      { id: "n-legacy-missing-1", kind: "done", verdict: "ok", title: "Done", body: "Finished", agent: key, targetIdentity: id1 },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(firstAllowed, false);
    assert.equal(harness.totalSoundTriggers, 0);
    assert.equal(harness.osBanners.length, 0);

    // 2) Local attention arrives with verified 65s duration for the SAME targetIdentity -> MUST ring once!
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [done] } });
    await flush();
    assert.equal(harness.totalSoundTriggers, 1, "verified long completion must upgrade unknown_duration_pending and ring once");
    assert.equal(harness.osBanners.length, 1);

    // 3) 120s-late relay replay (even with elapsedMs) -> MUST be deduped!
    t += 120_000;
    const lateReplay = await dispatchRelayNoticeNotification(
      { id: "n-legacy-missing-2", kind: "done", verdict: "ok", title: "Done", body: "Late replay", agent: key, targetIdentity: id1, elapsedMs: 65_000 },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(lateReplay, false);
    assert.equal(harness.totalSoundTriggers, 1);

    // 4) Legacy relay missing BOTH targetIdentity AND elapsedMs also must NOT poison verified long local completion!
    t += 10_000;
    const key2 = "host-a/hc:legacy-no-id";
    const w2 = makeAgent({ key: key2, title: "Long Build 2", sessionKey: "claude:main-u2", turn: 1, status: "working", statusSince: t - 70_000 });
    const d2 = { ...w2, status: "done" as const, statusSince: t };
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [done, w2] } });

    await dispatchRelayNoticeNotification(
      { id: "n-no-id-no-dur", kind: "done", verdict: "ok", title: "Done 2", body: "No id/dur", agent: key2 },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(harness.totalSoundTriggers, 1);

    liveStore.set({ hasSnapshot: true, agents: { "host-a": [done, d2] } });
    await flush();
    assert.equal(harness.totalSoundTriggers, 2, "legacy no-id unknown-duration notice must not poison verified long local completion");
  } finally {
    stop();
    harness.restore();
    Date.now = origNow;
    settingsStore.set(prev);
  }
});

test("in-flight synchronous reservation prevents same-tick concurrent double rings across Relay and local attention", async () => {
  const prev = settingsStore.get();
  const origNow = Date.now;
  let t = 2_010_000_000_000;
  Date.now = () => t;
  const harness = installFakeHarness({ focused: false });
  resetEnv();
  const stop = startAttentionCenter();

  try {
    attentionStore.set({ windowFocused: false });
    const key = "host-a/hc:race-agent";
    const working = makeAgent({ key, title: "Race Task", sessionKey: "claude:race", turn: 1, status: "working", statusSince: t - 65_000 });
    const done = { ...working, status: "done" as const, statusSince: t };
    const id1 = noticeIdentity(done);
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [working] } });

    // Launch two concurrent Relay notices with different notice.ids for the SAME targetIdentity + synchronous local snap in the same tick!
    const p1 = dispatchRelayNoticeNotification(
      { id: "race-n1", kind: "done", verdict: "ok", title: "Race", body: "1", agent: key, targetIdentity: id1, elapsedMs: 65_000 },
      { windowFocused: false, now: t },
    );
    const p2 = dispatchRelayNoticeNotification(
      { id: "race-n2", kind: "done", verdict: "ok", title: "Race", body: "2", agent: key, targetIdentity: id1, elapsedMs: 65_000 },
      { windowFocused: false, now: t },
    );
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [done] } });

    const [r1, r2] = await Promise.all([p1, p2]);
    await flush();
    assert.equal(Number(r1) + Number(r2), 1, "exactly one of the two concurrent same-event Relay calls may proceed");
    assert.equal(harness.totalSoundTriggers, 1, "concurrent cross-channel race must emit exactly 1 sound");
    assert.equal(harness.osBanners.length, 1, "concurrent cross-channel race must emit exactly 1 banner");
  } finally {
    stop();
    harness.restore();
    Date.now = origNow;
    settingsStore.set(prev);
  }
});

test("focused agent completion suppresses late unfocused Relay arrival, and vanished subagent remains silenced", async () => {
  const prev = settingsStore.get();
  const origNow = Date.now;
  let t = 2_020_000_000_000;
  Date.now = () => t;
  const harness = installFakeHarness({ focused: true });
  resetEnv();
  const stop = startAttentionCenter();

  try {
    const focusedKey = "host-a/hc:viewed";
    const subKey = "host-a/hc:vanished-sub";
    const viewedWorking = makeAgent({ key: focusedKey, title: "Main", sessionKey: "claude:viewed", turn: 1, status: "working", statusSince: t - 70_000 });
    const viewedDone = { ...viewedWorking, status: "done" as const, statusSince: t };
    const subWorking = makeAgent({ key: subKey, title: "子代理 · 检索", sessionKey: "claude:sub-v", turn: 1, status: "working", statusSince: t - 70_000 });
    const subDone = { ...subWorking, status: "done" as const, statusSince: t };

    // Focus tab on focusedKey while window is focused
    shellStore.set({
      tabs: [{ id: "tab-1", kind: "agent", agentKey: focusedKey }],
      active: "tab-1",
      selectedSpace: null,
      activeBySpace: {},
    });
    attentionStore.set({ windowFocused: true });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [viewedWorking, subWorking] } });

    // focusedKey completes while user is directly viewing it; subWorking disappears before local sees done
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [viewedDone] } });
    await flush();
    assert.equal(harness.totalSoundTriggers, 0);

    // User switches away and blurs the window; 120s later Relay delivers BOTH notices with elapsedMs=70s!
    harness.setFocused(false);
    attentionStore.set({ windowFocused: false });
    t += 120_000;

    const focusedLate = await dispatchRelayNoticeNotification(
      { id: "n-focused-late", kind: "done", verdict: "ok", title: "Main", body: "Done", agent: focusedKey, targetIdentity: noticeIdentity(viewedDone), elapsedMs: 70_000 },
      { windowFocused: false, now: t },
    );
    const subVanishedLate = await dispatchRelayNoticeNotification(
      { id: "n-sub-vanished", kind: "done", verdict: "ok", title: "Helper", body: "Done", agent: subKey, targetIdentity: noticeIdentity(subDone), elapsedMs: 70_000 },
      { windowFocused: false, now: t },
    );
    const subExplicitFlag = await dispatchRelayNoticeNotification(
      { id: "n-sub-flag", kind: "done", verdict: "ok", title: "Neutral", body: "Done", agent: "host-a/hc:neutral", isSubagent: true, elapsedMs: 90_000 },
      { windowFocused: false, now: t },
    );
    await flush();

    assert.equal(focusedLate, false);
    assert.equal(subVanishedLate, false);
    assert.equal(subExplicitFlag, false);
    assert.equal(harness.totalSoundTriggers, 0, "focused completion and vanished/flagged subagents must never ring late");
    assert.equal(harness.osBanners.length, 0);
  } finally {
    stop();
    harness.restore();
    Date.now = origNow;
    settingsStore.set(prev);
  }
});

test("aggregated completionMembers evaluates each member independently without averaging, rings at most once, and absorbs handled members", async () => {
  const prev = settingsStore.get();
  const origNow = Date.now;
  let t = 2_030_000_000_000;
  Date.now = () => t;
  const harness = installFakeHarness({ focused: false });
  resetEnv();
  const stop = startAttentionCenter();

  try {
    attentionStore.set({ windowFocused: false });
    const aSub = makeAgent({ key: "host-a/hc:b-sub", title: "Sub", sessionKey: "claude:b-sub", turn: 1, status: "working", statusSince: t - 90_000 });
    const aShort = makeAgent({ key: "host-a/hc:b-short", title: "Short", sessionKey: "claude:b-short", turn: 1, status: "working", statusSince: t - 10_000 });
    const aLong1 = makeAgent({ key: "host-a/hc:b-long1", title: "Long 1", sessionKey: "claude:b-long1", turn: 1, status: "working", statusSince: t - 60_000 });
    const aLong2 = makeAgent({ key: "host-a/hc:b-long2", title: "Long 2", sessionKey: "claude:b-long2", turn: 1, status: "working", statusSince: t - 75_000 });
    const aUnk = makeAgent({ key: "host-a/hc:b-unk", title: "Unknown", sessionKey: "claude:b-unk", turn: 1, status: "working", statusSince: t - 70_000 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [aSub, aShort, aLong1, aLong2, aUnk] } });

    const dSub = { ...aSub, status: "done" as const, statusSince: t };
    const dShort = { ...aShort, status: "done" as const, statusSince: t };
    const dLong1 = { ...aLong1, status: "done" as const, statusSince: t };
    const dLong2 = { ...aLong2, status: "done" as const, statusSince: t };
    const dUnk = { ...aUnk, status: "done" as const, statusSince: t };

    // Batch 1: subagent(90s) + short(10s) + 2 eligible long main tasks (60s, 75s) -> rings EXACTLY 1 time!
    const batch1Ok = await dispatchRelayNoticeNotification(
      {
        id: "batch-1",
        kind: "done",
        verdict: "ok",
        title: "4 个任务已完成",
        body: "批量完成汇总",
        completionMembers: [
          { agent: aSub.key, targetIdentity: noticeIdentity(dSub), elapsedMs: 90_000, isSubagent: true },
          { agent: aShort.key, targetIdentity: noticeIdentity(dShort), elapsedMs: 10_000 },
          { agent: aLong1.key, targetIdentity: noticeIdentity(dLong1), elapsedMs: 60_000 },
          { agent: aLong2.key, targetIdentity: noticeIdentity(dLong2), elapsedMs: 75_000 },
        ],
      },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(batch1Ok, true);
    assert.equal(harness.totalSoundTriggers, 1, "aggregated batch with >=1 eligible member must ring at most once");

    // 120s later, local snapshots arrive for all 4 absorbed members -> 0 additional sounds!
    t += 120_000;
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [dSub, dShort, dLong1, dLong2, aUnk] } });
    await flush();
    assert.equal(harness.totalSoundTriggers, 1, "all absorbed batch members must be marked handled even 120s later");

    // Batch 2: only already-handled long1 + short -> 0 sounds!
    t += UNIFIED_SOUND_COOLDOWN_MS + 1_000;
    const batch2Ok = await dispatchRelayNoticeNotification(
      {
        id: "batch-2",
        kind: "done",
        verdict: "ok",
        title: "重复批量",
        body: "全部已处理或短任务",
        completionMembers: [
          { agent: aLong1.key, targetIdentity: noticeIdentity(dLong1), elapsedMs: 60_000 },
          { agent: "host-a/hc:b-short-2", targetIdentity: "short-2", elapsedMs: 15_000 },
        ],
      },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(batch2Ok, false);
    assert.equal(harness.totalSoundTriggers, 1);

    // Batch 3: unknown-duration member + short member -> 0 sounds now, but unknown member remains upgradeable!
    t += UNIFIED_SOUND_COOLDOWN_MS + 1_000;
    const batch3Ok = await dispatchRelayNoticeNotification(
      {
        id: "batch-3",
        kind: "done",
        verdict: "ok",
        title: "未知时长批量",
        body: "无时长数据",
        completionMembers: [
          { agent: aUnk.key, targetIdentity: noticeIdentity(dUnk) },
          { agent: "host-a/hc:b-short-3", targetIdentity: "short-3", elapsedMs: 5_000 },
        ],
      },
      { windowFocused: false, now: t },
    );
    await flush();
    assert.equal(batch3Ok, false);
    assert.equal(harness.totalSoundTriggers, 1);

    // Local verified long completion for aUnk arrives -> upgrades unknown_duration_pending -> rings once!
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [dSub, dShort, dLong1, dLong2, dUnk] } });
    await flush();
    assert.equal(harness.totalSoundTriggers, 2, "unknown-duration batch member must still upgrade on verified local long completion");
  } finally {
    stop();
    harness.restore();
    Date.now = origNow;
    settingsStore.set(prev);
  }
});

test("final gate blocks OS default-sound bypass for short/subagent/unknown/focused while preserving silent visual banners, high-priority alerts, and preview", async () => {
  const prev = settingsStore.get();
  const harness = installFakeHarness({ focused: false });
  resetEnv();

  try {
    const t0 = 2_040_000_000_000;
    // 1) Direct notifyWithSelectedSound with system:default on short task, subagent, unknown-duration agent -> 0 sounds, 0 banners
    await notifyWithSelectedSound("Short", "8s", {
      category: "done",
      soundId: "system:default",
      playSound: true,
      windowFocused: false,
      elapsedMs: 8_000,
      agentKey: "host-a/hc:direct-1",
      now: t0,
    });
    await notifyWithSelectedSound("Sub", "90s", {
      category: "done",
      soundId: "system:default",
      playSound: true,
      windowFocused: false,
      elapsedMs: 90_000,
      isSubagent: true,
      agentKey: "host-a/hc:direct-sub",
      now: t0 + 100,
    });
    await notifyWithSelectedSound("Unknown", "no duration", {
      category: "done",
      soundId: "system:default",
      playSound: true,
      windowFocused: false,
      agentKey: "host-a/hc:direct-unk",
      now: t0 + 200,
    });
    await flush();
    assert.equal(harness.totalSoundTriggers, 0, "final gate must block OS default-sound bypass for short/subagent/unknown");
    assert.equal(harness.osBanners.length, 0);

    // 2) alertSound=false still emits silent visual banner for eligible long task (0 audio)
    settingsStore.set({ alertSound: false });
    await notifyWithSelectedSound("Long Visual Only", "65s", {
      category: "done",
      soundId: "system:default",
      windowFocused: false,
      elapsedMs: LONG_TASK_ALERT_THRESHOLD_MS + 20_000,
      agentKey: "host-a/hc:visual-only",
      targetIdentity: "tid-visual-only",
      now: t0 + 5_000,
    });
    await flush();
    assert.equal(harness.totalSoundTriggers, 0, "muted alertSound must emit 0 audio");
    assert.equal(harness.osBanners.length, 1, "muted alertSound must preserve visual OS banner");
    assert.equal(harness.osBanners[0]?.silent, true, "visual-only OS banner must be marked silent");

    // 3) High-priority error (done+failed) & human-action (blocked/decide) & explicit preview are NOT muted!
    settingsStore.set({ alertSound: true });
    await dispatchRelayNoticeNotification(
      { id: "hp-err", kind: "done", verdict: "failed", title: "Failed", body: "Exit 1", agent: "host-a/hc:hp-1" },
      { windowFocused: false, now: t0 + 15_000 },
    );
    await dispatchRelayNoticeNotification(
      { id: "hp-decide", kind: "done", verdict: "decide", title: "Approve?", body: "Need input", agent: "host-a/hc:hp-2" },
      { windowFocused: false, now: t0 + 25_000 },
    );
    await previewAlertSound("chime:ding", "blocked");
    await flush();
    assert.equal(harness.totalSoundTriggers, 3, "error, decide/blocked, and explicit user preview must all play cleanly");
  } finally {
    harness.restore();
    settingsStore.set(prev);
  }
});

test("server/device scope isolation and frozen Relay targetIdentity prevent cross-server and cross-turn pollution", async () => {
  const prev = settingsStore.get();
  const harness = installFakeHarness({ focused: false });
  resetEnv();

  try {
    const t0 = 2_050_000_000_000;
    const scopeA = normalizeSoundGateScope("https://relay-a.example.com", "viewer-a");
    const scopeB = normalizeSoundGateScope("https://relay-b.example.com", "viewer-b");
    const agentKey = "host-a/hc:shared-name";

    // Handle exact event on scopeA -> scopeB with identical agentKey/targetIdentity/noticeId MUST remain isolated!
    const okA = await dispatchRelayNoticeNotification(
      { id: "same-notice-id", kind: "done", verdict: "ok", title: "A", body: "Done A", agent: agentKey, targetIdentity: "turn-1-id", elapsedMs: 65_000 },
      { windowFocused: false, now: t0, scope: scopeA },
    );
    const okB = await dispatchRelayNoticeNotification(
      { id: "same-notice-id", kind: "done", verdict: "ok", title: "B", body: "Done B", agent: agentKey, targetIdentity: "turn-1-id", elapsedMs: 65_000 },
      { windowFocused: false, now: t0 + UNIFIED_SOUND_COOLDOWN_MS + 100, scope: scopeB },
    );
    await flush();
    assert.equal(okA, true);
    assert.equal(okB, true);
    assert.equal(harness.totalSoundTriggers, 2, "distinct server/device scopes must never cross-suppress each other");

    // Clearing scopeA resets only scopeA while preserving scopeB's recorded decision!
    clearSoundEventGateScope(scopeA);
    const replayB = await dispatchRelayNoticeNotification(
      { id: "same-notice-id", kind: "done", verdict: "ok", title: "B", body: "Replay B", agent: agentKey, targetIdentity: "turn-1-id", elapsedMs: 65_000 },
      { windowFocused: false, now: t0 + 20_000, scope: scopeB },
    );
    assert.equal(replayB, false, "clearing scopeA must not wipe scopeB");

    // Relay never fabricates targetIdentity from current liveStore agent state (turn 2 live while late turn 1 notice arrives)
    const turn2Live = makeAgent({ key: agentKey, title: "Turn 2", sessionKey: "claude:iso", turn: 2, status: "done", statusSince: t0 + 30_000 });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": [turn2Live] } });
    const legacyLateTurn1 = await dispatchRelayNoticeNotification(
      { id: "legacy-turn-1", kind: "done", verdict: "ok", title: "Turn 1", body: "Late legacy", agent: agentKey, elapsedMs: 65_000 },
      { windowFocused: false, now: t0 + 35_000, scope: scopeA },
    );
    assert.equal(legacyLateTurn1, true);
    // Turn 2 with its own exact targetIdentity must NOT be suppressed as exact-match of turn 1 when work started after legacy notice!
    const turn2Id = noticeIdentity(turn2Live);
    assert.ok(turn2Id);
    const turn2New = await dispatchRelayNoticeNotification(
      { id: "turn-2-fresh", kind: "done", verdict: "ok", title: "Turn 2", body: "Fresh", agent: agentKey, targetIdentity: turn2Id, elapsedMs: 65_000 },
      { windowFocused: false, now: t0 + 130_000, scope: scopeA },
    );
    await flush();
    assert.equal(turn2New, true, "legacy notice must not steal current live agent's turn-2 targetIdentity");
  } finally {
    harness.restore();
    settingsStore.set(prev);
  }
});

test("same-clock host statusSince delta resists cross-machine skew/queue lag and guards clear, PID, sessionKey, turn, and unknown boundaries", async () => {
  const { createAttentionTracker, reconcileAttentionSnapshot } = await import("../src/lib/attentionCenter.ts");
  const prev = settingsStore.get();
  const harness = installFakeHarness({ focused: false });
  resetEnv();
  try {
    settingsStore.set({
      notifications: true,
      alertSound: true,
      alertChimeOnlyLongTasks: true,
      notifySuppressWhenFocused: true,
    });

    // 1. Host runs 1 second, snapshot arrives 60s late (queue lag / cross-machine clock skew): MUST stay 1s -> 0 chimes, 0 sounds!
    const tracker = createAttentionTracker();
    const hostStart = 100_000;
    const baseAgent = makeAgent({
      key: "host-skew/hc:lag",
      title: "Lag Short Task",
      sessionKey: "claude:lag",
      programPid: 4001,
      turn: 1,
      status: "working",
      statusSince: hostStart,
    });
    reconcileAttentionSnapshot(tracker, [], [baseAgent], new Set(), false, hostStart + 200);
    const lateShortDone = reconcileAttentionSnapshot(
      tracker,
      [],
      [{ ...baseAgent, status: "done", statusSince: hostStart + 1_000 }],
      new Set(),
      false,
      hostStart + 61_000, // viewer wall clock 60s ahead or delayed delivery
    );
    assert.equal(lateShortDone.systemAlerts[0]?.elapsedMs, 1_000, "same-clock host statusSince delta must win over viewer now - hostStart");
    assert.equal(lateShortDone.systemAlerts[0]?.durationKnown, true);
    assert.equal(lateShortDone.chimes.length, 0, "1s host work delayed 60s in transit must never chime");

    // 2. Host runs 65s while viewer clock is behind by 50s: same-clock host delta still proves >= 45s!
    const behindTracker = createAttentionTracker();
    const longAgent = makeAgent({
      key: "host-skew/hc:long",
      title: "True Long Task",
      sessionKey: "claude:long",
      programPid: 4002,
      turn: 1,
      status: "working",
      statusSince: hostStart,
    });
    reconcileAttentionSnapshot(behindTracker, [], [longAgent], new Set(), false, hostStart - 50_000);
    const behindDone = reconcileAttentionSnapshot(
      behindTracker,
      [],
      [{ ...longAgent, status: "done", statusSince: hostStart + 65_000 }],
      new Set(),
      false,
      hostStart + 15_000, // viewer clock 50s behind host
    );
    assert.equal(behindDone.systemAlerts[0]?.elapsedMs, 65_000);
    assert.equal(behindDone.chimes.length, 1);

    // 3. Generation changes (/clear, PID swap, sessionKey swap, turn swap) MUST NOT borrow prior start time!
    for (const [label, patch] of [
      ["sessionClearedAt", { sessionClearedAt: hostStart + 59_000 }],
      ["programPid", { programPid: 9999 }],
      ["sessionKey", { sessionKey: "claude:different" }],
      ["turn", { turn: 3 }],
      ["turn_regress", { turn: 0 }],
      ["turn_gap_missing", { turn: undefined }],
    ] as const) {
      const genTracker = createAttentionTracker();
      const genStart = makeAgent({
        key: `host-gen/hc:${label}`,
        title: `Gen ${label}`,
        sessionKey: "claude:gen",
        programPid: 5001,
        sessionClearedAt: 1,
        turn: 1,
        status: "working",
        statusSince: hostStart,
      });
      reconcileAttentionSnapshot(genTracker, [], [genStart], new Set(), false, hostStart + 100);
      const genDone = reconcileAttentionSnapshot(
        genTracker,
        [],
        [{ ...genStart, ...patch, status: "done", statusSince: hostStart + 70_000 }],
        new Set(),
        false,
        hostStart + 70_000,
      );
      assert.equal(genDone.systemAlerts[0]?.durationKnown, false, `${label} change must invalidate prior work span`);
      assert.equal(genDone.chimes.length, 0, `${label} change must never chime using stolen work start`);
    }

    // 4. working -> unknown -> done boundary clears work span and never emits completed chime
    const unkTracker = createAttentionTracker();
    const unkAgent = makeAgent({
      key: "host-unk/hc:u1",
      title: "Unknown Boundary",
      sessionKey: "claude:unk",
      programPid: 6001,
      turn: 1,
      status: "working",
      statusSince: hostStart,
    });
    reconcileAttentionSnapshot(unkTracker, [], [unkAgent], new Set(), false, hostStart + 100);
    reconcileAttentionSnapshot(unkTracker, [], [{ ...unkAgent, status: "unknown" }], new Set(), false, hostStart + 20_000);
    assert.equal(unkTracker.workSpans?.has(unkAgent.key), false, "unknown status must clear active work span");
    const afterUnknownDone = reconcileAttentionSnapshot(
      unkTracker,
      [],
      [{ ...unkAgent, status: "done", statusSince: hostStart + 70_000 }],
      new Set(),
      false,
      hostStart + 70_000,
    );
    assert.equal(afterUnknownDone.chimes.length, 0);
    assert.equal(afterUnknownDone.systemAlerts.length, 0);
    assert.equal(harness.totalSoundTriggers, 0);
  } finally {
    harness.restore();
    settingsStore.set(prev);
  }
});
