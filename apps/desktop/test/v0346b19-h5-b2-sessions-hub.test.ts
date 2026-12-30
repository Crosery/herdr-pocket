/**
 * Permanent compiled-render behavioral regression suite for B2 H5/Harmony `ExperimentalSessionsHubWeb`.
 * Zero `.tsx` source-grep: compiles real TSX modules via `registerHooks` and verifies:
 *  - Single-row topbar with `全部会话 ⌄` scope trigger (`全部电脑，切换电脑` / `<host>，切换电脑`),
 *    zero persistent stats sub-line, zero persistent host chip strip, zero fake QR scan button.
 *  - Real collapsible Scope & Collaboration panel (`hidden` + `inert` when collapsed, 0px homepage cost),
 *    carrying host scope options + lower-half `协作助理与房间` (`mp-exp-bot-strip`, omitted when 0 bots/rooms).
 *  - Global tail heading `空闲与全部 · N` vs single-host `其他会话 · N`.
 *  - `VendorAvatar` dark-theme prop forwarding, title-first rows, and cross-host attribution on pending items.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Agent, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_h5_b2_react_dom.mjs", import.meta.url).href;
const VIRTUAL_RADIX_DIALOG_URL = new URL("./__virtual_h5_b2_radix_dialog.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-h5b2-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-h5b2-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-dialog") {
      return { url: VIRTUAL_RADIX_DIALOG_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (n) => n; export default { ...RD, createPortal };',
      };
    }
    if (url === VIRTUAL_RADIX_DIALOG_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          import React from "react";
          const Ctx = React.createContext(false);
          export const Root = ({ open, children }) => React.createElement(Ctx.Provider, { value: Boolean(open) }, children);
          export const Portal = ({ children }) => React.useContext(Ctx) ? React.createElement(React.Fragment, null, children) : null;
          export const Overlay = ({ children, ...p }) => React.createElement("div", p, children);
          export const Content = ({ children, ...p }) => React.createElement("div", { role: "dialog", ...p }, children);
          export const Title = ({ children, ...p }) => React.createElement("h2", p, children);
          export const Description = ({ children, ...p }) => React.createElement("p", p, children);
          export const Close = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
          export const Trigger = ({ children, asChild, ...p }) => asChild ? children : React.createElement("button", { type: "button", ...p }, children);
        `,
      };
    }
    if (url.startsWith("virtual-h5b2-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export class FitAddon {} export class ImageAddon {} export class Unicode11Addon {} export class WebglAddon {} export default {};" };
    }
    if (url.startsWith("virtual-h5b2-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const code = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
        fileName: fileURLToPath(url),
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { botCollaborationStore } from "../src/lib/botCollaborationClient";
import { projectBotStore } from "../src/lib/projectBotClient";
import { liveStore, settingsStore } from "../src/lib/store";

const { ToastProvider } = await import("../src/components/PocketUI");
const { ExperimentalSessionsHubWeb, buildWebSessionRowMeta } = await import("../src/mobile/ExperimentalSessionsHubWeb");
const { MobileAppShell } = await import("../src/mobile/MobileAppShell");
const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function renderHub(): string {
  return renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(ExperimentalSessionsHubWeb, {
        onSelectAgent: () => {},
        onOpenDevices: () => {},
        onOpenAssistant: () => {},
      }),
    ),
  );
}

function makeDevice(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe("B2 H5 ExperimentalSessionsHubWeb: scope trigger, collapsible collab panel, dark icon parity & cross-host pending attribution", () => {
  test("1. Removes persistent stats sub-row & host chip strip, keeps collapsible hidden+inert scope panel, and switches tail heading globally vs single-host", () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    try {
      const h1 = makeDevice("h1", "MacBook Studio", true);
      const h2 = makeDevice("h2", "Linux Server", true);
      const a1 = makeAgent({
        key: "h1/blk",
        deviceId: "h1",
        harness: "codex",
        status: "blocked",
        title: "发版阻塞",
        where: "/workspace/api",
        interaction: { kind: "permission", source: "terminal", prompt: "确认发版？" },
        updatedAt: 5_000,
      });
      const a2 = makeAgent({
        key: "h2/blk",
        deviceId: "h2",
        harness: "claude",
        status: "blocked",
        title: "数据库迁移确认",
        where: "/workspace/db",
        interaction: { kind: "question", source: "terminal", prompt: "确认迁移？" },
        updatedAt: 4_500,
      });
      const a3 = makeAgent({ key: "h1/idl", deviceId: "h1", harness: "gemini", status: "idle", title: "文档校对", updatedAt: 2_000 });
      const a4 = makeAgent({ key: "h2/idl", deviceId: "h2", harness: "omp", status: "idle", title: "压测脚本", updatedAt: 1_500 });

      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true, theme: "dark", hostFilter: null });
      liveStore.set({ ...prevLive, link: "online", devices: { h1, h2 }, agents: { h1: [a1, a3], h2: [a2, a4] } });
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 5_000, llmCalls: 0, activeProjectId: "bot-pm", totalProjects: 1,
          totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [{
            bot: { projectId: "bot-pm", name: "产品经理", repoPath: "/workspace/api", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 },
            counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 1, latestUpdatedAt: 1,
          }],
        } as ProjectBotOverviewSnapshot,
      });
      botCollaborationStore.set({
        ...prevCollab,
        rooms: [{
          roomId: "room-1", name: "发版评审室", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead",
          sequence: 1, stoppedThroughSequence: 0, createdAt: 1, updatedAt: 1, messages: [],
        }],
        needsYou: {
          generatedAt: 5_000, nowCount: 1, todayCount: 0,
          items: [{
            id: "handoff:h-cross", urgency: "now", source: "handoff",
            title: "等待安全复核", summary: "请核对边界", createdAt: 4_800,
            deviceId: "h2", spaceName: "安全仓库", botId: "bot-pm", actionLabel: "去处理",
          }],
        },
        webActiveRoomId: null,
      });

      const globalHtml = renderHub();
      // Zero persistent stats row, zero horizontal host strip, zero fake QR scan
      assert.equal(globalHtml.includes("台电脑在线"), false, "persistent stats sub-line must be removed");
      assert.equal(globalHtml.includes("mp-exp-host-strip"), false, "persistent horizontal host chip strip must be removed");
      assert.equal(globalHtml.includes("扫码"), false, "must not fabricate fake QR scan entry on H5 sessions hub");

      // Scope trigger button carries accessible name & controls collapsible panel
      assert.match(globalHtml, /data-testid="mp-exp-scope-trigger"[^>]*aria-expanded="false"[^>]*aria-controls="mp-exp-scope-panel"[^>]*aria-label="全部电脑，切换电脑"/);
      assert.match(globalHtml, /data-testid="mp-exp-scope-panel"[^>]*hidden=""[^>]*inert=""/);

      // Collapsible panel contains real host options + lower-half collaboration group
      assert.match(globalHtml, /data-testid="mp-exp-scope-all"[\s\S]*?全部电脑/);
      assert.match(globalHtml, /data-testid="mp-exp-scope-host-h1"[\s\S]*?MacBook Studio/);
      assert.match(globalHtml, /data-testid="mp-exp-scope-host-h2"[\s\S]*?Linux Server/);
      assert.match(globalHtml, /协作助理与房间/);
      assert.match(globalHtml, /data-testid="mp-exp-bot-strip"[\s\S]*?产品经理[\s\S]*?发版评审室/);

      // Global tail heading stays 空闲与全部 · 2; cross-host pending rows carry explicit host attribution
      assert.match(globalHtml, /data-testid="mp-exp-tail-sec-head"><span>空闲与全部 · 2</);
      assert.match(globalHtml, /data-testid="mp-exp-session-row-h1\/blk"[\s\S]*?发版阻塞[\s\S]*?MacBook Studio/);
      assert.match(globalHtml, /data-testid="mp-exp-session-row-h2\/blk"[\s\S]*?数据库迁移确认[\s\S]*?Linux Server/);
      assert.match(globalHtml, /data-testid="mp-exp-needs-row-handoff:h-cross"[\s\S]*?Linux Server · 安全仓库/);

      // Single-host scope: trigger updates accessible name & title, tail heading switches to 其他会话 · 1, cross-host extra item filtered
      settingsStore.set({ ...settingsStore.get(), hostFilter: "h1" });
      const singleHostHtml = renderHub();
      assert.match(singleHostHtml, /data-testid="mp-exp-scope-trigger"[^>]*aria-label="MacBook Studio，切换电脑"/);
      assert.match(singleHostHtml, /class="mp-exp-scope-title truncate">MacBook Studio</);
      assert.match(singleHostHtml, /data-testid="mp-exp-tail-sec-head"><span>其他会话 · 1</);
      assert.equal(singleHostHtml.includes("handoff:h-cross"), false, "single-host filter must scope device-bound extra needs-you items");
    } finally {
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
    }
  });

  test("2. B2 e48859d6 parity: errored & non-needs-you blocked rows keep non-shrinking 出错了/需要你 head ahead of [host, space, preview] with full screen-reader aria-label", () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    try {
      const h1 = makeDevice("h1", "MacBook Studio", true);
      const h2 = makeDevice("h2", "Linux Build Server", true);
      const errAgent = makeAgent({
        key: "h2/err-1",
        deviceId: "h2",
        harness: "codex",
        status: "idle",
        errored: true,
        title: "发布流水线异常",
        where: "/workspace/release-pipeline",
        preview: "退出码 137 OOM",
        updatedAt: 5_000,
      });
      const blkAgent = makeAgent({
        key: "h2/blk-out",
        deviceId: "h2",
        harness: "claude",
        status: "blocked",
        title: "生产变更等待签字",
        where: "/workspace/infra-prod",
        preview: "请确认切换流量",
        interaction: { kind: "permission", source: "terminal", prompt: "请确认切换流量" },
        updatedAt: 4_800,
      });

      // Pure metadata assertions for both errored and non-NeedsYou blocked states
      const errMeta = buildWebSessionRowMeta(errAgent, { online: true, hostName: "Linux Build Server", inNeedsYouSection: false });
      assert.equal(errMeta.statusKey, "error");
      assert.equal(errMeta.semanticHead, "出错了");
      assert.equal(errMeta.statusTrailingOrigin, "Linux Build Server · /workspace/release-pipeline · 退出码 137 OOM");
      assert.equal(errMeta.ariaLabel, "发布流水线异常，出错了，Linux Build Server · /workspace/release-pipeline · 退出码 137 OOM");

      const blkOutMeta = buildWebSessionRowMeta(blkAgent, { online: true, hostName: "Linux Build Server", inNeedsYouSection: false });
      assert.equal(blkOutMeta.statusKey, "blocked");
      assert.equal(blkOutMeta.semanticHead, "需要你");
      assert.equal(blkOutMeta.statusTrailingOrigin, "Linux Build Server · /workspace/infra-prod · 请确认切换流量");
      assert.equal(blkOutMeta.ariaLabel, "生产变更等待签字，需要你，Linux Build Server · /workspace/infra-prod · 请确认切换流量");

      // Inside 需要你 section, blocked row omits redundant semanticHead while preserving host-first origin + screen-reader status
      const blkInMeta = buildWebSessionRowMeta(blkAgent, { online: true, hostName: "Linux Build Server", inNeedsYouSection: true });
      assert.equal(blkInMeta.semanticHead, null);
      assert.equal(blkInMeta.plainSub, "Linux Build Server · /workspace/infra-prod · 请确认切换流量");
      assert.equal(blkInMeta.ariaLabel, "生产变更等待签字，需要你，Linux Build Server · /workspace/infra-prod · 请确认切换流量");

      // Deduplicates preview when preview repeats "出错了"
      const dupPreviewErr = makeAgent({
        key: "h2/err-dup",
        deviceId: "h2",
        status: "idle",
        errored: true,
        title: "重试任务",
        where: "/workspace/retry",
        preview: "出错了",
      });
      const dupMeta = buildWebSessionRowMeta(dupPreviewErr, { online: true, hostName: "Linux Build Server", inNeedsYouSection: false });
      assert.equal(dupMeta.statusTrailingOrigin, "Linux Build Server · /workspace/retry");

      // Rendered DOM output: 出错了 sits in dedicated status-head span ahead of yielding origin span
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true, theme: "dark", hostFilter: null });
      liveStore.set({ ...prevLive, link: "online", devices: { h1, h2 }, agents: { h1: [], h2: [errAgent] } });
      projectBotStore.set({ ...prevBot, overview: null });
      botCollaborationStore.set({ ...prevCollab, rooms: [], needsYou: null, webActiveRoomId: null });
      const html = renderHub();
      assert.match(
        html,
        /data-testid="mp-exp-session-row-h2\/err-1"[^>]*aria-label="发布流水线异常，出错了，Linux Build Server · \/workspace\/release-pipeline · 退出码 137 OOM"/,
      );
      assert.match(
        html,
        /class="mp-v3-task-status-head is-error"[^>]*data-testid="mp-exp-row-status-head">出错了<\/span><span class="mp-v3-task-status-origin truncate"[^>]*data-testid="mp-exp-row-status-origin">· Linux Build Server · \/workspace\/release-pipeline · 退出码 137 OOM<\/span>/,
      );
    } finally {
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
    }
  });

  test("3. Single-coordinate H5 bottom boundary: flex-flow floating tabbar bounds .mp-scroll strictly above nav.top with single safe-bottom deduction and clean keyboard toggle", () => {
    const prevSettings = settingsStore.get();
    const prevLive = liveStore.get();
    try {
      const h1 = makeDevice("h1", "MacBook Studio", true);
      const a1 = makeAgent({ key: "h1/1", deviceId: "h1", status: "idle", title: "会话一" });
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", mobileUiV3: true, theme: "light", hostFilter: null });
      liveStore.set({ ...prevLive, link: "online", devices: { h1 }, agents: { h1: [a1] } });

      // With tabs visible: MobileAppShell mounts .mp-body and nav.mp-exp-tabbar as flex siblings under .mp-shell.is-v3
      const shellWithTabs = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(MobileAppShell, {
            tab: "agents",
            onTab: () => {},
            selectedAgentKey: null,
            onSelectAgent: () => {},
            workbenchAgent: null,
            onOpenWorkbench: () => {},
            onPairPhone: () => {},
            onConnectRelay: () => {},
            banner: null,
            overlays: null,
            fontSize: "14px",
          }),
        ),
      );
      assert.match(shellWithTabs, /class="mp-shell is-v3"/);
      assert.match(shellWithTabs, /class="mp-body"[\s\S]*class="mp-exp-scroll-stage"[\s\S]*data-testid="mp-exp-sessions-scroll"[\s\S]*data-testid="experimental-mobile-tabbar"/);

      // With detail screen active: MobileAppShell sets .no-tabs and omits .mp-exp-tabbar
      const shellDetail = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(MobileAppShell, {
            tab: "agents",
            onTab: () => {},
            selectedAgentKey: "h1/1",
            onSelectAgent: () => {},
            workbenchAgent: null,
            onOpenWorkbench: () => {},
            onPairPhone: () => {},
            onConnectRelay: () => {},
            banner: null,
            overlays: null,
            fontSize: "14px",
          }),
        ),
      );
      assert.match(shellDetail, /class="mp-shell is-v3 no-tabs"/);
      assert.equal(shellDetail.includes('data-testid="experimental-mobile-tabbar"'), false);

      // CSS layout contract: .mp-exp-tabbar is flex-flow (not position:fixed), consumes --safe-bottom once,
      // .mp-shell.is-v3 .mp-scroll has light tail padding without duplicate safe-bottom or +96px hack,
      // and .mp-exp-queue-pill-wrap is in-flow above .mp-scroll (0px row-1 occlusion).
      const v3Css = fs.readFileSync(resolve(DESKTOP_ROOT, "src/styles/mobile-v3.css"), "utf8");
      const tabbarBlock = v3Css.match(/^\.mp-exp-tabbar\s*\{([^}]*)\}/m)?.[1] ?? "";
      assert.ok(tabbarBlock.length > 0, ".mp-exp-tabbar rule must exist");
      assert.equal(/position:\s*fixed/.test(tabbarBlock), false, ".mp-exp-tabbar must occupy flex flow so .mp-scroll terminates above nav.top");
      assert.match(tabbarBlock, /flex-shrink:\s*0/);
      assert.match(tabbarBlock, /--safe-bottom/);

      const v3ScrollBlock = v3Css.match(/^\.mp-shell\.is-v3\s+\.mp-scroll\s*\{([^}]*)\}/m)?.[1] ?? "";
      assert.ok(v3ScrollBlock.length > 0, ".mp-shell.is-v3 .mp-scroll rule must exist");
      assert.equal(v3ScrollBlock.includes("96px"), false, ".mp-shell.is-v3 .mp-scroll must not rely on +96px dead tail padding");
      assert.equal(v3ScrollBlock.includes("--safe-bottom"), false, ".mp-shell.is-v3 .mp-scroll must not double-deduct --safe-bottom when tabbar is visible");

      const v3NoTabsScrollBlock = v3Css.match(/^\.mp-shell\.is-v3\.no-tabs\s+\.mp-scroll\s*\{([^}]*)\}/m)?.[1] ?? "";
      assert.match(v3NoTabsScrollBlock, /--safe-bottom/, ".mp-shell.is-v3.no-tabs .mp-scroll must deduct --safe-bottom once when tabbar is absent");
      assert.match(v3Css, /html\[data-kb-open="true"\]\s+\.mp-shell\.is-v3\s+\.mp-exp-tabbar\s*\{[^}]*display:\s*none/s);

      const queuePillBlock = v3Css.match(/^\.mp-exp-queue-pill-wrap\s*\{([^}]*)\}/m)?.[1] ?? "";
      assert.equal(/position:\s*(?:absolute|fixed)/.test(queuePillBlock), false, "queue pill wrapper must be in-flow above .mp-scroll so row 1 is never occluded");

      const botCss = fs.readFileSync(resolve(DESKTOP_ROOT, "src/styles/bot-collaboration.css"), "utf8");
      assert.equal(/\.bot-chat-composer-wrap\.is-mobile\s*\{[^}]*88px/s.test(botCss), false, "mobile bot composer must not retain +88px dead clearance hack");
    } finally {
      settingsStore.set(prevSettings);
      liveStore.set(prevLive);
    }
  });
});
