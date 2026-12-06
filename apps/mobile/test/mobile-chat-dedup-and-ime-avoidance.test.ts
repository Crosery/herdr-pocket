/**
 * Package-local L1/L2 regression tests for mobile ChatUI dedup, causal ordering,
 * and iOS/Android IME layout avoidance.
 *
 * Run from `apps/mobile`:
 *   pnpm test
 */
import assert from "node:assert/strict";
import test from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileChatDedupImeHooks";

async function ensureMobileHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

test("mobileChatDedup: reconciles clock-skewed 3-bubble burst with zero duplicates and preserves causal order", async () => {
  await ensureMobileHooks();
  const {
    canMatchPendingCandidateRow,
    interleaveMobilePendingSends,
    reconcileMobilePendingSends,
  } = await import("../src/lib/mobileChatDedup.ts");
  const phoneT = 1_796_552_460_000;
  const skewMs = 45_000;
  const msgA = "请直接继续自动执行验证步骤，把所有回归用例跑通后整理结果，确认本次改动不会影响其他模块吧？";
  const msgB = "请把这条自动回归检查流程补充到项目文档里面，确保每次提交前都会运行，避免后续同类问题再次出现";

  const rows = [
    { type: "user", id: "u-0", text: "开始", ts: phoneT - 120_000 - skewMs },
    { type: "user", id: "u-A", text: msgA, ts: phoneT + 5_000 - skewMs },
    { type: "tools", id: "g-c1", ts: phoneT + 10_000 - skewMs, memberIds: ["c1", "c2"] },
    { type: "thinking", id: "th-1", text: "Checking test outputs and module wiring...", ts: phoneT + 11_000 - skewMs },
    { type: "user", id: "u-B", text: msgB, ts: phoneT + 20_000 - skewMs },
  ];

  const sends = [
    { id: "p-A", text: msgA, ts: phoneT + 5_000, sentAt: phoneT + 5_100, state: "sent" as const, baselineIds: ["u-0"] },
    { id: "p-B-1", text: msgB, ts: phoneT + 20_000, sentAt: phoneT + 20_100, state: "sent" as const, baselineIds: ["u-0", "u-A", "c1", "c2", "th-1"] },
    { id: "p-B-2", text: msgB, ts: phoneT + 21_000, state: "sending" as const, baselineIds: ["u-0", "u-A", "c1", "c2", "th-1"] },
  ];

  const res = reconcileMobilePendingSends(sends, rows, { status: "working", queued: 0, harness: "antigravity" }, phoneT + 30_000);
  assert.equal(res.shown.length, 0);
  assert.equal(res.echoes.get("u-A")?.id, "p-A");
  assert.equal(res.echoes.get("u-B")?.id, "p-B-1");

  // Baseline-fence causal interleaving keeps live lagged tools/thinking BELOW triggering send
  const preAndLive = [
    { type: "user", id: "u-0", text: "旧轮", ts: phoneT - 30_000 - skewMs },
    { type: "turn_end", id: "te-0", ts: phoneT - 25_000 - skewMs },
    { type: "tools", id: "g-live", ts: phoneT + 500 - skewMs, items: [{ id: "tc-live" }] },
    { type: "thinking", id: "th-live", ts: phoneT + 900 - skewMs },
  ];
  const triggerSend = {
    id: "p-new",
    text: "新指令",
    ts: phoneT,
    state: "sent" as const,
    baselineIds: ["u-0", "te-0"],
  };
  const ordered = interleaveMobilePendingSends({
    interleaved: preAndLive,
    shown: [triggerSend],
    echoes: new Map(),
    rowTimestamp: (r) => r.ts ?? 0,
    toPendingRow: (s) => ({ type: "pending", id: s.id, text: s.text, ts: s.ts }),
  });
  const pIdx = ordered.findIndex((r) => r.id === "p-new");
  const liveIdx = ordered.findIndex((r) => r.id === "g-live");
  assert.ok(pIdx >= 0 && liveIdx >= 0 && pIdx < liveIdx);

  // Explicit baseline exclusion never false-matches pre-existing identical row
  assert.equal(
    canMatchPendingCandidateRow({
      send: { id: "p-rep", text: "继续", ts: phoneT, state: "sent", baselineIds: ["u-prev"] },
      rows: [{ type: "user", id: "u-prev", text: "继续", ts: phoneT - 500 }],
      rowIdx: 0,
      baselineSet: new Set(["u-prev"]),
      lastBaselineIdx: 0,
      inferredSkewMs: 0,
    }),
    false,
  );
});

