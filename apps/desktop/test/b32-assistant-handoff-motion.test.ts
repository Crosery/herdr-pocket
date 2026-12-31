/**
 * Permanent deterministic regression & real Headless Chromium UI/UX acceptance suite for
 * v0.3.46-beta.32 Staged Two-Step Assistant Handoff Motion:
 *
 * 1. Pure state machine & rapid-click interruption invariants (`assistantHandoffMotion.ts`)
 * 2. Real Headless Chromium Desktop (1440x900 & 960x720 × Light & Dark):
 *    - Outer stage, left quick rail, top controls bar, right Dot card frame, and bottom composer
 *      stay 100% stationary (<= 1px drift, animationName === "none") across Main <-> Specialist
 *      and Specialist <-> Specialist switches.
 *    - Staged two-step handoff (`exiting` -> `entering` -> `idle`) fires cleanly on top portrait
 *      (with centered pink `handoff-ring`) + staggered middle `.asst-chat-column` (`animationDelay > 0`).
 *    - Rapid 5-click interruption settles cleanly on final target with ZERO name/chat mismatch,
 *      ZERO clipping, ZERO `elementFromPoint` occlusion, ZERO console/page errors.
 * 3. Real Headless Chromium H5 (390x844 × Light & Dark):
 *    - Smooth staged handoff on header + message feed while shell & quick strip stay motionless.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { checkStage } from "./_phoneSourceRuntime.mjs";
import { resolveQuickRailHoverSummary } from "../src/lib/assistantQuickRail.ts";
import {
  HANDOFF_ENTER_SETTLE_MS,
  HANDOFF_EXIT_MS,
  HANDOFF_RAPID_EXIT_MS,
  INITIAL_HANDOFF_STATE,
  assistantHandoffStore,
  beginAssistantHandoff,
  commitAssistantHandoffImmediate,
  createH5RoomHandoffController,
  resetAssistantHandoff,
  resolveHandoffCommitState,
  resolveHandoffSettleState,
  resolveHandoffTransitionPlan,
} from "../src/lib/assistantHandoffMotion.ts";

test("assistantHandoffMotion: pure two-step state machine, rapid 5-click interruption & reduced-motion bypass", async () => {
  // 1. Normal two-step transition: main -> bot-1
  const p1 = resolveHandoffTransitionPlan(INITIAL_HANDOFF_STATE, {
    fromId: "main",
    toId: "bot-1",
    direction: 1,
    bypassMotion: false,
  });
  assert.equal(p1.exitDelayMs, HANDOFF_EXIT_MS);
  assert.equal(p1.nextState.phase, "exiting");
  assert.equal(p1.nextState.presentedId, "main", "outgoing assistant remains presented during exit phase");
  assert.equal(p1.nextState.toId, "bot-1");

  // 2. Rapid mid-exit clicks (bot-2 -> bot-3 -> bot-4 -> bot-5) never flash intermediate assistants
  let cur = p1.nextState;
  for (const nextId of ["bot-2", "bot-3", "bot-4", "bot-5"]) {
    const plan = resolveHandoffTransitionPlan(cur, { toId: nextId, direction: 1, bypassMotion: false });
    assert.equal(plan.exitDelayMs, HANDOFF_RAPID_EXIT_MS);
    assert.equal(plan.nextState.phase, "exiting");
    assert.equal(plan.nextState.presentedId, "main", `intermediate target ${nextId} must not prematurely mount`);
    assert.equal(plan.nextState.toId, nextId);
    cur = plan.nextState;
  }

  // 3. Commit exiting -> entering switches presentedId directly to final target "bot-5"
  const entering = resolveHandoffCommitState(cur);
  assert.equal(entering.phase, "entering");
  assert.equal(entering.presentedId, "bot-5");
  assert.equal(entering.toId, "bot-5");

  // 4. Settle entering -> idle clears transient flags while preserving presentedId === toId
  const settled = resolveHandoffSettleState(entering);
  assert.equal(settled.phase, "idle");
  assert.equal(settled.presentedId, "bot-5");
  assert.equal(settled.fromId, null);

  // 5. Reduced-motion / paused bypass commits synchronously with zero exit delay
  const instant = resolveHandoffTransitionPlan(settled, { toId: "main", direction: -1, bypassMotion: true });
  assert.equal(instant.exitDelayMs, null);
  assert.equal(instant.nextState.phase, "idle");
  assert.equal(instant.nextState.presentedId, "main");
  assert.equal(instant.nextState.toId, "main");

  // 6. Real timer-driven rapid 5-click interruption settles cleanly on last clicked assistant
  resetAssistantHandoff();
  beginAssistantHandoff({ toId: "bot-1", direction: 1, bypassMotion: false });
  beginAssistantHandoff({ toId: "bot-2", direction: 1, bypassMotion: false });
  beginAssistantHandoff({ toId: "bot-3", direction: 1, bypassMotion: false });
  beginAssistantHandoff({ toId: "bot-4", direction: 1, bypassMotion: false });
  beginAssistantHandoff({ toId: "bot-5", direction: 1, bypassMotion: false });
  assert.equal(assistantHandoffStore.get().phase, "exiting");
  assert.equal(assistantHandoffStore.get().presentedId, "main");
  assert.equal(assistantHandoffStore.get().toId, "bot-5");

  await new Promise((r) => setTimeout(r, HANDOFF_RAPID_EXIT_MS + 35));
  assert.equal(assistantHandoffStore.get().phase, "entering");
  assert.equal(assistantHandoffStore.get().presentedId, "bot-5");

  commitAssistantHandoffImmediate("main");
  assert.equal(assistantHandoffStore.get().phase, "idle");
  assert.equal(assistantHandoffStore.get().presentedId, "main");
  resetAssistantHandoff();
});

test("createH5RoomHandoffController: same-target short-circuit, rapid 65ms exit & async openDirectBotRoom seq race guard", async () => {
  type Scheduled = { id: number; ms: number; fn: () => void; cancelled: boolean };
  const queue: Scheduled[] = [];
  let nextTimerId = 1;
  let currentRoomId: string | null = null;
  const commits: Array<string | null> = [];
  const phases: string[] = [];

  const ctrl = createH5RoomHandoffController({
    getCurrentRoomId: () => currentRoomId,
    commitRoomId: (roomId) => {
      currentRoomId = roomId;
      commits.push(roomId);
    },
    onPhaseChange: (phase) => phases.push(phase),
    shouldBypass: () => false,
    schedule: (fn, ms) => {
      const entry: Scheduled = { id: nextTimerId++, ms, fn, cancelled: false };
      queue.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (id) => {
      const entry = queue.find((item) => item.id === (id as unknown as number));
      if (entry) entry.cancelled = true;
    },
  });

  const runNextTimer = () => {
    const idx = queue.findIndex((item) => !item.cancelled);
    assert.ok(idx >= 0, "expected a pending timer");
    const [entry] = queue.splice(idx, 1);
    entry.fn();
    return entry.ms;
  };
  const pendingTimers = () => queue.filter((item) => !item.cancelled);

  // 1. Re-tapping already-active main (null) is a strict no-op (zero flash, zero commit)
  ctrl.transitionTo(null);
  assert.deepEqual(phases, []);
  assert.deepEqual(commits, []);
  assert.equal(pendingTimers().length, 0);

  // 2. Mid-exit rapid switch main -> room-a -> room-b uses HANDOFF_RAPID_EXIT_MS (65ms) and skips room-a
  ctrl.transitionTo("room-a");
  assert.equal(ctrl.getPhase(), "exiting");
  assert.equal(pendingTimers()[0]?.ms, HANDOFF_EXIT_MS);
  ctrl.transitionTo("room-b");
  assert.equal(ctrl.getPhase(), "exiting");
  assert.equal(pendingTimers().length, 1);
  assert.equal(pendingTimers()[0]?.ms, HANDOFF_RAPID_EXIT_MS);
  runNextTimer();
  assert.equal(currentRoomId, "room-b");
  assert.deepEqual(commits, ["room-b"]);
  assert.equal(ctrl.getPhase(), "entering");
  assert.equal(pendingTimers()[0]?.ms, HANDOFF_ENTER_SETTLE_MS);
  runNextTimer();
  assert.equal(ctrl.getPhase(), "idle");

  // 3. Re-tapping already-active specialist room-b is a strict no-op (zero 390ms flash)
  const phasesBefore = phases.length;
  ctrl.transitionTo("room-b");
  assert.equal(phases.length, phasesBefore);
  assert.equal(pendingTimers().length, 0);

  // 4. Mid-exit revert (room-b -> room-a, then back to room-b before commit) cancels cleanly to idle
  ctrl.transitionTo("room-a");
  assert.equal(ctrl.getPhase(), "exiting");
  ctrl.transitionTo("room-b");
  assert.equal(ctrl.getPhase(), "idle");
  assert.equal(pendingTimers().length, 0);
  assert.equal(currentRoomId, "room-b");

  // 5. Async openDirectBotRoom race (stale resolve after user tapped main): MUST be discarded silently
  let resolveSlowOpen!: (roomId: string | null) => void;
  const slowOpenPromise = ctrl.transitionAsync(
    () => new Promise<string | null>((resolve) => { resolveSlowOpen = resolve; }),
  );
  // User switches back to main before slow RPC responds
  ctrl.transitionTo(null);
  runNextTimer();
  runNextTimer();
  assert.equal(currentRoomId, null);
  resolveSlowOpen("room-slow-a");
  await slowOpenPromise;
  assert.equal(currentRoomId, null, "stale openDirectBotRoom resolve must never hijack active screen");
  assert.equal(pendingTimers().length, 0);

  // 6. Async openDirectBotRoom race (stale reject after user tapped room-b): MUST NOT fire onError drawer
  let rejectSlowOpen!: (err: Error) => void;
  let errorDrawerOpens = 0;
  const slowFailPromise = ctrl.transitionAsync(
    () => new Promise<string | null>((_resolve, reject) => { rejectSlowOpen = reject; }),
    () => { errorDrawerOpens += 1; },
  );
  ctrl.transitionTo("room-b");
  runNextTimer();
  runNextTimer();
  assert.equal(currentRoomId, "room-b");
  rejectSlowOpen(new Error("network_timeout"));
  await slowFailPromise;
  assert.equal(errorDrawerOpens, 0, "stale openDirectBotRoom failure must never pop drawer after switch");

  // 7. Happy-path async openDirectBotRoom (no intervening tap) transitions cleanly
  await ctrl.transitionAsync(async () => "room-new-c");
  assert.equal(ctrl.getPhase(), "exiting");
  runNextTimer();
  assert.equal(currentRoomId, "room-new-c");
  runNextTimer();
  assert.equal(ctrl.getPhase(), "idle");

  // 8. Dispose cancels in-flight async RPC cleanly
  let resolveAfterDispose!: (roomId: string | null) => void;
  const disposedPromise = ctrl.transitionAsync(
    () => new Promise<string | null>((resolve) => { resolveAfterDispose = resolve; }),
    () => { errorDrawerOpens += 1; },
  );
  ctrl.dispose();
  resolveAfterDispose("room-after-unmount");
  await disposedPromise;
  assert.equal(currentRoomId, "room-new-c");
  assert.equal(errorDrawerOpens, 0);

  // 9. resolveQuickRailHoverSummary never duplicates roleLabel or echoes statusText/idle boilerplate
  assert.equal(resolveQuickRailHoverSummary({ summary: "", statusText: "在线", roleLabel: "专长说明", status: "idle" }), "");
  assert.equal(resolveQuickRailHoverSummary({ summary: "正在回复", statusText: "正在回复", roleLabel: "专长说明", status: "working" }), "");
  assert.equal(resolveQuickRailHoverSummary({ summary: "暂无动态", statusText: "在线", roleLabel: "专长说明", status: "idle" }), "");
  assert.equal(resolveQuickRailHoverSummary({ summary: "专长说明", statusText: "在线", roleLabel: "专长说明", status: "idle" }), "");
  assert.equal(resolveQuickRailHoverSummary({ summary: "上次回复失败", statusText: "上次回复失败", roleLabel: "专长说明", status: "error" }), "点击下方按钮进入对话查看详情并重试");
  assert.equal(resolveQuickRailHoverSummary({ summary: "已确认发版清单", statusText: "今日 16:00", roleLabel: "专长说明", status: "idle" }), "已确认发版清单");
});

test("real browser Desktop: zero outer/composer/rail/toolbar drift, staged two-step avatar+chat handoff & rapid 5-click stress (Light & Dark)", async (t) => {
  await checkStage(t, async ({ page, click, wait }) => {
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.evalJson(`(() => {
      document.documentElement.setAttribute("data-app-focused", "true");
      delete document.documentElement.dataset.calm;
      delete document.documentElement.dataset.idle;
      delete document.documentElement.dataset.blurred;
      delete document.documentElement.dataset.userIdle;
    })()`);
    const seedTs = Date.now();
    const seedStage = async () => {
      await page.evalJson(`(async () => {
        const { assistantStore } = await import("/src/lib/assistant.ts");
        const { projectBotStore } = await import("/src/lib/projectBotClient.ts");
        const { botCollaborationStore } = await import("/src/lib/botCollaborationClient.ts");
        const { assistantStageNavStore, resetAssistantStageNav } = await import("/src/lib/assistantQuickRail.ts");
        resetAssistantStageNav();
        const now = ${seedTs};
        assistantStore.set({
          loaded: true,
          busy: false,
          items: [
            { id: "u-main-1", role: "user", text: "今天先汇总一下发版清单", ts: now - 300_000 },
            { id: "a-main-1", role: "assistant", text: "主助理小羊已汇总今日发版清单，全部检查项就绪。", ts: now - 240_000 },
            { id: "u-main-2", role: "user", text: "好的，我去和专项助理对齐细节", ts: now - 120_000 },
            { id: "a-main-2", role: "assistant", text: "收到，随时可以切回主对话继续调度。", ts: now - 60_000 },
          ],
        });
        const specs = [
          { id: "bot-1", name: "测试", spec: "明确目标、分工和验收条件，跟进阻塞与交付，覆盖全链路质量门禁与多端回归验收。", av: "otter-qa", msg: "测试助理已复核全部 7 项回归用例。" },
          { id: "bot-2", name: "研发", spec: "架构实现与性能调优", av: "bunny-pm", msg: "研发助理已完成低延迟路由改造。" },
          { id: "bot-3", name: "设计", spec: "视觉打磨与微动效", av: "fox-design", msg: "设计助理已确认两步交接动效曲线。" },
          { id: "bot-4", name: "运营", spec: "发版节奏与渠道同步", av: "dragon-chief", msg: "运营助理已备好本轮更新亮点文案。" },
          { id: "bot-5", name: "文档", spec: "说明梳理与归档整理", av: "cat-docs", msg: "文档助理已完成交付说明核对。" },
        ];
        const projects = specs.map((s, i) => ({
          bot: {
            projectId: s.id,
            name: s.name,
            specialty: s.spec,
            roleKind: "specialist",
            avatarId: s.av,
            executionMode: "follow_main",
            createdAt: now - 100_000 + i,
            updatedAt: now - 10_000 + i,
          },
          counts: { working: 0, needs_you: 0 },
          latestUpdatedAt: now - 5_000 + i,
        }));
        const rooms = specs.map((s, i) => {
          const rid = "room-" + s.id;
          // Keep bot-5 idle with empty history so tests verify hover card never duplicates roleLabel as summary.
          const emptyHistory = s.id === "bot-5";
          return {
            roomId: rid,
            kind: "direct",
            name: s.name,
            directBotId: s.id,
            memberBotIds: [s.id],
            replyMode: "lead",
            busy: false,
            sequence: emptyHistory ? 0 : 4,
            updatedAt: now - 4_000 + i,
            messages: emptyHistory
              ? []
              : [
                  { id: rid + "-1", messageId: rid + "-1", roomId: rid, role: "user", text: "请同步当前状态 · " + s.name, sequence: 1, createdAt: now - 90_000 },
                  { id: rid + "-2", messageId: rid + "-2", roomId: rid, role: "bot", botId: s.id, text: s.msg, sequence: 2, createdAt: now - 60_000, runStatus: "answered" },
                  { id: rid + "-3", messageId: rid + "-3", roomId: rid, role: "user", text: "确认细节无遗漏", sequence: 3, createdAt: now - 30_000 },
                  { id: rid + "-4", messageId: rid + "-4", roomId: rid, role: "bot", botId: s.id, text: "已确认：" + s.name + "专属对话记录完整。", sequence: 4, createdAt: now - 10_000, runStatus: "answered" },
                ],
          };
        });
        projectBotStore.set({
          overview: { projects, totals: { projects: projects.length, working: 0, needs_you: 0 } },
          itemsByProject: {},
          loading: false,
        });
        botCollaborationStore.set({ rooms, needsYou: { items: [], generatedAt: now } });
        assistantStageNavStore.set({ ...assistantStageNavStore.get(), activeAssistantId: "main", dotCardUserCollapsed: false });
      })()`);
      await page.waitFor(`document.querySelector('[data-testid="assistant-quick-rail"]')?.dataset.count === "6"`);
    };

    const measureAnchors = () =>
      page.evalJson(`(() => {
        const stage = document.querySelector('.v3-assistant-stage');
        const rail = document.querySelector('[data-testid="assistant-quick-rail"]');
        const activePane = document.querySelector('.assistant-pane-root:not([inert])');
        const composer = activePane?.querySelector('.asst-composer-wrap .composer-card');
        const portrait = activePane?.querySelector('.asst-avatar-stage.is-stage .asst-bighead-frame, .asst-avatar-stage.is-stage .asst-collab-stage-portrait');
        const toolbar = activePane?.querySelector('[data-testid="collab-unified-stage-toolbar"]');
        const r = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { left: Math.round(b.left), top: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) };
        };
        return {
          stage: r(stage),
          rail: r(rail),
          composer: r(composer),
          portrait: r(portrait),
          toolbar: r(toolbar),
        };
      })()`);

    for (const [w, h] of [[1440, 900], [960, 720]] as const) {
      await page.setViewport(w, h);
      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
        await seedStage();
        await page.evalJson("Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished))");
        await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const before = await measureAnchors();
        assert.ok(before.stage && before.rail && before.composer && before.portrait);

        // Install a real-time DOM observer capturing both phases ("exiting" & "entering") + computed animations!
        await page.evalJson(`(() => {
          const log = { phases: [], enterSnap: null };
          window.__handoffLog = log;
          const capture = () => {
            const pane = document.querySelector('.assistant-pane-root:not([inert])');
            const phase = pane?.getAttribute('data-handoff-phase') || 'idle';
            if (log.phases[log.phases.length - 1] !== phase) log.phases.push(phase);
            if (phase === 'entering' && !log.enterSnap && pane) {
              const portrait = pane.querySelector('.asst-avatar-stage.is-stage .asst-bighead-frame, .asst-avatar-stage.is-stage .asst-collab-stage-portrait');
              const anchor = pane.querySelector('.asst-avatar-stage.is-stage .asst-dot-mascot-anchor');
              const chatCol = pane.querySelector('.asst-chat-column');
              const composer = pane.querySelector('.asst-composer-wrap .composer-card');
              const toolbar = pane.querySelector('[data-testid="collab-unified-stage-toolbar"]');
              const stage = document.querySelector('.v3-assistant-stage');
              log.enterSnap = {
                portraitAnim: portrait ? getComputedStyle(portrait).animationName : 'none',
                ringAnim: anchor ? getComputedStyle(anchor, '::after').animationName : 'none',
                chatAnim: chatCol ? getComputedStyle(chatCol).animationName : 'none',
                chatDelayMs: chatCol ? parseFloat(getComputedStyle(chatCol).animationDelay) * 1000 : 0,
                composerAnim: composer ? getComputedStyle(composer).animationName : 'none',
                toolbarAnim: toolbar ? getComputedStyle(toolbar).animationName : 'none',
                stageAnim: stage ? getComputedStyle(stage).animationName : 'none',
              };
            }
          };
          const obs = new MutationObserver(capture);
          obs.observe(document.querySelector('.v3-assistant-stage'), { subtree: true, attributes: true, attributeFilter: ['data-handoff-phase', 'inert'], childList: true });
          window.__handoffObs = obs;
          capture();
        })()`);

        // Switch Main -> Specialist ("测试", bot-1)
        await click("quick-rail-item-bot-1");
        await wait("collab-unified-stage-head");
        await page.waitFor(`!document.querySelector('.assistant-pane-root:not([inert])[data-handoff-phase]')`);
        await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const switchLog = await page.evalJson(`(() => {
          window.__handoffObs?.disconnect();
          return window.__handoffLog;
        })()`);
        assert.ok(switchLog.phases.includes("exiting"), `${w}x${h}-${theme}: must observe exiting phase, got ${JSON.stringify(switchLog.phases)}`);
        assert.ok(switchLog.phases.includes("entering"), `${w}x${h}-${theme}: must observe entering phase, got ${JSON.stringify(switchLog.phases)}`);
        assert.ok(switchLog.enterSnap, `${w}x${h}-${theme}: must capture entering animation snapshot`);
        assert.notEqual(switchLog.enterSnap.portraitAnim, "none", "incoming portrait must animate");
        assert.notEqual(switchLog.enterSnap.ringAnim, "none", "pink handoff-ring must animate on portrait anchor");
        assert.notEqual(switchLog.enterSnap.chatAnim, "none", "middle ChatUI column must animate independently");
        assert.ok(switchLog.enterSnap.chatDelayMs >= 30, `chat column enter must stagger after avatar takeover, got ${switchLog.enterSnap.chatDelayMs}ms`);
        assert.equal(switchLog.enterSnap.composerAnim, "none", "bottom composer card must NEVER animate/shift");
        assert.equal(switchLog.enterSnap.toolbarAnim, "none", "top controls toolbar must NEVER animate/shift");
        assert.equal(switchLog.enterSnap.stageAnim, "none", "outer stage must NEVER animate/shift");

        const afterBot1 = await measureAnchors();
        assert.deepEqual(afterBot1.stage, before.stage, `${w}x${h}-${theme}: outer stage must have 0px drift`);
        assert.deepEqual(afterBot1.rail, before.rail, `${w}x${h}-${theme}: left quick rail must have 0px drift`);
        assert.ok(
          Math.abs(afterBot1.composer.left - before.composer.left) <= 1 &&
          Math.abs(afterBot1.composer.top - before.composer.top) <= 2 &&
          Math.abs(afterBot1.composer.width - before.composer.width) <= 1,
          `${w}x${h}-${theme}: composer box drifted: before=${JSON.stringify(before.composer)} after=${JSON.stringify(afterBot1.composer)}`,
        );
        assert.ok(
          Math.abs(afterBot1.portrait.left - before.portrait.left) <= 1 &&
          Math.abs(afterBot1.portrait.top - before.portrait.top) <= 1 &&
          Math.abs(afterBot1.portrait.width - before.portrait.width) <= 1 &&
          Math.abs(afterBot1.portrait.height - before.portrait.height) <= 1,
          `${w}x${h}-${theme}: top 58px portrait moved between main and specialist: before=${JSON.stringify(before.portrait)} after=${JSON.stringify(afterBot1.portrait)}`,
        );

        // Collapse & reopen right Dot card: top portrait MUST stay strictly <= 1px locked (zero horizontal jump!)
        await click("dot-card-close-btn");
        await page.waitFor('!document.querySelector("#assistant-profile")');
        await page.evalJson("Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished))");
        await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
        const afterCardClosed = await measureAnchors();
        assert.ok(
          afterCardClosed.portrait &&
          Math.abs(afterCardClosed.portrait.left - afterBot1.portrait.left) <= 1 &&
          Math.abs(afterCardClosed.portrait.top - afterBot1.portrait.top) <= 1 &&
          Math.abs(afterCardClosed.portrait.width - afterBot1.portrait.width) <= 1 &&
          Math.abs(afterCardClosed.portrait.height - afterBot1.portrait.height) <= 1,
          `${w}x${h}-${theme}: top portrait moved when closing right Dot card: open=${JSON.stringify(afterBot1.portrait)} closed=${JSON.stringify(afterCardClosed.portrait)}`,
        );
        await click("assistant-profile-toggle");
        await wait("assistant-dot-companion-card");
        await page.evalJson("Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished))");
        await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
        const afterCardReopened = await measureAnchors();
        assert.ok(
          afterCardReopened.portrait &&
          Math.abs(afterCardReopened.portrait.left - afterBot1.portrait.left) <= 1 &&
          Math.abs(afterCardReopened.portrait.top - afterBot1.portrait.top) <= 1,
          `${w}x${h}-${theme}: top portrait moved when reopening right Dot card: open=${JSON.stringify(afterBot1.portrait)} reopened=${JSON.stringify(afterCardReopened.portrait)}`,
        );

        // Specialist -> Specialist ("测试" -> "研发") keeps portrait, toolbar & composer 100% stationary (zero loading blink!)
        await click("quick-rail-item-bot-2");
        await page.waitFor(`document.querySelector('#assistant-profile')?.dataset.activeAssistant === "bot-2" && !document.querySelector('.assistant-pane-root:not([inert])[data-handoff-phase]')`);
        const afterBot2 = await measureAnchors();
        assert.ok(
          afterBot2.portrait &&
          Math.abs(afterBot2.portrait.left - afterBot1.portrait.left) <= 1 &&
          Math.abs(afterBot2.portrait.top - afterBot1.portrait.top) <= 1 &&
          Math.abs(afterBot2.portrait.width - afterBot1.portrait.width) <= 1 &&
          Math.abs(afterBot2.portrait.height - afterBot1.portrait.height) <= 1,
          `${w}x${h}-${theme}: top portrait moved between specialists: bot1=${JSON.stringify(afterBot1.portrait)} bot2=${JSON.stringify(afterBot2.portrait)}`,
        );
        assert.ok(
          afterBot1.toolbar && afterBot2.toolbar,
          `${w}x${h}-${theme}: specialist toolbars must remain mounted: bot1=${JSON.stringify(afterBot1)} bot2=${JSON.stringify(afterBot2)}`,
        );
        assert.ok(
          Math.abs(afterBot2.toolbar.left - afterBot1.toolbar.left) <= 2 &&
          Math.abs(afterBot2.toolbar.top - afterBot1.toolbar.top) <= 2,
          `${w}x${h}-${theme}: top controls toolbar drifted between specialists`,
        );
        assert.ok(
          Math.abs(afterBot2.composer.top - afterBot1.composer.top) <= 1,
          `${w}x${h}-${theme}: bottom composer drifted between specialists`,
        );
      }
    }

    // Rapid 5-click mid-animation interruption stress test at 1440x900 Light + Dark:
    // dispatches raw mouse clicks 22ms apart (NOT waiting for prior animations!) so we truly test interruption.
    await page.setViewport(1440, 900);
    for (const theme of ["light", "dark"] as const) {
      await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
      await seedStage();
      for (const target of ["bot-2", "bot-3", "bot-4", "bot-5", "bot-1"]) {
        const pt = await page.evalJson(`(() => {
          const el = document.querySelector('[data-testid="quick-rail-item-${target}"]');
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
        await new Promise((r) => setTimeout(r, 22));
      }
      await page.waitFor(`document.querySelector('#assistant-profile')?.dataset.activeAssistant === "bot-1" && !document.querySelector('.assistant-pane-root:not([inert])[data-handoff-phase]')`);
      await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const integrity = await page.evalJson(`(() => {
        const pane = document.querySelector('.assistant-pane-root:not([inert])');
        const dotCard = document.querySelector('#assistant-profile');
        const stageName = pane?.querySelector('.cb-title strong')?.textContent?.trim() ?? '';
        const dotName = dotCard?.querySelector('[data-testid="dot-edit-profile-btn"] strong')?.textContent?.trim() ?? '';
        const chatText = pane?.querySelector('.asst-chat-column')?.innerText ?? '';
        const placeholder = pane?.querySelector('.asst-composer-wrap textarea')?.getAttribute('placeholder') ?? '';
        const clipped = [];
        const occluded = [];
        for (const btn of document.querySelectorAll('.v3-assistant-stage button')) {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const st = getComputedStyle(btn);
          if (st.visibility === 'hidden' || st.opacity === '0') continue;
          const sp = btn.closest('.aqr-scroll-zone, .v3-dot-card');
          if (sp) {
            const sr = sp.getBoundingClientRect();
            if (r.bottom <= sr.top + 2 || r.top >= sr.bottom - 2) continue;
          }
          if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) {
            clipped.push(btn.dataset.testid || btn.getAttribute('aria-label') || 'btn');
            continue;
          }
          const hit = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2)), Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2)));
          if (!hit || (hit !== btn && !btn.contains(hit) && !hit.contains(btn))) {
            occluded.push({ btn: btn.dataset.testid || btn.getAttribute('aria-label'), hit: hit?.className || hit?.tagName });
          }
        }
        return { stageName, dotName, chatMatchesBot1: chatText.includes('测试助理已复核全部 7 项回归用例'), placeholderMatches: placeholder.includes('测试'), clipped, occluded };
      })()`);
      assert.equal(integrity.stageName, "测试", `${theme}: rapid 5-click must settle stage name to final target`);
      assert.equal(integrity.dotName, "测试", `${theme}: rapid 5-click must keep Dot card name synced`);
      assert.equal(integrity.chatMatchesBot1, true, `${theme}: rapid 5-click must match final target chat history`);
      assert.equal(integrity.placeholderMatches, true, `${theme}: composer placeholder must sync to final target`);
      assert.deepEqual(integrity.clipped, [], `${theme}: zero clipped controls after rapid 5-click`);
      assert.deepEqual(integrity.occluded, [], `${theme}: zero occluded controls after rapid 5-click`);

      // Hover long-specialty bot-1 on left quick rail: assert ZERO Alt+N overlap and ZERO horizontal overflow outside card
      // Move pointer out first because the rapid 5-click sequence ended on bot-1.
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 450 });
      await page.evalJson("new Promise(r => requestAnimationFrame(r))");
      const bot1Pt = await page.evalJson(`(() => {
        const el = document.querySelector('[data-testid="quick-rail-item-bot-1"]');
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bot1Pt.x, y: bot1Pt.y });
      await wait("quick-rail-hover-card");
      await page.evalJson("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const hoverGeometry = await page.evalJson(`(() => {
        const card = document.querySelector('[data-testid="quick-rail-hover-card"]');
        const cr = card.getBoundingClientRect();
        const kbd = card.querySelector('[data-testid="quick-rail-hover-kbd"]');
        const nameEl = card.querySelector('[data-testid="quick-rail-hover-name"]');
        const roleEl = card.querySelector('[data-testid="quick-rail-hover-role"]');
        const sumEl = card.querySelector('[data-testid="quick-rail-hover-summary"]');
        const kr = kbd?.getBoundingClientRect();
        const overlaps = (a, b) => Boolean(a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5);
        const overflows = [];
        for (const child of card.querySelectorAll('*')) {
          const r = child.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.left < cr.left - 0.5 || r.right > cr.right + 0.5 || r.bottom > cr.bottom + 0.5) {
            overflows.push({ tag: child.dataset.testid || child.className || child.tagName, r: [r.left, r.right, r.bottom], cr: [cr.left, cr.right, cr.bottom] });
          }
        }
        return {
          hasKbd: Boolean(kr && kr.width > 0),
          cardOverflowX: card.scrollWidth > card.clientWidth + 1,
          nameOverlapsKbd: overlaps(nameEl?.getBoundingClientRect(), kr),
          roleOverlapsKbd: overlaps(roleEl?.getBoundingClientRect(), kr),
          summaryOverlapsKbd: overlaps(sumEl?.getBoundingClientRect(), kr),
          overflows,
          insideViewport: cr.left >= 0 && cr.top >= 0 && cr.right <= innerWidth && cr.bottom <= innerHeight,
        };
      })()`);
      assert.equal(hoverGeometry.hasKbd, true, `${theme}: hover card must display Alt+2 shortcut badge`);
      assert.equal(hoverGeometry.insideViewport, true, `${theme}: hover card must stay inside viewport`);
      assert.equal(hoverGeometry.cardOverflowX, false, `${theme}: hover card must have zero horizontal scroll overflow`);
      assert.equal(hoverGeometry.nameOverlapsKbd, false, `${theme}: hover card name must NEVER overlap Alt+N badge`);
      assert.equal(hoverGeometry.roleOverlapsKbd, false, `${theme}: hover card long specialty must NEVER overlap Alt+N badge`);
      assert.equal(hoverGeometry.summaryOverlapsKbd, false, `${theme}: hover card summary must NEVER overlap Alt+N badge`);
      assert.deepEqual(hoverGeometry.overflows, [], `${theme}: zero child elements may bleed outside hover card bounds`);

      // Hover idle empty-history bot-5: assert roleLabel is rendered ONCE (no duplicate summary paragraph)
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 450 });
      await page.waitFor(`!document.querySelector('[data-testid="quick-rail-hover-card"]')`);
      const bot5Pt = await page.evalJson(`(() => {
        const el = document.querySelector('[data-testid="quick-rail-item-bot-5"]');
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bot5Pt.x, y: bot5Pt.y });
      await page.waitFor(`document.querySelector('[data-testid="quick-rail-hover-card"]')?.dataset.assistantId === "bot-5"`);
      const idleHover = await page.evalJson(`(() => {
        const card = document.querySelector('[data-testid="quick-rail-hover-card"]');
        const roleEl = card.querySelector('[data-testid="quick-rail-hover-role"]');
        const sumEl = card.querySelector('[data-testid="quick-rail-hover-summary"]');
        return {
          roleText: roleEl?.textContent?.trim() ?? "",
          hasSummary: Boolean(sumEl),
          occurrences: (card.textContent ?? "").split("说明梳理与归档整理").length - 1,
        };
      })()`);
      assert.equal(idleHover.roleText, "说明梳理与归档整理", `${theme}: idle specialist hover card must display roleLabel`);
      assert.equal(idleHover.hasSummary, false, `${theme}: idle specialist without distinct summary must not render duplicate summary paragraph`);
      assert.equal(idleHover.occurrences, 1, `${theme}: roleLabel must appear exactly once in hover card`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 450 });
    }

    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});

const h5HandoffEntry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { ExperimentalAssistantHubWeb } from "/src/mobile/ExperimentalAssistantHubWeb.tsx";
import { settingsStore } from "/src/lib/store.ts";
import { DEMO_URL, mockApi } from "/src/lib/mock.ts";
import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
import { projectBotStore } from "/src/lib/projectBotClient.ts";
import { botCollaborationStore } from "/src/lib/botCollaborationClient.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/mobile-phone.css";
const root = createRoot(document.getElementById("test"));
window.run = () => {
  settingsStore.set({ server: DEMO_URL, deviceId: "h5-handoff" });
  assistantConfigStore.set({ loaded: true, config: mockApi.configView() });
  const now = Date.now();
  assistantStore.set({ loaded: true, busy: false, items: [{ id: "m1", role: "assistant", text: "主助理在线。", ts: now }] });
  projectBotStore.set({
    overview: {
      projects: [
        { bot: { projectId: "h5-b1", name: "测试", specialty: "专项测试", roleKind: "specialist", avatarId: "otter-qa", createdAt: now - 5000, updatedAt: now }, counts: {}, latestUpdatedAt: now },
        { bot: { projectId: "h5-b2", name: "设计", specialty: "视觉打磨", roleKind: "specialist", avatarId: "fox-design", createdAt: now - 4000, updatedAt: now }, counts: {}, latestUpdatedAt: now },
      ],
      totals: { projects: 2, working: 0, needs_you: 0 },
    },
    itemsByProject: {},
    loading: false,
  });
  botCollaborationStore.set({
    rooms: [
      { roomId: "h5-r1", kind: "direct", name: "测试", directBotId: "h5-b1", memberBotIds: ["h5-b1"], replyMode: "lead", busy: false, sequence: 1, updatedAt: now, messages: [{ id: "x1", messageId: "x1", roomId: "h5-r1", role: "bot", botId: "h5-b1", text: "测试助理已就位。", sequence: 1, createdAt: now }] },
      { roomId: "h5-r2", kind: "direct", name: "设计", directBotId: "h5-b2", memberBotIds: ["h5-b2"], replyMode: "lead", busy: false, sequence: 1, updatedAt: now, messages: [{ id: "x2", messageId: "x2", roomId: "h5-r2", role: "bot", botId: "h5-b2", text: "设计助理已就位。", sequence: 1, createdAt: now }] },
    ],
    needsYou: { items: [], generatedAt: now },
    webActiveRoomId: null,
  });
  flushSync(() =>
    root.render(
      h(Provider, null, h(ToastProvider, null, h("div", { className: "mp-shell", style: { height: "100vh", display: "flex", flexDirection: "column" } },
        h(ExperimentalAssistantHubWeb, { onOpenAgent: () => {} }))))
    ),
  );
};
`;

test("real browser H5 (390x844): staged handoff keeps shell & quick-strip stationary across rapid taps (Light & Dark)", async (t) => {
  await runRendererProbe(t, { entry: h5HandoffEntry, entries: ["src/mobile/ExperimentalAssistantHubWeb.tsx"] }, async (page) => {
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.setViewport(390, 844);
    await page.evalJson("run()");
    await page.evalJson(`(() => {
      document.documentElement.setAttribute("data-app-focused", "true");
      delete document.documentElement.dataset.calm;
      delete document.documentElement.dataset.idle;
      delete document.documentElement.dataset.blurred;
      delete document.documentElement.dataset.userIdle;
    })()`);
    for (const theme of ["light", "dark"] as const) {
      await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="experimental-web-assistant-strip"]'))`);
      const stripBefore = await page.evalJson(`(() => {
        const r = document.querySelector('[data-testid="experimental-web-assistant-strip"]').getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width) };
      })()`);
      await page.evalJson(`(() => {
        window.__h5Phases = [];
        const root = document.querySelector('[data-testid="experimental-assistant-hub-web"]');
        const obs = new MutationObserver(() => {
          const p = root.getAttribute('data-handoff-phase') || 'idle';
          if (window.__h5Phases[window.__h5Phases.length - 1] !== p) window.__h5Phases.push(p);
        });
        obs.observe(root, { attributes: true, attributeFilter: ['data-handoff-phase'] });
        window.__h5Obs = obs;
      })()`);

      const tap = async (id: string) => {
        const pt = await page.evalJson(`(() => {
          const el = document.querySelector('[data-testid="${id}"]');
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
      };

      await tap("exp-web-quick-switch-h5-b1");
      await page.waitFor(`document.querySelector('[data-testid="exp-web-quick-switch-h5-b1"]')?.getAttribute("aria-current") === "page" && !document.querySelector('[data-testid="experimental-assistant-hub-web"]')?.hasAttribute("data-handoff-phase")`);
      const phases = await page.evalJson(`(() => { window.__h5Obs?.disconnect(); return window.__h5Phases; })()`);
      assert.ok(phases.includes("exiting") && phases.includes("entering"), `${theme}: H5 handoff must traverse exiting -> entering, got ${JSON.stringify(phases)}`);

      // Re-tapping already-active h5-b1 must NOT trigger any exiting/entering flash!
      await page.evalJson(`(() => {
        window.__h5NoopPhases = [];
        const root = document.querySelector('[data-testid="experimental-assistant-hub-web"]');
        const obs = new MutationObserver(() => {
          const p = root.getAttribute('data-handoff-phase');
          if (p) window.__h5NoopPhases.push(p);
        });
        obs.observe(root, { attributes: true, attributeFilter: ['data-handoff-phase'] });
        window.__h5NoopObs = obs;
      })()`);
      await tap("exp-web-quick-switch-h5-b1");
      await new Promise((r) => setTimeout(r, 160));
      const sameBotPhases = await page.evalJson(`(() => { window.__h5NoopObs?.disconnect(); return window.__h5NoopPhases; })()`);
      assert.deepEqual(sameBotPhases, [], `${theme}: re-tapping active H5 specialist must trigger zero handoff flash`);

      // Rapid tap h5-b2 -> main settles cleanly on main with 0px quick-strip drift
      await tap("exp-web-quick-switch-h5-b2");
      await new Promise((r) => setTimeout(r, 25));
      await tap("exp-web-quick-switch-main");
      await page.waitFor(`document.querySelector('[data-testid="exp-web-quick-switch-main"]')?.getAttribute("aria-current") === "page" && !document.querySelector('[data-testid="experimental-assistant-hub-web"]')?.hasAttribute("data-handoff-phase")`);

      // Re-tapping already-active main pill must also trigger zero handoff flash
      await page.evalJson(`(() => {
        window.__h5NoopMainPhases = [];
        const root = document.querySelector('[data-testid="experimental-assistant-hub-web"]');
        const obs = new MutationObserver(() => {
          const p = root.getAttribute('data-handoff-phase');
          if (p) window.__h5NoopMainPhases.push(p);
        });
        obs.observe(root, { attributes: true, attributeFilter: ['data-handoff-phase'] });
        window.__h5NoopMainObs = obs;
      })()`);
      await tap("exp-web-quick-switch-main");
      await new Promise((r) => setTimeout(r, 160));
      const sameMainPhases = await page.evalJson(`(() => { window.__h5NoopMainObs?.disconnect(); return window.__h5NoopMainPhases; })()`);
      assert.deepEqual(sameMainPhases, [], `${theme}: re-tapping active H5 main pill must trigger zero handoff flash`);

      const stripAfter = await page.evalJson(`(() => {
        const r = document.querySelector('[data-testid="experimental-web-assistant-strip"]').getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width) };
      })()`);
      assert.deepEqual(stripAfter, stripBefore, `${theme}: H5 quick strip must stay 0px stationary`);
    }
    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});
