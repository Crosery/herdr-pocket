/**
 * Permanent deterministic regression & real Headless Chromium tests for v0.3.46-beta.31 (`#133`/`#134`):
 * - Errored Agent ALWAYS ranks in top-priority attention ("blocked"/出错), NEVER pulled back into blue "运行中"
 *   even when `subagentsWorking > 0` or `status === "working"`.
 * - Sidebar renders red `出错了` badge + 1-line truncated `statusNote` for errored agents, and compact
 *   non-Emoji `{n} 失败` badge alongside Swarm `1/14` chip when `subagentsFailed > 0`.
 * - Terminal view mounts collapsible non-blocking `TerminalErrorBanner` with 1-click "切到对话" & dismiss.
 * - Top tab bar (`ShellTabs`) displays red error indicator for `agent.errored` and fail count badge for `subagentsFailed > 0`.
 * - `ChatAgentErrorCard` surfaces fine-grained titles for `network` ("网络异常已暂停"), `auth` ("登录/鉴权失效"),
 *   and `provider` ("模型服务异常") in Light + Dark with 0 clip, 0 occlusion, 0 Emoji, 0 console errors.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  classifyDesktopErrorKind,
  describeAgentErrorTitle,
  isOnlySubagentsWorking,
  listGroup,
  readAgentErrorMeta,
} from "../src/shell/agentInfo.ts";
import { buildWebSessionRowMeta, partitionWebSessions } from "../src/mobile/experimentalSessionsTriage.ts";
import { buildSessionRowSubtitle, classifySessionGroup } from "../src/mobile/mobileSessionFilters.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

test("agentInfo: errored agent outranks working/subagentsWorking, classifies network/auth/provider kinds, and surfaces H5 error/warning details", () => {
  const devices: Record<string, Device> = {
    "host-1": { id: "host-1", kind: "host", name: "Mac", online: true, lastSeen: Date.now() },
  };
  const erroredWithSubs = {
    key: "host-1/hc:t5zp",
    deviceId: "host-1",
    source: "hc",
    localId: "t5zp",
    harness: "antigravity",
    title: "运营平台分析",
    status: "working",
    errored: true,
    statusNote: "There was a network issue connecting to the server, please try again. Error ID: db51dd98",
    subagentsWorking: 1,
    subagentsTotal: 14,
    subagentsFailed: 3,
    warningNote: "Swarm: 3 members failed",
    statusSince: Date.now(),
  } as Agent & { subagentsFailed: number; warningNote: string };

  assert.equal(listGroup(erroredWithSubs, devices), "blocked", "errored agent must NEVER be dragged into blue working");
  assert.equal(isOnlySubagentsWorking(erroredWithSubs), false);

  const meta = readAgentErrorMeta(erroredWithSubs);
  assert.equal(meta.errored, true);
  assert.equal(meta.errorKind, "network");
  assert.equal(meta.subagentsFailed, 3);
  assert.equal(describeAgentErrorTitle(meta.errorKind), "网络异常已暂停");
  assert.equal(describeAgentErrorTitle(classifyDesktopErrorKind("HTTP 401 unauthorized")), "登录/鉴权失效");
  assert.equal(describeAgentErrorTitle(classifyDesktopErrorKind("API Error 503 service unavailable")), "模型服务异常");
  assert.equal(describeAgentErrorTitle(classifyDesktopErrorKind("insufficient credits")), "余额不足，已暂停");
  // Generic explicitKind="error" must still inspect statusNote text to refine network/auth/provider.
  assert.equal(classifyDesktopErrorKind("There was a network issue connecting to the server", "error"), "network");
  assert.equal(classifyDesktopErrorKind("HTTP 503 overloaded", "error"), "provider");

  // Running coordinator with parallel failed Swarm workers stays in working (channel B) while exposing subagentsFailed.
  const runningWithFailedSwarm = {
    ...erroredWithSubs,
    key: "host-1/hc:t5s5",
    errored: false,
    statusNote: undefined,
    status: "working" as const,
    preview: "Coordinating 5 workers",
    subagentsFailed: 2,
    warningNote: "Swarm: 2 members failed",
  };
  assert.equal(listGroup(runningWithFailedSwarm, devices), "working");
  const warnMeta = readAgentErrorMeta(runningWithFailedSwarm);
  assert.equal(warnMeta.errored, false);
  assert.equal(warnMeta.subagentsFailed, 2);

  // Repro #144 P1 #3: H5 triage & subtitle must NEVER let stale agent.preview swallow statusNote or warningNote,
  // and errored agents must ALWAYS partition into needsYou / blocked ahead of working/subagentsWorking.
  const erroredWithHistoricalPreview = {
    ...erroredWithSubs,
    preview: "帮我看下今天日志",
  };
  const h5Err = buildWebSessionRowMeta(erroredWithHistoricalPreview, { online: true, hostName: "Mac", inNeedsYouSection: false });
  assert.equal(h5Err.semanticHead, "出错了");
  assert.ok(h5Err.statusTrailingOrigin.includes("network issue"), "H5 statusNote must beat stale agent.preview");
  const h5ErrSub = buildSessionRowSubtitle(erroredWithHistoricalPreview, { hostName: "Mac" });
  assert.ok(h5ErrSub.includes("network issue"), "buildSessionRowSubtitle must surface statusNote ahead of stale preview");

  const h5Warn = buildWebSessionRowMeta(runningWithFailedSwarm, { online: true, hostName: "Mac", inNeedsYouSection: false });
  assert.ok(h5Warn.plainSub.includes("2 members failed"), "H5 Swarm warningNote must beat stale agent.preview");
  const h5WarnSub = buildSessionRowSubtitle(runningWithFailedSwarm, { hostName: "Mac" });
  assert.ok(h5WarnSub.includes("2 members failed"), "buildSessionRowSubtitle must surface Swarm warningNote");

  const buckets = partitionWebSessions([erroredWithHistoricalPreview, runningWithFailedSwarm], devices);
  assert.equal(buckets.needsYou.length, 1);
  assert.equal(buckets.needsYou[0]?.key, erroredWithHistoricalPreview.key);
  assert.equal(buckets.working.length, 1);
  assert.equal(buckets.working[0]?.key, runningWithFailedSwarm.key);
  assert.equal(classifySessionGroup(erroredWithHistoricalPreview, devices), "blocked");
});

const errorVisBrowserEntry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { ShellSidebar } from "/src/shell/ShellSidebar.tsx";
import { ShellTabs } from "/src/shell/ShellWork.tsx";
import { TerminalErrorBanner } from "/src/components/TerminalErrorBanner.tsx";
import { ChatAgentErrorCard } from "/src/components/ChatAgentErrorCard.tsx";
import { ExperimentalSessionsHubWeb } from "/src/mobile/ExperimentalSessionsHubWeb.tsx";
import { openAgentTab, shellStore } from "/src/shell/shellStore.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/agent-error-visibility.css";

const root = createRoot(document.getElementById("test"));
window.__state = {
  switchedToChat: 0,
  retried: 0,
};

window.mountScene = () => {
  flushSync(() => root.render(null));
  window.__state.switchedToChat = 0;
  window.__state.retried = 0;
  const now = Date.now();
  settingsStore.set({ server: DEMO_URL, deviceId: "viewer-err" });

  const erroredAgent = {
    key: "host-1/hc:t5zp",
    deviceId: "host-1",
    source: "hc",
    localId: "t5zp",
    harness: "antigravity",
    title: "运营平台分析",
    where: "VOD开发 / 终端",
    // Repro #174: status="working" with errored=true (no promptEvidence) must STILL render in H5 需要你 section!
    status: "working",
    errored: true,
    errorKind: "network",
    statusNote: "There was a network issue connecting to the server, please try again. Error ID: db51dd98",
    subagentsWorking: 1,
    subagentsTotal: 14,
    subagentsFailed: 3,
    warningNote: "Swarm: 3 members failed",
    statusSince: now - 30_000,
    updatedAt: now - 10_000,
  };

  const swarmWarnAgent = {
    key: "host-1/hc:t5s5",
    deviceId: "host-1",
    source: "hc",
    localId: "t5s5",
    harness: "antigravity",
    title: "实时修音主控",
    where: "VOD开发 / 终端",
    status: "working",
    errored: false,
    subagentsWorking: 2,
    subagentsTotal: 6,
    subagentsFailed: 3,
    warningNote: "Swarm(Surpass): 3 members failed",
    statusSince: now - 15_000,
    updatedAt: now - 5_000,
  };

  liveStore.set({
    ...liveStore.get(),
    devices: {
      "host-1": { id: "host-1", kind: "host", name: "MacBook", online: true, lastSeen: now },
    },
    spaces: {
      "host-1": [{ id: "sp-vod", name: "VOD开发", folder: "/workspace/vod", tabs: 2 }],
    },
    agents: {
      "host-1": [erroredAgent, swarmWarnAgent],
    },
  });

  shellStore.set({
    ...shellStore.get(),
    selectedSpace: null,
    active: null,
    tabs: [],
  });
  openAgentTab(erroredAgent.key, "term", { followSpace: false });
  openAgentTab(swarmWarnAgent.key, "term", { followSpace: false });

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
            { className: "v3", style: { height: "100vh", display: "flex", "--v3-sidebar-effective": "276px" } },
            h(ShellSidebar, {
              collapsed: false,
              canToggle: true,
              onToggle: () => {},
              onConnectRelay: () => {},
              onPairPhone: () => {},
              onNewAgent: () => {},
              onNewSpace: () => {},
              onNewTerminal: () => {},
            }),
            h(
              "div",
              { className: "v3-work", style: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column" } },
              h(ShellTabs, { onNewTerminal: () => {}, onNewAgent: () => {}, onNewSpace: () => {}, padForLights: false }),
              h("div", { className: "v3-main has-floating-aib-pip", style: { position: "relative", display: "flex", flexDirection: "column", gap: 12, padding: 12 } },
                h("div", {
                  className: "aib-pip is-below-head",
                  "data-testid": "mock-top-right-pip",
                  style: {
                    position: "absolute",
                    top: 0,
                    right: 14,
                    width: "min(max(264px, 34%), 352px)",
                    height: 180,
                    zIndex: 45,
                    background: "rgba(30, 30, 42, 0.92)",
                    borderRadius: 12,
                    pointerEvents: "auto",
                  },
                }),
                h("div", { "data-testid": "banner-slot-error" },
                  h(TerminalErrorBanner, {
                    agent: erroredAgent,
                    canSwitchToChat: true,
                    onSwitchToChat: () => { window.__state.switchedToChat += 1; },
                  }),
                ),
                h("div", { "data-testid": "banner-slot-warn" },
                  h(TerminalErrorBanner, {
                    agent: swarmWarnAgent,
                    canSwitchToChat: true,
                    onSwitchToChat: () => { window.__state.switchedToChat += 1; },
                  }),
                ),
                h(ChatAgentErrorCard, {
                  statusNote: erroredAgent.statusNote,
                  errorKind: "network",
                  onRetry: () => { window.__state.retried += 1; },
                  onOpenTerminal: () => {},
                  onOpenQuotas: () => {},
                }),
                h(ChatAgentErrorCard, {
                  statusNote: "HTTP 401 unauthorized token expired",
                  errorKind: "auth",
                  onRetry: () => {},
                  onOpenTerminal: () => {},
                  onOpenQuotas: () => {},
                }),
                h(ChatAgentErrorCard, {
                  statusNote: "API Error 503 overloaded",
                  errorKind: "provider",
                  onRetry: () => {},
                  onOpenTerminal: () => {},
                  onOpenQuotas: () => {},
                }),
                h("div", { className: "mp-shell", style: { height: 280, overflow: "auto", border: "1px solid var(--divider)", borderRadius: 12 } },
                  h(ExperimentalSessionsHubWeb, { onSelectAgent: () => {}, onOpenDevices: () => {}, onOpenSettings: () => {} }),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
};
window.run = window.mountScene;
`;

test("real browser Light + Dark: sidebar red error badge + statusNote, Swarm 3 失败 badge, top tab badges, TerminalErrorBanner & fine-grained ChatAgentErrorCard", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: errorVisBrowserEntry,
      entries: [
        "src/shell/ShellSidebar.tsx",
        "src/shell/ShellWork.tsx",
        "src/components/TerminalErrorBanner.tsx",
        "src/components/ChatAgentErrorCard.tsx",
        "src/mobile/ExperimentalSessionsHubWeb.tsx",
      ],
    },
    async (page) => {
      await page.setViewport(1280, 860);

      for (const vp of [
        { w: 1440, h: 900, label: "wide-1440" },
        { w: 960, h: 720, label: "narrow-960" },
      ]) {
        await page.setViewport(vp.w, vp.h);
        for (const theme of ["light", "dark"] as const) {
          const ctxLabel = `${vp.label}/${theme}`;
          await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
          await page.evalJson(`mountScene()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="terminal-error-banner"]') && document.querySelector('[data-testid="sidebar-swarm-failed-badge"]'))`);

          const snap = await page.evalJson(`(() => {
            const errRow = document.querySelector('[data-agent-key="host-1/hc:t5zp"]');
            const warnRow = document.querySelector('[data-agent-key="host-1/hc:t5s5"]');
            const errStatusKind = errRow?.querySelector('[data-status-kind]')?.getAttribute('data-status-kind');
            const errStatusText = errRow?.querySelector('[data-status-kind]')?.textContent?.trim() || "";
            const errNote = errRow?.querySelector('[data-testid="sidebar-agent-error-note"]')?.textContent?.trim() || "";
            const warnFailedBadge = warnRow?.querySelector('[data-testid="sidebar-swarm-failed-badge"]')?.textContent?.trim() || "";
            const warnStatusKind = warnRow?.querySelector('[data-status-kind]')?.getAttribute('data-status-kind');
            const tabErrDots = document.querySelectorAll('.v3-tab [data-status-kind="error"]').length;
            const tabFailBadges = Array.from(document.querySelectorAll('[data-testid="tab-swarm-failed-badge"]')).map(el => el.textContent?.trim());
            const errBanner = document.querySelector('[data-testid="banner-slot-error"] [data-testid="terminal-error-banner"]')?.textContent?.trim() || "";
            const warnBanner = document.querySelector('[data-testid="banner-slot-warn"] [data-testid="terminal-error-banner"]')?.textContent?.trim() || "";
            const cardTitles = Array.from(document.querySelectorAll('[data-testid="chat-agent-error-card"] .t3-error-card-title')).map(el => el.textContent?.trim());
            const h5ErrRow = document.querySelector('[data-testid="mp-exp-session-row-host-1/hc:t5zp"]');
            const h5WarnRow = document.querySelector('[data-testid="mp-exp-session-row-host-1/hc:t5s5"]');
            const h5ErrGlyphKind = h5ErrRow?.querySelector('[data-status-kind]')?.getAttribute('data-status-kind');
            const h5ErrText = h5ErrRow?.textContent?.trim() || "";
            const h5HubText = document.querySelector('[data-testid="experimental-sessions-hub-web"]')?.textContent || "";
            const h5WarnFailedBadge = h5WarnRow?.querySelector('[data-testid="mp-exp-row-swarm-failed"]')?.textContent?.trim() || "";

            // Check geometry WITH active top-right floating PiP overlay: zero clipping, zero elementFromPoint occlusion!
            const actionBtns = Array.from(document.querySelectorAll('[data-testid="terminal-error-banner"] button'));
            const clipped = [];
            const occluded = [];
            for (const b of actionBtns) {
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight) clipped.push(b.textContent?.trim() || b.getAttribute("data-testid") || "btn");
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              if (!hit || (!b.contains(hit) && !hit.contains(b))) occluded.push((b.getAttribute("data-testid") || "btn") + "<-" + (hit?.getAttribute("data-testid") || hit?.className || "null"));
            }
            const fullText = document.body.textContent || "";
            return { errStatusKind, errStatusText, errNote, warnFailedBadge, warnStatusKind, tabErrDots, tabFailBadges, errBanner, warnBanner, cardTitles, h5ErrGlyphKind, h5ErrText, h5HubText, h5WarnFailedBadge, clipped, occluded, fullText };
          })()`);

          assert.equal(snap.errStatusKind, "error", `${ctxLabel}: errored agent row must render red error indicator`);
          assert.ok(snap.errStatusText.includes("出错了"), `${ctxLabel}: errored indicator displays 出错了`);
          assert.ok(snap.errNote.includes("network issue"), `${ctxLabel}: sidebar row surfaces statusNote`);
          assert.equal(snap.warnStatusKind, "working", `${ctxLabel}: running Swarm coordinator stays working`);
          assert.equal(snap.warnFailedBadge, "3 失败", `${ctxLabel}: sidebar shows 3 失败 badge alongside Swarm`);
          assert.equal(snap.tabErrDots, 1, `${ctxLabel}: top tab displays red error indicator`);
          assert.deepEqual(snap.tabFailBadges, ["3", "3"], `${ctxLabel}: top tabs display compact fail count badges`);
          assert.ok(snap.errBanner.includes("网络异常已暂停"), `${ctxLabel}: terminal error banner shows network error heading`);
          assert.ok(snap.warnBanner.includes("3 个子代理失败"), `${ctxLabel}: terminal warning banner shows 3 failed subagents`);
          assert.deepEqual(snap.cardTitles, ["网络异常已暂停", "登录/鉴权失效", "模型服务异常"]);
          assert.equal(snap.h5ErrGlyphKind, "error", `${ctxLabel}: H5 errored row (status=working, errored=true) renders red error status glyph`);
          assert.ok(snap.h5HubText.includes("需要你 · 1"), `${ctxLabel}: H5 hub renders 需要你 · 1 for errored status=working agent`);
          assert.ok(snap.h5ErrText.includes("出错了") && snap.h5ErrText.includes("network issue") && snap.h5ErrText.includes("3 失败"), `${ctxLabel}: H5 errored row shows 出错了, statusNote, and 3 失败`);
          assert.equal(snap.h5WarnFailedBadge, "3 失败", `${ctxLabel}: H5 working row renders 3 失败 Swarm badge`);
          assert.deepEqual(snap.clipped, [], `${ctxLabel}: zero clipped banner buttons`);
          assert.deepEqual(snap.occluded, [], `${ctxLabel}: zero PiP-occluded banner buttons`);
          assert.equal(EMOJI_RE.test(snap.fullText), false, `${ctxLabel}: zero Emoji anywhere in UI`);

          // Click "切到对话" and "收起提示" on the error banner -> verify real interaction!
          await page.evalJson(`document.querySelector('[data-testid="banner-slot-error"] [data-testid="terminal-error-switch-chat"]').click()`);
          assert.equal(await page.evalJson(`window.__state.switchedToChat`), 1);
          await page.evalJson(`document.querySelector('[data-testid="banner-slot-error"] [data-testid="terminal-error-dismiss"]').click()`);
          await page.waitFor(`!document.querySelector('[data-testid="banner-slot-error"] [data-testid="terminal-error-banner"]')`);
        }
      }

      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
    },
  );
});