test("mobileKeyboardLayout: guarantees 0px IME occlusion on iOS & Android edge-to-edge/adjustResize and recovers from iOS drag-cancel", async () => {
  await ensureMobileHooks();
  const {
    computeKeyboardAvoidingPadding,
    sanitizeKeyboardCoordinates,
  } = await import("../src/lib/keyboardMetrics.ts");
  const {
    computeMobileComposerKeyboardLayout,
    resolveKeyboardFrameTransition,
    resolveNextKeyboardShowSeq,
  } = await import("../src/lib/mobileKeyboardLayout.ts");
  // Android 15 edge-to-edge 3-button nav (48dp subtracted from reported height)
  const a15 = computeMobileComposerKeyboardLayout({
    platform: "android",
    keyboardHeight: 288,
    keyboardScreenY: 578,
    bottomInset: 48,
    headerOffset: 88,
    composerHeight: 112,
    screenHeight: 914,
    androidEdgeToEdge: true,
    androidWindowResized: false,
  });
  assert.equal(a15.keyboardOpen, true);
  assert.equal(a15.avoidingPaddingBottom, 336);
  assert.equal(a15.occludedPx, 0);
  assert.equal(a15.deadGapPx, 0);

  // Android 14 adjustResize (screenY === windowHeight)
  const a14 = computeMobileComposerKeyboardLayout({
    platform: "android",
    keyboardHeight: 310,
    keyboardScreenY: 560,
    bottomInset: 48,
    headerOffset: 88,
    composerHeight: 112,
    screenHeight: 914,
    androidWindowResized: true,
  });
  assert.equal(a14.keyboardOpen, true);
  assert.equal(a14.avoidingPaddingBottom, 0);
  assert.equal(a14.occludedPx, 0);

  // iPhone 16 Pro with Dynamic Island + Home Indicator
  const ios = computeMobileComposerKeyboardLayout({
    platform: "ios",
    keyboardHeight: 346,
    bottomInset: 34,
    headerOffset: 114,
    composerHeight: 112,
    screenHeight: 874,
  });
  assert.equal(ios.keyboardOpen, true);
  assert.equal(ios.avoidingPaddingBottom, 346);
  assert.equal(ios.composerBottomInset, 0);
  assert.equal(ios.occludedPx, 0);

  // iOS interactive drag-cancel spring-back & Android showSeq bump
  const springBack = resolveKeyboardFrameTransition({
    eventName: "keyboardWillChangeFrame",
    platform: "ios",
    now: 1200,
    startCoordinates: { screenX: 0, screenY: 660, width: 402, height: 214 },
    endCoordinates: { screenX: 0, screenY: 528, width: 402, height: 346 },
    parsed: { kind: "shown", screenY: 528, height: 346 },
    anyInputFocused: true,
    keyboardVisible: true,
    prev: { hiding: true, hidingSince: 1000 },
  });
  assert.equal(springBack.ignore, false);
  assert.equal(springBack.next.hiding, false);

  const androidSeq = resolveNextKeyboardShowSeq({
    eventName: "keyboardDidShow",
    platform: "android",
    keyboardOpen: true,
    currentSeq: 5,
    lastBumpAt: 1000,
    now: 1200,
  });
  assert.equal(androidSeq.showSeq, 6);

  // Direct keyboardMetrics checks with optional Android screenHeight / bottomInset
  assert.deepEqual(
    sanitizeKeyboardCoordinates({ screenX: 0, screenY: 560, width: 411, height: 310 }, 411, 560, "android", 914),
    { kind: "shown", screenY: 560, height: 310 },
  );
  assert.equal(
    computeKeyboardAvoidingPadding({
      frame: { x: 0, y: 88, width: 411, height: 826 },
      keyboard: { kind: "shown", screenY: 578, height: 288 },
      keyboardVerticalOffset: 0,
      windowHeight: 866,
      screenHeight: 914,
      bottomInset: 48,
    }),
    336,
  );
});

test("mobileChatDedup + mobileKeyboardLayout: image-attachment ±600s skew dedup & zero-overlap composer toolbar", async () => {
  await ensureMobileHooks();
  const { reconcileMobilePendingSends, stripMediaAttachmentsFromUserText } = await import("../src/lib/mobileChatDedup.ts");
  const { computeComposerToolbarLayout } = await import("../src/lib/mobileKeyboardLayout.ts");

  // Media attachment stripping + -600s/+600s skew dedup
  const stripped = stripMediaAttachmentsFromUserText("请检查这两张图\n/tmp/a.jpg\nfile:///tmp/b.png");
  assert.equal(stripped.text, "请检查这两张图");
  assert.equal(stripped.strippedCount, 2);

  for (const skewMs of [-600_000, -60_000, 60_000, 600_000]) {
    const phoneT = 1_796_555_000_000;
    const rows = [
      { type: "user", id: "u-old", text: "前一条", ts: phoneT - skewMs - 60_000 },
      { type: "user", id: "u-new", text: "请检查这两张图\n/tmp/a.jpg\n/tmp/b.png", ts: phoneT - skewMs },
    ];
    const sends = [
      {
        id: "p-1",
        text: "请检查这两张图",
        pictures: ["data:image/jpeg;base64,AA", "data:image/png;base64,BB"],
        ts: phoneT,
        sentAt: phoneT + 100,
        state: "sent" as const,
        baselineIds: ["u-old"],
      },
    ];
    const res = reconcileMobilePendingSends(sends, rows, { status: "working", queued: 0 }, phoneT + 5_000);
    assert.equal(res.shown.length, 0, `expected 0 pending duplicates at skew=${skewMs}ms`);
  }

  // Composer toolbar zero overlap across 320-430pt
  for (const w of [320, 360, 375, 390, 393, 430]) {
    const layout = computeComposerToolbarLayout({
      windowWidth: w,
      textScale: 1,
      hasModelPill: true,
      hasThinkingPill: true,
      hasUsagePill: true,
      hasCacheHit: true,
      modelLabel: "claude-opus-4-6-high",
      thinkingLabel: "xhigh",
      actionMode: "stop_and_send",
    });
    assert.equal(layout.hasZoneOverlap, false);
    assert.equal(layout.hasAnyChipOverlap, false);
    assert.equal(layout.middleClipsCleanly, true);
  }
});
