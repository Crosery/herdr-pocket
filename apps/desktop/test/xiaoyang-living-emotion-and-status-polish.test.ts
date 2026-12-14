import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import type { AssistantItem, AssistantState } from "@herdr-pocket/protocol";
import {
  COMPANION_MOODS,
  COMPANION_MOOD_META,
  XIAOYANG_STYLE_OPTIONS,
  deriveCompanionMood,
  matchMessageEmotion,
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
  onAssistantFrame,
  sendToAssistant,
  upsertAssistantItem,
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
  for (const neg of ["还没完成", "测试没通过", "这界面太丑了", "网站特别卡", "not done yet", "构建报错了"]) {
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
  // Empty/calm conversation with background blocked agents still surfaces alert
  assert.equal(deriveCompanionMood({ busy: false, blockedCount: 2 }), "alert");

  // Background notices do not overwrite the latest real conversation turn
  const items: AssistantItem[] = [
    { id: "u1", ts: 1, role: "user", text: "你好" },
    { id: "a1", ts: 2, role: "assistant", text: "你好呀，今天想先忙点什么？" },
    { id: "n1", ts: 3, role: "notice", text: "Fixing C 有进展", notice: { kind: "info", title: "Fixing C · 有进展", body: "..." } },
  ];
  const ctx = selectLatestConversationContext(items);
  assert.equal(ctx.lastConversation?.id, "a1");
  assert.equal(ctx.lastNotice?.id, "n1");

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

test("FEAT-XIAOYANG-UNIFIED-01: avatar chooser renders single cohesive Xiaoyang character with zero multi-pet clutter or idle video decode", () => {
  assert.deepEqual(
    XIAOYANG_STYLE_OPTIONS.map((o) => o.id),
    ["xiaoyang", "xiaoyang-ink"],
  );
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang-ink"), "xiaoyang-ink");
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang-ink-workbench"), "xiaoyang");
  assert.equal(resolveUnifiedXiaoyangStyle("kuro-cat"), "xiaoyang");
  assert.equal(resolveUnifiedXiaoyangStyle("xiaoyang"), "xiaoyang");

  assert.match(avatarChooserSrc, /XiaoyangLivingSvg/);
  assert.match(avatarChooserSrc, /REEL_MOODS/);
  assert.doesNotMatch(avatarChooserSrc, /ASSISTANT_AVATAR_OPTIONS\.map/);
  assert.match(avatarChooserSrc, /customMotionPacks\[styleId\]/);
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

  // AssistantView wires ResizeObserver, onScroll, and jump-to-latest control
  assert.match(assistantViewSrc, /ResizeObserver/);
  assert.match(assistantViewSrc, /onScroll=\{handleThreadScroll\}/);
  assert.match(assistantViewSrc, /assistant-jump-latest/);

  // 2) Optimistic user send + out-of-order WS/HTTP deduplication + error rollback
  const prevServer = settingsStore.get().server;
  const origFetch = globalThis.fetch;
  try {
    settingsStore.set({ server: "https://pocket.example.com" });
    assistantStore.set({ items: [], busy: false, busyLabel: null, loaded: true, error: null });

    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as typeof fetch;

    const sendPromise = sendToAssistant("实时测试消息");
    // Synchronously visible BEFORE HTTP returns
    const duringFlight = assistantStore.get();
    assert.equal(duringFlight.items.length, 1);
    assert.equal(duringFlight.items[0]!.role, "user");
    assert.equal(duringFlight.items[0]!.text, "实时测试消息");
    assert.equal(duringFlight.busy, true);

    // Simulate WS assistant_item arriving BEFORE HTTP POST resolves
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
    assistantStore.set({ busy: true, busyLabel: "在整理" });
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

    // Failed send must roll back optimistic bubble and clear busy state
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: "network fail" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(() => sendToAssistant("失败回滚消息"), /network fail/);
    assert.equal(assistantStore.get().items.some((x) => x.text === "失败回滚消息"), false);
    assert.equal(assistantStore.get().busy, false);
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
  assert.match(pureStageSrc, /v3-asst-status-eq/);
  assert.match(shellCss, /\.v3-space-dot\s*\{[^}]*width:\s*2\.5px[^}]*height:\s*9px/);
  assert.doesNotMatch(modelsCss, /\.pv-rail-dot\.ok\s*\{[^}]*#10b981/);
  assert.doesNotMatch(assistantCallCss, /\.asst-avatar-motion-dot\s*\{[^}]*var\(--mint-text\)/);

  // Settings segmented controls & provider rail prevent 2-line orphan wrapping and mid-char clipping
  assert.match(modelsCss, /\.pv-driver-seg-btn\s*\{[^}]*white-space:\s*nowrap/);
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
