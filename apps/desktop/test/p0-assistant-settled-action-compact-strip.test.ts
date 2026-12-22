/**
 * Permanent P0 Real Vite + Real Headless Chrome CDP Acceptance Suite (`TICK-B8-LEGACY-CARD`):
 * - Mounts the REAL `<AssistantView />` component with real Desktop CSS (`tokens.css`, `app.css`,
 *   `assistant-call.css`) inside Headless Chrome across Light + Dark themes and Wide (1440x900)
 *   + Narrow Sidebar (360x800) viewports.
 * - Verifies:
 *   1. `pending` action card keeps clear confirmation controls (`取消` / `确认执行` + `查看目标 Agent`)
 *      with 0 clipping, 0 `elementFromPoint` occlusion, and 0 bright `mint` tone.
 *   2. `done` & `failed` settled/historical action items render as sleek single-row expandable
 *      inline strips (height <= 48px, transparent card shell, 0 border, 0 mint background, collapsed
 *      by default hiding `你的原话` and long message body).
 *   3. Reversible interaction: clicking `详情` expands full summary, message body, and `你的原话`,
 *      clicking `收起` collapses cleanly back to <= 48px; clicking `查看目标 Agent` fires the real
 *      callback and passes `elementFromPoint` hit-testing with `position: static`.
 *   4. Zero console errors, zero uncaught page errors, zero emojis.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const HARNESS_HTML_PATH = "/__p0_settled_action_strip_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_settled_action_strip_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_settled_action_strip_harness.tsx");

const SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX = 48;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const VIEWPORTS = [
  { label: "wide-1440", width: 1440, height: 900, containerWidthPx: 720 },
  { label: "narrow-360", width: 360, height: 800, containerWidthPx: 360 },
] as const;

const THEMES = ["light", "dark"] as const;

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Assistant Settled Action Compact Strip Acceptance</title>
  </head>
  <body style="margin: 0;">
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React from "react";
import { createRoot } from "react-dom/client";
import type { AssistantItem } from "@herdr-pocket/protocol";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/assistant-call.css";
import { ToastProvider } from "./components/PocketUI";
import { AssistantView } from "./views/AssistantView";
import { assistantStore } from "./lib/assistant";
import { liveStore, settingsStore } from "./lib/store";
import { voiceCallStore } from "./lib/voiceCall";

const BASE_TS = Date.parse("2026-12-22T11:30:00+08:00");
const PENDING_AGENT_KEY = "host-demo/hc:agent-release";
const DONE_AGENT_KEY = "host-demo/hc:agent-worker";
const FAILED_AGENT_KEY = "host-demo/hc:agent-builder";

const FIXTURE_ITEMS: AssistantItem[] = [
  {
    id: "act-pending-1",
    ts: BASE_TS,
    role: "assistant",
    text: "向 release-bot 发送回归验证指令",
    action: {
      id: "pending-id-1",
      kind: "send",
      summary: "向 release-bot 发送回归验证指令并等待本轮检查完成",
      said: "帮我催一下发版检查进度",
      agent: PENDING_AGENT_KEY,
      agentName: "release-bot",
      state: "pending",
    },
  },
  {
    id: "act-done-1",
    ts: BASE_TS + 60_000,
    role: "assistant",
    text: "已转达给 build-worker",
    action: {
      id: "done-id-1",
      kind: "send",
      summary: "发给 build-worker：请先跑完本轮全量回归并汇报结果",
      text: "请先跑完本轮全量回归测试，确认没有新增失败后在群里同步状态，不要跳过任何门禁。",
      said: "你跟 build-worker 说先跑全量回归再报结果",
      agent: DONE_AGENT_KEY,
      agentName: "build-worker",
      state: "done",
      result: "发了",
    },
  },
  {
    id: "act-failed-1",
    ts: BASE_TS + 120_000,
    role: "assistant",
    text: "发送失败",
    action: {
      id: "failed-id-1",
      kind: "keys",
      summary: "向 deploy-bot 发送中断按键",
      agent: FAILED_AGENT_KEY,
      agentName: "deploy-bot",
      state: "failed",
      result: "目标已离线",
    },
  },
];

settingsStore.set({
  server: "https://pocket.example.com",
  theme: "light",
});
liveStore.set({
  link: "online",
  hasSnapshot: true,
  devices: {
    "host-demo": {
      id: "host-demo",
      name: "demo-mac",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    },
  },
  agents: {
    "host-demo": [
      {
        key: PENDING_AGENT_KEY,
        deviceId: "host-demo",
        source: "hc",
        localId: "agent-release",
        harness: "claude",
        title: "release-bot",
        where: "space-release",
        status: "working",
        statusSince: 1,
        updatedAt: 1,
      },
      {
        key: DONE_AGENT_KEY,
        deviceId: "host-demo",
        source: "hc",
        localId: "agent-worker",
        harness: "codex",
        title: "build-worker",
        where: "space-build",
        status: "idle",
        statusSince: 1,
        updatedAt: 1,
      },
      {
        key: FAILED_AGENT_KEY,
        deviceId: "host-demo",
        source: "hc",
        localId: "agent-builder",
        harness: "claude",
        title: "deploy-bot",
        where: "space-deploy",
        status: "idle",
        statusSince: 1,
        updatedAt: 1,
      },
    ],
  },
  spaces: {},
  direct: {},
  directMeta: {},
  hostProbeRttMs: {},
  rev: 1,
});
assistantStore.set({
  items: FIXTURE_ITEMS,
  busy: false,
  busyLabel: null,
  ready: true,
  voice: false,
  model: "assistant-demo",
  reminders: [],
  loaded: true,
  error: null,
  unread: 0,
});
voiceCallStore.set({
  status: "idle",
  muted: false,
  assistant: "idle",
  micLevel: 0,
  outLevel: 0,
  lines: [],
  task: null,
  message: null,
  error: null,
});

const openedAgents: string[] = [];
(window as unknown as Record<string, unknown>).__settledActionLog = {
  openedAgents,
  setTheme(theme: "light" | "dark") {
    document.documentElement.dataset.theme = theme;
  },
  setContainerWidth(px: number) {
    const host = document.getElementById("harness-shell");
    if (host) host.style.width = px + "px";
  },
};

function HarnessApp() {
  return (
    <div
      id="harness-shell"
      className="v3-pane-body v3-panel-body assistant"
      style={{
        width: "720px",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg)",
        overflow: "hidden",
      }}
    >
      <ToastProvider>
        <AssistantView
          onOpenAgent={(key) => {
            openedAgents.push(key);
          }}
          initialCallExpanded={false}
        />
      </ToastProvider>
    </div>
  );
}

const root = document.getElementById("root")!;
createRoot(root).render(<HarnessApp />);
(window as unknown as Record<string, unknown>).__settledActionReady = true;
`;

function createHarnessPlugin(): Plugin {
  return {
    name: "p0-settled-action-strip-harness",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === HARNESS_HTML_PATH) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(HARNESS_HTML);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE) {
        return HARNESS_VIRTUAL_FILE;
      }
      return null;
    },
    load(id) {
      if (id === HARNESS_VIRTUAL_FILE) {
        return HARNESS_TSX;
      }
      return null;
    },
  };
}

describe("P0 Desktop Settled/Historical Action Compact Strip (Real Vite + Headless Chrome CDP)", () => {
  test("Light/Dark x 1440/360 real browser acceptance: pending card clear, settled strip compact <=48px & reversible expand/collapse, zero mint/clip/occlusion", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome binary must be installed for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-settled-action-vite-"));
    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir,
        configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
        plugins: [createHarnessPlugin()],
        server: {
          host: "127.0.0.1",
          port,
          strictPort: true,
          hmr: false,
          watch: { ignored: ["**/*"] },
        },
        optimizeDeps: { holdUntilCrawlEnd: false },
        logLevel: "silent",
      });
      await vite.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}${HARNESS_HTML_PATH}`);
      await cdp.waitFor(
        `window.__settledActionReady === true && document.querySelectorAll('[data-testid="assistant-action-settled"]').length === 2`,
      );

      for (const theme of THEMES) {
        for (const vp of VIEWPORTS) {
          await cdp.setViewport(vp.width, vp.height);
          await cdp.evalJson(`(() => {
            window.__settledActionLog.setTheme(${JSON.stringify(theme)});
            window.__settledActionLog.setContainerWidth(${vp.containerWidthPx});
            window.__settledActionLog.openedAgents.length = 0;
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 80));

          const audit = (await cdp.evalJson(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const pendingEl = document.querySelector('[data-testid="assistant-action-pending"]');
            const settledEls = Array.from(document.querySelectorAll('[data-testid="assistant-action-settled"]'));
            const doneEl = settledEls.find((el) => el.getAttribute("data-action-state") === "done");
            const failedEl = settledEls.find((el) => el.getAttribute("data-action-state") === "failed");

            const inspectBtn = (btn) => {
              if (!btn) return null;
              btn.scrollIntoView({ block: "center", inline: "nearest" });
              const r = btn.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              const hitSelf = Boolean(hit && (hit === btn || btn.contains(hit)));
              const cs = getComputedStyle(btn);
              return {
                text: (btn.textContent || "").trim(),
                type: btn.getAttribute("type"),
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
                clipped: r.left < -0.5 || r.right > vw + 0.5 || r.top < -0.5 || r.bottom > vh + 0.5,
                hitSelf,
                position: cs.position,
                bg: cs.backgroundColor,
              };
            };

            const pendingButtons = pendingEl
              ? Array.from(pendingEl.querySelectorAll("button")).map(inspectBtn)
              : [];
            const pendingBadges = pendingEl
              ? Array.from(pendingEl.querySelectorAll(".pk-badge")).map((b) => ({
                  cls: b.className,
                  bg: getComputedStyle(b).backgroundColor,
                }))
              : [];

            doneEl?.scrollIntoView({ block: "center", inline: "nearest" });
            const doneRect = doneEl?.getBoundingClientRect();
            const doneCard = doneEl?.querySelector(".pk-card");
            const doneCardCs = doneCard ? getComputedStyle(doneCard) : null;
            const doneTextCollapsed = (doneEl?.textContent || "").trim();
            const doneHasMintBadge = Boolean(doneEl?.querySelector(".pk-badge.mint"));
            const doneButtons = doneEl
              ? Array.from(doneEl.querySelectorAll("button")).map(inspectBtn)
              : [];

            const failedRect = failedEl?.getBoundingClientRect();
            const failedHasMintBadge = Boolean(failedEl?.querySelector(".pk-badge.mint"));

            const allText = [pendingEl?.textContent || "", doneEl?.textContent || "", failedEl?.textContent || ""].join(" ");
            return {
              vw,
              vh,
              pendingButtons,
              pendingBadges,
              doneRect: doneRect ? { height: doneRect.height, width: doneRect.width, left: doneRect.left, right: doneRect.right } : null,
              doneCardBg: doneCardCs?.backgroundColor ?? null,
              doneCardBorderTop: doneCardCs?.borderTopWidth ?? null,
              doneTextCollapsed,
              doneHasMintBadge,
              doneButtons,
              failedHeight: failedRect?.height ?? null,
              failedHasMintBadge,
              allText,
            };
          })()`)) as {
            vw: number;
            vh: number;
            pendingButtons: Array<{
              text: string;
              type: string | null;
              clipped: boolean;
              hitSelf: boolean;
              position: string;
            }>;
            pendingBadges: Array<{ cls: string; bg: string }>;
            doneRect: { height: number; width: number; left: number; right: number } | null;
            doneCardBg: string | null;
            doneCardBorderTop: string | null;
            doneTextCollapsed: string;
            doneHasMintBadge: boolean;
            doneButtons: Array<{
              text: string;
              type: string | null;
              clipped: boolean;
              hitSelf: boolean;
              position: string;
            }>;
            failedHeight: number | null;
            failedHasMintBadge: boolean;
            allText: string;
          };

          const ctxLabel = `${theme}/${vp.label}`;

          // 1. Pending action card assertions
          assert.ok(
            audit.pendingButtons.some((b) => b.text.includes("取消")),
            `[${ctxLabel}] pending card must show 取消 button`,
          );
          assert.ok(
            audit.pendingButtons.some((b) => b.text.includes("确认执行")),
            `[${ctxLabel}] pending card must show 确认执行 button`,
          );
          assert.ok(
            audit.pendingButtons.some((b) => b.text.includes("查看目标 Agent")),
            `[${ctxLabel}] pending card must show 查看目标 Agent button`,
          );
          for (const btn of audit.pendingButtons) {
            assert.equal(btn.clipped, false, `[${ctxLabel}] pending button "${btn.text}" must not clip`);
            assert.equal(btn.hitSelf, true, `[${ctxLabel}] pending button "${btn.text}" must pass elementFromPoint`);
            assert.equal(btn.position, "static", `[${ctxLabel}] pending button "${btn.text}" must remain position:static`);
          }
          for (const badge of audit.pendingBadges) {
            assert.equal(badge.cls.includes("mint"), false, `[${ctxLabel}] pending badge must not use bright mint tone`);
          }

          // 2. Settled (done + failed) action strip collapsed assertions
          assert.ok(audit.doneRect, `[${ctxLabel}] done settled action strip must render`);
          assert.ok(
            audit.doneRect.height <= SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX,
            `[${ctxLabel}] done settled strip height must be <= ${SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX}px (got ${audit.doneRect.height}px)`,
          );
          assert.ok(
            audit.failedHeight !== null && audit.failedHeight <= SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX,
            `[${ctxLabel}] failed settled strip height must be <= ${SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX}px (got ${audit.failedHeight}px)`,
          );
          assert.equal(audit.doneCardBg, "rgba(0, 0, 0, 0)", `[${ctxLabel}] settled strip card shell must be transparent`);
          assert.equal(audit.doneCardBorderTop, "0px", `[${ctxLabel}] settled strip card shell must have 0 border`);
          assert.equal(audit.doneHasMintBadge, false, `[${ctxLabel}] settled strip must have 0 mint badge`);
          assert.equal(audit.failedHasMintBadge, false, `[${ctxLabel}] failed strip must have 0 mint badge`);
          assert.equal(
            audit.doneTextCollapsed.includes("你的原话"),
            false,
            `[${ctxLabel}] settled strip must NOT display 你的原话 when collapsed`,
          );
          assert.equal(
            audit.doneTextCollapsed.includes("不要跳过任何门禁"),
            false,
            `[${ctxLabel}] settled strip must NOT display long message body when collapsed`,
          );

          for (const btn of audit.doneButtons) {
            assert.equal(btn.type, "button", `[${ctxLabel}] settled button "${btn.text}" must set type="button"`);
            assert.equal(btn.clipped, false, `[${ctxLabel}] settled button "${btn.text}" must not clip`);
            assert.equal(btn.hitSelf, true, `[${ctxLabel}] settled button "${btn.text}" must pass elementFromPoint`);
            assert.equal(btn.position, "static", `[${ctxLabel}] settled button "${btn.text}" must stay position:static`);
          }

          // 3. Reversible expand -> inspect full text & 你的原话 -> collapse back to <= 48px
          const expandResult = (await cdp.evalJson(`(() => {
            const doneEl = document.querySelector('[data-testid="assistant-action-settled"][data-action-state="done"]');
            const toggle = doneEl?.querySelector(".asst-action-settled-toggle");
            toggle?.click();
            return true;
          })()`)) as boolean;
          assert.equal(expandResult, true);
          await new Promise((r) => setTimeout(r, 40));

          const expandedState = (await cdp.evalJson(`(() => {
            const doneEl = document.querySelector('[data-testid="assistant-action-settled"][data-action-state="done"]');
            const details = doneEl?.querySelector('[data-testid="assistant-action-settled-details"]');
            const toggle = doneEl?.querySelector(".asst-action-settled-toggle");
            const targetBtn = doneEl?.querySelector(".assistant-card-cta");
            targetBtn?.click();
            return {
              detailsVisible: Boolean(details),
              detailsText: (details?.textContent || "").trim(),
              toggleText: (toggle?.textContent || "").trim(),
              ariaExpanded: toggle?.getAttribute("aria-expanded"),
              openedAgents: [...window.__settledActionLog.openedAgents],
            };
          })()`)) as {
            detailsVisible: boolean;
            detailsText: string;
            toggleText: string;
            ariaExpanded: string | null;
            openedAgents: string[];
          };

          assert.equal(expandedState.detailsVisible, true, `[${ctxLabel}] clicking 详情 must expand detail section`);
          assert.equal(expandedState.ariaExpanded, "true");
          assert.ok(expandedState.toggleText.includes("收起"), `[${ctxLabel}] expanded toggle must say 收起`);
          assert.ok(
            expandedState.detailsText.includes("不要跳过任何门禁"),
            `[${ctxLabel}] expanded details must reveal full sent text`,
          );
          assert.ok(
            expandedState.detailsText.includes("你的原话：你跟 build-worker 说先跑全量回归再报结果"),
            `[${ctxLabel}] expanded details must reveal 你的原话`,
          );
          assert.deepEqual(
            expandedState.openedAgents,
            ["host-demo/hc:agent-worker"],
            `[${ctxLabel}] clicking 查看目标 Agent must fire onOpenAgent`,
          );

          // Click 收起 -> collapses back cleanly!
          await cdp.evalJson(`(() => {
            const doneEl = document.querySelector('[data-testid="assistant-action-settled"][data-action-state="done"]');
            doneEl?.querySelector(".asst-action-settled-toggle")?.click();
            return true;
          })()`);
          await new Promise((r) => setTimeout(r, 40));

          const collapsedAgain = (await cdp.evalJson(`(() => {
            const doneEl = document.querySelector('[data-testid="assistant-action-settled"][data-action-state="done"]');
            const details = doneEl?.querySelector('[data-testid="assistant-action-settled-details"]');
            const rect = doneEl?.getBoundingClientRect();
            return { detailsPresent: Boolean(details), height: rect?.height ?? 999 };
          })()`)) as { detailsPresent: boolean; height: number };

          assert.equal(collapsedAgain.detailsPresent, false, `[${ctxLabel}] clicking 收起 must collapse details`);
          assert.ok(
            collapsedAgain.height <= SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX,
            `[${ctxLabel}] re-collapsed height must return <= ${SETTLED_STRIP_MAX_COLLAPSED_HEIGHT_PX}px (got ${collapsedAgain.height}px)`,
          );

          assert.equal(EMOJI_RE.test(audit.allText), false, `[${ctxLabel}] action UI must contain 0 emojis`);
        }
      }

      assert.deepEqual(cdp.pageErrors, [], `Expected 0 pageErrors, got ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(cdp.consoleErrors, [], `Expected 0 consoleErrors, got ${JSON.stringify(cdp.consoleErrors)}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(cacheDir, { recursive: true, force: true });
      if (fs.existsSync(HARNESS_VIRTUAL_FILE)) {
        try {
          fs.unlinkSync(HARNESS_VIRTUAL_FILE);
        } catch {
          // ignore
        }
      }
    }
  });
});
