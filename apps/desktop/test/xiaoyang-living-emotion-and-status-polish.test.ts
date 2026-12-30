import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import type { AssistantItem, AssistantState } from "@herdr-pocket/protocol";
import {
  COMPANION_CHARACTERS,
  COMPANION_MOODS,
  COMPANION_MOOD_META,
  XIAOYANG_STYLE_OPTIONS,
  deriveCompanionMood,
  matchMessageEmotion,
  resolveCompanionCharacter,
  resolveCompanionMoodAsset,
  resolveUnifiedXiaoyangStyle,
  resolveXiaoyangMoodAsset,
} from "../src/lib/assistantAvatarStore.ts";
import {
  XIAOYANG_MOOD_PRESETS,
  createXiaoyangRig,
  deriveBusyMoodFromLabel,
  evaluateBlinkOpenness,
  evaluateXiaoyangFrame,
  impulseXiaoyangMoodShift,
  projectSphericalGaze,
  stepSpring1D,
} from "../src/lib/xiaoyangMotionEngine.ts";
import {
  ASSISTANT_SCROLL_PIN_THRESHOLD_PX,
  computeAssistantThreadSignature,
  isNearScrollBottom,
  selectLatestConversationContext,
} from "../src/lib/assistantScrollFocus.ts";
import {
  applyAssistantState,
  assistantStore,
  clearAssistantThread,
  loadAssistant,
  onAssistantFrame,
  sendToAssistant,
} from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";
import { formatTransportTrafficSummary } from "../src/lib/transportTraffic.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
const settingsFrameCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/settings-frame.css"), "utf8");
const modelsCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/models.css"), "utf8");
const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
const taskBoardCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/task-board.css"), "utf8");
const assistantCallCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");
const thinkingOrbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantThinkingOrb.tsx"), "utf8");
const avatarChooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
const pureStageSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/PureAssistantStage.tsx"), "utf8");
const assistantViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
const providersSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/ProvidersSection.tsx"), "utf8");
const panesSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/Panes.tsx"), "utf8");
const framePanesSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/FramePanes.tsx"), "utf8");

