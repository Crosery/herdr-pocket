import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { noticeIdentity, type Agent } from "@herdr-pocket/protocol";
import {
  LONG_TASK_ALERT_THRESHOLD_MS as LONG, UNIFIED_SOUND_COOLDOWN_MS as GAP,
  loadSoundCatalog, notifyWithSelectedSound, playAttentionChime, previewAlertSound,
  resetSoundCatalogCacheForTest,
} from "../src/lib/alertSound.ts";
import { attentionStore, resetAttentionRuntimeForTest, startAttentionCenter } from "../src/lib/attentionCenter.ts";
import { resetNotificationDedupForTest } from "../src/lib/bridge.ts";
import { logStore } from "../src/lib/log.ts";
import { dispatchRelayNoticeNotification as relay, type RelayNoticePayload } from "../src/lib/relay.ts";
import {
  adjudicateRelayNotice, finalizeSoundEventPlayed, isSoundEventAlreadyHandled, resetSoundEventGateForTest,
} from "../src/lib/soundEventGate.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { shellStore } from "../src/shell/shellStore.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const observedWork = 222_092; // Same completion logged on both channels, 37 s apart.
const summaryLag = 37_000;
const host = "desk";
const device = { id: host, name: "Desktop", kind: "host" as const, online: true, createdAt: 1, lastSeenAt: 1 };
const sound = { blocked: "system:Glass", done: "system:Pop", error: "system:Purr" };
const catalog = {
  platform: "macos", systemSounds: [],
  defaultBlocked: sound.blocked, defaultDone: sound.done, defaultError: sound.error,
};

function agent(space: string, update: Partial<Agent> = {}): Agent {
  return {
    deviceId: host, key: host + "/hc:" + space, localId: space, where: space + " / task",
    sessionKey: "codex:" + space, source: "hc", harness: "codex", turn: 0, status: "idle",
    updatedAt: Date.now(), ...update,
  };
}
const tab = (a: Agent) => ({ id: a.localId, kind: "agent" as const, agentKey: a.key });
const done = (a: Agent, duration = LONG): Agent => ({
  ...a, turn: (a.turn ?? 0) + 1, status: "done", statusSince: a.statusSince! + duration,
});
const member = (a: Agent, elapsedMs = LONG) => ({
  agent: a.key, targetIdentity: noticeIdentity(a), elapsedMs,
});
function notice(a: Agent, patch: Partial<RelayNoticePayload> = {}): RelayNoticePayload {
  return {
    id: a.key + ":" + a.turn, kind: "done", title: "Review", body: "Summary",
    ...member(a), verdict: "ok", ...patch,
  };
}

interface Delivery {
  soundId: string | null;
  volume: number;
  osSound: "none" | "default";
  forceForeground: boolean;
}

