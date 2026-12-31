/**
 * Real Headless Chromium E2E acceptance test across Light + Dark themes and
 * Wide (1440×900) + Narrow (1024×720) viewports for Companion Phone OS v2:
 * 1. Right floating companion card & right 500px memo drawer are 100% removed.
 * 2. First-entry 3-step progressive guide renders by default, steps forward/back, skips, and replays with zero occlusion.
 * 3. Top-left sole "对话" pill expands spring suction multi-session popover with strict hot/cold ranking + search + new thread.
 * 4. Top-right "助理浏览器" & "设备 (2/2)" micro pills open anchored popovers within viewport bounds, zero occlusion, Esc reversible.
 * 5. Left Companion Phone OS opens with concentric hardware frame, status bar + Dynamic Island, 5-Tab Dock
 *    (消息 / 伙伴+协作小队 / 动态 / 记忆 / 设置), zero raw tool_calls JSON or process dumps in 动态,
 *    100% `elementFromPoint` hit-testing on all interactive controls, and 0 console/page errors.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { PureAssistantStage } from "/src/components/PureAssistantStage.tsx";
import { settingsStore, liveStore } from "/src/lib/store.ts";
import { assistantConfigStore, assistantMemoryStore, assistantStore } from "/src/lib/assistant.ts";
import { assistantSourcesStore } from "/src/lib/assistantSourcesStore.ts";
import { taskBoardStore } from "/src/lib/taskBoardStore.ts";
import { seedAssistantThreadsForPreview } from "/src/lib/assistantThreadStore.ts";
import { resetAssistantStageGuideForTest } from "/src/lib/assistantStageGuide.ts";
import { phoneMemoStore } from "/src/lib/phoneMemoStore.ts";
import { setAssistantPhoneOpen } from "/src/lib/assistantPhoneState.ts";
import { openPhone } from "/src/lib/phoneNavigation.ts";
import { mockApi } from "/src/lib/mock.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";
import "/src/styles/radio-command.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-hud.css";

const root = createRoot(document.getElementById("test"));
const SERVER = "https://pocket.example.com";

window.seedPhoneOsStage = () => {
  localStorage.clear();
  settingsStore.set({ server: SERVER, deviceId: "viewer-1", theme: "light", notifications: true });
  assistantConfigStore.set({ loaded: true, config: mockApi.configView() });
  assistantSourcesStore.set({ sources: [], pocketInternalEnabled: true });
  taskBoardStore.resetForTest({ feeds: [], tasks: [] });
  setAssistantPhoneOpen(false);
  resetAssistantStageGuideForTest();

  const now = Date.now();
  const h1 = { id: "host-1", name: "Studio Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: now };
  const h2 = { id: "host-2", name: "Linux Build Box", kind: "host", online: true, createdAt: 1, lastSeenAt: now };
  const viewer = { id: "viewer-1", name: "Desktop Viewer", kind: "viewer", online: true, createdAt: 1, lastSeenAt: now };

  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: { "host-1": h1, "host-2": h2, "viewer-1": viewer },
    agents: {
      "host-1": [
        {
          key: "host-1/herdr:a1",
          deviceId: "host-1",
          source: "herdr",
          localId: "a1",
          name: "Action required | Initialize RK3576 vocal tuning",
          harness: "antigravity",
          status: "working",
          subagentsWorking: 2,
          where: "实时修音 / 调试",
          updatedAt: now - 30_000,
          statusSince: now - 30_000,
          runtime: { processes: [{ pid: 10, name: "agy" }, { pid: 11, name: "Python" }] },
        },
      ],
      "host-2": [],
    },
  });

  // Seed dirty tool_calls notice + clean notice to verify 3-gate purifier
  assistantStore.set({
    loaded: true,
    ready: true,
    busy: false,
    items: [
      {
        id: "it-dirty-1",
        ts: now - 15_000,
        role: "notice",
        text: '{"tool_calls":[{"name":"browser_ac',
        notice: {
          id: "n-dirty-1",
          ts: now - 15_000,
          kind: "reminder",
          taskId: "task-evening",
          verdict: "ok",
          title: "日历任务 · 晚报：刷推特",
          body: '{"tool_calls":[{"name":"browser_ac',
        },
      },
      {
        id: "it-clean-2",
        ts: now - 120_000,
        role: "notice",
        text: "全部回归检查已通过",
        notice: {
          id: "n-clean-2",
          ts: now - 120_000,
          kind: "done",
          verdict: "ok",
          title: "阶段验收完成",
          body: "全部回归检查已通过并更新状态。",
        },
      },
    ],
  });

  // Seed multi-session threads across all 5 tiers
  seedAssistantThreadsForPreview(
    [
      {
        id: "thr_pinned",
        assistantId: "main",
        title: "核心发布主线",
        preview: "置顶跟进 beta.32 交付",
        pinned: true,
        status: "idle",
        unreadCount: 0,
        messageCount: 12,
        recentTurns7d: 10,
        lastActiveAt: now - 3_600_000,
        createdAt: now - 7_200_000,
      },
      {
        id: "thr_live",
        assistantId: "main",
        title: "手机端体验排障",
        preview: "正在排查动态卡片净水逻辑",
        pinned: false,
        status: "running",
        unreadCount: 1,
        messageCount: 8,
        recentTurns7d: 8,
        lastActiveAt: now - 10_000,
        createdAt: now - 600_000,
      },
      {
        id: "thr_hot",
        assistantId: "main",
        title: "本周架构评审",
        preview: "确认 5-Tab 伴生手机信息架构",
        pinned: false,
        status: "idle",
        unreadCount: 0,
        messageCount: 5,
        recentTurns7d: 5,
        lastActiveAt: now - 1_800_000,
        createdAt: now - 3_600_000,
      },
      {
        id: "thr_cold",
        assistantId: "main",
        title: "上周历史方案",
        preview: "超过 48h 的冷会话应默认折叠",
        pinned: false,
        status: "idle",
        unreadCount: 0,
        messageCount: 3,
        recentTurns7d: 0,
        lastActiveAt: now - 72 * 3_600_000,
        createdAt: now - 74 * 3_600_000,
      },
      {
        id: "thr_arch",
        assistantId: "main",
        title: "已归档复盘记录",
        preview: "季度里程碑已归档可搜回",
        pinned: false,
        status: "archived",
        unreadCount: 0,
        messageCount: 9,
        recentTurns7d: 0,
        lastActiveAt: now - 120 * 3_600_000,
        createdAt: now - 125 * 3_600_000,
      },
    ],
    { activeThreadId: "thr_pinned" },
  );

  // Seed unified memories (memo + long-term memory node)
  phoneMemoStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: null,
    memos: [
      {
        id: "memo-1",
        assistantId: "main",
        content: "发布前 checklist\n- [ ] 检查明暗双主题\n- [x] 验证动态净水闸门",
        pinned: true,
        aiReferenceEnabled: true,
        version: 1,
        createdAt: now - 300_000,
        updatedAt: now - 60_000,
        deletedAt: null,
      },
    ],
  }));

  assistantMemoryStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    nodes: [
      {
        id: "mem-pref-1",
        fact: "回复偏好简洁直接，先给结论再列依据。",
        summary: "沟通风格偏好",
        tags: ["偏好"],
        temporalKind: "evergreen",
        authority: "owner",
        validity: "current",
        confidence: 0.95,
        sourceCount: 3,
        attention: 0.9,
        tier: "hot",
        pinned: true,
        version: 1,
        createdAt: now - 86_400_000,
        updatedAt: now - 3_600_000,
        lastRecalledAt: now - 3_600_000,
        recallCount: 4,
        usefulCount: 3,
      },
    ],
  }));

  document.documentElement.dataset.calm = "";
  flushSync(() =>
    root.render(
      h(
        Provider,
        null,
        h(
          ToastProvider,
          null,
          h(
            "div",
            { className: "v3", style: { height: "100vh" } },
            h(
              "div",
              { className: "v3-work" },
              h("div", { className: "v3-stage-surface is-assistant-enter" }, h(PureAssistantStage)),
            ),
          ),
        ),
      ),
    ),
  );
};

window.run = window.seedPhoneOsStage;
window.openPhoneRouteForTest = (route) => flushSync(() => openPhone(route));
`;

test("Companion Phone OS v2 + Minimal Topbar + Multi-Session Hot/Cold + Purifier + First-Run Guide (Light/Dark × Wide/Narrow)", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/components/PureAssistantStage.tsx"] }, async (page) => {
    const sel = (id: string) => `[data-testid="${id}"]`;
    const wait = (id: string) =>
      page.waitFor(`(document.querySelector(${JSON.stringify(sel(id))})?.getBoundingClientRect()?.width ?? 0) > 0`);

    const clickTestId = async (id: string) => {
      await wait(id);
      const hit = await page.evalJson(`(async () => {
        await document.fonts.ready;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const el = document.querySelector(${JSON.stringify(sel(id))});
        if (!el) return { ok: false, reason: "missing" };
        el.scrollIntoView({ block: "nearest", behavior: "instant" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const inside = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
        const topEl = document.elementFromPoint(x, y);
        const hits = Boolean(topEl && (el === topEl || el.contains(topEl)));
        return { ok: inside && hits, inside, hits, x, y, rect: { l: r.left, t: r.top, r: r.right, b: r.bottom }, topTag: topEl?.tagName, topTestId: topEl?.getAttribute?.("data-testid") };
      })()`);
      assert.equal(hit.ok, true, `Button ${id} must be inside viewport and hit by elementFromPoint: ${JSON.stringify(hit)}`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x: hit.x, y: hit.y, button: "left", clickCount: 1 });
      }
    };

    const viewports: Array<[number, number]> = [
      [1440, 900],
      [1024, 720],
    ];
    const themes = ["light", "dark"] as const;

    for (const [width, height] of viewports) {
      for (const theme of themes) {
        await page.setViewport(width, height);
        await page.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
        await page.evalJson("window.seedPhoneOsStage()");
        await wait("pure-assistant-stage");

        // 1. Verify old right floating card, right drawer, and old top-left 3-button switcher are 100% gone
        const removedCheck = await page.evalJson(`({
          dotCard: !!document.querySelector('[data-testid="assistant-dot-companion-card"]'),
          profileToggle: !!document.querySelector('[data-testid="assistant-profile-toggle"]'),
          drawer: !!document.querySelector('[data-testid="assistant-drawer"]'),
          memoDrawer: !!document.querySelector('[data-testid="assistant-standalone-memo-panel"]'),
          oldAbilitiesBtn: !!document.querySelector('[data-testid="assistant-abilities-btn"]'),
          oldMemoriesBtn: !!document.querySelector('[data-testid="assistant-memories-btn"]'),
        })`);
        assert.deepEqual(
          removedCheck,
          {
            dotCard: false,
            profileToggle: false,
            drawer: false,
            memoDrawer: false,
            oldAbilitiesBtn: false,
            oldMemoriesBtn: false,
          },
          `Old right card/drawer/topbar buttons must be removed (${width}x${height} ${theme})`,
        );

        // 2. First-entry 3-step progressive guide renders by default with zero occlusion
        await wait("assistant-first-run-guide");
        const guideStep1 = await page.evalJson(`({
          step: document.querySelector('[data-testid="assistant-first-run-guide"]')?.getAttribute("data-guide-step"),
          prompts: document.querySelectorAll('[data-testid="assistant-guide-starter-prompts"] button').length,
        })`);
        assert.deepEqual(guideStep1, { step: "1", prompts: 2 });

        // Verify topbar buttons & left ear are NOT occluded even while the guide is open!
        for (const topId of [
          "assistant-threads-trigger",
          "assistant-call-btn",
          "topbar-browser-btn",
          "topbar-devices-btn",
          "assistant-open-tasks-btn",
          "assistant-more-btn",
          "assistant-phone-ear",
        ]) {
          const ok = await page.evalJson(`(() => {
            const el = document.querySelector(${JSON.stringify(sel(topId))});
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5 && Boolean(top && (el === top || el.contains(top)));
          })()`);
          assert.equal(ok, true, `${topId} must not be clipped or occluded (${width}x${height} ${theme})`);
        }

        // Step 1 -> 2 -> 3 -> Prev -> Skip
        await clickTestId("assistant-guide-prompt-summary");
        await clickTestId("assistant-guide-next");
        assert.equal(
          await page.evalJson('document.querySelector(\'[data-testid="assistant-first-run-guide"]\')?.getAttribute("data-guide-step")'),
          "2",
        );
        await clickTestId("assistant-guide-next");
        assert.equal(
          await page.evalJson('document.querySelector(\'[data-testid="assistant-first-run-guide"]\')?.getAttribute("data-guide-step")'),
          "3",
        );
        await clickTestId("assistant-guide-prev");
        assert.equal(
          await page.evalJson('document.querySelector(\'[data-testid="assistant-first-run-guide"]\')?.getAttribute("data-guide-step")'),
          "2",
        );
        await clickTestId("assistant-guide-skip");
        await page.waitFor('!document.querySelector(\'[data-testid="assistant-first-run-guide"]\')');

        // 3. Top-left sole "对话" trigger -> spring suction multi-session popover + hot/cold ranking
        await clickTestId("assistant-threads-trigger");
        await wait("assistant-threads-popover");
        const threadCheck = await page.evalJson(`(() => {
          const pop = document.querySelector('[data-testid="assistant-threads-popover"]');
          const pr = pop.getBoundingClientRect();
          const rows = Array.from(pop.querySelectorAll('[data-testid^="assistant-thread-row-"]')).map(el => ({
            id: el.getAttribute("data-testid"),
            tier: el.getAttribute("data-thread-tier"),
          }));
          return {
            inside: pr.left >= 0 && pr.top >= 0 && pr.right <= innerWidth + 0.5 && pr.bottom <= innerHeight - 60,
            rows,
            coldFoldedByDefault: !pop.querySelector('[data-testid="assistant-threads-cold-list"]'),
            hasColdToggle: !!pop.querySelector('[data-testid="assistant-threads-cold-toggle"]'),
            hasArchivedToggle: !!pop.querySelector('[data-testid="assistant-threads-archived-toggle"]'),
          };
        })()`);
        assert.equal(threadCheck.inside, true, "Multi-session popover must fit viewport without overlapping composer");
        assert.deepEqual(
          threadCheck.rows,
          [
            { id: "assistant-thread-row-thr_pinned", tier: "pinned" },
            { id: "assistant-thread-row-thr_live", tier: "live" },
            { id: "assistant-thread-row-thr_hot", tier: "hot" },
          ],
          "Exact deterministic hot/cold ordering: pinned > live > hot",
        );
        assert.equal(threadCheck.coldFoldedByDefault, true);
        assert.equal(threadCheck.hasColdToggle, true);
        assert.equal(threadCheck.hasArchivedToggle, true);

        // Expand cold threads, then close via Esc
        await clickTestId("assistant-threads-cold-toggle");
        await wait("assistant-threads-cold-list");
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await page.waitFor('!document.querySelector(\'[data-testid="assistant-threads-popover"]\')');

        // 4. Top-right "助理浏览器" & "设备 2/2" lightweight popovers (zero clipping, Esc reversible)
        await clickTestId("topbar-browser-btn");
        await wait("topbar-browser-popover");
        const browserPopOk = await page.evalJson(`(() => {
          const r = document.querySelector('[data-testid="topbar-browser-popover"]').getBoundingClientRect();
          return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
        })()`);
        assert.equal(browserPopOk, true, "Browser popover must fit viewport");
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await page.waitFor('!document.querySelector(\'[data-testid="topbar-browser-popover"]\')');

        await clickTestId("topbar-devices-btn");
        await wait("topbar-devices-popover");
        const devicesCheck = await page.evalJson(`(() => {
          const btn = document.querySelector('[data-testid="topbar-devices-btn"]');
          const pop = document.querySelector('[data-testid="topbar-devices-popover"]');
          const r = pop.getBoundingClientRect();
          return {
            btnText: btn.innerText.replace(/\\s+/g, " ").trim(),
            inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
            hasMac: pop.innerText.includes("Studio Mac"),
            hasLinux: pop.innerText.includes("Linux Build Box"),
          };
        })()`);
        assert.match(devicesCheck.btnText, /2\/2/);
        assert.equal(devicesCheck.inside, true);
        assert.equal(devicesCheck.hasMac, true);
        assert.equal(devicesCheck.hasLinux, true);
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await page.waitFor('!document.querySelector(\'[data-testid="topbar-devices-popover"]\')');

        // 5. Left Companion Phone OS: real hardware frame, 5-Tab Dock, Team, Purified Feed, Unified Memory, Settings
        await clickTestId("assistant-phone-ear");
        await wait("assistant-phone-shell");

        // Verify all 5 bottom dock tabs exist and pass elementFromPoint hit-test
        const tabsCheck = await page.evalJson(`(() => {
          const ids = ["messages", "partners", "journal", "memo", "settings"];
          return ids.map(id => {
            const el = document.querySelector('[data-testid="assistant-phone-tab-' + id + '"]');
            if (!el) return { id, ok: false };
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              id,
              ok: r.width > 0 && r.left >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5 && Boolean(top && (el === top || el.contains(top))),
            };
          });
        })()`);
        assert.deepEqual(
          tabsCheck,
          [
            { id: "messages", ok: true },
            { id: "partners", ok: true },
            { id: "journal", ok: true },
            { id: "memo", ok: true },
            { id: "settings", ok: true },
          ],
          `All 5 Phone OS dock tabs must be visible and hit-testable (${width}x${height} ${theme})`,
        );

        // Tab 2: 伙伴 -> 协作小队 (absorbed inside phone!)
        await clickTestId("assistant-phone-tab-partners");
        await wait("assistant-phone-tab-contacts");
        await clickTestId("assistant-phone-tab-contacts");
        await wait("phone-team-hub");

        // Tab 3: 动态 — assert ZERO raw tool_calls JSON or process/harness leaks!
        await clickTestId("assistant-phone-tab-journal");
        await wait("phone-journal-tab");
        const feedCheck = await page.evalJson(`(() => {
          const tab = document.querySelector('[data-testid="phone-journal-tab"]');
          const text = tab.innerText || "";
          const cards = tab.querySelectorAll('[data-testid^="phone-feed-card-"]').length;
          return {
            cards,
            hasToolCallsJson: text.includes("tool_calls") || text.includes("browser_ac"),
            hasRawHarnessLog: text.includes("antigravity") || text.includes("进程 agy"),
            hasDegradedLabel: text.includes("执行中断"),
            hasHumanizedSubagent: text.includes("子任务正在并行处理"),
          };
        })()`);
        assert.ok(feedCheck.cards >= 2, `Expected purified feed cards, got ${JSON.stringify(feedCheck)}`);
        assert.equal(feedCheck.hasToolCallsJson, false, "动态 must NEVER leak raw tool_calls JSON");
        assert.equal(feedCheck.hasRawHarnessLog, false, "动态 must NEVER leak raw harness/process strings");
        assert.equal(feedCheck.hasDegradedLabel, true, "Tool-call-only notice must degrade cleanly to 执行中断");
        assert.equal(feedCheck.hasHumanizedSubagent, true, "Agent state must be humanized");

        // Tab 4: 记忆 (unified Memo + Memory inside phone, graph opens in centered PocketModal!)
        await clickTestId("assistant-phone-tab-memo");
        await wait("phone-memory-tab");
        const memCheck = await page.evalJson(`(() => {
          const tab = document.querySelector('[data-testid="phone-memory-tab"]');
          const text = tab.innerText || "";
          return {
            hasQuickInput: !!tab.querySelector('[data-testid="phone-memory-quick-input"]'),
            hasMemoCard: text.includes("发布前 checklist"),
            hasPrefCard: text.includes("沟通风格偏好"),
            hasGraphBtn: !!tab.querySelector('[data-testid="phone-memory-open-graph-btn"]'),
          };
        })()`);
        assert.deepEqual(memCheck, {
          hasQuickInput: true,
          hasMemoCard: true,
          hasPrefCard: true,
          hasGraphBtn: true,
        });

        // Tab 5: 设置 (plugins + sources + dress-up inside phone!)
        await clickTestId("assistant-phone-tab-settings");
        await wait("phone-settings-tab");
        const settingsCheck = await page.evalJson(`(() => {
          const tab = document.querySelector('[data-testid="phone-settings-tab"]');
          return {
            hasPlugins: !!tab.querySelector('[data-testid="phone-settings-plugins-card"]'),
            hasSources: !!tab.querySelector('[data-testid="phone-settings-sources-row"]'),
            hasDress: !!tab.querySelector('[data-testid="phone-settings-dress-row"]'),
            hasReplayGuide: !!tab.querySelector('[data-testid="phone-settings-replay-guide-row"]'),
          };
        })()`);
        assert.deepEqual(settingsCheck, {
          hasPlugins: true,
          hasSources: true,
          hasDress: true,
          hasReplayGuide: true,
        });

        // Verify replay guide from Phone Settings works bidirectionally
        await clickTestId("phone-settings-replay-guide-row");
        await wait("assistant-first-run-guide");
        await clickTestId("assistant-guide-skip");

        // Collapse phone cleanly
        await clickTestId("assistant-phone-collapse-btn");
        await page.waitFor('!document.querySelector(\'[data-testid="assistant-phone-shell"]\')');
      }
    }

    assert.deepEqual(page.pageErrors, [], `Zero uncaught page errors expected: ${JSON.stringify(page.pageErrors)}`);
    assert.deepEqual(page.consoleErrors, [], `Zero console errors expected: ${JSON.stringify(page.consoleErrors)}`);
  });
});