test("FEAT-XIAOYANG-EMOTION-01: zero-compute lexical emotion matcher covers 12 moods, negation guards, live draft, and notice isolation", () => {
  // Core ZH/EN emotion & intent matching
  assert.equal(matchMessageEmotion("你好"), "greeting");
  assert.equal(matchMessageEmotion("你好呀，今天想先忙点什么？"), "greeting");
  assert.equal(matchMessageEmotion("hello there!"), "greeting");
  assert.equal(matchMessageEmotion("测试全绿，PR 合并完成啦！"), "happy");
  assert.equal(matchMessageEmotion("谢谢你，太棒了"), "happy");
  assert.equal(matchMessageEmotion("目前的任务列表有哪些？"), "schedule");
  assert.equal(matchMessageEmotion("你去网上帮我调研一下最新的一些项目，比如GitHub"), "searching");
  assert.equal(matchMessageEmotion("帮我重构这个组件并跑一下单测"), "coding");
  assert.equal(matchMessageEmotion("桌面端内存占用太高了，CPU 65%"), "telemetry");
  assert.equal(matchMessageEmotion("这个为什么会这样呢？"), "curious");
  assert.equal(matchMessageEmotion("好困啊，做完就下课休息"), "sleepy");

  // Negation & polarity guards must NEVER produce false-positive happy
  for (const neg of [
    "还没完成",
    "还没有完成",
    "测试没通过",
    "测试没有通过",
    "没有成功",
    "我不喜欢",
    "没有搞定",
    "这界面太丑了",
    "网站特别卡",
    "not done yet",
    "not ready",
    "not passed",
    "not successful",
    "not merged",
    "not great",
    "构建报错了",
  ]) {
    assert.notEqual(matchMessageEmotion(neg), "happy", `negated text must never match happy: "${neg}"`);
    assert.equal(matchMessageEmotion(neg), "alert", `expected alert for "${neg}"`);
  }

  // Real-time mood derivation prioritizes busy phase, then live typing draft, then alerts, then latest real conversation turn
  assert.equal(deriveCompanionMood({ busy: true, busyLabel: "在查 2 项" }), "searching");
  assert.equal(deriveCompanionMood({ busy: true, busyLabel: "在整理" }), "thinking");
  assert.equal(deriveCompanionMood({ busy: true, busyLabel: "正在编译构建" }), "coding");
  assert.equal(deriveCompanionMood({ busy: false, userTyping: true, draftText: "你好" }), "greeting");
  assert.equal(deriveCompanionMood({ busy: false, userTyping: true, draftText: "报错了怎么办" }), "alert");
  assert.equal(deriveCompanionMood({ busy: false, userTyping: true, draftText: "随便打几个字" }), "listening");
  // Conversation emotion takes precedence over background blockedCount so greeting/chatting still reacts warmly
  assert.equal(
    deriveCompanionMood({
      busy: false,
      blockedCount: 2,
      lastConversationRole: "user",
      lastConversationText: "你好",
      lastNoticeText: "Fixing C · 有进展",
    }),
    "greeting",
  );
  // Neutral assistant reply must stay idle even when a celebratory background notice sits nearby
  assert.equal(
    deriveCompanionMood({
      busy: false,
      lastConversationRole: "assistant",
      lastConversationText: "我正在这里",
      lastNoticeText: "任务已完成",
    }),
    "idle",
  );
  // Empty/calm conversation with background blocked agents still surfaces alert
  assert.equal(deriveCompanionMood({ busy: false, blockedCount: 2 }), "alert");

  // Background notices (even with error:true) do not overwrite the latest real conversation turn or error flag
  const items: AssistantItem[] = [
    { id: "u1", ts: 1, role: "user", text: "你好" },
    { id: "a1", ts: 2, role: "assistant", text: "你好呀，今天想先忙点什么？" },
    { id: "n1", ts: 3, role: "notice", text: "Fixing C 有进展", error: true, notice: { kind: "info", title: "Fixing C · 有进展", body: "..." } },
  ];
  const ctx = selectLatestConversationContext(items);
  assert.equal(ctx.lastConversation?.id, "a1");
  assert.equal(ctx.lastNotice?.id, "n1");
  assert.equal(ctx.latestHasError, false, "synthetic notice error must not override clean latest conversation turn");
  assert.equal(
    deriveCompanionMood({
      busy: false,
      lastConversationRole: ctx.lastConversation?.role,
      lastConversationText: ctx.lastConversation?.text,
      lastNoticeText: ctx.lastNotice?.text,
      hasError: ctx.latestHasError,
    }),
    "greeting",
  );

  // Zero-compute performance budget: 2,000 emotion evaluations finish in < 50 ms
  const t0 = performance.now();
  const sample = ["你好", "帮我查 GitHub 项目", "还没完成报错了", "测试全绿搞定", "今天日程任务有哪些？"];
  for (let i = 0; i < 2000; i += 1) {
    matchMessageEmotion(sample[i % sample.length]);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `zero-compute emotion matcher took ${elapsedMs.toFixed(1)}ms (>50ms budget)`);
});

