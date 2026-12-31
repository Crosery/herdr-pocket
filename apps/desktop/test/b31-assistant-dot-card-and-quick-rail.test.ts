/**
 * Permanent deterministic regression & real Headless Chromium UI/UX acceptance suite for v0.3.46-beta.31:
 * - Always-on reversible Dot companion card with clean 2-row identity header (zero `小...` / `08:...` truncation)
 * - `inspectDirectTopicAttention()` fix: newer successful reply clears stale failure state
 * - Left dynamic multi-assistant quick-switch rail (1 / 3 / 10 assistants, spring indicator, portal hover card,
 *   Alt+1..9 shortcuts, phone dock yield, unified main/specialist stage & right Dot card sync)
 * - H5 (390x844) compact horizontal multi-assistant quick-switch strip
 * - Zero clip / zero `elementFromPoint` occlusion / zero console or page errors across Light & Dark themes
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import { checkStage } from "./_phoneSourceRuntime.mjs";
import { inspectDirectTopicAttention } from "../src/lib/botLifecycle.ts";
import {
  clampQuickRailHoverCardPos,
  computeQuickRailClearancePx,
  formatCompanionActivityStatus,
  resolveQuickRailDensity,
  resolveQuickRailNextId,
  resolveQuickRailShortcutTarget,
} from "../src/lib/assistantQuickRail.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("inspectDirectTopicAttention clears stale failed turn once a newer bot reply succeeds", () => {
  // Exact production repro: seq 14 failed (429), seq 15 user asked again, seq 16 bot answered.
  const recovered = inspectDirectTopicAttention(
    {
      roomId: "room-test",
      kind: "direct",
      directBotId: "bot-test",
      busy: false,
      sequence: 16,
      messages: [
        { messageId: "m13", roomId: "room-test", role: "user", sequence: 13 },
        {
          messageId: "m14",
          roomId: "room-test",
          role: "system",
          botId: "bot-test",
          sequence: 14,
          runStatus: "failed",
          failureCode: "rate_limited",
          replyToMessageId: "m13",
        },
        { messageId: "m15", roomId: "room-test", role: "user", sequence: 15 },
        {
          messageId: "m16",
          roomId: "room-test",
          role: "bot",
          botId: "bot-test",
          sequence: 16,
          runStatus: "answered",
          replyToMessageId: "m15",
        },
      ],
    },
    "bot-test",
  );
  assert.equal(recovered.hasFailure, false);
  assert.equal(recovered.unresolvedFailureCount, 0);
  assert.equal(recovered.needsAttention, false);

  // A newer failure AFTER an older success must still raise attention.
  const regressed = inspectDirectTopicAttention(
    {
      roomId: "room-test",
      kind: "direct",
      directBotId: "bot-test",
      busy: false,
      sequence: 18,
      messages: [
        { messageId: "m15", roomId: "room-test", role: "user", sequence: 15 },
        {
          messageId: "m16",
          roomId: "room-test",
          role: "bot",
          botId: "bot-test",
          sequence: 16,
          runStatus: "answered",
          replyToMessageId: "m15",
        },
        { messageId: "m17", roomId: "room-test", role: "user", sequence: 17 },
        {
          messageId: "m18",
          roomId: "room-test",
          role: "system",
          botId: "bot-test",
          sequence: 18,
          runStatus: "failed",
          failureCode: "offline",
          replyToMessageId: "m17",
        },
      ],
    },
    "bot-test",
  );
  assert.equal(regressed.hasFailure, true);
  assert.equal(regressed.unresolvedFailureCount, 1);
  assert.equal(regressed.failureCode, "offline");
});

test("quick-rail pure solvers: density tiers, shortcuts, clearance, status copy, and hover clamping", () => {
  assert.equal(resolveQuickRailDensity(1), "solo");
  assert.equal(resolveQuickRailDensity(2), "compact");
  assert.equal(resolveQuickRailDensity(6), "compact");
  assert.equal(resolveQuickRailDensity(7), "scrollable");
  assert.equal(resolveQuickRailDensity(12), "scrollable");

  const items = Array.from({ length: 10 }, (_, i) => ({ id: i === 0 ? "main" : `bot-${i}` }));
  assert.equal(resolveQuickRailShortcutTarget(items, 1), "main");
  assert.equal(resolveQuickRailShortcutTarget(items, 2), "bot-1");
  assert.equal(resolveQuickRailShortcutTarget(items, 9), "bot-8");
  assert.equal(resolveQuickRailShortcutTarget(items, 0), null);
  assert.equal(resolveQuickRailNextId(items, "main", 1), "bot-1");
  assert.equal(resolveQuickRailNextId(items, "main", -1), "bot-9");
  assert.equal(resolveQuickRailNextId(items, "bot-9", 1), "main");

  assert.equal(computeQuickRailClearancePx({ stageWidth: 1440, railVisible: true, phoneDocked: true, rightReservedPx: 292 }), 0);
  assert.equal(computeQuickRailClearancePx({ stageWidth: 1440, railVisible: false, phoneDocked: false, rightReservedPx: 292 }), 0);
  assert.ok(computeQuickRailClearancePx({ stageWidth: 960, railVisible: true, phoneDocked: false, rightReservedPx: 292 }) > 0);

  // Property check: portal hover card stays strictly inside viewport across extremes.
  for (const [vw, vh] of [[960, 720], [1440, 900], [640, 480]] as const) {
    for (const anchorTop of [0, 68, 300, vh - 30]) {
      const pos = clampQuickRailHoverCardPos({
        anchorTop,
        anchorRight: 56,
        anchorHeight: 40,
        cardWidth: 248,
        cardHeight: 136,
        viewportW: vw,
        viewportH: vh,
      });
      assert.ok(pos.left >= 0 && pos.left + 248 <= vw, `left out of bounds: ${JSON.stringify(pos)}`);
      assert.ok(pos.top >= 0 && pos.top + 136 <= vh, `top out of bounds: ${JSON.stringify(pos)}`);
    }
  }

  const now = new Date(2026, 11, 31, 8, 12).getTime();
  const labels = [
    formatCompanionActivityStatus({ busy: true, lastTs: now, online: true, now }),
    formatCompanionActivityStatus({ busy: false, lastTs: now - 30_000, online: true, now }),
    formatCompanionActivityStatus({ busy: false, lastTs: now - 3_600_000, online: true, now }),
    formatCompanionActivityStatus({ busy: false, lastTs: now - 86_400_000 * 2, online: true, now }),
    formatCompanionActivityStatus({ busy: false, lastTs: 0, online: true, now }),
    formatCompanionActivityStatus({ busy: false, lastTs: 0, online: false, now }),
  ];
  assert.equal(labels[0], "正在处理");
  assert.equal(labels[1], "刚刚活跃");
  assert.match(labels[2]!, /^今日 \d{2}:\d{2}$/);
  assert.match(labels[3]!, /^上次活跃 \d+\/\d+ \d{2}:\d{2}$/);
  assert.equal(labels[4], "在线");
  assert.equal(labels[5], "未连接");
  for (const l of labels) assert.equal(EMOJI_RE.test(l), false);
});

test("real browser: always-on Dot card (zero truncation) + left quick rail across 1 / 3 / 10 assistants, wide & narrow, Light & Dark", async (t) => {
  await checkStage(t, async ({ page, click, wait }) => {
    const seedRoster = async (botCount: number) => {
      await page.evalJson(`(async () => {
        const { assistantStore } = await import("/src/lib/assistant.ts");
        const { projectBotStore } = await import("/src/lib/projectBotClient.ts");
        const { botCollaborationStore } = await import("/src/lib/botCollaborationClient.ts");
        const { assistantStageNavStore, resetAssistantStageNav } = await import("/src/lib/assistantQuickRail.ts");
        resetAssistantStageNav();
        const now = Date.now();
        assistantStore.set({
          loaded: true,
          busy: false,
          items: [
            { id: "u1", role: "user", text: "帮我检查今天的服务状态", ts: now - 180_000 },
            { id: "a1", role: "assistant", text: "所有服务运行正常，已整理最新进度。", ts: now - 120_000 },
          ],
        });
        const names = ["测试", "研发", "设计", "运营", "文档", "法务", "财务", "巡检", "增长", "客服"];
        const avatars = ["otter-qa", "bunny-pm", "fox-design", "dragon-chief", "cat-docs", "owl-audit", "bear-ops", "shiba-dev", "panda-data", "deer-care"];
        const projects = Array.from({ length: ${botCount} }, (_, i) => ({
          bot: {
            projectId: "bot-" + (i + 1),
            name: names[i] || ("助理" + (i + 1)),
            specialty: i === 0 ? "专项测试" : "协作专员 " + (i + 1),
            roleKind: "specialist",
            avatarId: avatars[i % avatars.length],
            executionMode: "follow_main",
            createdAt: now - 100_000 + i,
            updatedAt: now - 10_000 + i,
          },
          counts: { working: i === 1 ? 1 : 0, needs_you: 0 },
          latestUpdatedAt: now - 5_000 + i,
        }));
        const rooms = projects.map((p, i) => {
          const rid = "room-" + p.bot.projectId;
          if (i === 0) {
            // Repro stale seq 14 failure superseded by seq 16 answered reply -> MUST NOT show error!
            return {
              roomId: rid,
              kind: "direct",
              name: p.bot.name,
              directBotId: p.bot.projectId,
              memberBotIds: [p.bot.projectId],
              replyMode: "lead",
              busy: false,
              sequence: 16,
              updatedAt: now - 3_000,
              messages: [
                { id: "m13", messageId: "m13", roomId: rid, role: "user", text: "旧问题", sequence: 13, createdAt: now - 60_000 },
                { id: "m14", messageId: "m14", roomId: rid, role: "system", botId: p.bot.projectId, text: "限流", sequence: 14, createdAt: now - 55_000, runStatus: "failed", failureCode: "rate_limited", replyToMessageId: "m13" },
                { id: "m15", messageId: "m15", roomId: rid, role: "user", text: "你好", sequence: 15, createdAt: now - 10_000 },
                { id: "m16", messageId: "m16", roomId: rid, role: "bot", botId: p.bot.projectId, text: "你好，已恢复正常！", sequence: 16, createdAt: now - 5_000, runStatus: "answered", replyToMessageId: "m15" },
              ],
            };
          }
          if (i === 2) {
            // Genuine unresolved failure to verify error dot + hover card retry action
            return {
              roomId: rid,
              kind: "direct",
              name: p.bot.name,
              directBotId: p.bot.projectId,
              memberBotIds: [p.bot.projectId],
              replyMode: "lead",
              busy: false,
              sequence: 2,
              updatedAt: now - 4_000,
              messages: [
                { id: "e1", messageId: "e1", roomId: rid, role: "user", text: "检查稿件", sequence: 1, createdAt: now - 8_000 },
                { id: "e2", messageId: "e2", roomId: rid, role: "system", botId: p.bot.projectId, text: "连接超时", sequence: 2, createdAt: now - 4_000, runStatus: "failed", failureCode: "offline", replyToMessageId: "e1" },
              ],
            };
          }
          return {
            roomId: rid,
            kind: "direct",
            name: p.bot.name,
            directBotId: p.bot.projectId,
            memberBotIds: [p.bot.projectId],
            replyMode: "lead",
            busy: i === 1,
            sequence: 2,
            updatedAt: now - 4_000 + i,
            messages: [
              { id: rid + "-1", messageId: rid + "-1", roomId: rid, role: "user", text: "同步一下进度", sequence: 1, createdAt: now - 8_000 },
              { id: rid + "-2", messageId: rid + "-2", roomId: rid, role: "bot", botId: p.bot.projectId, text: "已完成最新整理。", sequence: 2, createdAt: now - 4_000, runStatus: "answered" },
            ],
          };
        });
        projectBotStore.set({
          overview: {
            projects,
            totals: { projects: projects.length, working: ${botCount} > 1 ? 1 : 0, needs_you: 0 },
          },
          itemsByProject: {},
          loading: false,
        });
        botCollaborationStore.set({ rooms, needsYou: { items: [], generatedAt: now } });
        assistantStageNavStore.set({ ...assistantStageNavStore.get(), activeAssistantId: "main", dotCardUserCollapsed: false });
      })()`);
      await page.waitFor(`document.querySelector('[data-testid="assistant-quick-rail"]')?.dataset.count === "${botCount + 1}"`);
    };

    const auditStage = async (label: string) => {
      const res = await page.evalJson(`(async () => {
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const card = document.querySelector('#assistant-profile');
        const rail = document.querySelector('[data-testid="assistant-quick-rail"]');
        const ear = document.querySelector('[data-testid="assistant-phone-ear"]');
        const nameEl = card?.querySelector('[data-testid="dot-edit-profile-btn"] strong');
        const statusEl = card?.querySelector('[data-testid="dot-current-status"] .rc-identity-status-text');
        const clipped = [];
        const occluded = [];
        const controls = [...document.querySelectorAll('.v3-assistant-stage button')];
        for (const btn of controls) {
          const r = btn.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const style = getComputedStyle(btn);
          if (style.visibility === 'hidden' || style.opacity === '0') continue;
          const tag = btn.dataset.testid || btn.getAttribute('aria-label') || btn.textContent?.trim().slice(0, 18) || 'btn';
          // Skip buttons scrolled out inside overflow scroll container
          const scrollParent = btn.closest('.aqr-scroll-zone, .v3-dot-card');
          if (scrollParent) {
            const sr = scrollParent.getBoundingClientRect();
            if (r.bottom <= sr.top + 2 || r.top >= sr.bottom - 2) continue;
          }
          if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) {
            clipped.push({ tag, r: [r.left, r.top, r.right, r.bottom] });
            continue;
          }
          const cx = Math.min(innerWidth - 1, Math.max(1, r.left + r.width / 2));
          const cy = Math.min(innerHeight - 1, Math.max(1, r.top + r.height / 2));
          const hit = document.elementFromPoint(cx, cy);
          if (!hit || (hit !== btn && !btn.contains(hit) && !hit.contains(btn))) {
            occluded.push({ tag, hit: hit?.className || hit?.tagName });
          }
        }
        const railR = rail?.getBoundingClientRect();
        const earR = ear?.getBoundingClientRect();
        const activePane = document.querySelector('.assistant-pane-root:not([inert])');
        const proseR = activePane?.querySelector('.asst-prose-body, .bubble.assistant')?.getBoundingClientRect();
        const composerR = activePane?.querySelector('.composer-card')?.getBoundingClientRect();
        const cardR = card?.getBoundingClientRect();
        return {
          cardVisible: Boolean(card && cardR.width > 0),
          cardActiveAssistant: card?.dataset.activeAssistant ?? null,
          nameText: nameEl?.textContent?.trim() ?? '',
          nameTruncated: Boolean(nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1),
          statusText: statusEl?.textContent?.trim() ?? '',
          statusTruncated: Boolean(statusEl && statusEl.scrollWidth > statusEl.clientWidth + 1),
          railVisible: Boolean(rail && railR.width > 0),
          railDensity: rail?.dataset.density ?? null,
          railBelowEar: Boolean(railR && earR && railR.top >= earR.bottom - 1 && Math.abs(railR.left - earR.left) <= 6),
          railInsideViewport: Boolean(railR && railR.bottom <= innerHeight + 1),
          railOverlapsProse: Boolean(railR && ((proseR && proseR.width > 0 && railR.right > proseR.left + 1) || (composerR && composerR.width > 0 && railR.right > composerR.left + 1))),
          clipped,
          occluded,
        };
      })()`);
      assert.equal(res.cardVisible, true, `${label}: Dot card must be visible by default`);
      assert.equal(res.nameTruncated, false, `${label}: Dot card name "${res.nameText}" must NOT truncate`);
      assert.equal(res.statusTruncated, false, `${label}: Dot card status "${res.statusText}" must NOT truncate`);
      assert.equal(res.railVisible, true, `${label}: left quick rail must be visible`);
      assert.equal(res.railBelowEar, true, `${label}: left quick rail must sit cleanly below phone ear`);
      assert.equal(res.railInsideViewport, true, `${label}: left quick rail must not overflow viewport`);
      assert.equal(res.railOverlapsProse, false, `${label}: left quick rail must not overlap chat prose`);
      assert.deepEqual(res.clipped, [], `${label}: clipped controls`);
      assert.deepEqual(res.occluded, [], `${label}: occluded controls`);
      return res;
    };

    // 1. Solo (1 assistant) + Compact (3 assistants) + Scrollable (10 assistants) across 1440x900 & 960x720, Light & Dark
    for (const [w, h] of [[1440, 900], [960, 720]] as const) {
      await page.setViewport(w, h);
      for (const theme of ["light", "dark"] as const) {
        await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);

        await seedRoster(0);
        const solo = await auditStage(`${w}x${h}-${theme}-solo`);
        assert.equal(solo.railDensity, "solo");
        assert.equal(solo.nameText, "小羊");

        await seedRoster(2);
        const compact = await auditStage(`${w}x${h}-${theme}-compact`);
        assert.equal(compact.railDensity, "compact");
        // Verify bot-1 ("测试") no longer shows stale "上次回复失败"!
        const bot1Status = await page.evalJson(`document.querySelector('[data-testid="bot-team-item-bot-1"]')?.innerText || ''`);
        assert.equal(bot1Status.includes("上次回复失败"), false, `recovered bot-1 must NOT show stale failure: ${bot1Status}`);

        await seedRoster(9);
        const many = await auditStage(`${w}x${h}-${theme}-10`);
        assert.equal(many.railDensity, "scrollable");
      }
    }

    // 2. Interactive switching on 10 assistants (1440x900): click bot-1, click scrolled bot-8, hover bot-3 error card, Alt+1 back to main
    await page.setViewport(1440, 900);
    await page.evalJson('document.documentElement.dataset.theme = "light"');
    await seedRoster(9);

    const indYMain = await page.evalJson(`Number(document.querySelector('[data-testid="quick-rail-active-indicator"]')?.dataset.indicatorY ?? -1)`);
    await click("quick-rail-item-bot-1");
    await wait("collab-unified-stage-head");
    const afterBot1 = await auditStage("switch-bot-1");
    assert.equal(afterBot1.cardActiveAssistant, "bot-1");
    assert.equal(afterBot1.nameText, "测试");
    const indYBot1 = await page.evalJson(`Number(document.querySelector('[data-testid="quick-rail-active-indicator"]')?.dataset.indicatorY ?? -1)`);
    assert.ok(indYBot1 > indYMain, `spring indicator must move downward from ${indYMain} to ${indYBot1}`);

    // Scroll to 8th specialist (bot-8) and switch
    await page.evalJson(`document.querySelector('[data-testid="quick-rail-item-bot-8"]')?.scrollIntoView({ block: "center", behavior: "instant" })`);
    await click("quick-rail-item-bot-8");
    await page.waitFor(`document.querySelector('#assistant-profile')?.dataset.activeAssistant === "bot-8"`);
    const afterBot8 = await auditStage("switch-bot-8");
    assert.equal(afterBot8.nameText, "巡检");

    // Keyboard Alt+1 returns cleanly to main assistant
    await page.evalJson(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", code: "Digit1", altKey: true, bubbles: true, cancelable: true }))`);
    await page.waitFor(`document.querySelector('#assistant-profile')?.dataset.activeAssistant === "main"`);

    // Hover bot-3 (genuine unresolved error) -> portal hover nameplate card appears strictly inside viewport with retry button
    const bot3Pos = await page.evalJson(`(() => {
      const el = document.querySelector('[data-testid="quick-rail-item-bot-3"]');
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bot3Pos.x, y: bot3Pos.y });
    await wait("quick-rail-hover-card");
    const hoverAudit = await page.evalJson(`(() => {
      const card = document.querySelector('[data-testid="quick-rail-hover-card"]');
      const r = card.getBoundingClientRect();
      return {
        inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
        hasRetry: Boolean(card.querySelector('[data-testid="quick-rail-hover-retry-btn"]')),
        text: card.innerText,
      };
    })()`);
    assert.equal(hoverAudit.inside, true, "portal hover card must stay inside viewport");
    assert.equal(hoverAudit.hasRetry, true, "error assistant hover card must expose 1-click retry");
    assert.ok(hoverAudit.text.includes("设计"));

    // Reversible Dot card close & reopen
    await click("dot-card-close-btn");
    await page.waitFor('!document.querySelector("#assistant-profile")');
    await click("assistant-profile-toggle");
    await wait("assistant-dot-companion-card");

    // Phone dock opens -> left quick rail yields cleanly (zero overlap); closes -> rail returns
    await click("assistant-phone-ear");
    await wait("assistant-phone-dock");
    assert.equal(await page.evalJson(`Boolean(document.querySelector('[data-testid="assistant-quick-rail"]'))`), false);
    await click("assistant-phone-collapse-btn");
    await wait("assistant-quick-rail");

    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});

const h5Entry = String.raw`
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
  settingsStore.set({ server: DEMO_URL, deviceId: "h5-viewer" });
  assistantConfigStore.set({ loaded: true, config: mockApi.configView() });
  const now = Date.now();
  assistantStore.set({ loaded: true, busy: false, items: [{ id: "m1", role: "assistant", text: "嗨，有什么可以帮你？", ts: now }] });
  projectBotStore.set({
    overview: {
      projects: [
        { bot: { projectId: "h5-bot-1", name: "测试", specialty: "专项测试", roleKind: "specialist", avatarId: "otter-qa", createdAt: now - 5000, updatedAt: now }, counts: {}, latestUpdatedAt: now },
        { bot: { projectId: "h5-bot-2", name: "设计", specialty: "视觉打磨", roleKind: "specialist", avatarId: "fox-design", createdAt: now - 4000, updatedAt: now }, counts: { working: 1 }, latestUpdatedAt: now },
      ],
      totals: { projects: 2, working: 1, needs_you: 0 },
    },
    itemsByProject: {},
    loading: false,
  });
  botCollaborationStore.set({
    rooms: [
      { roomId: "h5-room-1", kind: "direct", name: "测试", directBotId: "h5-bot-1", memberBotIds: ["h5-bot-1"], replyMode: "lead", busy: false, sequence: 1, updatedAt: now, messages: [{ id: "x1", messageId: "x1", roomId: "h5-room-1", role: "bot", botId: "h5-bot-1", text: "测试助理已就位。", sequence: 1, createdAt: now }] },
      { roomId: "h5-room-2", kind: "direct", name: "设计", directBotId: "h5-bot-2", memberBotIds: ["h5-bot-2"], replyMode: "lead", busy: true, sequence: 1, updatedAt: now, messages: [] },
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

test("real browser H5 (390x844): compact multi-assistant switcher strip switches smoothly in Light & Dark", async (t) => {
  await runRendererProbe(t, { entry: h5Entry, entries: ["src/mobile/ExperimentalAssistantHubWeb.tsx"] }, async (page) => {
    await page.setViewport(390, 844);
    await page.evalJson("run()");
    for (const theme of ["light", "dark"] as const) {
      await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
      await page.waitFor(`Boolean(document.querySelector('[data-testid="experimental-web-assistant-strip"]'))`);
      const click = async (id: string) => {
        const pt = await page.evalJson(`(() => {
          const el = document.querySelector('[data-testid="${id}"]');
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, ok: r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
        })()`);
        assert.equal(pt.ok, true, `${theme}: ${id} must be unclipped and clickable`);
        for (const type of ["mousePressed", "mouseReleased"]) {
          await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
      };
      await click("exp-web-quick-switch-h5-bot-1");
      await page.waitFor(`document.querySelector('[data-testid="exp-web-quick-switch-h5-bot-1"]')?.getAttribute("aria-current") === "page"`);
      await click("exp-web-quick-switch-main");
      await page.waitFor(`document.querySelector('[data-testid="exp-web-quick-switch-main"]')?.getAttribute("aria-current") === "page"`);
    }
    assert.deepEqual(page.pageErrors, []);
    assert.deepEqual(page.consoleErrors, []);
  });
});
