import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent } from "@herdr-pocket/protocol";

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
      !pathname.endsWith("sound-spam-single-gate-and-focus-suppress.test.ts")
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
  ALERT_SOUND_PRIORITY,
  LONG_TASK_ALERT_THRESHOLD_MS,
  UNIFIED_SOUND_COOLDOWN_MS,
  isSubagentLikeAgent,
  notifyWithSelectedSound,
  playAttentionChime,
  resetSoundCatalogCacheForTest,
  resolveAlertSoundPriority,
} = await import("../src/lib/alertSound.ts");
const {
  attentionStore,
  classifyAttentionAlertSuppression,
  resetAttentionRuntimeForTest,
  startAttentionCenter,
} = await import("../src/lib/attentionCenter.ts");
const { resetNotificationDedupForTest } = await import("../src/lib/bridge.ts");
const { logStore } = await import("../src/lib/log.ts");
const { dispatchRelayNoticeNotification } = await import("../src/lib/relay.ts");
const {
  liveStore,
  parsePersistedPrefs,
  resolveAlertChimeOnlyLongTasks,
  settingsStore,
} = await import("../src/lib/store.ts");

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

interface AudioAndNotifHarness {
  readonly audioContextCtorCalls: number;
  readonly chimePlays: number;
  readonly osBanners: Array<{ title: string; body: string; silent: boolean }>;
  readonly audibleOsBanners: number;
  readonly totalSoundTriggers: number;
  setFocused(focused: boolean): void;
  restore(): void;
}