test("FEAT-XIAOYANG-MOTION-01: original procedural SVG spring engine is numerically stable across 1,500 frames and all 12 moods", () => {
  // Every mood has a valid preset and a shipped monochrome ink pose asset on disk
  for (const mood of COMPANION_MOODS) {
    assert.ok(XIAOYANG_MOOD_PRESETS[mood], `missing preset for ${mood}`);
    const asset = resolveXiaoyangMoodAsset(mood);
    const fullPath = resolve(DESKTOP_ROOT, "public/assets", asset);
    assert.ok(existsSync(fullPath), `missing ink pose asset for mood=${mood}: ${asset}`);
    assert.ok(COMPANION_MOOD_META[mood].label.length >= 2);
  }

  // Spherical gaze symmetry and foreshortening bounds
  const left = projectSphericalGaze(-20, 0);
  const right = projectSphericalGaze(20, 0);
  assert.ok(left.dx < 0 && right.dx > 0);
  assert.ok(Math.abs(left.dx + right.dx) < 1e-9);
  assert.ok(left.scaleX > 0.8 && left.scaleX < 1);

  // Blink openness stays strictly bounded in [0.1, 1.0] and actually blinks
  let minBlink = 1;
  for (let ms = 0; ms < 10_000; ms += 16) {
    const b = evaluateBlinkOpenness(ms / 1000);
    assert.ok(b >= 0.1 && b <= 1.0, `blink out of bounds: ${b}`);
    minBlink = Math.min(minBlink, b);
  }
  assert.ok(minBlink < 0.25, `expected natural blink closure, got min=${minBlink}`);

  // Spring convergence & adversarial dt clamping (tab-resume dt=5s, NaN, negative dt)
  const spring = { value: -25, velocity: 120 };
  stepSpring1D(spring, 0, 200, 20, 5.0);
  assert.ok(Number.isFinite(spring.value) && Number.isFinite(spring.velocity));
  stepSpring1D(spring, 0, 200, 20, Number.NaN);
  stepSpring1D(spring, 0, 200, 20, -1);
  assert.ok(Number.isFinite(spring.value) && Number.isFinite(spring.velocity));
  for (let i = 0; i < 400; i += 1) {
    stepSpring1D(spring, 0, 200, 20, 1 / 60);
  }
  assert.equal(spring.value, 0, "damped spring must settle cleanly to target");
  assert.equal(spring.velocity, 0);

  // 1,500-frame multi-mood thrash stress test
  const rig = createXiaoyangRig("idle");
  for (let i = 0; i < 1500; i += 1) {
    const mood = COMPANION_MOODS[Math.floor(i / 45) % COMPANION_MOODS.length]!;
    if (i % 45 === 0) impulseXiaoyangMoodShift(rig, mood);
    const dt = i % 97 === 0 ? 4.5 : 1 / 60;
    const frame = evaluateXiaoyangFrame(rig, mood, i / 60, dt, false);
    for (const num of [
      frame.headTranslateY,
      frame.headRotateDeg,
      frame.woolScaleX,
      frame.woolScaleY,
      frame.earLRotateDeg,
      frame.earRRotateDeg,
      frame.eyeOffsetX,
      frame.eyeOffsetY,
      frame.blinkScaleY,
    ]) {
      assert.ok(Number.isFinite(num), `non-finite animation value at step ${i}`);
      assert.ok(Math.abs(num) < 200, `divergent animation value ${num} at step ${i}`);
    }
  }

  // Reduced-motion static pose
  const staticPose = evaluateXiaoyangFrame(rig, "thinking", 12.3, 1 / 60, true);
  assert.equal(staticPose.blinkScaleY, 1);
  assert.equal(staticPose.woolScaleX, 1);
  assert.equal(deriveBusyMoodFromLabel("在查 3 项"), "searching");
  assert.equal(deriveBusyMoodFromLabel("在整理"), "thinking");

  // AssistantThinkingOrb uses original Xiaoyang sheep silhouette (never dark third-party sphere)
  assert.match(thinkingOrbSrc, /xy-think-sheep-svg/);
  assert.match(thinkingOrbSrc, /xy-mini-head/);
  assert.doesNotMatch(thinkingOrbSrc, /asst-grok-sphere/);
});