function setup(t: TestContext, opts: { web?: boolean; catalog?: () => Promise<unknown>; nativePlay?: (id: string) => boolean } = {}) {
  const original = {
    settings: settingsStore.get(), live: liveStore.get(), tabs: shellStore.get(), attention: attentionStore.get(),
  };
  const globals = new Map(["window", "document", "Notification"].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const banners: Delivery[] = [], played: string[] = [], direct: Array<{ soundId: string; volume: number }> = [];
  let ctxCount = 0, active = true, now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ipc = {
    async invoke(cmd: string, args: { req: Delivery; soundId: string; volume: number }) {
      if (cmd === "notification_sound_catalog") return opts.catalog ? opts.catalog() : catalog;
      if (cmd === "notification_play_sound") {
        direct.push({ soundId: args.soundId, volume: args.volume });
        if (opts.nativePlay && !opts.nativePlay(args.soundId)) return false;
        played.push(args.soundId);
        return true;
      }
      if (cmd === "notification_send_native") {
        const { req } = args;
        banners.push(req);
        const id = req.osSound === "default" ? "system:default" : req.soundId;
        if (id) played.push(id);
        return { delivered: true, permission: "granted", backend: "macos-un", soundPlayed: !!id };
      }
    },
  };
  const events = { addEventListener() {}, removeEventListener() {} };
  const ramp = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  class AudioSpy {
    constructor() { ctxCount++; }
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() {
      return { connect() {}, frequency: ramp, start() { played.push("osc"); }, stop() {} };
    }
    createGain() { return { connect() {}, gain: ramp }; }
    async suspend() { this.state = "suspended"; }
  }
  Object.assign(globalThis, {
    window: { ...events, setTimeout, clearTimeout, AudioContext: AudioSpy, __TAURI_INTERNALS__: opts.web ? undefined : ipc },
    document: { ...events, visibilityState: "visible", hasFocus: () => active },
    Notification: class {
      static permission = "granted";
      constructor(_title: string, options: { silent: boolean }) {
        banners.push({ soundId: null, volume: 1, osSound: options.silent ? "none" : "default", forceForeground: false });
        if (!options.silent) played.push("web-default");
      }
    },
  });
  resetSoundCatalogCacheForTest();
  resetAttentionRuntimeForTest();
  resetNotificationDedupForTest();
  logStore.set({ entries: [] });
  liveStore.set({ hasSnapshot: false, devices: { [host]: device }, agents: {}, spaces: {} });
  settingsStore.set({
    server: "https://pocket.example.com", deviceId: "viewer",
    notifications: true, notifySuppressWhenFocused: true, alertSound: true,
    alertChimeOnlyLongTasks: true, alertSoundBlocked: sound.blocked,
    alertSoundDone: sound.done, alertSoundError: sound.error, alertSoundVolume: 0.5,
  });
  const a = agent("one"), b = agent("two", { status: "working", statusSince: now });
  shellStore.set({
    workbenchMode: "work", settings: null, peek: null, tabs: [tab(a), tab(b)],
    active: a.localId, activeBySpace: {}, selectedSpace: null,
  });
  attentionStore.set({ items: [], peek: null, windowFocused: active });
  let stop: (() => void) | undefined;
  t.after(() => {
    stop?.();
    resetSoundCatalogCacheForTest();
    resetAttentionRuntimeForTest();
    resetNotificationDedupForTest();
    for (const [key, val] of globals) {
      if (val) Object.defineProperty(globalThis, key, val);
      else Reflect.deleteProperty(globalThis, key);
    }
    liveStore.set(original.live);
    shellStore.set(original.tabs);
    settingsStore.set(original.settings);
    attentionStore.set(original.attention);
  });
  return {
    a, b, banners, direct, played, get ctxCount() { return ctxCount; },
    advance(ms = GAP + 1) { now += ms; },
    focus(value: boolean) { active = value; attentionStore.set({ windowFocused: value }); },
    publish(...agents: Agent[]) { liveStore.set({ hasSnapshot: true, agents: { [host]: agents } }); },
    watch() { stop = startAttentionCenter(); },
  };
}

test("a focused window hides banners, not another space's completion or approval; visible work stays silent", async t => {
  const h = setup(t);
  const { a, b } = h;
  const current = { ...a, status: "working" as const, statusSince: b.statusSince };
  h.publish(current, b);
  shellStore.set({ selectedSpace: host + "\0" + a.localId, active: b.localId });
  h.watch();
  h.advance(LONG);
  h.publish(done(current), done(b));
  await flush();
  assert.deepEqual(h.played, [sound.done]);
  assert.deepEqual(h.direct, [{ soundId: sound.done, volume: 0.5 }]);
  assert.equal(h.banners.length, 0);
  h.advance();
  const ask = { ...b, status: "blocked" as const, interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Allow command?" } };
  h.publish(done(current), ask);
  await flush();
  assert.deepEqual(h.played, [sound.done, sound.blocked]);
  h.focus(false);
  h.advance();
  assert.equal(await relay(notice(done(current))), false);
  assert.equal(await relay(notice(done(b))), false);
  assert.equal(h.banners.length, 0);
});

test("Relay and chime follow the visible panes, not the active window; the banner switch stays independent", async t => {
  const h = setup(t);
  const { a, b } = h;
  const root = {
    id: "row", type: "split" as const, weight: 1, axis: "row" as const,
    children: [a, b].map(agent => ({
      id: agent.localId, type: "leaf" as const, weight: 1, content: { kind: "agent" as const, agentKey: agent.key },
    })),
  };
  const split = (zoomedPaneId?: string) => shellStore.set({
    tabs: [{ ...tab(a), split: { focusedPaneId: a.localId, zoomedPaneId, root } }],
  });
  split();
  assert.equal(await relay(notice(done(b))), false);
  h.advance();
  split(a.localId);
  assert.equal(await relay(notice(done(b), { id: "next", targetIdentity: "next" })), true);
  assert.deepEqual(h.played, [sound.done]);
  h.advance();
  playAttentionChime("blocked", 0, { agentKey: a.key });
  playAttentionChime("blocked", 0, { agentKey: b.key });
  await flush();
  assert.deepEqual(h.played, [sound.done, sound.blocked]);
  assert.equal(h.banners.length, 0);
  settingsStore.set({ notifySuppressWhenFocused: false });
  h.advance();
  assert.equal(await relay(notice(a)), false, "even with banners enabled, the currently viewed agent is quiet");
  assert.equal(await relay(notice(b)), true);
  assert.deepEqual(h.played, [sound.done, sound.blocked, sound.done]);
  assert.deepEqual(h.banners.map(x => [x.soundId, x.osSound]), [[sound.done, "none"]]);
  assert.equal(h.direct.length, 2, "successful native banner never replays the sound");
});

test("the visible page, not a stale work tab under the assistant or a peek, determines focus", async t => {
  const h = setup(t);
  shellStore.set({ workbenchMode: "assistant" });
  assert.equal(await relay(notice(h.a)), true);
  h.advance();
  shellStore.set({ workbenchMode: "work", peek: h.b.key });
  assert.equal(await relay(notice(h.b)), false);
  await notifyWithSelectedSound("More", "A new question", {
    category: "blocked", agentKey: h.a.key, targetIdentity: "question",
  });
  assert.deepEqual(h.played, [sound.done, sound.blocked]);
  assert.equal(h.banners.length, 0);
});

for (const first of ["snapshot", "summary"] as const) {
  test("same completed turn across both channels, " + first + " first, then a distinct approval", async t => {
    const h = setup(t);
    h.focus(false);
    h.publish(h.b);
    h.watch();
    h.advance(observedWork);
    const completed = done(h.b, observedWork);
    const summary = notice(completed, { verdict: "decide", elapsedMs: observedWork, urgent: true });
    if (first === "summary") await relay(summary);
    else h.publish(completed);
    await flush();
    h.advance(summaryLag);
    if (first === "summary") h.publish(completed);
    else assert.equal(await relay(summary), false);
    await flush();
    assert.deepEqual(h.played, [sound.done]);
    assert.equal(h.banners.length, 1);
    assert.equal(await relay({ ...summary, id: "approval", kind: "blocked", elapsedMs: undefined }), true);
    assert.deepEqual(h.played, [sound.done, sound.blocked]);
    assert.equal(h.banners.length, 2);
  });
}

test("mixed completion summary filters per member (visible, short, child, eligible), never by the group lead", async t => {
  const h = setup(t);
  const { a, b } = h;
  const short = agent("quick"), child = agent("child");
  const members = [member(a), member(short, LONG - 1), { ...member(child), isSubagent: true as const }, member(b)];
  const batch = notice(a, { id: "batch", targetIdentity: "batch", verdict: "decide", urgent: true,
    elapsedMs: undefined, completionMembers: members });
  assert.equal(await relay(batch), true);
  assert.deepEqual(h.played, [sound.done]);
  assert.equal(h.banners.length, 0);
  h.advance(summaryLag);
  h.focus(false);
  for (const m of members) assert.equal(await relay({ ...batch, ...m, id: m.agent, completionMembers: undefined }), false);
  assert.equal(h.banners.length, 0);
  for (const [i, reason] of ["focused", "short_task", "subagent", null].entries()) {
    const m = members[i]!;
    const decision = isSoundEventAlreadyHandled({ category: "done", agentKey: m.agent, targetIdentity: m.targetIdentity });
    assert.equal(decision?.state === "suppressed" ? decision.reason : decision?.state, reason ?? "played");
  }
  h.advance();
  assert.equal(await relay({ ...batch, id: "batch-again", agent: undefined, urgent: false }), false);
});

test("zero elapsed is completion evidence, not permission; mute settings, category silence and verified age remain effective", async t => {
  const h = setup(t);
  h.focus(false);
  for (const [i, elapsedMs] of [0, LONG - 1].entries()) {
    const agentWithShortTask = agent("short-" + i);
    assert.equal(await relay(notice(agentWithShortTask, { verdict: "decide", elapsedMs, urgent: true })), false);
  }
  assert.equal(await relay(notice(agent("worker"), { verdict: "decide", isSubagent: true })), false);
  assert.deepEqual(h.played, []);
  assert.equal(h.banners.length, 0);
  h.focus(true);
  settingsStore.set({ alertSound: false });
  await relay(notice(agent("muted")));
  await notifyWithSelectedSound("A", "Explicit", { agentKey: h.b.key, playSound: true });
  settingsStore.set({ alertSound: true, alertSoundDone: "none" });
  await relay(notice(agent("quiet")));
  assert.deepEqual([h.played.length, h.banners.length], [0, 0]);
  settingsStore.set({ alertSoundDone: sound.done });
  await relay(notice(agent("audible")));
  assert.deepEqual(h.played, [sound.done], "silence never consumed the next sound slot");
});

for (const withIdentity of [true, false]) {
  test("raw block flaps do not silence a later structured prompt, with identity: " + withIdentity, async t => {
    const h = setup(t);
    const idle = agent("tool", { harness: "antigravity", sessionKey: withIdentity ? "antigravity:task" : undefined });
    h.focus(false);
    h.publish(idle);
    h.watch();
    let stale: Agent = idle;
    for (const statusKind of [undefined, "permission", "question"] as const) {
      h.advance();
      stale = { ...idle, status: "blocked", statusSince: Date.now(), statusKind };
      h.publish(stale);
      await flush();
      assert.equal(await relay(notice(stale, {
        id: "stale-" + statusKind, kind: "blocked", verdict: "decide", elapsedMs: undefined,
      })), false);
      if (statusKind !== "question") h.publish(idle);
    }
    assert.deepEqual(h.played, []);
    assert.equal(h.banners.length, 0);
    const ask = { ...stale, interaction: { kind: "question" as const, source: "terminal" as const, prompt: "Review?" } };
    h.publish(ask);
    await flush();
    assert.deepEqual(h.played, [sound.blocked]);
    assert.equal(h.banners.length, 1);
    h.advance();
    assert.equal(await relay(notice(ask, { id: "real-question", kind: "blocked", verdict: "decide", elapsedMs: undefined })), false);
    h.publish(ask);
    await flush();
    assert.deepEqual(h.played, [sound.blocked]);
    h.publish(idle);
    h.advance();
    h.publish({ ...stale, errored: true });
    await flush();
    assert.deepEqual(h.played, [sound.blocked, sound.error], "a real error without a question needs the error sound");
  });
}

test("an unavailable catalog never drops native auto or named sounds, or wakes WebAudio", async t => {
  const h = setup(t, { catalog: async () => { throw new Error("startup"); } });
  settingsStore.set({ alertSoundDone: "auto", alertSoundError: "auto" });
  await loadSoundCatalog();
  h.focus(false);
  await relay(notice(h.b));
  h.advance();
  playAttentionChime("error", 0);
  await flush();
  h.advance();
  await notifyWithSelectedSound("Input", "Permission", {
    category: "blocked", agentKey: h.b.key, targetIdentity: "permission", soundId: "system:Tink",
  });
  assert.equal(h.played.length, 3);
  assert.ok(h.played.every(id => id.startsWith("system:")));
  assert.equal(h.played.at(-1), "system:Tink");
  assert.equal(h.banners.length, 2);
  assert.equal(h.ctxCount, 0);
  assert.equal(await previewAlertSound("auto", "done"), true);
  assert.equal(h.ctxCount, 0, "auto preview must obey the same native fallback");
});

test("catalog IPC pending: dispatch plays immediately and does not replay when discovery completes", async t => {
  const pending = Promise.withResolvers<typeof catalog>();
  const h = setup(t, { catalog: () => pending.promise });
  settingsStore.set({ alertSoundDone: "auto" });
  const ready = loadSoundCatalog();
  const dispatch = relay(notice(h.b));
  try {
    await flush();
    assert.equal(h.played.length, 1, "one native start without waiting for the catalog");
    assert.equal(h.banners.length, 0);
    h.advance();
    playAttentionChime("blocked", 0, { agentKey: h.b.key });
    await flush();
    assert.equal(h.played.at(-1), sound.blocked);
  } finally {
    pending.resolve(catalog);
    await ready;
    await dispatch;
  }
  assert.equal(h.played.length, 2);
  assert.equal(h.ctxCount, 0);
});

test("a failed native start is not a play or a cooldown; a later native prompt recovers", async t => {
  let available = false;
  const h = setup(t, { catalog: async () => null, nativePlay: () => available });
  const first = await notifyWithSelectedSound("Prompt", "Waiting", {
    agentKey: h.b.key, category: "blocked", targetIdentity: "one",
  });
  assert.equal(first.soundPlayed, false);
  assert.ok(h.direct.some(c => c.soundId === sound.blocked));
  assert.equal(h.ctxCount, 0);
  assert.equal(h.banners.length, 0);
  const blockedLogs = logStore.get().entries.filter(e => e.scope === "notify.sound" && e.data?.category === "blocked");
  assert.ok(blockedLogs.length && blockedLogs.every(e => !!e.data?.suppressedReason));
  available = true;
  const second = await notifyWithSelectedSound("Next", "Another prompt", {
    agentKey: h.b.key, category: "blocked", targetIdentity: "two",
  });
  assert.equal(second.soundPlayed, true);
  assert.deepEqual(h.played, [sound.blocked]);
});

test("Web foreground sound is local, with zero Notification constructors; real approval stays independent", async t => {
  const h = setup(t, { web: true });
  settingsStore.set({ alertSoundDone: "system:default", alertSoundBlocked: "chime:ding" });
  const { b } = h;
  await relay(notice(b));
  assert.equal(h.banners.length, 0);
  assert.ok(h.played.length > 0 && h.played.every(s => s === "osc"));
  const starts = h.played.length;
  h.advance(summaryLag);
  await relay(notice(b, { verdict: "decide", id: "late" }));
  assert.equal(h.played.length, starts);
  await relay(notice(b, { kind: "blocked", id: "auth", verdict: "decide", elapsedMs: undefined }));
  assert.ok(h.played.length > starts);
  assert.equal(h.banners.length, 0);
});

for (const first of ["legacy", "attention"] as const) {
  test("legacy decide without an age shares its exact completion, " + first + " first", async t => {
    const h = setup(t);
    h.focus(false);
    h.publish(h.b);
    h.watch();
    h.advance(observedWork);
    const completed = done(h.b, observedWork);
    const legacy = notice(completed, { verdict: "decide", elapsedMs: undefined });
    if (first === "legacy") assert.equal(await relay(legacy), true);
    else h.publish(completed);
    await flush();
    h.advance(summaryLag);
    if (first === "legacy") h.publish(completed);
    else assert.equal(await relay(legacy), false);
    await flush();
    assert.deepEqual(h.played, [first === "legacy" ? sound.blocked : sound.done]);
    h.advance();
    assert.equal(await relay({ ...legacy, id: "distinct-approval", kind: "blocked" }), true);
    assert.equal(h.played.length, 2);
    assert.equal(h.played.at(-1), sound.blocked);
    h.advance();
    assert.equal(await relay({ ...legacy, id: "another-completion", targetIdentity: noticeIdentity(done(completed)) }), true);
    assert.equal(h.played.length, 3, "a different exact turn must not be muted");
  });
}

test("an unconfirmed foreground block cannot consume the later real background prompt on a legacy host", async t => {
  const h = setup(t);
  const idle = { ...h.a, harness: "antigravity", sessionKey: undefined };
  h.publish(idle, h.b);
  h.watch();
  const raw = { ...idle, status: "blocked" as const, statusKind: "permission" as const };
  assert.equal(noticeIdentity(raw), undefined);
  h.publish(raw, h.b);
  await flush();
  assert.deepEqual(h.played, []);
  shellStore.set({ active: h.b.localId });
  const actual = { ...raw, interaction: { kind: "permission" as const, source: "terminal" as const, prompt: "Apply?" } };
  h.publish(actual, h.b);
  await flush();
  assert.deepEqual(h.played, [sound.blocked]);
  assert.equal(h.banners.length, 0);
  h.focus(false);
  h.advance(summaryLag);
  assert.equal(await relay(notice(actual, { id: "confirmed", kind: "blocked", verdict: "decide", elapsedMs: undefined })), false);
});

test("unmeasurable local completion leaves the exact turn open for an authoritative duration, except if viewed", async t => {
  const h = setup(t);
  const current = { ...h.a, status: "working" as const, statusSince: Date.now() };
  h.publish(current, h.b);
  h.watch();
  h.advance(observedWork);
  // Host caught up by more than one turn; the local viewer cannot infer the duration.
  const jumped = (a: Agent) => done(done(a));
  const seen = jumped(current);
  const other = jumped(h.b);
  h.publish(seen, other);
  await flush();
  assert.deepEqual(h.played, []);
  h.advance(summaryLag);
  h.focus(false);
  assert.equal(await relay(notice(seen)), false);
  assert.equal(await relay(notice(other)), true);
  assert.deepEqual(h.played, [sound.done]);
  h.advance(summaryLag);
  assert.equal(await relay(notice(other, { id: "replayed", verdict: "decide" })), false);
});

test("unconfirmed permission labels and legacy written notes cannot open a floating peek until structured prompt evidence arrives", async t => {
  const h = setup(t);
  const idle = agent("review", { harness: "antigravity" });
  h.focus(false);
  h.publish(idle);
  h.watch();
  const blocked = { ...idle, status: "blocked" as const, statusKind: "permission" as const };
  h.publish({ ...blocked, statusNote: "Approve plan" });
  assert.equal(attentionStore.get().peek, null);
  h.publish(idle);
  h.advance();
  h.publish({ ...blocked, statusNote: "是否应用更改？" });
  assert.equal(attentionStore.get().peek, null);
  assert.equal(attentionStore.get().items.length, 0);
  await flush();
  assert.deepEqual(h.played, []);
  assert.deepEqual(h.banners, []);
  h.advance();
  h.publish({
    ...blocked,
    statusNote: "是否应用更改？",
    interaction: { kind: "question" as const, source: "terminal" as const, prompt: "是否应用更改？" },
  });
  assert.equal(attentionStore.get().peek?.agentKey, idle.key);
  await flush();
  assert.deepEqual(h.played, [sound.blocked]);
  assert.equal(h.banners.length, 1);
});

test("completion groups: focus, duration and child policy are invariant under member order and repeats", t => {
  const h = setup(t);
  const flags = [true, false];
  const elapsedCases = [undefined, 0, LONG - 1, LONG, LONG + 1];
  const child = agent("child"), short = agent("short");
  const base = [h.a, h.b, child, short];
  const permutations = (input: Agent[]): Agent[][] =>
    input.length === 0 ? [[]] : input.flatMap((a, i) => permutations(input.filter((_, j) => i !== j)).map(rest => [a, ...rest]));
  const orders = permutations(base);
  for (const windowFocused of flags) for (const alertChimeOnlyLongTasks of flags)
    for (const notifySuppressWhenFocused of flags) for (const urgent of flags)
      for (const elapsed of elapsedCases) for (const order of orders) {
        const settings = { notifications: true, notifySuppressWhenFocused, alertChimeOnlyLongTasks };
        const group = order.map(a => ({
          ...member(a), elapsedMs: a === h.b ? elapsed : a === short ? LONG - 1 : LONG,
          ...(a === child ? { isSubagent: true as const } : {}),
        }));
        const payload = { ...notice(order[0]!), verdict: "decide", urgent, completionMembers: [...group, ...group] };
        const eligible = order.filter(a => a !== child && !(windowFocused && a === h.a) &&
          (!alertChimeOnlyLongTasks || a === h.a || (a === h.b && elapsed !== undefined && elapsed >= LONG)));
        resetSoundEventGateForTest();
        const result = adjudicateRelayNotice(payload, { windowFocused, settings });
        assert.equal(result.allowed, eligible.length > 0);
        assert.equal(result.soundCategory, "done");
        if (result.allowed) {
          assert.equal(result.primaryAgent, eligible[0]!.key);
          assert.equal(result.absorbedCount, eligible.length - 1);
          assert.equal(adjudicateRelayNotice(payload, { windowFocused, settings }).allowed, false);
          finalizeSoundEventPlayed(result.reservation);
          assert.equal(adjudicateRelayNotice({ ...payload, id: "replay" }, { windowFocused, settings }).allowed, false);
        }
      }
});