function installAudioAndNotifHarness(opts?: {
  focused?: boolean;
  notificationPermission?: "granted" | "denied";
  tauriInternals?: unknown;
}): AudioAndNotifHarness {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origNotification = (globalThis as Record<string, unknown>).Notification;

  let focused = opts?.focused ?? false;
  let audioContextCtorCalls = 0;
  let chimePlays = 0;
  const osBanners: Array<{ title: string; body: string; silent: boolean }> = [];

  class SpyAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    private scheduledInBurst = false;
    constructor() {
      audioContextCtorCalls += 1;
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      return Promise.resolve();
    }
    createOscillator() {
      if (!this.scheduledInBurst) {
        this.scheduledInBurst = true;
        chimePlays += 1;
        queueMicrotask(() => {
          this.scheduledInBurst = false;
        });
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
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
  }

  function SpyNotification(title: string, init?: { body?: string; silent?: boolean }) {
    osBanners.push({
      title,
      body: init?.body ?? "",
      silent: Boolean(init?.silent),
    });
  }
  const perm = opts?.notificationPermission ?? "granted";
  Object.assign(SpyNotification, {
    permission: perm,
    requestPermission: async () => perm,
  });

  const fakeDoc = {
    get hidden() {
      return !focused;
    },
    get visibilityState() {
      return focused ? "visible" : "hidden";
    },
    hasFocus: () => focused,
    addEventListener() {},
    removeEventListener() {},
  };

  const fakeWin: Record<string, unknown> = {
    AudioContext: SpyAudioContext,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  if (opts?.tauriInternals !== undefined) {
    fakeWin.__TAURI_INTERNALS__ = opts.tauriInternals;
  }

  (globalThis as Record<string, unknown>).window = fakeWin;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).Notification = SpyNotification;

  return {
    get audioContextCtorCalls() {
      return audioContextCtorCalls;
    },
    get chimePlays() {
      return chimePlays;
    },
    get osBanners() {
      return osBanners;
    },
    get audibleOsBanners() {
      return osBanners.filter((b) => !b.silent).length;
    },
    get totalSoundTriggers() {
      return chimePlays + osBanners.filter((b) => !b.silent).length;
    },
    setFocused(next: boolean) {
      focused = next;
    },
    restore() {
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).Notification = origNotification;
    },
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
}

function soundLogs() {
  return logStore.get().entries.filter((e) => e.scope === "notify.sound");
}

function resetAllState(): void {
  resetSoundCatalogCacheForTest();
  resetNotificationDedupForTest();
  resetAttentionRuntimeForTest();
  logStore.set({ entries: [] });
  liveStore.set({
    hasSnapshot: false,
    devices: { "host-a": { id: "host-a", name: "workstation", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 } },
    agents: {},
    spaces: {},
  });
}

test("default settings enable alertChimeOnlyLongTasks and notifySuppressWhenFocused", () => {
  const defaults = settingsStore.get();
  assert.equal(defaults.alertChimeOnlyLongTasks, true);
  assert.equal(defaults.notifySuppressWhenFocused, true);
  assert.ok(UNIFIED_SOUND_COOLDOWN_MS >= 2_000, "unified cooldown must be a meaningful multi-second window");
  assert.equal(LONG_TASK_ALERT_THRESHOLD_MS, 45_000);
});

test("20 concurrent agent completions + error storm emits <= 1 gentle sound inside unified cooldown window with notify.sound logs", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  const stop = startAttentionCenter();
  try {
    attentionStore.set({ windowFocused: false });
    const now = Date.now();
    const initialAgents: Agent[] = [];
    for (let i = 0; i < 20; i += 1) {
      initialAgents.push(
        makeAgent({
          key: `host-a/hc:t${i}`,
          title: `Task ${i}`,
          status: "working",
          statusSince: i < 10 ? now - LONG_TASK_ALERT_THRESHOLD_MS - 5_000 : now - 3_000,
        }),
      );
    }
    liveStore.set({ hasSnapshot: true, agents: { "host-a": initialAgents } });
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 0, "initial seed snapshot must be silent");

    // Flip all 20 agents simultaneously: 10 error/blocked + 10 done (5 long, 5 short)
    const stormAgents: Agent[] = initialAgents.map((a, i) => {
      if (i < 6) {
        return { ...a, status: "idle", errored: true, statusNote: `Upstream error #${i}` };
      }
      if (i < 10) {
        return {
          ...a,
          status: "blocked",
          statusKind: "permission",
          statusNote: `Allow cmd #${i}?`,
          interaction: { kind: "permission", source: "terminal", prompt: `Allow cmd #${i}?` },
        };
      }
      return { ...a, status: "done", updatedAt: now + 100 };
    });
    liveStore.set({ hasSnapshot: true, agents: { "host-a": stormAgents } });
    await flushMicrotasks();

    assert.ok(
      harness.totalSoundTriggers <= 1,
      `expected <= 1 sound for 20-agent simultaneous storm, got ${harness.totalSoundTriggers}`,
    );
    assert.equal(harness.totalSoundTriggers, 1, "storm should emit exactly 1 gentle prompt sound");

    // Follow-up rapid ticks within cooldown window (simulating cascading failures across ticks)
    const cascadeAgents: Agent[] = [
      ...stormAgents,
      ...Array.from({ length: 8 }, (_, j) =>
        makeAgent({
          key: `host-a/hc:cascade-${j}`,
          title: `Cascade ${j}`,
          status: "working",
          statusSince: now,
        }),
      ),
    ];
    liveStore.set({ hasSnapshot: true, agents: { "host-a": cascadeAgents } });
    const cascadeErrors = cascadeAgents.map((a) =>
      a.key.includes("cascade-") ? { ...a, status: "idle" as const, errored: true, statusNote: "Burst failure" } : a,
    );
    liveStore.set({ hasSnapshot: true, agents: { "host-a": cascadeErrors } });
    await flushMicrotasks();

    assert.equal(
      harness.totalSoundTriggers,
      1,
      "subsequent burst within UNIFIED_SOUND_COOLDOWN_MS must still play 0 additional sounds",
    );

    const logs = soundLogs();
    const playedLogs = logs.filter((e) => e.data?.suppressedReason === null);
    const cooldownLogs = logs.filter((e) => e.data?.suppressedReason === "cooldown");
    const shortTaskLogs = logs.filter((e) => e.data?.suppressedReason === "short_task");
    assert.equal(playedLogs.length, 1, "exactly 1 notify.sound play entry expected");
    assert.equal(playedLogs[0]?.data?.source, "attention");
    assert.ok(typeof playedLogs[0]?.data?.soundId === "string" && playedLogs[0].data.soundId.length > 0);
    assert.ok(typeof playedLogs[0]?.data?.category === "string");
    assert.ok(cooldownLogs.length >= 10, `expected cooldown suppression logs, got ${cooldownLogs.length}`);
    assert.ok(shortTaskLogs.length >= 5, `expected short_task suppression logs, got ${shortTaskLogs.length}`);
  } finally {
    stop();
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("window focused with notifySuppressWhenFocused=true produces 0 sounds and 0 OS banners across attention, chime, and relay", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: true });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  const stop = startAttentionCenter();
  try {
    attentionStore.set({ windowFocused: true });
    const now = Date.now();
    const seeded = Array.from({ length: 10 }, (_, i) =>
      makeAgent({
        key: `host-a/hc:fg-${i}`,
        title: `Focused Agent ${i}`,
        status: "working",
        statusSince: now - LONG_TASK_ALERT_THRESHOLD_MS - 10_000,
      }),
    );
    liveStore.set({ hasSnapshot: true, agents: { "host-a": seeded } });

    const transitioned = seeded.map((a, i) =>
      i % 2 === 0
        ? { ...a, status: "idle" as const, errored: true, statusNote: "Error while focused" }
        : {
            ...a,
            status: "blocked" as const,
            statusKind: "permission" as const,
            statusNote: "Approve?",
            interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Approve?" },
          },
    );
    liveStore.set({ hasSnapshot: true, agents: { "host-a": transitioned } });

    // Direct playAttentionChime & notifyWithSelectedSound calls while focused
    playAttentionChime("error", 0);
    playAttentionChime("blocked", 0);
    await notifyWithSelectedSound("Direct Alert", "Should stay silent while focused", {
      category: "error",
      playSound: true,
    });

    // 15 relay notices while focused
    for (let i = 0; i < 15; i += 1) {
      await dispatchRelayNoticeNotification({
        id: `focused-relay-${i}`,
        kind: "blocked",
        verdict: "decide",
        title: `Relay ${i}`,
        body: `Body ${i}`,
        agent: `host-a/hc:relay-${i}`,
      });
    }
    await flushMicrotasks();

    assert.equal(harness.totalSoundTriggers, 0, "focused window with notifySuppressWhenFocused=true must emit 0 sounds");
    assert.equal(harness.osBanners.length, 0, "focused window with notifySuppressWhenFocused=true must emit 0 OS banners");
    assert.equal(attentionStore.get().items.length, 10, "in-app attention queue must still track items cleanly");

    const focusedLogs = soundLogs().filter((e) => e.data?.suppressedReason === "focused");
    assert.ok(focusedLogs.length >= 20, `expected focused suppression telemetry across all paths, got ${focusedLogs.length}`);
    const sources = new Set(focusedLogs.map((e) => e.data?.source));
    assert.ok(sources.has("attention"), "attention focused suppression must be logged");
    assert.ok(sources.has("chime"), "chime focused suppression must be logged");
    assert.ok(sources.has("relay"), "relay focused suppression must be logged");
    assert.ok(sources.has("system"), "direct notifyWithSelectedSound focused suppression must be logged");
  } finally {
    stop();
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("15 consecutive relay notices share the unified single sound gate (<= 1 sound) and coalesce with attention chimes", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  try {
    const baseTs = 1_800_000_000_000;
    const promises: Array<Promise<boolean>> = [];
    for (let i = 0; i < 15; i += 1) {
      promises.push(
        dispatchRelayNoticeNotification(
          {
            id: `burst-notice-${i}`,
            kind: i % 3 === 0 ? "done" : "blocked",
            verdict: i % 3 === 0 ? "failed" : "decide",
            title: `Notice ${i}`,
            body: `Relay storm payload ${i}`,
            agent: `host-a/hc:notice-agent-${i}`,
          },
          { windowFocused: false, now: baseTs + i * 25 },
        ),
      );
    }
    await Promise.all(promises);
    await flushMicrotasks();

    assert.equal(harness.totalSoundTriggers, 1, "15 rapid relay notices within cooldown must play at most 1 sound");

    // Cross-channel check: playAttentionChime within the same cooldown window must also be silenced.
    playAttentionChime("error", 0, { windowFocused: false, now: baseTs + 500 });
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 1, "playAttentionChime must share cooldown gate with relay notices");

    const logs = soundLogs();
    const relayPlayed = logs.filter((e) => e.data?.source === "relay" && e.data?.suppressedReason === null);
    const relayCooldown = logs.filter((e) => e.data?.source === "relay" && e.data?.suppressedReason === "cooldown");
    const chimeCooldown = logs.filter((e) => e.data?.source === "chime" && e.data?.suppressedReason === "cooldown");
    assert.equal(relayPlayed.length, 1);
    assert.equal(relayCooldown.length, 14);
    assert.equal(chimeCooldown.length, 1);

    // After cooldown expires, exactly 1 more sound is permitted.
    await dispatchRelayNoticeNotification(
      {
        id: "after-cooldown-notice",
        kind: "done",
        verdict: "failed",
        title: "After Cooldown",
        body: "New alert after window",
        agent: "host-a/hc:after-cooldown",
      },
      { windowFocused: false, now: baseTs + UNIFIED_SOUND_COOLDOWN_MS + 10 },
    );
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 2, "alert after UNIFIED_SOUND_COOLDOWN_MS must be allowed to sound");

    // Backward clock jump must recover instead of locking audio forever.
    await dispatchRelayNoticeNotification(
      {
        id: "clock-rewind-notice",
        kind: "blocked",
        verdict: "decide",
        title: "Clock Rewind",
        body: "Clock moved backward",
        agent: "host-a/hc:clock-rewind",
      },
      { windowFocused: false, now: baseTs - 86_400_000 },
    );
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 3, "backward clock skew must not starve sound gate");
  } finally {
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("micro-tasks (<45s) and subagent/swarm completions emit 0 sounds while genuine long main-agent completion rings once", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  // Structural detector unit checks (zero false positives on multi-colon main sessionKeys)
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t1", sessionKey: "claude:root-id" })), false);
  assert.equal(
    isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t1b", sessionKey: "codex:workspace:main-session-123" })),
    false,
    "normal multi-colon main agent sessionKey must not be misclassified as a subagent",
  );
  assert.equal(
    isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t1c", sessionKey: "claude:win:C:\\repo\\app" })),
    false,
    "Windows path colon in main agent sessionKey must not be misclassified as a subagent",
  );
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t2", sessionKey: "claude:root-id:subagent:worker-1" })), true);
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t2b", sessionKey: "claude:root-id:sub:1" })), true);
  assert.equal(isSubagentLikeAgent({ key: "host-a/hc:t2c", isSubagent: true }), true);
  assert.equal(isSubagentLikeAgent({ key: "host-a/hc:t2d", parentAgentKey: "host-a/hc:root" }), true);
  assert.equal(isSubagentLikeAgent({ key: "host-a/hc:t2e", role: "subagent" }), true);
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t3", sessionKey: "agy-swarm-qa-1" })), true);
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t4", name: "swarm-sound-spam-p0-fixer" })), true);
  assert.equal(isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t5", title: "子代理 · 代码审查" })), true);
  assert.equal(
    isSubagentLikeAgent(makeAgent({ key: "host-a/hc:t6", cwd: "/workspace/worktrees/abc/swarm-worker-a1" })),
    true,
  );

  const stop = startAttentionCenter();
  try {
    attentionStore.set({ windowFocused: false });
    const now = Date.now();
    const shortMain = makeAgent({
      key: "host-a/hc:short-main",
      title: "Short Main Task",
      sessionKey: "claude:main-short",
      status: "working",
      statusSince: now - 8_000,
    });
    const longSubagent = makeAgent({
      key: "host-a/hc:sub-1",
      title: "Subagent Worker",
      sessionKey: "claude:root-session:subagent:1",
      status: "working",
      statusSince: now - LONG_TASK_ALERT_THRESHOLD_MS - 60_000,
    });
    const longSwarm = makeAgent({
      key: "host-a/hc:swarm-1",
      name: "swarm-worker-builder",
      status: "working",
      statusSince: now - LONG_TASK_ALERT_THRESHOLD_MS - 60_000,
    });
    const longMain = makeAgent({
      key: "host-a/hc:long-main",
      title: "Long Main Build",
      sessionKey: "claude:main-long",
      status: "working",
      statusSince: now - LONG_TASK_ALERT_THRESHOLD_MS - 20_000,
    });

    assert.equal(
      classifyAttentionAlertSuppression({ category: "completed", elapsedMs: 120_000 }, longSubagent, settingsStore.get(), false),
      "subagent",
    );
    assert.equal(
      classifyAttentionAlertSuppression({ category: "completed", elapsedMs: 8_000 }, shortMain, settingsStore.get(), false),
      "short_task",
    );
    assert.equal(
      classifyAttentionAlertSuppression({ category: "completed", elapsedMs: 65_000 }, longMain, settingsStore.get(), false),
      null,
    );

    liveStore.set({ hasSnapshot: true, agents: { "host-a": [shortMain, longSubagent, longSwarm, longMain] } });

    // First complete only the short task + both subagents -> 0 sounds!
    liveStore.set({
      hasSnapshot: true,
      agents: {
        "host-a": [
          { ...shortMain, status: "done" },
          { ...longSubagent, status: "done" },
          { ...longSwarm, status: "done" },
          longMain,
        ],
      },
    });
    // Also send a relay done notice for the subagent -> 0 sounds!
    await dispatchRelayNoticeNotification(
      {
        id: "relay-subagent-done",
        kind: "done",
        verdict: "ok",
        title: "Subagent done",
        body: "Finished helper slice",
        agent: longSubagent.key,
      },
      { windowFocused: false },
    );
    // Direct chime for short task & subagent -> 0 sounds!
    playAttentionChime("done", 4_000, { windowFocused: false });
    playAttentionChime("done", 90_000, { windowFocused: false, isSubagent: true });
    await flushMicrotasks();

    assert.equal(harness.totalSoundTriggers, 0, "micro-tasks and subagent completions must emit 0 sounds");
    assert.equal(harness.osBanners.length, 0, "micro-tasks and subagent completions must emit 0 OS banners");

    const subLogs = soundLogs().filter((e) => e.data?.suppressedReason === "subagent");
    const shortLogs = soundLogs().filter((e) => e.data?.suppressedReason === "short_task");
    assert.ok(subLogs.length >= 3, `expected >= 3 subagent suppression logs, got ${subLogs.length}`);
    assert.ok(shortLogs.length >= 2, `expected >= 2 short_task suppression logs, got ${shortLogs.length}`);

    // Now complete the genuine long non-subagent task -> 1 gentle sound!
    liveStore.set({
      hasSnapshot: true,
      agents: {
        "host-a": [
          { ...shortMain, status: "done" },
          { ...longSubagent, status: "done" },
          { ...longSwarm, status: "done" },
          { ...longMain, status: "done" },
        ],
      },
    });
    await flushMicrotasks();

    assert.equal(harness.totalSoundTriggers, 1, "genuine long main-agent completion should emit 1 gentle sound");
  } finally {
    stop();
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("Tauri runtime never wakes WebAudio AudioContext when native sound catalog is unavailable on auto sound settings", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({
    focused: false,
    notificationPermission: "denied",
    tauriInternals: {
      invoke: async (cmd: string) => {
        if (cmd === "notification_sound_catalog") throw new Error("booting");
        if (cmd === "notification_send_native") {
          return { delivered: true, permission: "granted", backend: "macos-un", soundPlayed: false };
        }
        return null;
      },
    },
  });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "auto",
    alertSoundDone: "auto",
    alertSoundError: "auto",
  });

  try {
    playAttentionChime("error", 0, { windowFocused: false, now: 2_000_000_000 });
    await notifyWithSelectedSound("Boot Alert", "Native catalog unavailable", {
      category: "blocked",
      playSound: true,
      windowFocused: false,
      now: 2_000_000_000 + UNIFIED_SOUND_COOLDOWN_MS + 100,
    });
    await flushMicrotasks();

    assert.equal(
      harness.audioContextCtorCalls,
      0,
      "Tauri auto-sound alerts must never instantiate WebAudio AudioContext when sound catalog failed to load",
    );
    const unavailableLogs = soundLogs().filter((e) => e.data?.suppressedReason === "catalog_unavailable");
    assert.ok(unavailableLogs.length >= 2, `expected catalog_unavailable logs, got ${unavailableLogs.length}`);
  } finally {
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("silent looping avatar and thumbnail video elements set disableRemotePlayback to avoid AVFoundation audio wakeups", () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const files = [
    "../src/components/AssistantThinkingOrb.tsx",
    "../src/components/AssistantAvatarChooser.tsx",
    "../src/components/AssistantOnboardingModal.tsx",
    "../src/components/DropRail.tsx",
  ];
  for (const rel of files) {
    const abs = resolve(testDir, rel);
    const src = readFileSync(abs, "utf8");
    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const videoElements: Array<{ attrs: Set<string>; line: number }> = [];
    const visit = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        if (ts.isIdentifier(node.tagName) && node.tagName.text === "video") {
          const attrs = new Set<string>();
          for (const prop of node.attributes.properties) {
            if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name)) {
              attrs.add(prop.name.text);
            }
          }
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          videoElements.push({ attrs, line: line + 1 });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    assert.ok(videoElements.length > 0, `expected at least one JSX <video> element in ${rel}`);
    for (const el of videoElements) {
      assert.ok(el.attrs.has("muted"), `<video> at ${rel}:${el.line} must stay muted`);
      assert.ok(
        el.attrs.has("disableRemotePlayback"),
        `silent looping <video> at ${rel}:${el.line} must include disableRemotePlayback`,
      );
    }
  }
});

test("P0-1: legacy persisted prefs with alertChimeOnlyLongTasks=false migrate to true on cold boot while explicit user disable persists across restart", async () => {
  // 1) Legacy user JSON persisted by older versions (alertChimeOnlyLongTasks: false, no explicit flag)
  const legacyRaw = JSON.stringify({
    alertSound: true,
    alertChimeOnlyLongTasks: false,
    notifySuppressWhenFocused: true,
  });
  const legacyParsed = parsePersistedPrefs(legacyRaw);
  assert.equal(
    resolveAlertChimeOnlyLongTasks(legacyParsed),
    true,
    "legacy persisted alertChimeOnlyLongTasks=false without explicit marker must migrate to true",
  );

  // 2) Fresh install (empty prefs) also defaults to true
  assert.equal(resolveAlertChimeOnlyLongTasks(parsePersistedPrefs(null)), true);

  // 3) Full cold-boot module init from legacy localStorage -> migrates to true -> explicit user toggle false -> second cold boot stays false
  const prevSettings = settingsStore.get();
  const storageMap = new Map<string, string>([["herdr-pocket-client-prefs-v1", legacyRaw]]);
  const origLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const origWindow = (globalThis as Record<string, unknown>).window;
  const fakeStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };
  (globalThis as Record<string, unknown>).localStorage = fakeStorage;
  (globalThis as Record<string, unknown>).window = {};
  try {
    const legacyBootStore = await import("../src/lib/store.ts?boot=legacy-upgrade-1");
    assert.equal(
      legacyBootStore.settingsStore.get().alertChimeOnlyLongTasks,
      true,
      "cold-booting store.ts with legacy localStorage alertChimeOnlyLongTasks=false must migrate to true",
    );

    // User manually disables the switch in Settings -> writes alertChimeOnlyLongTasksExplicit: true
    legacyBootStore.updateSettings({ alertChimeOnlyLongTasks: false });
    legacyBootStore.flushSettingsPersistenceNow();

    const persistedRaw = storageMap.get("herdr-pocket-client-prefs-v1");
    assert.ok(persistedRaw, "updateSettings must persist client preferences to localStorage");
    const persisted = parsePersistedPrefs(persistedRaw);
    assert.equal(persisted.alertChimeOnlyLongTasks, false);
    assert.equal(persisted.alertChimeOnlyLongTasksExplicit, true);
    assert.equal(
      resolveAlertChimeOnlyLongTasks(persisted),
      false,
      "explicitly disabled alertChimeOnlyLongTasks must stay false across restarts",
    );

    // Second cold boot after restart must honor the user's explicit false choice permanently
    const restartBootStore = await import("../src/lib/store.ts?boot=explicit-false-restart-2");
    assert.equal(
      restartBootStore.settingsStore.get().alertChimeOnlyLongTasks,
      false,
      "cold-booting store.ts after explicit user disable must keep alertChimeOnlyLongTasks=false",
    );
  } finally {
    settingsStore.set(prevSettings);
    (globalThis as Record<string, unknown>).localStorage = origLocalStorage;
    (globalThis as Record<string, unknown>).window = origWindow;
  }
});

test("P1-1: higher-priority error/urgent preempts low-priority done cooldown once while 19 subsequent errors stay silent", async () => {
  assert.ok(ALERT_SOUND_PRIORITY.done < ALERT_SOUND_PRIORITY.blocked);
  assert.ok(ALERT_SOUND_PRIORITY.blocked < ALERT_SOUND_PRIORITY.error);
  assert.equal(resolveAlertSoundPriority("blocked", true), ALERT_SOUND_PRIORITY.urgent);

  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  try {
    const t0 = 1_900_000_000_000;
    // 1) Routine long-task completion chimes at t0 (priority 1)
    await dispatchRelayNoticeNotification(
      {
        id: "prio-done-1",
        kind: "done",
        verdict: "ok",
        title: "Build finished",
        body: "Long build complete",
        agent: "host-a/hc:build-1",
        elapsedMs: LONG_TASK_ALERT_THRESHOLD_MS + 10_000,
      },
      { windowFocused: false, now: t0 },
    );
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 1);

    // 2) 1s later (inside 4s cooldown), a real urgent/error alert arrives -> MUST preempt once!
    await dispatchRelayNoticeNotification(
      {
        id: "prio-urgent-1",
        kind: "blocked",
        verdict: "decide",
        urgent: true,
        title: "Production outage",
        body: "Immediate approval needed",
        agent: "host-a/hc:prod-1",
      },
      { windowFocused: false, now: t0 + 1_000 },
    );
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 2, "urgent alert 1s after done must preempt low-priority cooldown");

    // 3) Immediately followed by 19 errors + urgent notices -> ALL 19 must be silenced!
    const followUps: Array<Promise<boolean>> = [];
    for (let i = 0; i < 19; i += 1) {
      followUps.push(
        dispatchRelayNoticeNotification(
          {
            id: `prio-err-storm-${i}`,
            kind: "done",
            verdict: "failed",
            urgent: i % 2 === 0,
            title: `Error storm #${i}`,
            body: `Failure ${i}`,
            agent: `host-a/hc:err-${i}`,
          },
          { windowFocused: false, now: t0 + 1_010 + i * 20 },
        ),
      );
    }
    await Promise.all(followUps);
    await flushMicrotasks();
    assert.equal(
      harness.totalSoundTriggers,
      2,
      "19 subsequent errors after priority preemption must all coalesce silently",
    );

    const logs = soundLogs();
    const preemptLogs = logs.filter((e) => e.data?.suppressedReason === null && e.data?.preempted === true);
    const stormCooldownLogs = logs.filter(
      (e) => e.data?.source === "relay" && e.data?.suppressedReason === "cooldown",
    );
    assert.equal(preemptLogs.length, 1);
    assert.equal(stormCooldownLogs.length, 19);
  } finally {
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("P1-1: pre-gate dedup and monotonic gateGeneration prevent concurrent duplicate from silencing legitimate alert B", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  try {
    const t0 = 1_950_000_000_000;
    // Seed dedup key "dup-k" via a low-priority done notification at t0
    await notifyWithSelectedSound("Seed Done", "First done", {
      category: "done",
      playSound: true,
      dedupKey: "dup-k",
      windowFocused: false,
      now: t0,
    });
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 1);

    // In the SAME tick at t0 + 1000ms:
    // - Call A is a duplicate of "dup-k" (would return deduped: true)
    // - Call B is a brand-new legitimate high-priority error "fresh-k"
    // Call A MUST short-circuit on pre-gate dedup without claiming the gate, so Call B plays!
    const [resA, resB] = await Promise.all([
      notifyWithSelectedSound("Seed Done", "Duplicate error replay", {
        category: "error",
        playSound: true,
        dedupKey: "dup-k",
        windowFocused: false,
        now: t0 + 1_000,
      }),
      notifyWithSelectedSound("Real Error", "Fresh legitimate error", {
        category: "error",
        playSound: true,
        dedupKey: "fresh-k",
        windowFocused: false,
        now: t0 + 1_000,
      }),
    ]);
    await flushMicrotasks();

    assert.equal(resA.deduped, true, "duplicate call A must be deduped before claiming gate");
    assert.equal(resB.deduped, undefined, "legitimate call B must not be deduped");
    assert.equal(
      harness.totalSoundTriggers,
      2,
      "legitimate alert B in the same tick as duplicate call A must still sound",
    );

    // Same-millisecond clock safety: a third error at the exact same timestamp t0 + 1000ms must coalesce
    await notifyWithSelectedSound("Third Error", "Same ms", {
      category: "error",
      playSound: true,
      dedupKey: "third-k",
      windowFocused: false,
      now: t0 + 1_000,
    });
    await flushMicrotasks();
    assert.equal(harness.totalSoundTriggers, 2, "same-ms follow-up error must be gated");
  } finally {
    harness.restore();
    settingsStore.set(prevSettings);
  }
});

