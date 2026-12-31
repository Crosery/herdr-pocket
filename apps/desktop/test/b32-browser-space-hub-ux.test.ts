/**
 * Permanent Real Headless Chromium + Unit Regression Suite for Browser Spaces Hub UI/UX (v0.3.46-beta.32):
 *  - Verifies display formatting rejects opaque raw token labels (`m2miovoq...`) and produces legible titles + domains.
 *  - Boots a real Vite module server + real Headless Chromium across Light & Dark themes and
 *    wide (1280x800), narrow (520x760), and mobile-H5 (420x840) viewports:
 *    1. Exact screenshot repro (0 spaces + 15 recently closed items + search box):
 *       - Proves ZERO ghost `0 页` pill, ZERO bounding-box overlap between `0 个浏览器空间`, search input,
 *         and toolbar buttons, ZERO viewport clipping, and `elementFromPoint` hit-test non-occlusion.
 *       - Verifies Recently Closed replaces raw slug titles with clean host/title and clicking "清空历史" -> "确认清空"
 *         empties the list cleanly.
 *    2. Full Management Console (Active user space + AI temp working + AI hibernated + Pinned + Handoff):
 *       - Proves ZERO overlap/clipping/occlusion across Light & Dark × wide & narrow viewports.
 *       - Executes real clicks on 固定 (Pin), 休眠 (Hibernate), and 一键清理闲置浏览器 (Clean Idle) and asserts
 *         real DOM state transitions (pinned & user & handoff spaces survive; idle unpinned AI spaces are cleaned).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  classifySpaceLifecycle,
  computeBrowserHubSummary,
  formatSpaceDisplayTitle,
  isOpaqueTokenLabel,
} from "../src/lib/browserSpaceDisplay.ts";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;
const EDGE_TOLERANCE_PX = 2;

interface ViewportCase {
  label: string;
  width: number;
  height: number;
}

const VIEWPORT_CASES: readonly ViewportCase[] = [
  { label: "wide-1280x800", width: 1280, height: 800 },
  { label: "narrow-520x760", width: 520, height: 760 },
  { label: "mobile-420x840", width: 420, height: 840 },
];

const THEMES: readonly ("light" | "dark")[] = ["light", "dark"];

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>BrowserSpacesHub QA Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__b32_hub_harness.js"></script>
  </body>
</html>`;

const HARNESS_ENTRY_JS = `
import React from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/ai-browser.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { BrowserSpacesHub } from "/src/components/BrowserSpacesHub.tsx";
import { browserSpacesStore } from "/src/lib/browserSpaces.ts";
import { native } from "/src/lib/native.ts";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") || "empty-recent";
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.setAttribute("data-theme", theme);

// Ensure native browser surface is enabled so Recently Closed renders in Scenario 1.
native.browserSupported = () => true;
native.browserClose = async () => {};

let previewSpaces;

if (mode === "empty-recent") {
  const recent = Array.from({ length: 15 }, (_, idx) => ({
    id: \`recent-\${idx + 1}\`,
    name: idx % 2 === 0 ? "m2miovoq" : \`研究页面 \${idx + 1}\`,
    kind: "user",
    ownership: "user",
    lifetime: "workbench",
    activeTabId: \`w:tab\${idx + 1}\`,
    tabs: [
      {
        id: \`w:tab\${idx + 1}\`,
        label: "p1",
        title: idx % 2 === 0 ? "m2miovoq..." : \`开发文档第 \${idx + 1} 章\`,
        url: \`https://docs-\${idx + 1}.example.com/guide/section-\${idx + 1}\`,
        openedBy: "user",
      },
    ],
  }));
  browserSpacesStore.set({
    spaces: [],
    activeSpaceId: "",
    bookmarks: [],
    recent,
  });
  previewSpaces = undefined;
} else {
  browserSpacesStore.set({ spaces: [], activeSpaceId: "", bookmarks: [], recent: [] });
  previewSpaces = [
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "native",
      space: {
        id: "user-docs",
        name: "项目文档",
        kind: "user",
        ownership: "user",
        owner: "user",
        pages: [{ label: "p1", title: "架构手册", url: "https://docs.example.com/arch", active: true }],
      },
    },
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "ai",
      space: {
        id: "ai-temp-1",
        name: "AI 临时检索",
        kind: "ai",
        ownership: "agentWorking",
        owner: "ai",
        profileId: "ephemeral-ai-temp-1",
        profileLabel: "临时隔离",
        pages: [
          { label: "p1", title: "检索结果", url: "https://search.example.com/q=spec", active: true },
          { label: "p2", title: "详情页", url: "https://search.example.com/item/1", active: false },
        ],
      },
    },
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "ai",
      space: {
        id: "ai-hib-2",
        name: "已休眠资料页",
        kind: "ai",
        ownership: "agentWorking",
        owner: "ai",
        hibernated: true,
        hibernatedAt: Date.now() - 180_000,
        pages: [{ label: "p1", title: "休眠文档", url: "https://archive.example.com/ref", active: true }],
      },
    },
    {
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "ai",
      space: {
        id: "ai-handoff-3",
        name: "登录授权确认",
        kind: "ai",
        ownership: "agentHandoff",
        owner: "ai",
        handoffReason: "需要你完成扫码验证",
        pages: [{ label: "p1", title: "账号登录", url: "https://auth.example.com/login", active: true }],
      },
    },
  ];
}

createRoot(document.getElementById("root")).render(
  React.createElement(
    ToastProvider,
    null,
    React.createElement(BrowserSpacesHub, previewSpaces ? { previewSpaces } : {}),
  ),
);
`;

const GEOMETRY_AUDIT_JS = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const tol = ${EDGE_TOLERANCE_PX};
  const visible = (el) => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const overlapArea = (a, b) => {
    const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return x * y;
  };

  const hub = document.querySelector('[data-testid="browser-spaces-hub"]');
  if (!hub) return { ok: false, reason: "missing hub" };
  const hubRect = hub.getBoundingClientRect();

  // Check pairwise collisions among header title, filter seg, search wrap, and action buttons.
  const head = hub.querySelector(".ego-hub-head");
  const headItems = [];
  if (head) {
    const selectors = [".bhub-title", ".bhub-filter-seg", ".bhub-search-wrap", ".ego-attn-circle", ".bhub-toolbar-icon"];
    for (const sel of selectors) {
      for (const el of head.querySelectorAll(sel)) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        headItems.push({ sel, text: (el.textContent || "").trim().slice(0, 24), left: r.left, top: r.top, right: r.right, bottom: r.bottom });
      }
    }
  }
  const headOverlaps = [];
  for (let i = 0; i < headItems.length; i += 1) {
    for (let j = i + 1; j < headItems.length; j += 1) {
      const area = overlapArea(headItems[i], headItems[j]);
      if (area > 2) {
        headOverlaps.push({ a: headItems[i], b: headItems[j], area: Math.round(area) });
      }
    }
  }

  // Check zero clipping + elementFromPoint hit-test on all visible header & governance controls.
  const clipped = [];
  const occluded = [];
  const controls = hub.querySelectorAll(".ego-hub-head button, .ego-hub-head input, .bhub-gov-strip button");
  for (const el of controls) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.left < -tol || r.top < -tol || r.right > vw + tol || r.bottom > vh + tol) {
      clipped.push({
        label: el.getAttribute("aria-label") || (el.textContent || "").trim(),
        rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
        vw,
        vh,
      });
      continue;
    }
    if (el.disabled) continue;
    const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
    const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) {
      occluded.push({
        label: el.getAttribute("aria-label") || (el.textContent || "").trim(),
        hitTag: hit ? hit.tagName + "." + hit.className : "null",
      });
    }
  }

  // Ensure governance strip and header never overlap vertically.
  const govStrip = hub.querySelector('[data-testid="browser-hub-governance-strip"]');
  let headGovOverlap = 0;
  if (head && govStrip && visible(govStrip)) {
    headGovOverlap = Math.round(overlapArea(head.getBoundingClientRect(), govStrip.getBoundingClientRect()));
  }

  const zeroPageGhost = Boolean(hub.querySelector('[data-testid="browser-space-governance-count"]'));
  const titleText = (hub.querySelector(".bhub-title")?.textContent || "").trim();
  const hasEmoji = /\\p{Extended_Pictographic}/u.test(hub.textContent || "");

  return {
    ok: true,
    hubClipped: hubRect.left < -tol || hubRect.right > vw + tol || hubRect.top < -tol || hubRect.bottom > vh + tol,
    headItemCount: headItems.length,
    headOverlaps,
    headGovOverlap,
    clipped,
    occluded,
    zeroPageGhost,
    titleText,
    hasEmoji,
  };
})()`;

describe("Browser Spaces Hub UI/UX & Real Headless Chromium Acceptance (v0.3.46-beta.32)", () => {
  test("display helpers filter opaque token slugs (m2miovoq...) and summarize lifecycle counts accurately", () => {
    assert.equal(isOpaqueTokenLabel("m2miovoq"), true);
    assert.equal(isOpaqueTokenLabel("m2miovoq..."), true);
    assert.equal(isOpaqueTokenLabel("bs-2-a9k3"), true);
    assert.equal(isOpaqueTokenLabel("项目架构手册"), false);

    const formatted = formatSpaceDisplayTitle({
      spaceName: "m2miovoq",
      pageTitle: "m2miovoq...",
      url: "https://www.docs.example.com/guide/start",
    });
    assert.equal(formatted.title, "docs.example.com");
    assert.equal(formatted.title.includes("m2miovoq"), false);

    const summary = computeBrowserHubSummary([
      {
        hostId: "h1",
        hostName: "mac",
        isLocalHost: true,
        engineKind: "native",
        space: { id: "u1", name: "文档", kind: "user", ownership: "user", owner: "user", pinned: true, pages: [{ label: "p1", title: "A", url: "https://a.example.com" }] },
      },
      {
        hostId: "h1",
        hostName: "mac",
        isLocalHost: true,
        engineKind: "ai",
        space: { id: "a1", name: "检索", kind: "ai", ownership: "agentWorking", owner: "ai", pages: [{ label: "p1", title: "B", url: "https://b.example.com" }, { label: "p2", title: "C", url: "https://c.example.com" }] },
      },
      {
        hostId: "h1",
        hostName: "mac",
        isLocalHost: true,
        engineKind: "ai",
        space: { id: "a2", name: "休眠", kind: "ai", ownership: "agentWorking", owner: "ai", hibernated: true, pages: [{ label: "p1", title: "D", url: "https://d.example.com" }] },
      },
    ]);
    assert.equal(summary.totalSpaces, 3);
    assert.equal(summary.totalPages, 4);
    assert.equal(summary.activeSpaces, 2);
    assert.equal(summary.hibernatedSpaces, 1);
    assert.equal(summary.aiTempSpaces, 2);
    assert.equal(summary.pinnedSpaces, 1);
    assert.equal(summary.cleanableIdleAiSpaces, 2);
    assert.ok(summary.estimatedSavedMb > 0);

    const pinnedFlags = classifySpaceLifecycle({
      hostId: "h1",
      hostName: "mac",
      isLocalHost: true,
      engineKind: "ai",
      space: { id: "a3", name: "固定AI", kind: "ai", ownership: "agentWorking", owner: "ai", pinned: true, pages: [] },
    });
    assert.equal(pinnedFlags.isPinned, true);
    assert.equal(pinnedFlags.isAiTemp, false, "pinned AI space is no longer labeled disposable AI temp");
  });

  test("Real Headless Chromium: zero overlap/clipping/occlusion in Light+Dark × wide/narrow/mobile + interactive pin/hibernate/clean-idle/clear-recent", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b32-hub-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      const proc = browser?.proc;
      try {
        proc?.stderr?.removeAllListeners();
        proc?.stderr?.destroy();
        proc?.stdout?.removeAllListeners();
        proc?.stdout?.destroy();
      } catch {
        // ignore stream cleanup errors
      }
      await browser?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: CLEANUP_MAX_RETRIES,
        retryDelay: CLEANUP_RETRY_DELAY_MS,
      });
    });

    const port = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
      logLevel: "silent",
      plugins: [
        {
          name: "b32-hub-qa-harness",
          resolveId(id) {
            if (id === "/__b32_hub_harness.js") return "\0b32-hub-harness.js";
            return null;
          },
          load(id) {
            if (id === "\0b32-hub-harness.js") return HARNESS_ENTRY_JS;
            return null;
          },
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              const reqPath = (req.url ?? "").split("?")[0];
              if (reqPath === "/__b32_hub_harness.html") {
                const html = await server.transformIndexHtml(req.url ?? "/__b32_hub_harness.html", HARNESS_HTML);
                res.statusCode = 200;
                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.end(html);
                return;
              }
              next();
            });
          },
        },
      ],
    });
    await vite.listen();
    const baseUrl = `http://127.0.0.1:${port}/__b32_hub_harness.html`;
    browser = await HeadlessCdpSession.launch(chromeBin);

    // Scenario 1: Exact screenshot repro (0 spaces + 15 recently closed + search) across Light/Dark × wide/narrow/mobile
    for (const theme of THEMES) {
      for (const vp of VIEWPORT_CASES) {
        await browser.setViewport(vp.width, vp.height);
        await browser.goto(`${baseUrl}?mode=empty-recent&theme=${theme}`);
        await browser.waitFor(`Boolean(document.querySelector('[data-testid="browser-spaces-hub"]'))`);
        await browser.waitFor(`Boolean(document.querySelector('[data-testid="browser-recently-closed"]'))`);

        const audit = await browser.evalJson(GEOMETRY_AUDIT_JS);
        assert.equal(audit.ok, true, `${theme}/${vp.label}: hub failed to render`);
        assert.equal(audit.titleText, "0 个浏览器空间");
        assert.equal(audit.zeroPageGhost, false, `${theme}/${vp.label}: ghost 0 页 pill must never appear`);
        assert.equal(audit.hubClipped, false, `${theme}/${vp.label}: modal dialog clipped viewport`);
        assert.deepEqual(audit.headOverlaps, [], `${theme}/${vp.label}: header elements overlapped: ${JSON.stringify(audit.headOverlaps)}`);
        assert.equal(audit.headGovOverlap, 0, `${theme}/${vp.label}: header overlapped governance strip`);
        assert.deepEqual(audit.clipped, [], `${theme}/${vp.label}: controls clipped: ${JSON.stringify(audit.clipped)}`);
        assert.deepEqual(audit.occluded, [], `${theme}/${vp.label}: controls occluded: ${JSON.stringify(audit.occluded)}`);
        assert.equal(audit.hasEmoji, false, `${theme}/${vp.label}: hub must contain zero emoji`);
      }
    }

    // Verify opaque slug replacement & 1-click "清空历史" -> "确认清空" transition in Scenario 1
    const recentTitles = await browser.evalJson(
      `Array.from(document.querySelectorAll('.bh-recent-title')).map((el) => (el.textContent || '').trim())`,
    );
    assert.ok(Array.isArray(recentTitles) && recentTitles.length > 0);
    assert.equal(
      recentTitles.some((txt: string) => /m2miovoq/i.test(txt)),
      false,
      `Recently Closed must replace raw opaque slug labels, got: ${JSON.stringify(recentTitles)}`,
    );
    await browser.evalJson(`document.querySelector('[data-testid="browser-recent-clear-all"]')?.click()`);
    await browser.waitFor(`Boolean(document.querySelector('[data-testid="browser-recent-confirm-clear-all"]'))`);
    await browser.evalJson(`document.querySelector('[data-testid="browser-recent-confirm-clear-all"]')?.click()`);
    await browser.waitFor(`!document.querySelector('[data-testid="browser-recently-closed"]')`);

    // Scenario 2: Full Management Console across Light/Dark × wide & narrow viewports + real Pin / Hibernate / Clean Idle clicks
    for (const theme of THEMES) {
      for (const vp of VIEWPORT_CASES.slice(0, 2)) {
        await browser.setViewport(vp.width, vp.height);
        await browser.goto(`${baseUrl}?mode=console&theme=${theme}`);
        await browser.waitFor(`Boolean(document.querySelector('[data-testid="browser-hub-governance-strip"]'))`);

        const audit = await browser.evalJson(GEOMETRY_AUDIT_JS);
        assert.equal(audit.ok, true, `console/${theme}/${vp.label}: hub failed to render`);
        assert.equal(audit.titleText, "4 个浏览器空间");
        assert.equal(audit.hubClipped, false, `console/${theme}/${vp.label}: modal dialog clipped viewport`);
        assert.deepEqual(audit.headOverlaps, [], `console/${theme}/${vp.label}: header overlap: ${JSON.stringify(audit.headOverlaps)}`);
        assert.equal(audit.headGovOverlap, 0, `console/${theme}/${vp.label}: header/gov overlap`);
        assert.deepEqual(audit.clipped, [], `console/${theme}/${vp.label}: controls clipped: ${JSON.stringify(audit.clipped)}`);
        assert.deepEqual(audit.occluded, [], `console/${theme}/${vp.label}: controls occluded: ${JSON.stringify(audit.occluded)}`);
        assert.equal(audit.hasEmoji, false, `console/${theme}/${vp.label}: zero emoji`);
      }
    }

    // Real interactive transitions on console mode (wide dark already loaded):
    // 1) Pin ai-temp-1 so it becomes protected from 1-click clean idle
    await browser.setViewport(1280, 800);
    await browser.goto(`${baseUrl}?mode=console&theme=light`);
    await browser.waitFor(`Boolean(document.querySelector('[data-testid="browser-space-pin-ai-temp-1"]'))`);

    await browser.evalJson(`document.querySelector('[data-testid="browser-space-pin-ai-temp-1"]')?.click()`);
    await browser.waitFor(
      `document.querySelector('[data-testid="browser-space-pin-ai-temp-1"]')?.getAttribute('aria-pressed') === 'true'`,
    );
    const pinnedCountText = await browser.evalJson(
      `(document.querySelector('[data-testid="browser-hub-stat-pinned"]')?.textContent || '').trim()`,
    );
    assert.match(pinnedCountText, /已固定\s*1/);

    // 2) Hibernate user-docs in 1 click -> transitions card to hibernated & updates resource summary
    await browser.evalJson(`document.querySelector('[data-testid="browser-space-hibernate-user-docs"]')?.click()`);
    await browser.waitFor(
      `document.querySelector('[data-testid="browser-space-card-user-docs"]')?.getAttribute('data-hibernated') === '1'`,
    );
    const hibStatText = await browser.evalJson(
      `(document.querySelector('[data-testid="browser-hub-stat-hibernated"]')?.textContent || '').trim()`,
    );
    assert.match(hibStatText, /已休眠\s*2/);

    // 3) Click "一键清理闲置浏览器" -> removes unpinned idle AI space (ai-hib-2) while preserving pinned ai-temp-1, user-docs, and handoff ai-handoff-3!
    await browser.evalJson(`document.querySelector('[data-testid="browser-hub-clean-idle-btn"]')?.click()`);
    await browser.waitFor(`!document.querySelector('[data-testid="browser-space-card-ai-hib-2"]')`);
    const remainingIds = await browser.evalJson(
      `Array.from(document.querySelectorAll('[data-testid^="browser-space-card-"]')).map((el) => el.getAttribute('data-testid'))`,
    );
    assert.deepEqual(
      remainingIds.sort(),
      [
        "browser-space-card-ai-handoff-3",
        "browser-space-card-ai-temp-1",
        "browser-space-card-user-docs",
      ],
      "1-click idle cleanup MUST remove unpinned idle AI space while preserving user, pinned, and handoff spaces",
    );

    assert.deepEqual(browser.pageErrors, [], `Uncaught page errors: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `Console errors: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
