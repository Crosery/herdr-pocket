/**
 * Real Headless Chromium E2E acceptance test for Companion Phone Unified Memory ("记忆") Tab
 * across 1440×900 & 1024×720 × Light & Dark themes:
 * - Verifies unified Tier-1「常驻核心」(with live token budget meter) + Tier-2「按需召回」layout.
 * - Verifies real-time search, streamlined category filter chips (`全部 / 常驻核心 / 偏好 / 项目 / 备忘`),
 *   `+ 记一条` categorized creation, 1-tap Pin/Unpin between Core & Recall, inline edit & save,
 *   and delete — all with zero split memo/memory wording, zero Emoji, zero clipping,
 *   100% `elementFromPoint` hit-test pass, and 0 console/page errors.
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
import { skipAssistantStageGuide } from "/src/lib/assistantStageGuide.ts";
import { phoneMemoStore } from "/src/lib/phoneMemoStore.ts";
import { setAssistantPhoneOpen } from "/src/lib/assistantPhoneState.ts";
import { openPhone } from "/src/lib/phoneNavigation.ts";
import { unifiedMemoryStore } from "/src/lib/unifiedMemoryClient.ts";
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

let mountSeq = 0;

window.seedUnifiedMemoryPhone = () => {
  mountSeq += 1;
  localStorage.clear();
  settingsStore.set({ server: SERVER, deviceId: "viewer-1", theme: "light", notifications: true });
  assistantConfigStore.set({ loaded: true, config: mockApi.configView() });
  assistantSourcesStore.set({ sources: [], pocketInternalEnabled: true });
  taskBoardStore.resetForTest({ feeds: [], tasks: [] });
  unifiedMemoryStore.set({
    scopeKey: "",
    serverBacked: false,
    items: [],
    searchQuery: "",
    searchHits: null,
    searchQueryMs: null,
    searching: false,
    loading: false,
    revision: 0,
    error: null,
  });
  skipAssistantStageGuide();

  const now = Date.now();
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: { "viewer-1": { id: "viewer-1", name: "Desktop Viewer", kind: "viewer", online: true, createdAt: 1, lastSeenAt: now } },
    agents: {},
  });
  assistantStore.set({ loaded: true, ready: true, busy: false, items: [] });

  phoneMemoStore.set((prev) => ({
    ...prev,
    loaded: true,
    loading: false,
    error: null,
    memos: [
      {
        id: "memo-check-1",
        assistantId: "main",
        content: "发版前备忘清单\n- [ ] 检查双主题对比度\n- [x] 验证统一记忆检索",
        title: "发版前备忘清单",
        pinned: false,
        aiReferenceEnabled: true,
        aiScope: "assistant",
        version: 1,
        previousVersions: [],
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
        id: "mem-core-pref",
        fact: "回复偏好简洁直接，先给结论再附关键证据。",
        summary: "沟通风格偏好",
        category: "偏好",
        tags: ["偏好", "沟通"],
        temporalKind: "stable_preference",
        authority: "owner",
        validity: "current",
        confidence: 0.96,
        sourceCount: 3,
        attention: 0.92,
        tier: "hot",
        pinned: true,
        version: 1,
        createdAt: now - 86_400_000,
        updatedAt: now - 3_600_000,
        lastRecalledAt: now - 1_800_000,
        recallCount: 5,
        usefulCount: 4,
        sources: [{ kind: "manual", excerpt: "沟通风格偏好", at: now - 86_400_000 }],
      },
      {
        id: "mem-auto-proj",
        fact: "常规版本迭代先发预发布通道，通过全量门禁再发布正式版。",
        summary: "发布通道决策",
        category: "项目",
        tags: ["项目", "发布"],
        temporalKind: "understanding",
        authority: "assistant",
        validity: "current",
        confidence: 0.88,
        sourceCount: 2,
        attention: 0.72,
        tier: "warm",
        pinned: false,
        version: 1,
        createdAt: now - 43_200_000,
        updatedAt: now - 7_200_000,
        lastRecalledAt: now - 3_600_000,
        recallCount: 2,
        usefulCount: 2,
        sources: [{ kind: "chat", excerpt: "发布通道决策", at: now - 43_200_000 }],
      },
    ],
  }));

  setAssistantPhoneOpen(true);
  openPhone("memo");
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
              h("div", { className: "v3-stage-surface is-assistant-enter" }, h(PureAssistantStage, { key: mountSeq })),
            ),
          ),
        ),
      ),
    ),
  );
};

window.run = window.seedUnifiedMemoryPhone;
`;

test("Companion Phone Unified Memory Tab E2E (1440x900 & 1024x720 × Light/Dark, 0 clipping/occlusion/errors)", async (t) => {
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
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const inside = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
        const topEl = document.elementFromPoint(x, y);
        const hits = Boolean(topEl && (el === topEl || el.contains(topEl)));
        return { ok: inside && hits, inside, hits, x, y, topTag: topEl?.tagName, topTestId: topEl?.getAttribute?.("data-testid") };
      })()`);
      assert.equal(hit.ok, true, `Control ${id} must not be clipped or occluded: ${JSON.stringify(hit)}`);
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x: hit.x, y: hit.y, button: "left", clickCount: 1 });
      }
    };

    const setInputValue = async (id: string, value: string) => {
      await clickTestId(id);
      await page.evalJson(`(() => {
        const el = document.querySelector(${JSON.stringify(sel(id))});
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
        setter.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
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
        await page.evalJson("window.seedUnifiedMemoryPhone()");
        await wait("phone-memory-tab");

        // 1. Assert unified structure, zero split wording, zero Emoji, zero clipping inside phone screen
        const initial = await page.evalJson(`(() => {
          const tab = document.querySelector('[data-testid="phone-memory-tab"]');
          const screenRect = tab.getBoundingClientRect();
          const text = tab.innerText || "";
          const coreBudgetText = tab.querySelector('[data-testid="phone-memory-core-budget"]')?.textContent?.trim() || "";
          const coreCount = tab.querySelectorAll('[data-testid="phone-memory-core-section"] [data-testid^="phone-memory-card-"]').length;
          const recallCount = tab.querySelectorAll('[data-testid="phone-memory-recall-section"] [data-testid^="phone-memory-card-"]').length;
          const filters = ["all", "core", "preference", "project", "memo"].map((fid) => {
            const el = tab.querySelector('[data-testid="phone-memory-filter-' + fid + '"]');
            if (!el) return { fid, ok: false };
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              fid,
              ok: r.width > 0 && r.left >= screenRect.left - 0.5 && r.right <= screenRect.right + 0.5 && r.right <= innerWidth + 0.5 && Boolean(top && (el === top || el.contains(top))),
            };
          });
          const hasEmoji = /\\p{Extended_Pictographic}/u.test(text);
          const hasSplitCopy = text.includes("随手记管理") || text.includes("编辑随手记") || text.includes("管理随手记");
          return {
            coreBudgetText,
            coreCount,
            recallCount,
            hasManualOrigin: text.includes("手动"),
            hasAutoOrigin: text.includes("自动"),
            hasRecallStat: text.includes("召回 5"),
            hasEmoji,
            hasSplitCopy,
            filtersOk: filters.every((f) => f.ok),
            filters,
          };
        })()`);
        assert.equal(initial.coreCount, 1, `Expected 1 Tier-1 Core item (${width}x${height} ${theme})`);
        assert.equal(initial.recallCount, 2, `Expected 2 Tier-2 Recall items (${width}x${height} ${theme})`);
        assert.match(initial.coreBudgetText, /^\d+\s*\/\s*1500\s*tok$/);
        assert.equal(initial.hasManualOrigin, true);
        assert.equal(initial.hasAutoOrigin, true);
        assert.equal(initial.hasRecallStat, true);
        assert.equal(initial.hasEmoji, false, "Unified Memory Tab must contain 0 Emoji");
        assert.equal(initial.hasSplitCopy, false, "Unified Memory Tab must contain 0 split memo/memory wording");
        assert.equal(initial.filtersOk, true, `All 5 filter chips must fit without clipping/occlusion: ${JSON.stringify(initial.filters)}`);

        // 2. Create a categorized project memory via "+ 记一条"
        await clickTestId("phone-memory-new-btn");
        await wait("phone-memory-composer-options");
        await clickTestId("phone-memory-create-cat-project");
        await setInputValue("phone-memory-quick-input", "混合记忆检索采用双层结构");
        await clickTestId("phone-memory-quick-save");
        await page.waitFor(`document.querySelector('[data-testid="phone-memory-tab"]').innerText.includes("混合记忆检索采用双层结构")`);

        // Locate newly created card id
        const newId = await page.evalJson(`(() => {
          const cards = Array.from(document.querySelectorAll('[data-testid^="phone-memory-card-"]'));
          const found = cards.find((c) => (c.innerText || "").includes("混合记忆检索采用双层结构"));
          return found ? found.getAttribute("data-testid").replace("phone-memory-card-", "") : null;
        })()`);
        assert.ok(newId, "Newly created memory card must be rendered");

        // 3. Pin new item -> moves from Tier-2 Recall to Tier-1 Core and increases token budget
        const budgetBeforePin = await page.evalJson(`parseInt(document.querySelector('[data-testid="phone-memory-core-budget"]').textContent, 10)`);
        await clickTestId(`phone-memory-pin-${newId}`);
        await page.waitFor(`document.querySelector('[data-testid="phone-memory-card-${newId}"]')?.getAttribute("data-memory-tier") === "core"`);
        const budgetAfterPin = await page.evalJson(`parseInt(document.querySelector('[data-testid="phone-memory-core-budget"]').textContent, 10)`);
        assert.ok(budgetAfterPin > budgetBeforePin, `Token budget must grow on pin (${budgetBeforePin} -> ${budgetAfterPin})`);

        // 4. Unpin -> moves cleanly back to Tier-2 Recall
        await clickTestId(`phone-memory-pin-${newId}`);
        await page.waitFor(`document.querySelector('[data-testid="phone-memory-card-${newId}"]')?.getAttribute("data-memory-tier") === "recall"`);

        // 5. Real-time search filters down & clear restores
        await setInputValue("phone-memory-search-input", "双层结构");
        await page.waitFor(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length === 1`);
        await clickTestId("phone-memory-search-clear");
        await page.waitFor(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length === 4`);

        // 6. Category filter chips narrow results cleanly
        await clickTestId("phone-memory-filter-core");
        await page.waitFor(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length === 1`);
        await clickTestId("phone-memory-filter-memo");
        await page.waitFor(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length === 1`);
        await clickTestId("phone-memory-filter-all");
        await page.waitFor(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length === 4`);

        // 7. Inline edit & save updates content in place
        await clickTestId(`phone-memory-edit-${newId}`);
        await wait(`phone-memory-edit-input-${newId}`);
        await setInputValue(`phone-memory-edit-input-${newId}`, "混合记忆检索采用双层核心加按需召回");
        await clickTestId(`phone-memory-edit-save-${newId}`);
        await page.waitFor(`document.querySelector('[data-testid="phone-memory-card-${newId}"]')?.innerText.includes("双层核心加按需召回")`);

        // 8. Delete removes card cleanly
        await clickTestId(`phone-memory-delete-${newId}`);
        await page.waitFor(`!document.querySelector('[data-testid="phone-memory-card-${newId}"]')`);
        const finalCount = await page.evalJson(`document.querySelectorAll('[data-testid^="phone-memory-card-"]').length`);
        assert.equal(finalCount, 3);
      }
    }

    assert.deepEqual(page.pageErrors, [], `Expected 0 pageErrors: ${JSON.stringify(page.pageErrors)}`);
    assert.deepEqual(page.consoleErrors, [], `Expected 0 consoleErrors: ${JSON.stringify(page.consoleErrors)}`);
  });
});