test("FEAT-XIAOYANG-UNIFIED-01: avatar chooser renders clean 6-companion full-color living grid and sidebar says 助理", () => {
  assert.deepEqual(
    XIAOYANG_STYLE_OPTIONS.map((o) => o.id),
    ["xiaoyang-color", "xiaoyang-night"],
  );
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang-night"), "xiaoyang-night");
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang-ink"), "xiaoyang-color");
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang-ink-workbench"), "xiaoyang-color");
  assert.equal(resolveUnifiedXiaoyangStyle("kuro-cat"), "xiaoyang-color");
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang"), "xiaoyang-color");

  // 6 full-color official companions (legacy monochrome IDs migrate safely to Slot 1)
  assert.equal(COMPANION_CHARACTERS.length, 6);
  assert.equal(resolveCompanionCharacter("xiaoyang-color").name, "绵绵");
  assert.equal(resolveCompanionCharacter("xiaoyang").id, "xiaoyang-color");
  assert.equal(resolveCompanionCharacter("xiaoyang-night").name, "团子");
  assert.equal(resolveCompanionCharacter("xiaoyang-ink").id, "xiaoyang-color");
  for (const ch of COMPANION_CHARACTERS) {
    const previewPath = resolve(DESKTOP_ROOT, "public/assets", ch.previewAsset);
    assert.ok(existsSync(previewPath), `missing companion preview asset for ${ch.id}: ${ch.previewAsset}`);
    for (const mood of COMPANION_MOODS) {
      const moodAsset = resolveCompanionMoodAsset(ch.id, mood);
      assert.ok(existsSync(resolve(DESKTOP_ROOT, "public/assets", moodAsset)), `missing mood asset ${moodAsset}`);
    }
  }

  assert.match(avatarChooserSrc, /COMPANION_CHARACTERS/);
  assert.match(avatarChooserSrc, /is-living-anim/);
  assert.doesNotMatch(avatarChooserSrc, /REEL_MOODS/);
  assert.doesNotMatch(avatarChooserSrc, /ASSISTANT_AVATAR_OPTIONS\.map/);
  assert.match(avatarChooserSrc, /customMotionPacks\[character\.id\]/);
  const sidebarSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellSidebar.tsx"), "utf8");
  assert.match(sidebarSrc, /<span className="grow truncate">助理<\/span>/);
  assert.doesNotMatch(sidebarSrc, /<span className="grow truncate">小羊助理<\/span>/);
  assert.doesNotMatch(assistantViewSrc, /lastSendRef/, "must not throttle retries with 500ms magic-number wall clock");
});