test("P2-2: relay done notice filtering aligns strictly with alertChimeOnlyLongTasks toggle", async () => {
  const prevSettings = settingsStore.get();
  const harness = installAudioAndNotifHarness({ focused: false });
  resetAllState();
  settingsStore.set({
    notifications: true,
    alertSound: true,
    alertChimeOnlyLongTasks: true,
    notifySuppressWhenFocused: true,
    alertSoundBlocked: "chime:ding",
    alertSoundDone: "chime:two-tone",
    alertSoundError: "chime:beep",
  });

  try {
    const t0 = 1_980_000_000_000;
    // With alertChimeOnlyLongTasks=true, short relay done notice is silenced
    const suppressed = await dispatchRelayNoticeNotification(
      {
        id: "relay-short-done-1",
        kind: "done",
        verdict: "ok",
        title: "Quick check",
        body: "Done in 5s",
        agent: "host-a/hc:quick-1",
        elapsedMs: 5_000,
      },
      { windowFocused: false, now: t0 },
    );
    await flushMicrotasks();
    assert.equal(suppressed, false);
    assert.equal(harness.totalSoundTriggers, 0);

    // When user explicitly disables alertChimeOnlyLongTasks, normal short done notice MUST sound
    settingsStore.set({ alertChimeOnlyLongTasks: false });
    const allowed = await dispatchRelayNoticeNotification(
      {
        id: "relay-short-done-2",
        kind: "done",
        verdict: "ok",
        title: "Quick check 2",
        body: "Done in 5s",
        agent: "host-a/hc:quick-2",
        elapsedMs: 5_000,
      },
      { windowFocused: false, now: t0 + 100 },
    );
    await flushMicrotasks();
    assert.equal(allowed, true);
    assert.equal(
      harness.totalSoundTriggers,
      1,
      "normal short relay done notice must play when user explicitly turned off alertChimeOnlyLongTasks",
    );
  } finally {
    harness.restore();
    settingsStore.set(prevSettings);
  }
});
