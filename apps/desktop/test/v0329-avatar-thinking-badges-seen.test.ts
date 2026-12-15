import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Agent, AssistantItem, AssistantState } from "@herdr-pocket/protocol";
import {
  COMPANION_CHARACTERS,
  COMPANION_MOODS,
  DEFAULT_ASSISTANT_CUSTOM_NAME,
  deriveCompanionMood,
  resolveAssistantMotionAsset,
  resolveCompanionMoodAsset,
  resolveCompanionMoodMotionVideo,
  setAssistantAvatarId,
} from "../src/lib/assistantAvatarStore.ts";
import {
  applyAssistantState,
  assistantStore,
  loadAssistant,
  onAssistantFrame,
  sendToAssistant,
} from "../src/lib/assistant.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import {
  AGENT_SEEN_ACK_DELAY_MS,
  optimisticallyMarkAgentSeenInLiveStore,
  revertOptimisticAgentSeenInLiveStore,
} from "../src/lib/agentSeenOptimistic.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { AssistantAvatarChooser } = await import("../src/components/AssistantAvatarChooser.tsx");
const { AssistantThinkingOrb } = await import("../src/components/AssistantThinkingOrb.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

test("AVATAR-PARITY-0329-01 (image-53.png): all 8 companions have unique preview assets and strictly isolated posters & videos", () => {
  assert.equal(COMPANION_CHARACTERS.length, 8);

  // 1) Every companion slot must have a distinct previewAsset (Slot 1 xiaoyang vs Slot 3 xiaoyang-ink no longer collide)
  const seenPreviews = new Set<string>();
  for (const ch of COMPANION_CHARACTERS) {
    assert.ok(!seenPreviews.has(ch.previewAsset), `duplicate previewAsset ${ch.previewAsset} on ${ch.id}`);
    seenPreviews.add(ch.previewAsset);
    assert.ok(
      existsSync(resolve(DESKTOP_ROOT, "public/assets", ch.previewAsset)),
      `missing previewAsset on disk for ${ch.id}: ${ch.previewAsset}`,
    );
  }
  assert.equal(
    COMPANION_CHARACTERS.find((c) => c.id === "xiaoyang")?.previewAsset,
    "avatars/xiaoyang-ink.webp",
  );
  assert.equal(
    COMPANION_CHARACTERS.find((c) => c.id === "xiaoyang-ink")?.previewAsset,
    "avatars/xiaoyang-night.webp",
  );

  // Protected invariant preserved: default xiaoyang has null resolveAssistantMotionAsset
  assert.equal(resolveAssistantMotionAsset("xiaoyang", "happy"), null);

  // 2) Slot 1 (xiaoyang): stays close-up ink sheep portrait on ALL 12 moods — NEVER jumps to pocket or full-body scenes
  const allowedSlot1Posters = new Set([
    "avatars/xiaoyang-ink.webp",
    "call/listening.webp",
    "call/thinking.webp",
  ]);
  const allowedSlot1Videos = new Set([
    "motion/xiaoyang-ink/idle.mp4",
    "motion/xiaoyang-ink/listening.mp4",
    "motion/xiaoyang-ink/thinking.mp4",
    "motion/xiaoyang-ink/happy.mp4",
  ]);
  for (const mood of COMPANION_MOODS) {
    const poster = resolveCompanionMoodAsset("xiaoyang", mood);
    assert.ok(allowedSlot1Posters.has(poster), `Slot 1 mood ${mood} leaked non-closeup poster: ${poster}`);
    assert.equal(
      resolveCompanionMoodAsset("xiaoyang", mood, { staticOnly: true }),
      "avatars/xiaoyang-ink.webp",
      `Slot 1 staticOnly poster on mood ${mood} must use single-frame static avatars/xiaoyang-ink.webp`,
    );
    const clip = resolveCompanionMoodMotionVideo("xiaoyang", mood);
    assert.ok(clip && allowedSlot1Videos.has(clip), `Slot 1 mood ${mood} leaked non-closeup video: ${clip}`);
    assert.equal(resolveCompanionMoodMotionVideo("xiaoyang", mood, { staticOnly: true }), null);
  }

  // 3) Slot 3 (xiaoyang-ink): distinct Starry Night Xiaoyang with zero leakage to Slot 1 close-up ink assets
  for (const mood of COMPANION_MOODS) {
    assert.equal(resolveCompanionMoodAsset("xiaoyang-ink", mood), "avatars/xiaoyang-night.webp");
    const clip = resolveCompanionMoodMotionVideo("xiaoyang-ink", mood);
    assert.ok(clip?.startsWith("motion/xiaoyang-night/"), `Slot 3 mood ${mood} leaked video: ${clip}`);
    assert.ok(
      readFileSync(resolve(DESKTOP_ROOT, "public/assets", clip)).byteLength > 50_000,
      `Slot 3 clip must exist as real non-empty Veo MP4: ${clip}`,
    );
  }

  // 4) Slot 4 (xiaoyang-ink-pocket-wave): strictly pocket-only posters & motion/xiaoyang-pocket/* videos on ALL 12 moods
  for (const mood of COMPANION_MOODS) {
    const poster = resolveCompanionMoodAsset("xiaoyang-ink-pocket-wave", mood);
    assert.ok(
      poster.startsWith("avatars/xiaoyang-ink-pocket-"),
      `Slot 4 mood ${mood} escaped terminal pocket poster: ${poster}`,
    );
    const clip = resolveCompanionMoodMotionVideo("xiaoyang-ink-pocket-wave", mood);
    assert.ok(
      clip?.startsWith("motion/xiaoyang-pocket/"),
      `Slot 4 mood ${mood} leaked non-pocket video: ${clip}`,
    );
    assert.ok(
      readFileSync(resolve(DESKTOP_ROOT, "public/assets", clip)).byteLength > 50_000,
      `Slot 4 clip must exist as real non-empty Veo MP4: ${clip}`,
    );
  }

  // 5) Slots 2 & 5-8 stay strictly inside their own asset namespaces
  for (const id of ["xiaoyang-color", "kuro-cat", "shiba-dev", "fox-architect", "panda-ops"] as const) {
    for (const mood of COMPANION_MOODS) {
      const clip = resolveCompanionMoodMotionVideo(id, mood);
      assert.ok(clip?.startsWith(`motion/${id}/`), `${id}/${mood} leaked video: ${clip}`);
    }
  }
});

test("AVATAR-MINIMAL-CHROME-0329-02 (image-53.png Point 2): centered pure top avatar without text pill or mood wall + pause-safe rich motion", () => {
  const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
  const cssSrc = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8");

  // Header SSR renders ONLY the pure avatar button — zero .asst-dot-name-pill or inline "打招呼" text pill
  const headerHtml = renderToStaticMarkup(
    createElement(AssistantAvatarChooser, {
      variant: "header",
      assistantName: "小羊",
      mood: "greeting",
      expression: "happy",
      busy: false,
    }),
  );
  assert.match(headerHtml, /is-pure-avatar/);
  assert.doesNotMatch(headerHtml, /asst-dot-name-pill/);
  assert.doesNotMatch(headerHtml, /asst-expr-mood-tag/);

  // Popover removes "选择头像" title bar and 9-pill REEL_MOODS text wall while preserving 4x2 grid + minimal nickname input
  assert.doesNotMatch(chooserSrc, /asst-dot-name-pill/);
  assert.doesNotMatch(chooserSrc, /asst-avatar-style-bar/);
  assert.doesNotMatch(chooserSrc, /REEL_MOODS/);
  assert.doesNotMatch(chooserSrc, /asst-mood-strip/);
  assert.match(chooserSrc, /asst-companion-grid/);
  assert.match(chooserSrc, /placeholder=\{DEFAULT_ASSISTANT_CUSTOM_NAME\}/);
  assert.equal(DEFAULT_ASSISTANT_CUSTOM_NAME, "小羊");

  // Rich top-avatar living motion + pause/reduced-motion guardrails (zero :has())
  assert.match(chooserSrc, /asst-dot-wake-ripple/);
  assert.match(chooserSrc, /asst-bighead-orbit-ring/);
  assert.match(cssSrc, /@keyframes\s+asst-ambient-halo-breathe/);
  assert.match(cssSrc, /@keyframes\s+asst-wake-ripple-out/);
  assert.match(cssSrc, /html\[data-app-focused="false"\]\s+\.asst-dot-mascot-halo/);
  assert.match(cssSrc, /html\[data-app-focused="false"\]\s+\.asst-bighead-orbit-ring/);
  assert.match(cssSrc, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.asst-bighead-orbit-ring/);
  assert.doesNotMatch(cssSrc, /:has\(/);
});

test("THINKING-NO-FLASH-0329-03: ready-gated video crossfade, locked thinking clip, and zero optimistic busy flicker on '你好'", async () => {
  const chooserSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantAvatarChooser.tsx"), "utf8");
  const orbSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantThinkingOrb.tsx"), "utf8");

  // 1) Zero `<video key={motionSrc}>` / `<video key={motionVideoSrc}>` unmount blank-jumps; ready-gated onLoadedData/onCanPlay crossfade
  assert.doesNotMatch(chooserSrc, /<video[\s\S]{0,160}key=\{motionSrc\}/);
  assert.doesNotMatch(orbSrc, /<video[\s\S]{0,160}key=\{motionVideoSrc\}/);
  assert.match(chooserSrc, /onLoadedData=/);
  assert.match(chooserSrc, /onCanPlay=/);
  assert.match(orbSrc, /onLoadedData=/);
  assert.match(orbSrc, /onCanPlay=/);
  assert.match(orbSrc, /LOCKED_THINKING_MEDIA_MOOD\s*:\s*CompanionMood\s*=\s*"thinking"/);

  // 2) AssistantThinkingOrb keeps identical poster across mid-turn busyLabel changes ("在思考" -> "在查 3 项" -> "在整理")
  setAssistantAvatarId("xiaoyang");
  const labels = ["正在思考", "在查 3 项", "在整理"];
  const posterUrls = labels.map((label) => {
    const html = renderToStaticMarkup(createElement(AssistantThinkingOrb, { label }));
    const m = html.match(/<img[^>]+src="([^"]+)"/);
    assert.ok(m?.[1], `expected thinking poster img for label ${label}`);
    return m[1]!;
  });
  assert.equal(new Set(posterUrls).size, 1, `thinking poster must stay locked mid-turn, got ${JSON.stringify(posterUrls)}`);

  // 3) Optimistic busy continuity on "你好": WS user reconcile before assistant_busy(true) NEVER drops busy to false
  const prevServer = settingsStore.get().server;
  const origFetch = globalThis.fetch;
  const busyTrace: boolean[] = [];
  const moodTrace: string[] = [];
  const unsub = assistantStore.subscribe(() => {
    const st = assistantStore.get();
    busyTrace.push(st.busy);
    const lastConvo = [...st.items].reverse().find((it) => it.role === "user" || it.role === "assistant");
    moodTrace.push(
      deriveCompanionMood({
        busy: st.busy,
        busyLabel: st.busyLabel,
        lastConversationRole: lastConvo?.role === "user" || lastConvo?.role === "assistant" ? lastConvo.role : null,
        lastConversationText: lastConvo?.text ?? null,
      }),
    );
  });

  try {
    settingsStore.set({ server: "https://pocket-busy-continuity.example.com" });
    assistantStore.set({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });
    busyTrace.length = 0;
    moodTrace.length = 0;

    let resolveSlowGet!: (res: Response) => void;
    let resolvePost!: (res: Response) => void;
    globalThis.fetch = ((url: string | URL) => {
      if (String(url).endsWith("/v1/assistant")) {
        return new Promise<Response>((resolve) => {
          resolveSlowGet = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolvePost = resolve;
      });
    }) as typeof fetch;

    // Start a slow background GET before send, then send "你好"
    const slowGet = loadAssistant({ force: true });
    const sendPromise = sendToAssistant("你好");
    assert.equal(assistantStore.get().busy, true);

    // Canonical user "你好" reconciles via WS BEFORE assistant_busy(true) arrives!
    const canonicalUser: AssistantItem = { id: "u-hello-1", ts: Date.now() + 2, role: "user", text: "你好", via: "text" };
    onAssistantFrame({ type: "assistant_item", item: canonicalUser });
    assert.equal(assistantStore.get().busy, true, "busy must stay true after WS user reconcile on ready relay");

    // HTTP POST resolves BEFORE assistant_busy(true) arrives!
    resolvePost(
      new Response(JSON.stringify({ item: canonicalUser }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await sendPromise;
    assert.equal(assistantStore.get().busy, true, "busy must stay true after HTTP POST resolves before assistant_busy(true)");

    // Stale pre-send GET resolves with busy: false — must NOT flicker busy to false
    const staleSnap: AssistantState = {
      items: [],
      busy: false,
      ready: true,
      voice: false,
      model: "demo",
      reminders: [],
      settings: { confirm: "never" },
    };
    resolveSlowGet(new Response(JSON.stringify(staleSnap), { status: 200 }));
    await slowGet;
    assert.equal(assistantStore.get().busy, true, "stale pre-send GET must not drop optimistic busy");

    // Server now emits real assistant_busy(true) -> zero false dip anywhere in busyTrace or greeting flash in moodTrace!
    onAssistantFrame({ type: "assistant_busy", busy: true, label: "在查 2 项" });
    assert.equal(assistantStore.get().busy, true);
    assert.equal(assistantStore.get().busyLabel, "在查 2 项");
    assert.equal(busyTrace.includes(false), false, `expected zero busy:false flicker, got trace=${JSON.stringify(busyTrace)}`);
    assert.equal(moodTrace.includes("greeting"), false, `expected zero greeting flash during thinking, got moods=${JSON.stringify(moodTrace)}`);

    // Explicit post-send assistant_busy(false) + assistant reply cleanly ends busy
    onAssistantFrame({
      type: "assistant_item",
      item: { id: "a-hello-1", ts: Date.now() + 10, role: "assistant", text: "你好呀，有什么可以帮你的？" },
    });
    onAssistantFrame({ type: "assistant_busy", busy: false });
    assert.equal(assistantStore.get().busy, false);
    assert.equal(assistantStore.get().busyLabel, null);

    // Also verify assistant reply alone (if server skips assistant_busy frames) clears optimistic busy cleanly
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ item: { id: "u-hello-2", ts: Date.now() + 20, role: "user", text: "在吗", via: "text" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    await sendToAssistant("在吗");
    assert.equal(assistantStore.get().busy, true);
    onAssistantFrame({
      type: "assistant_item",
      item: { id: "a-hello-2", ts: Date.now() + 25, role: "assistant", text: "在的，随时吩咐。" },
    });
    assert.equal(assistantStore.get().busy, false, "assistant reply must clear optimistic busy even without assistant_busy(false)");

    // Fresh applyAssistantState after turn completes clears busy cleanly
    applyAssistantState({ ...staleSnap, items: [canonicalUser], busy: false });
    assert.equal(assistantStore.get().busy, false);
  } finally {
    unsub();
    globalThis.fetch = origFetch;
    settingsStore.set({ server: prevServer });
    assistantStore.set({ items: [], busy: false, busyLabel: null });
  }
});

test("SIDEBAR-BADGES-0329-04 (image-6.jpg): Electric Cobalt Blue animated working spinners + solid Emerald check done badges", () => {
  const shellCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
  const sidebarSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellSidebar.tsx"), "utf8");

  // 1) Electric Cobalt Blue working token (#2563EB light / #60A5FA dark) & 14px bold 2px spinner
  assert.match(shellCss, /--v3-working:\s*#2563EB/i);
  assert.match(shellCss, /:root\[data-theme="dark"\]\s+\.v3[\s\S]{0,260}--v3-working:\s*#60A5FA/i);
  const spinnerRule = shellCss.match(/\.v3-spinner\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(spinnerRule, /width:\s*14px/);
  assert.match(spinnerRule, /height:\s*14px/);
  assert.match(shellCss, /\.v3-spinner::before\s*\{[^}]*2\.15px/);

  // 2) ALL visible working sidebar rows animate in focused window (removed :not(.selected) animation: none)
  assert.doesNotMatch(
    shellCss,
    /\.v3-sidebar\s+\.v3-row:not\(\.selected\)\s+\.v3-spinner::before/,
    "visible working sidebar rows must animate in focused window",
  );
  // Still 100% paused under idle/calm/blurred/user-idle/window-hidden/is-hidden and prefers-reduced-motion
  for (const selector of [
    ":root[data-idle] .v3-spinner::before",
    ":root[data-calm] .v3-spinner::before",
    ":root[data-blurred] .v3-spinner::before",
    ":root[data-user-idle] .v3-spinner::before",
    ':root[data-window-hidden="1"] .v3-spinner::before',
    ".v3-tab-layer.is-hidden .v3-spinner::before",
  ]) {
    assert.ok(shellCss.includes(selector), `missing pause selector: ${selector}`);
  }
  assert.match(shellCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.v3-spinner::before[\s\S]*?animation:\s*none/);

  // 3) Crisp 14px solid Emerald circle (#16A34A light / #34D399 dark) with bold white checkmark, zero green left row stripe
  assert.match(shellCss, /--v3-done-bg:\s*#16A34A/i);
  assert.match(shellCss, /:root\[data-theme="dark"\]\s+\.v3[\s\S]{0,260}--v3-done-bg:\s*#34D399/i);
  const doneRule = shellCss.match(/\.v3-dot\.done\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(doneRule, /width:\s*14px/);
  assert.match(doneRule, /height:\s*14px/);
  assert.match(doneRule, /background:\s*var\(--v3-done-bg\)/);
  const doneCheckRule = shellCss.match(/\.v3-dot\.done::after\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(doneCheckRule, /border-right:\s*2px\s+solid\s+var\(--v3-done-check\)/);
  assert.match(doneCheckRule, /border-bottom:\s*2px\s+solid\s+var\(--v3-done-check\)/);
  assert.doesNotMatch(sidebarSrc, /<span\s+className="v3-space-dot[^"]*"[^>]*backgroundColor:/);
});

test("TOPBAR-TOOLS-AND-FAST-SEEN-0329-05 (image-8.jpg): zero numeric badge on collapsed 工具 trigger + instant optimistic agent.seen without atBottom", () => {
  const shellWorkSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
  const agentsViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");

  // 1) Collapsed topbar 工具 trigger has ZERO numeric badge (42 stays inside dropdown next to 任务)
  const triggerBlock =
    shellWorkSrc.match(/data-testid="topbar-toolbox-trigger"[\s\S]{0,600}<\/button>/)?.[0] ?? "";
  assert.ok(triggerBlock.length > 0, "expected topbar-toolbox-trigger button");
  assert.doesNotMatch(triggerBlock, /v3-toolbox-badge/, "collapsed 工具 trigger must not show numeric badge");
  assert.doesNotMatch(triggerBlock, /badgeNum/);
  assert.match(shellWorkSrc, /data-testid="toolbox-item-tasks"[\s\S]{0,600}v3-toolbox-pill[\s\S]{0,80}taskBoardCount/);

  // 2) AgentsView removes atBottom requirement, uses AGENT_SEEN_ACK_DELAY_MS === 120, and optimistically updates liveStore
  assert.equal(AGENT_SEEN_ACK_DELAY_MS, 120);
  const canMarkSeenLine = agentsViewSrc.match(/const\s+canMarkSeen\s*=[^\n]+/)?.[0] ?? "";
  assert.ok(canMarkSeenLine.length > 0, "expected canMarkSeen expression");
  assert.doesNotMatch(canMarkSeenLine, /\batBottom\b/, "canMarkSeen must not require scrolling to bottom");
  assert.match(agentsViewSrc, /optimisticallyMarkAgentSeenInLiveStore/);
  assert.match(agentsViewSrc, /revertOptimisticAgentSeenInLiveStore/);

  // 3) Behavioral test of optimistic liveStore done -> idle flip, rollback on failure, and turn-guard safety
  const prevAgents = liveStore.get().agents;
  const sampleDone: Agent = {
    key: "dev-1/hc:t-fast",
    localId: "t-fast",
    deviceId: "dev-1",
    source: "hc",
    harness: "claude-code",
    title: "Fast Seen Test",
    status: "done",
    turn: 9,
    updatedAt: Date.now(),
  };
  try {
    liveStore.set((prev) => ({
      ...prev,
      agents: { ...prev.agents, "dev-1": [sampleDone] },
    }));

    assert.equal(optimisticallyMarkAgentSeenInLiveStore("dev-1", "dev-1/hc:t-fast", 9), true);
    assert.equal(liveStore.get().agents["dev-1"]?.[0]?.status, "idle");

    // Re-calling on already-idle entry is an idempotent no-op
    assert.equal(optimisticallyMarkAgentSeenInLiveStore("dev-1", "dev-1/hc:t-fast", 9), false);

    // RPC rejection reverts idle -> done cleanly when turn still matches
    assert.equal(revertOptimisticAgentSeenInLiveStore("dev-1", "dev-1/hc:t-fast", 9), true);
    assert.equal(liveStore.get().agents["dev-1"]?.[0]?.status, "done");

    // Stale rollback must NEVER clobber a newer turn or working status
    optimisticallyMarkAgentSeenInLiveStore("dev-1", "dev-1/hc:t-fast", 9);
    liveStore.set((prev) => ({
      ...prev,
      agents: { ...prev.agents, "dev-1": [{ ...sampleDone, status: "working", turn: 10 }] },
    }));
    assert.equal(revertOptimisticAgentSeenInLiveStore("dev-1", "dev-1/hc:t-fast", 9), false);
    assert.equal(liveStore.get().agents["dev-1"]?.[0]?.status, "working");
  } finally {
    liveStore.set((prev) => ({ ...prev, agents: prevAgents }));
  }
});