test("BUG-ASSISTANT-REALTIME-SCROLL-01: optimistic send deduplicates cleanly, clears stale busyLabel, and tracks streaming scroll signatures", async () => {
  // 1) Scroll bottom proximity & streaming signature sensitivity
  assert.equal(isNearScrollBottom({ scrollTop: 928, clientHeight: 500, scrollHeight: 1500 }), true);
  assert.equal(
    isNearScrollBottom({ scrollTop: 1500 - 500 - ASSISTANT_SCROLL_PIN_THRESHOLD_PX - 1, clientHeight: 500, scrollHeight: 1500 }),
    false,
  );
  assert.equal(isNearScrollBottom({ scrollTop: Number.NaN, clientHeight: 500, scrollHeight: 1500 }), true);

  const draft1: AssistantItem[] = [{ id: "a1", ts: 10, role: "assistant", text: "初步结果", steps: ["搜索 1"] }];
  const draft2: AssistantItem[] = [{ id: "a1", ts: 10, role: "assistant", text: "初步结果，补充更多行内容", steps: ["搜索 1", "搜索 2"] }];
  const sig1 = computeAssistantThreadSignature(draft1, true, "在查 2 项");
  const sig2 = computeAssistantThreadSignature(draft2, true, "在查 2 项");
  const sig3 = computeAssistantThreadSignature(draft2, true, "在整理");
  assert.notEqual(sig1, sig2, "streaming text/steps growth must change thread signature even with identical items.length");
  assert.notEqual(sig2, sig3, "busyLabel phase transitions must change thread signature");

  // AssistantView wires ResizeObserver on BOTH column and scroll container (handles multiline composer & viewport shrink),
  // respects user scroll-up during in-flight POST, and guards draft/attachment rollback.
  assert.match(assistantViewSrc, /if \(col\) ro\.observe\(col\);\s*if \(el\) ro\.observe\(el\);/);
  assert.match(assistantViewSrc, /onScroll=\{handleThreadScroll\}/);
  assert.match(assistantViewSrc, /assistant-jump-latest/);
  assert.match(assistantViewSrc, /el\.scrollTop\s*=\s*items\.length\s*\|\|\s*busy\s*\?\s*el\.scrollHeight\s*:\s*0/);
  assert.match(assistantViewSrc, /composerEditSeqRef\.current === editSeqAfterClear/);
  assert.match(assistantViewSrc, /attachmentsRef\.current\.length === 0/);
  assert.doesNotMatch(
    assistantViewSrc,
    /await sendToAssistant\(t\);[\s\S]{0,180}scrollToLatest/,
    "post-await send completion must not yank user back to bottom if they scrolled up while waiting",
  );

  // 2) Optimistic user send + full concurrency/race matrix (WS/HTTP dedup, baseline IDs, real busy preservation, server switch, delayed GET, clear fence, unconfigured relay)
  const prevServer = settingsStore.get().server;
  const origFetch = globalThis.fetch;
  try {
    settingsStore.set({ server: "https://pocket-a.example.com" });
    assistantStore.set({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });

    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const sendPromise = sendToAssistant("实时测试消息");
    const duringFlight = assistantStore.get();
    assert.equal(duringFlight.items.length, 1);
    assert.equal(duringFlight.items[0]!.role, "user");
    assert.equal(duringFlight.items[0]!.text, "实时测试消息");
    assert.equal(duringFlight.busy, true);

    // WS echo arrives BEFORE HTTP POST resolves -> in-place dedup
    const canonical: AssistantItem = { id: "u-server-1", ts: Date.now() + 5, role: "user", text: "实时测试消息", via: "text" };
    onAssistantFrame({ type: "assistant_item", item: canonical });
    assert.equal(assistantStore.get().items.length, 1, "WS echo must replace optimistic bubble without duplicating");
    assert.equal(assistantStore.get().items[0]!.id, "u-server-1");

    resolveFetch(
      new Response(JSON.stringify({ item: canonical }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await sendPromise;
    assert.equal(assistantStore.get().items.length, 1, "HTTP response must not duplicate already-reconciled item");

    // applyAssistantState with busy:false must clear stale busyLabel
    onAssistantFrame({ type: "assistant_busy", busy: true, label: "在整理" });
    const snapshot: AssistantState = {
      items: [canonical],
      busy: false,
      ready: true,
      voice: false,
      model: "demo",
      reminders: [],
      settings: { confirm: "never" },
    };
    applyAssistantState(snapshot);
    assert.equal(assistantStore.get().busy, false);
    assert.equal(assistantStore.get().busyLabel, null);

    // Race A: WS confirms new user item + real busy="在查 3 项", then HTTP POST fails -> must NOT throw, remove item, or clear busy
    let rejectLostPost!: (err: Error) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((_, reject) => {
        rejectLostPost = reject;
      })) as typeof fetch;
    const lostPostPromise = sendToAssistant("丢包测试");
    const wsConfirmed: AssistantItem = { id: "u-server-2", ts: Date.now() + 10, role: "user", text: "丢包测试", via: "text" };
    onAssistantFrame({ type: "assistant_item", item: wsConfirmed });
    onAssistantFrame({ type: "assistant_busy", busy: true, label: "在查 3 项" });
    rejectLostPost(new Error("connection reset"));
    await lostPostPromise; // resolves cleanly because WS already confirmed delivery
    assert.equal(assistantStore.get().items.some((x) => x.id === "u-server-2"), true);
    assert.equal(assistantStore.get().busy, true);
    assert.equal(assistantStore.get().busyLabel, "在查 3 项");

    // Race B: Unrelated failed POST while server is already busy="在查 3 项" must preserve prior real busy
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "503 unavailable" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(() => sendToAssistant("无关失败消息"), /503 unavailable/);
    assert.equal(assistantStore.get().items.some((x) => x.text === "无关失败消息"), false);
    assert.equal(assistantStore.get().busy, true, "unrelated 503 must not kill real server busy");
    assert.equal(assistantStore.get().busyLabel, "在查 3 项");
    onAssistantFrame({ type: "assistant_busy", busy: false });
    assert.equal(assistantStore.get().busy, false);

    // Race C: Older identical user text in GET must NOT erase new pending identical send (baselineUserIds invariant)
    let resolveDupSend!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveDupSend = resolve;
      })) as typeof fetch;
    const dupPromise = sendToAssistant("实时测试消息");
    assert.equal(assistantStore.get().items.filter((x) => x.text === "实时测试消息").length, 2);
    applyAssistantState({ ...snapshot, items: [canonical, wsConfirmed], busy: false });
    assert.equal(
      assistantStore.get().items.filter((x) => x.text === "实时测试消息").length,
      2,
      "GET with only older identical user text must preserve new pending optimistic bubble",
    );
    const canonicalDup: AssistantItem = { id: "u-server-3", ts: Date.now() + 20, role: "user", text: "实时测试消息", via: "text" };
    resolveDupSend(new Response(JSON.stringify({ item: canonicalDup }), { status: 200 }));
    await dupPromise;
    assert.equal(assistantStore.get().items.some((x) => x.id === "u-server-3"), true);

    // Race D: Delayed GET started BEFORE live WS/POST turn must NOT overwrite newer live items or busy
    let resolveSlowGet!: (res: Response) => void;
    globalThis.fetch = ((url: string | URL) => {
      if (String(url).endsWith("/v1/assistant")) {
        return new Promise<Response>((resolve) => {
          resolveSlowGet = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;
    const slowGetPromise = loadAssistant({ force: true });
    const newerWsItem: AssistantItem = { id: "a-live-9", ts: Date.now() + 30, role: "assistant", text: "最新实时回复" };
    onAssistantFrame({ type: "assistant_item", item: newerWsItem });
    onAssistantFrame({ type: "assistant_busy", busy: true, label: "在汇总" });
    resolveSlowGet(
      new Response(JSON.stringify({ ...snapshot, items: [canonical], busy: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await slowGetPromise;
    assert.equal(assistantStore.get().items.some((x) => x.id === "a-live-9"), true, "stale GET must not erase newer WS item");
    assert.equal(assistantStore.get().busy, true, "stale GET must not clear newer WS busy");
    assert.equal(assistantStore.get().busyLabel, "在汇总");

    // Race E: Late POST response after clearAssistantThread must NOT resurrect cleared bubble
    let resolveStalePost!: (res: Response) => void;
    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/v1/assistant/thread") && init?.method === "DELETE") {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      return new Promise<Response>((resolve) => {
        resolveStalePost = resolve;
      });
    }) as typeof fetch;
    const staleSend = sendToAssistant("清空前发出的消息");
    await clearAssistantThread();
    assert.equal(assistantStore.get().items.length, 0);
    assert.equal(assistantStore.get().busy, false);
    resolveStalePost(
      new Response(
        JSON.stringify({ item: { id: "u-stale-99", ts: Date.now(), role: "user", text: "清空前发出的消息", via: "text" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await staleSend;
    assert.equal(assistantStore.get().items.length, 0, "late POST echo after clearAssistantThread must not resurrect cleared bubble");

    // Race F: Switching server A -> B isolates pending send A and discards late reply from A
    let resolveServerASend!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveServerASend = resolve;
      })) as typeof fetch;
    const serverASend = sendToAssistant("来自服务器A的消息");
    assert.equal(assistantStore.get().items.length, 1);
    settingsStore.set({ server: "https://pocket-b.example.com" });
    assert.equal(assistantStore.get().items.length, 0, "switching server must clear pending optimistic sends from server A");
    assert.equal(assistantStore.get().busy, false);
    resolveServerASend(
      new Response(
        JSON.stringify({ item: { id: "u-srv-a", ts: Date.now(), role: "user", text: "来自服务器A的消息", via: "text" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await serverASend;
    assert.equal(assistantStore.get().items.length, 0, "late reply from server A must never leak into server B");

    // Race H: Failed DELETE (503) must preserve existing history untouched
    const keep1: AssistantItem = { id: "u-keep-1", ts: 100, role: "user", text: "旧消息 1", via: "text" };
    const keep2: AssistantItem = { id: "a-keep-2", ts: 101, role: "assistant", text: "旧回复 2", via: "text" };
    applyAssistantState({ ...snapshot, items: [keep1, keep2], busy: false });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "503 delete failed" } }), { status: 503 })) as typeof fetch;
    await assert.rejects(() => clearAssistantThread(), /503 delete failed/);
    assert.equal(assistantStore.get().items.length, 2, "failed DELETE must preserve existing messages");

    // Race I: Delayed successful DELETE after WS assistant_reset + new post-reset turns must NOT wipe newer turns
    let resolveDelayedDelete!: (res: Response) => void;
    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/v1/assistant/thread") && init?.method === "DELETE") {
        return new Promise<Response>((resolve) => {
          resolveDelayedDelete = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ ...snapshot, items: [], busy: false }), { status: 200 }));
    }) as typeof fetch;
    const delayedDelete = clearAssistantThread();
    const resetBefore = assistantStore.get().resetSeq;
    onAssistantFrame({ type: "assistant_reset" });
    assert.ok(assistantStore.get().resetSeq > resetBefore, "remote reset must advance resetSeq to release local send lock");
    const postResetTurn: AssistantItem = { id: "u-after-reset", ts: Date.now() + 50, role: "user", text: "清空后新消息" };
    onAssistantFrame({ type: "assistant_item", item: postResetTurn });
    resolveDelayedDelete(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await delayedDelete;
    assert.equal(
      assistantStore.get().items.some((x) => x.id === "u-after-reset"),
      true,
      "delayed DELETE HTTP reply must not wipe turns posted after WS assistant_reset",
    );

    // Race J: Delayed successful DELETE from server A resolving after switch to server B must NOT wipe server B
    let resolveDeleteA!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveDeleteA = resolve;
      })) as typeof fetch;
    const deleteA = clearAssistantThread();
    settingsStore.set({ server: "https://pocket-c.example.com" });
    const itemOnC: AssistantItem = { id: "u-srv-c", ts: Date.now() + 60, role: "user", text: "服务器 C 的消息" };
    onAssistantFrame({ type: "assistant_item", item: itemOnC });
    resolveDeleteA(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await deleteA;
    assert.equal(
      assistantStore.get().items.some((x) => x.id === "u-srv-c"),
      true,
      "delayed DELETE from previous server must never wipe the newly selected server",
    );

    // Race K: Optimistic send at exact 200-item canonical cap must NOT evict oldest canonical item on 503 failure
    const snapshot120: AssistantItem[] = Array.from({ length: 120 }, (_, i) => ({
      id: `snap-${i}`,
      ts: 1000 + i,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `snap ${i}`,
    }));
    applyAssistantState({ ...snapshot, items: snapshot120, busy: false });
    for (let i = 0; i < 80; i += 1) {
      onAssistantFrame({
        type: "assistant_item",
        item: { id: `ws-${i}`, ts: 2000 + i, role: i % 2 === 0 ? "user" : "assistant", text: `ws ${i}` },
      });
    }
    assert.equal(assistantStore.get().items.length, 200);
    assert.equal(assistantStore.get().items[0]!.id, "snap-0");
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "503 cap test" } }), { status: 503 })) as typeof fetch;
    await assert.rejects(() => sendToAssistant("cap boundary send"), /503 cap test/);
    assert.equal(assistantStore.get().items.length, 200, "503 optimistic rollback must keep all 200 canonical items");
    assert.equal(assistantStore.get().items[0]!.id, "snap-0", "oldest canonical ID must never be evicted by optimistic send");

    // Race G: Unconfigured relay (ready=false) emitting assistant error clears optimistic busy cleanly
    assistantStore.set({ items: [], busy: false, busyLabel: null, ready: false, loaded: true, error: null });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ item: { id: "u-unconf-1", ts: Date.now(), role: "user", text: "未配置测试", via: "text" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    await sendToAssistant("未配置测试");
    onAssistantFrame({
      type: "assistant_item",
      item: { id: "a-unconf-err", ts: Date.now() + 1, role: "assistant", text: "还没接上模型", error: true },
    });
    assert.equal(assistantStore.get().busy, false, "unconfigured relay must not leave busy stuck true");
    assert.equal(assistantStore.get().busyLabel, null);
  } finally {
    globalThis.fetch = origFetch;
    settingsStore.set({ server: prevServer });
    assistantStore.set({ items: [], busy: false, busyLabel: null });
  }
});

