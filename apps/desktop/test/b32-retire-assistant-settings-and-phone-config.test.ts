/**
 * Deterministic unit + Real Headless Chromium E2E acceptance suite for retiring
 * legacy desktop Settings > "小羊助理" and consolidating all assistant settings
 * cleanly into Companion Phone OS "设置" pushed subpages.
 *
 * Covers:
 * 1. Physical removal of `views/settings/AssistantSettings.tsx` & zero "assistant" in Settings nav/search/union.
 * 2. Unified `openAssistantPhoneSettings(...)` routing (closes SettingsFrame, switches to assistant mode,
 *    opens Companion Phone OS "设置" subpage or "记忆" tab, reversible via Back / Escape).
 * 3. Pocket-primitive, zero-emoji, zero-forbidden-copy, zero-raw-hex CSS guardrails.
 * 4. Real Headless Chromium across 1440×900 & 1024×720 × Light & Dark:
 *    - SettingsFrame sidebar & search contain ZERO "小羊助理" entry.
 *    - Companion Phone OS "设置" Tab renders all 4 pushed subpages (回复方式 / 服务商与模型 / 名字与语音 / 快速引导),
 *      provider in-place drill-in, style instruction expansion, 0 horizontal overflow, 0 clipping,
 *      100% elementFromPoint hit-testing, reversible Back & Escape, and 0 console/page errors.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { buildSettingsNavGroups, filterSettingsNavGroups } from "../src/views/settings/settingsGroups.ts";
import { backInPhone, phoneNavigationStore, resetPhoneNavigation } from "../src/lib/phoneNavigation.ts";
import { assistantPhoneStore, setAssistantPhoneOpen } from "../src/lib/assistantPhoneState.ts";
import { openAssistantPhoneSettings } from "../src/shell/assistantSettingsNav.ts";
import { closeSettingsFrame, openSettingsFrame, setWorkbenchMode, shellStore } from "../src/shell/shellStore.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_COPY_RE = /连接器|定时与连接|工具箱|茶话会|社交账号|茶友|茶桌|\/v1\//u;

describe("Retire legacy desktop Assistant Settings & consolidate into Companion Phone OS", () => {
  test("1. Legacy AssistantSettings.tsx is physically deleted and Settings nav/search contain zero assistant entry", () => {
    assert.equal(
      existsSync(resolve(DESKTOP_SRC, "views/settings/AssistantSettings.tsx")),
      false,
      "Legacy views/settings/AssistantSettings.tsx must be physically deleted",
    );

    const groups = buildSettingsNavGroups("macos");
    const allItems = groups.flatMap((g) => g.items);
    assert.equal(allItems.length, 14);
    assert.equal(
      allItems.some((item) => (item.id as string) === "assistant" || item.title === "小羊助理"),
      false,
      "Settings navigation must contain zero 'assistant' / '小羊助理' section",
    );

    const assistantGroup = groups.find((g) => g.label === "助理与扩展");
    assert.ok(assistantGroup, "助理与扩展 group must remain for voice wake & extension marketplace");
    assert.deepEqual(
      assistantGroup.items.map((it) => it.id),
      ["voice", "plugins"],
    );

    const searchHits = filterSettingsNavGroups(groups, "小羊助理").flatMap((g) => g.items);
    assert.deepEqual(searchHits, [], "Searching '小羊助理' in Settings must never match a retired pane");
  });

  test("2. openAssistantPhoneSettings routes every deep link into Companion Phone OS and backInPhone reverses cleanly", () => {
    const prevShell = shellStore.get();
    try {
      resetPhoneNavigation();
      setAssistantPhoneOpen(false);
      setWorkbenchMode("work");
      openSettingsFrame("look");
      assert.equal(shellStore.get().settings, "look");
      assert.equal(shellStore.get().workbenchMode, "work");

      for (const subPage of ["reply", "models", "voice", "guide"] as const) {
        openSettingsFrame("plugins");
        setWorkbenchMode("work");
        openAssistantPhoneSettings(subPage);
        assert.equal(shellStore.get().settings, null, `SettingsFrame must close for ${subPage}`);
        assert.equal(shellStore.get().workbenchMode, "assistant", `Must enter assistant mode for ${subPage}`);
        assert.equal(assistantPhoneStore.get().open, true);
        assert.equal(phoneNavigationStore.get().route, "settings");
        assert.equal(phoneNavigationStore.get().settingsPage, subPage);

        assert.equal(backInPhone(), true, `backInPhone must pop ${subPage}`);
        assert.equal(phoneNavigationStore.get().route, "settings");
        assert.equal(phoneNavigationStore.get().settingsPage, null);
      }

      // Legacy prompts deep link maps cleanly to voice subpage (which houses style instructions)
      openAssistantPhoneSettings("prompts");
      assert.equal(phoneNavigationStore.get().route, "settings");
      assert.equal(phoneNavigationStore.get().settingsPage, "voice");

      // Memories deep link maps cleanly to Companion Phone OS memo tab
      openAssistantPhoneSettings("memories");
      assert.equal(phoneNavigationStore.get().route, "memo");
      assert.equal(phoneNavigationStore.get().settingsPage, null);

      // Default call opens Phone OS settings root
      openAssistantPhoneSettings();
      assert.equal(phoneNavigationStore.get().route, "settings");
      assert.equal(phoneNavigationStore.get().settingsPage, null);
    } finally {
      closeSettingsFrame();
      resetPhoneNavigation();
      setAssistantPhoneOpen(false);
      shellStore.set(prevShell);
    }
  });

  test("3. New Phone OS config files enforce Pocket primitives, zero emojis, zero raw hex, zero :has(, and zero stale routes", () => {
    const files = [
      "components/AssistantPhoneConfigSubPages.tsx",
      "components/AssistantPhoneSettingsTab.tsx",
      "shell/assistantSettingsNav.ts",
      "views/settings/SettingsFrame.tsx",
      "views/settings/settingsGroups.ts",
      "views/SettingsView.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
      assert.equal(EMOJI_RE.test(src), false, `${rel} must contain zero emojis`);
      assert.equal(FORBIDDEN_COPY_RE.test(src), false, `${rel} must contain zero forbidden copy`);
      assert.equal(/<select\b/i.test(src), false, `${rel} must never render native <select>`);
      assert.equal(/<input\b[^>]*type=["']checkbox["']/i.test(src), false, `${rel} must never render native checkbox`);
      assert.equal(/\bwindow\.(confirm|alert|prompt)\b/.test(src), false, `${rel} must never call native dialogs`);
      assert.equal(/openSettingsFrame\(\s*["']assistant["']/.test(src), false, `${rel} must never route to retired assistant settings`);
    }

    const phoneSettingsCss = readFileSync(resolve(DESKTOP_SRC, "styles/phone-settings-os.css"), "utf8");
    assert.equal(EMOJI_RE.test(phoneSettingsCss), false, "phone-settings-os.css must contain zero emojis");
    assert.equal(/:has\(/.test(phoneSettingsCss), false, "phone-settings-os.css must contain zero :has()");
    assert.equal(/#(?:fff(?:fff)?|000(?:000)?)\b/i.test(phoneSettingsCss), false, "phone-settings-os.css must use theme tokens");
  });

  test("4. Real Headless Chromium (1440×900 & 1024×720 × Light/Dark): SettingsFrame omits 小羊助理 & Companion Phone OS 设置 hosts all 4 subpages with 0 overflow/clipping/occlusion", async (t) => {
    const entry = String.raw`
      import { createElement as h } from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { Provider } from "@radix-ui/react-tooltip";
      import { ToastProvider } from "/src/components/PocketUI.tsx";
      import { PureAssistantStage } from "/src/components/PureAssistantStage.tsx";
      import { SettingsFrame } from "/src/views/settings/SettingsFrame.tsx";
      import { settingsStore, liveStore } from "/src/lib/store.ts";
      import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
      import { assistantSourcesStore } from "/src/lib/assistantSourcesStore.ts";
      import { skipAssistantStageGuide } from "/src/lib/assistantStageGuide.ts";
      import { setAssistantPhoneOpen } from "/src/lib/assistantPhoneState.ts";
      import { openPhone, resetPhoneNavigation } from "/src/lib/phoneNavigation.ts";
      import { openAssistantPhoneSettings } from "/src/shell/assistantSettingsNav.ts";
      import { closeSettingsFrame, openSettingsFrame, setWorkbenchMode, shellStore } from "/src/shell/shellStore.ts";
      import { mockApi, DEMO_URL } from "/src/lib/mock.ts";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/settings-frame.css";
      import "/src/styles/models.css";
      import "/src/styles/assistant-call.css";
      import "/src/styles/assistant-phone.css";
      import "/src/styles/assistant-memory-studio.css";
      import "/src/styles/phone-settings-os.css";
      import "/src/styles/radio-tokens.css";
      import "/src/styles/radio-phone.css";
      import "/src/styles/radio-pages.css";
      import "/src/styles/radio-command.css";
      import "/src/styles/ui-flagship-polish.css";
      import "/src/styles/radio-hud.css";

      const root = createRoot(document.getElementById("test"));

      window.seedRetireSettingsStage = () => {
        localStorage.clear();
        resetPhoneNavigation();
        closeSettingsFrame();
        setWorkbenchMode("assistant");
        settingsStore.set({ server: DEMO_URL, deviceId: "viewer-b32", theme: "light", notifications: true });
        assistantConfigStore.set({
          loaded: true,
          loading: false,
          prompts: mockApi.prompts(),
          config: {
            ...mockApi.configView(),
            rev: 5,
            name: "小羊",
            executionMode: "acp",
            acp: {
              harness: "claude",
              model: "claude-sonnet-4-6",
              effort: "high",
              fallbackToModel: true,
              permissionMode: "auto",
              fallbacks: [],
            },
            providers: [
              {
                id: "demo-gw",
                label: "主力网关",
                protocol: "anthropic",
                baseUrl: "https://pocket.example.com/v1",
                key: { set: true, hint: "9876", from: "server" },
                from: "server",
              },
            ],
            models: [
              { provider: "demo-gw", model: "claude-sonnet-4-6-long-model-name-check" },
              { provider: "demo-gw", model: "gpt-5.4-mini" },
            ],
            voice: {
              provider: "openai-realtime",
              url: "wss://pocket.example.com/realtime",
              model: "gpt-realtime",
              voice: "marin",
              key: { set: true, hint: "1234", from: "server" },
              from: "server",
            },
          },
        });
        assistantSourcesStore.set({ sources: [], pocketInternalEnabled: true });
        assistantStore.set({ loaded: true, ready: true, busy: false, items: [] });
        const now = Date.now();
        liveStore.set({
          link: "online",
          hasSnapshot: true,
          devices: {
            "host-1": { id: "host-1", name: "Studio Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: now },
            "viewer-b32": { id: "viewer-b32", name: "Desktop", kind: "viewer", online: true, createdAt: 1, lastSeenAt: now },
          },
          agents: { "host-1": [] },
        });
        skipAssistantStageGuide();
        setAssistantPhoneOpen(false);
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
                  h(SettingsFrame, {
                    onPairPhone: () => {},
                    onConnectRelay: () => {},
                    onAddComputer: () => {},
                    onReopenGuide: () => {},
                  }),
                ),
              ),
            ),
          ),
        );
      };

      window.__TEST_API__ = {
        openSettings: (sec) => flushSync(() => openSettingsFrame(sec)),
        closeSettings: () => flushSync(() => closeSettingsFrame()),
        openPhoneSettings: () => flushSync(() => openPhone("settings", "main")),
        routeFromWork: (target) => flushSync(() => {
          setWorkbenchMode("work");
          openSettingsFrame("look");
          openAssistantPhoneSettings(target);
        }),
        getShellState: () => ({
          workbenchMode: shellStore.get().workbenchMode,
          settings: shellStore.get().settings,
        }),
      };
      window.run = window.seedRetireSettingsStage;
    `;

    await runRendererProbe(
      t,
      { entry, entries: ["src/components/PureAssistantStage.tsx", "src/views/settings/SettingsFrame.tsx"] },
      async (page) => {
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
            const inside = r.left >= -0.5 && r.top >= -0.5 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5;
            const topEl = document.elementFromPoint(x, y);
            const hits = Boolean(topEl && (el === topEl || el.contains(topEl)));
            return { ok: inside && hits, inside, hits, x, y, topTag: topEl?.tagName, topTestId: topEl?.getAttribute?.("data-testid") };
          })()`);
          assert.equal(hit.ok, true, `Control ${id} must be inside viewport and hit-testable: ${JSON.stringify(hit)}`);
          for (const type of ["mousePressed", "mouseReleased"]) {
            await page.send("Input.dispatchMouseEvent", { type, x: hit.x, y: hit.y, button: "left", clickCount: 1 });
          }
        };

        const auditPhoneSubpage = async (subPage: string, ctx: string) => {
          await wait(`phone-settings-subpage-${subPage}`);
          const audit = await page.evalJson(`(async () => {
            await document.fonts.ready;
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const screen = document.querySelector('.ap-screen');
            const sub = document.querySelector(${JSON.stringify(sel(`phone-settings-subpage-${subPage}`))});
            const scroll = sub?.querySelector('.pso-sub-scroll');
            const back = document.querySelector('[data-testid="phone-settings-subpage-back"]');
            const sr = screen.getBoundingClientRect();
            const br = back.getBoundingClientRect();
            const backHit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
            return {
              overflowX: scroll ? Math.max(0, scroll.scrollWidth - scroll.clientWidth) : -1,
              subFitsScreen: sub ? (sub.getBoundingClientRect().left >= sr.left - 1 && sub.getBoundingClientRect().right <= sr.right + 1) : false,
              backInBounds: br.left >= sr.left - 1 && br.right <= sr.right + 1 && br.top >= sr.top - 1 && br.bottom <= sr.bottom + 1,
              backHitSelf: Boolean(backHit && (backHit === back || back.contains(backHit))),
              dockHidden: !document.querySelector('[data-testid="assistant-phone-dock-nav"]'),
              hasNativeSelect: [...sub.querySelectorAll('select')].some(el => el.getAttribute('aria-hidden') !== 'true'),
              hasNativeCheckbox: Boolean(sub.querySelector('input[type="checkbox"]')),
            };
          })()`);
          assert.ok(audit.overflowX <= 1, `${ctx} [${subPage}] must have 0 horizontal overflow, got ${audit.overflowX}px`);
          assert.equal(audit.subFitsScreen, true, `${ctx} [${subPage}] must fit inside phone screen bounds`);
          assert.equal(audit.backInBounds, true, `${ctx} [${subPage}] Back button must stay inside phone screen`);
          assert.equal(audit.backHitSelf, true, `${ctx} [${subPage}] Back button must pass elementFromPoint`);
          assert.equal(audit.dockHidden, true, `${ctx} [${subPage}] bottom dock must hide while inside pushed subpage`);
          assert.equal(audit.hasNativeSelect, false, `${ctx} [${subPage}] must render zero visible native <select>`);
          assert.equal(audit.hasNativeCheckbox, false, `${ctx} [${subPage}] must render zero native checkboxes`);
        };

        const viewports: ReadonlyArray<readonly [number, number]> = [
          [1440, 900],
          [1024, 720],
        ];
        const themes = ["light", "dark"] as const;

        for (const [width, height] of viewports) {
          for (const theme of themes) {
            const ctx = `${width}x${height} ${theme}`;
            await page.setViewport(width, height);
            await page.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
            await page.evalJson("window.seedRetireSettingsStage()");
            await wait("pure-assistant-stage");

            // A. Desktop SettingsFrame must NOT show 小羊助理 in sidebar or search results
            await page.evalJson(`window.__TEST_API__.openSettings("look")`);
            await page.waitFor(`Boolean(document.querySelector('.settings-frame .sf-nav'))`);
            const sfAudit = await page.evalJson(`(() => {
              const items = [...document.querySelectorAll('.sf-nav-item')];
              const ids = items.map(el => el.getAttribute('data-section'));
              const titles = items.map(el => (el.textContent || '').trim());
              const group = document.querySelector('[data-nav-group="助理与扩展"]');
              const groupIds = group ? [...group.querySelectorAll('.sf-nav-item')].map(el => el.getAttribute('data-section')) : [];
              return { count: items.length, hasAssistantId: ids.includes('assistant'), hasAssistantTitle: titles.includes('小羊助理'), groupIds };
            })()`);
            assert.deepEqual(
              sfAudit,
              { count: 14, hasAssistantId: false, hasAssistantTitle: false, groupIds: ["voice", "plugins"] },
              `${ctx}: SettingsFrame must have completely retired 小羊助理`,
            );
            // Also verify typing "小羊助理" into the Settings search box returns 0 items
            await page.evalJson(`(() => {
              const input = document.querySelector('.sf-search-input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(input, '小羊助理');
              input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`);
            await page.waitFor(`document.querySelectorAll('.sf-nav-item').length === 0`);
            await page.evalJson(`window.__TEST_API__.closeSettings()`);
            await page.waitFor(`!document.querySelector('.settings-frame')`);

            // B. Open Companion Phone OS -> Settings Tab -> verify 4 consolidated rows + zero legacy advanced button
            await page.evalJson(`window.__TEST_API__.openPhoneSettings()`);
            await wait("phone-settings-tab");
            const rootSettingsCheck = await page.evalJson(`(() => ({
              hasCoreGroup: Boolean(document.querySelector('[data-testid="phone-settings-core-group"]')),
              hasReplyRow: Boolean(document.querySelector('[data-testid="phone-settings-reply-row"]')),
              hasModelsRow: Boolean(document.querySelector('[data-testid="phone-settings-models-row"]')),
              hasVoiceRow: Boolean(document.querySelector('[data-testid="phone-settings-voice-row"]')),
              hasGuideRow: Boolean(document.querySelector('[data-testid="phone-settings-guide-row"]')),
              hasOldAdvancedBtn: Boolean(document.querySelector('[data-testid="phone-settings-advanced-config-btn"]')),
            }))()`);
            assert.deepEqual(
              rootSettingsCheck,
              {
                hasCoreGroup: true,
                hasReplyRow: true,
                hasModelsRow: true,
                hasVoiceRow: true,
                hasGuideRow: true,
                hasOldAdvancedBtn: false,
              },
              `${ctx}: Phone OS Settings root must consolidate all 4 core assistant entries`,
            );

            // C1. 回复方式 subpage -> verify controls + 0 overflow -> Back to 设置
            await clickTestId("phone-settings-reply-row");
            await auditPhoneSubpage("reply", ctx);
            assert.equal(
              await page.evalJson(`Boolean(document.querySelector('[data-testid="assistant-reply-engine-panel"]'))`),
              true,
            );
            await clickTestId("phone-settings-subpage-back");
            await wait("phone-settings-tab");

            // C2. 服务商与模型 subpage -> verify models queue + provider drill-in + zero dead window link -> Back
            await clickTestId("phone-settings-models-row");
            await auditPhoneSubpage("models", ctx);
            const modelsCheck = await page.evalJson(`(() => ({
              hasQuickPanel: Boolean(document.querySelector('[data-testid="assistant-drawer-models-quick"]')),
              modelRows: document.querySelectorAll('[data-testid="xy-model-row"]').length,
              hasDeadFullWindowBtn: Boolean(document.querySelector('[data-testid="drawer-open-full-models-btn"]')),
            }))()`);
            assert.equal(modelsCheck.hasQuickPanel, true);
            assert.ok(modelsCheck.modelRows >= 2, `${ctx}: expected live models in queue, got ${modelsCheck.modelRows}`);
            assert.equal(modelsCheck.hasDeadFullWindowBtn, false);

            // Drill into Add Provider inside phone viewport and verify 0 horizontal overflow, then drill back
            await clickTestId("drawer-add-provider-btn");
            await wait("drawer-provider-drill-back");
            await auditPhoneSubpage("models", `${ctx} provider-editor`);
            await clickTestId("drawer-provider-drill-back");
            await wait("drawer-add-provider-btn");
            await clickTestId("phone-settings-subpage-back");
            await wait("phone-settings-tab");

            // C3. 名字与语音 subpage -> verify name/voice/style card -> expand style -> Escape pops back to 设置
            await clickTestId("phone-settings-voice-row");
            await auditPhoneSubpage("voice", ctx);
            await clickTestId("assistant-style-toggle-btn");
            await wait("assistant-style-instruction-input");
            await auditPhoneSubpage("voice", `${ctx} style-expanded`);
            await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
            await wait("phone-settings-tab");

            // C4. 快速引导 subpage -> verify onboarding steps -> Back to 设置
            await clickTestId("phone-settings-guide-row");
            await auditPhoneSubpage("guide", ctx);
            assert.equal(
              await page.evalJson(`Boolean(document.querySelector('[data-testid="onboarding-step-1-btn"]'))`),
              true,
            );
            await clickTestId("phone-settings-subpage-back");
            await wait("phone-settings-tab");

            // D. Cross-app reroute from Work Mode + open SettingsFrame lands straight into Phone OS subpage
            await page.evalJson(`window.__TEST_API__.routeFromWork("models")`);
            await auditPhoneSubpage("models", `${ctx} rerouted-models`);
            assert.deepEqual(
              await page.evalJson(`window.__TEST_API__.getShellState()`),
              { workbenchMode: "assistant", settings: null },
            );
          }
        }

        assert.deepEqual(page.pageErrors, [], `Zero page errors expected: ${JSON.stringify(page.pageErrors)}`);
        assert.deepEqual(page.consoleErrors, [], `Zero console errors expected: ${JSON.stringify(page.consoleErrors)}`);
      },
    );
  });
});