test("UX-POLISH-01: green status dots removed, Settings segmented buttons never wrap awkwardly, and user-facing P2P strings cleaned", () => {
  // Zero bright green solid status dots in sidebar, assistant topbar, and settings chrome
  const okDotRule = shellCss.match(/\.v3-dot\.ok\s*\{([^}]+)\}/);
  assert.ok(okDotRule && !/background:\s*var\(--mint-text\)/.test(okDotRule[1]!));
  const doneDotRule = shellCss.match(/\.v3-dot\.done\s*\{([^}]+)\}/);
  assert.ok(doneDotRule && !/background:\s*var\(--v3-done\)/.test(doneDotRule[1]!));
  const asstDotRule = shellCss.match(/\.v3-asst-status-dot\.is-working\s*\{([^}]+)\}/);
  assert.ok(asstDotRule && !/background:\s*var\(--mint-text\)/.test(asstDotRule[1]!));
  assert.match(shellCss, /\.v3-asst-status-eq\s*\{/);
  assert.doesNotMatch(pureStageSrc, /#10b981|#059669|var\(--mint-text\)/);
  assert.match(shellCss, /\.v3-space-dot\s*\{[^}]*width:\s*2\.5px[^}]*height:\s*9px/);
  assert.doesNotMatch(modelsCss, /\.pv-rail-dot\.ok\s*\{[^}]*#10b981/);
  assert.doesNotMatch(assistantCallCss, /\.asst-avatar-motion-dot\s*\{[^}]*var\(--mint-text\)/);

  // Settings segmented controls & provider rail prevent 2-line orphan wrapping and mid-char clipping
  assert.match(modelsCss, /\.pv-driver-seg-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(modelsCss, /@container\s*\(max-width:\s*196px\)/);
  assert.match(modelsCss, /@container\s*\(max-width:\s*360px\)/);
  assert.match(modelsCss, /@media\s*\(max-width:\s*1120px\)/);
  assert.doesNotMatch(settingsFrameCss, /\.sf-rtt-pill\.is-good\s*\{[^}]*var\(--mint-text\)/);
  assert.match(readFileSync(resolve(DESKTOP_ROOT, "src/styles/host-metrics.css"), "utf8"), /\.hm-dot\s*\{[^}]*background:\s*var\(--ink\)/);
  assert.match(modelsCss, /\.pv-rail-meta small\.is-plain\s*\{[^}]*display:\s*block/);
  assert.match(settingsFrameCss, /\.settings-frame\s+\.segmented button\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(appCss, /\.segmented button\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(taskBoardCss, /\.tb-seg-btn\s*\{[^}]*white-space:\s*nowrap/);
  assert.doesNotMatch(providersSrc, /· 在用 \{users\.length\} 个模型/);

  // Settings UI removes user-facing "P2P" copy while preserving transportTraffic helper contract
  assert.doesNotMatch(panesSrc, /直连\s*\/\s*P2P/);
  assert.match(panesSrc, /replace\(\/直连\\\/P2P\/g,\s*"加密直连"\)/);
  assert.doesNotMatch(framePanesSrc, /P2P\s*\/\s*直连|台 P2P/);
  const summary = formatTransportTrafficSummary({
    offRelayBytes: 2048,
    relayBytes: 1024,
    routes: { local: { rx: 1024, tx: 1024 } },
  });
  assert.doesNotMatch(summary.detailLine.replace(/直连\/P2P/g, "加密直连"), /\bP2P\b/i);
});

test("BUG-COMPANION-WEBP-PAUSE-01: animated color-xiaoyang working.webp swaps to static single-frame working-still.webp when inactive or reduced-motion", () => {
  const animPath = resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/working.webp");
  const stillPath = resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/working-still.webp");
  assert.ok(existsSync(animPath), "missing animated working.webp");
  assert.ok(existsSync(stillPath), "missing static working-still.webp");

  const animBytes = readFileSync(animPath);
  const stillBytes = readFileSync(stillPath);
  assert.equal(animBytes.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(stillBytes.subarray(0, 4).toString("ascii"), "RIFF");
  assert.ok(animBytes.includes(Buffer.from("ANIM")), "working.webp must remain multi-frame animated WebP");
  assert.equal(stillBytes.includes(Buffer.from("ANIM")), false, "working-still.webp must be a genuine single-frame static WebP");

  for (const mood of ["thinking", "searching", "coding", "telemetry"] as const) {
    assert.equal(resolveCompanionMoodAsset("xiaoyang-color", mood, { staticOnly: false }), "companions/color-xiaoyang/working.webp");
    assert.equal(resolveCompanionMoodAsset("xiaoyang-color", mood, { staticOnly: true }), "companions/color-xiaoyang/working-still.webp");
  }
  assert.equal(resolveCompanionMoodAsset("xiaoyang-color", "greeting", { staticOnly: true }), "companions/color-xiaoyang/hello.webp");
  assert.match(avatarChooserSrc, /useEnvironmentMotionPaused\(reducedMotion\)/);
  assert.match(avatarChooserSrc, /resolveCompanionMoodAsset\(character\.id,\s*effectiveMood,\s*\{\s*staticOnly:\s*motionPaused\s*\}\)/);
});
