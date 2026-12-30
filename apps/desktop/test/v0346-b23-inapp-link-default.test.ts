/**
 * Permanent Regression Suite (v0.3.46-beta.23 — T-051 In-App Browser Link Default):
 * 1. Unit + Security + Seeded PBT on `inAppLinkRouter.ts`:
 *    - Safe `http://` / `https://` URLs route to the built-in browser by default (`openWebTab` in work mode,
 *      `openAssistantInlineBrowser` in Pure Assistant mode, reusing active inline browser space for sub-tabs).
 *    - Explicit escape hatches (Alt/Option, Shift, `forceExternal`, `mailto:`/`tel:`, explicit `onOpenExternal`)
 *      and non-Tauri environments (H5/Harmony/mobile-only shell) route cleanly to `openExternalUrl`.
 *    - Malicious/unsafe protocols (`javascript:`, `data:`, `file:`, `vbscript:`, `blob:`, control chars)
 *      are rejected fail-closed with zero opener side effects.
 * 2. Real Vite + Headless Chrome E2E Pointer Verification across ALL 5 UI surfaces:
 *    - Markdown normal links, bare URLs, backtick URLs (`.md-code-link`), code-fence open buttons (`.md-pre-open`)
 *    - Assistant inline prose & detail card links (`.asst-inline-link`)
 *    - File preview document links (`.pk-doc-link` in `PocketDocViewer`)
 *    - Terminal links (`TerminalSurface`: Cmd/Ctrl+Click -> in-app, Cmd/Ctrl+Alt+Click -> external,
 *      context menu "在内置浏览器打开" vs "在系统浏览器打开")
 *    - Both Workbench mode, Pure Assistant mode, and H5 fallback mode (`!__TAURI_INTERNALS__`),
 *      with zero console errors and zero uncaught page exceptions.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  IN_APP_LINK_TITLE_HINT,
  classifyLinkUrl,
  deriveInAppTabTitle,
  hasExternalOpenModifier,
  openChatOrDocUrl,
  resolveLinkRouteDecision,
  type InAppLinkRouterDeps,
} from "../src/lib/inAppLinkRouter.ts";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RM_OPTS = { recursive: true, force: true, maxRetries: 12, retryDelay: 80 } as const;

function makeMockDeps(overrides: Partial<InAppLinkRouterDeps> = {}) {
  const workTabs: Array<{ url: string; title?: string; spaceKey?: string | null }> = [];
  const assistantViews: Array<{ url: string; title: string }> = [];
  const externals: string[] = [];
  const deps: InAppLinkRouterDeps = {
    isInAppAvailable: () => true,
    getWorkbenchMode: () => "work",
    getSelectedSpace: () => "dev-host\u0000workspace",
    openWorkWebTab: (url, title, opts) => {
      workTabs.push({ url, title, spaceKey: opts?.spaceKey });
    },
    openAssistantWebView: (url, title) => {
      assistantViews.push({ url, title });
    },
    openExternal: (url) => {
      externals.push(url);
    },
    ...overrides,
  };
  return { deps, workTabs, assistantViews, externals };
}

function makeSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("inAppLinkRouter: URL safety, default built-in routing, escape hatches & H5 fallback", () => {
  test("classifyLinkUrl allows safe http(s)/mailto/tel and fails closed on dangerous or malformed URLs", () => {
    assert.deepEqual(classifyLinkUrl("https://pocket.example.com/docs?q=1#top"), {
      kind: "http",
      url: "https://pocket.example.com/docs?q=1#top",
      host: "pocket.example.com",
    });
    assert.deepEqual(classifyLinkUrl("  http://localhost:3000/preview  "), {
      kind: "http",
      url: "http://localhost:3000/preview",
      host: "localhost:3000",
    });
    assert.deepEqual(classifyLinkUrl("mailto:support@pocket.example.com"), {
      kind: "external_scheme",
      url: "mailto:support@pocket.example.com",
      scheme: "mailto",
    });
    assert.deepEqual(classifyLinkUrl("tel:+1-555-0100"), {
      kind: "external_scheme",
      url: "tel:+1-555-0100",
      scheme: "tel",
    });

    const malicious = [
      "",
      "   ",
      "not-a-url",
      "https://",
      "javascript:alert(1)",
      "  JaVaScRiPt:alert(1)",
      "java\tscript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "file:///etc/passwd",
      "FILE:///workspace/demo/secret.env",
      "blob:https://pocket.example.com/uuid",
      "about:blank",
      "https://pocket.example.com/a\r\nSet-Cookie:x=1",
      "mailto:bad@example.com\nbcc:evil@example.com",
      "tel:not-a-number",
    ];
    for (const bad of malicious) {
      const res = classifyLinkUrl(bad);
      assert.equal(res.kind, "blocked", `expected blocked for ${JSON.stringify(bad)}, got ${JSON.stringify(res)}`);
    }
  });

  test("openChatOrDocUrl routes safe http(s) to built-in browser by default and respects all escape hatches", () => {
    // 1. Default in Workbench mode -> openWorkWebTab with selected spaceKey + readable title
    const m1 = makeMockDeps();
    const d1 = openChatOrDocUrl("https://pocket.example.com/guide", { title: "使用指南" }, m1.deps);
    assert.deepEqual(d1, {
      action: "in_app",
      url: "https://pocket.example.com/guide",
      title: "使用指南",
      mode: "work_tab",
    });
    assert.deepEqual(m1.workTabs, [
      { url: "https://pocket.example.com/guide", title: "使用指南", spaceKey: "dev-host\u0000workspace" },
    ]);
    assert.deepEqual(m1.externals, []);

    // 2. Default in Pure Assistant mode -> openAssistantWebView so user sees page immediately
    const m2 = makeMockDeps({ getWorkbenchMode: () => "assistant" });
    const d2 = openChatOrDocUrl("https://pocket.example.com/brief", undefined, m2.deps);
    assert.equal(d2.action, "in_app");
    if (d2.action === "in_app") {
      assert.equal(d2.mode, "assistant_inline");
      assert.equal(d2.title, "pocket.example.com");
    }
    assert.deepEqual(m2.assistantViews, [{ url: "https://pocket.example.com/brief", title: "pocket.example.com" }]);
    assert.deepEqual(m2.workTabs, []);
    assert.deepEqual(m2.externals, []);

    // 3. Alt/Option-click -> external system browser
    const m3 = makeMockDeps();
    assert.equal(hasExternalOpenModifier({ altKey: true }), true);
    assert.equal(hasExternalOpenModifier({ shiftKey: true }), true);
    assert.equal(hasExternalOpenModifier({}), false);
    const d3 = openChatOrDocUrl("https://pocket.example.com/alt", { event: { altKey: true } }, m3.deps);
    assert.deepEqual(d3, { action: "external", url: "https://pocket.example.com/alt", reason: "modifier" });
    assert.deepEqual(m3.externals, ["https://pocket.example.com/alt"]);
    assert.deepEqual(m3.workTabs, []);

    // 4. Shift-click -> external system browser
    const m4 = makeMockDeps();
    const d4 = openChatOrDocUrl("https://pocket.example.com/shift", { event: { shiftKey: true } }, m4.deps);
    assert.deepEqual(d4, { action: "external", url: "https://pocket.example.com/shift", reason: "modifier" });
    assert.deepEqual(m4.externals, ["https://pocket.example.com/shift"]);
    assert.deepEqual(m4.workTabs, []);

    // 5. Explicit forceExternal -> external system browser
    const m5 = makeMockDeps();
    const d5 = openChatOrDocUrl("https://pocket.example.com/release", { forceExternal: true }, m5.deps);
    assert.deepEqual(d5, { action: "external", url: "https://pocket.example.com/release", reason: "force_external" });
    assert.deepEqual(m5.externals, ["https://pocket.example.com/release"]);
    assert.deepEqual(m5.workTabs, []);

    // 6. mailto: & tel: -> external system handler (never built-in browser tab)
    const m6 = makeMockDeps();
    const dMail = openChatOrDocUrl("mailto:team@pocket.example.com", undefined, m6.deps);
    const dTel = openChatOrDocUrl("tel:+86-10-55501234", undefined, m6.deps);
    assert.equal(dMail.action, "external");
    assert.equal(dTel.action, "external");
    assert.deepEqual(m6.externals, ["mailto:team@pocket.example.com", "tel:+86-10-55501234"]);
    assert.deepEqual(m6.workTabs, []);

    // 7. Explicit legacy/test `onOpenExternal` callback is respected verbatim
    const m7 = makeMockDeps();
    const customExternal: string[] = [];
    const d7 = openChatOrDocUrl(
      "https://pocket.example.com/callback",
      { onOpenExternal: (u) => void customExternal.push(u) },
      m7.deps,
    );
    assert.deepEqual(d7, {
      action: "external",
      url: "https://pocket.example.com/callback",
      reason: "explicit_callback",
    });
    assert.deepEqual(customExternal, ["https://pocket.example.com/callback"]);
    assert.deepEqual(m7.externals, []);
    assert.deepEqual(m7.workTabs, []);

    // 8. H5 / pure browser / unavailable built-in browser -> graceful external fallback
    const m8 = makeMockDeps({ isInAppAvailable: () => false });
    const d8 = openChatOrDocUrl("https://pocket.example.com/h5", undefined, m8.deps);
    assert.deepEqual(d8, { action: "external", url: "https://pocket.example.com/h5", reason: "no_in_app_browser" });
    assert.deepEqual(m8.externals, ["https://pocket.example.com/h5"]);
    assert.deepEqual(m8.workTabs, []);

    // 9. Runtime failure inside built-in opener -> graceful external fallback without throwing
    const m9 = makeMockDeps({
      openWorkWebTab: () => {
        throw new Error("tab store unavailable");
      },
    });
    const d9 = openChatOrDocUrl("https://pocket.example.com/recover", undefined, m9.deps);
    assert.deepEqual(d9, { action: "external", url: "https://pocket.example.com/recover", reason: "no_in_app_browser" });
    assert.deepEqual(m9.externals, ["https://pocket.example.com/recover"]);

    // 10. Unsafe URLs never invoke any opener even with forceExternal or explicit callback
    const m10 = makeMockDeps();
    const leaked: string[] = [];
    for (const evil of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "file:///etc/hosts"]) {
      const dec = openChatOrDocUrl(
        evil,
        { forceExternal: true, onOpenExternal: (u) => void leaked.push(u) },
        m10.deps,
      );
      assert.equal(dec.action, "blocked");
    }
    assert.deepEqual(leaked, []);
    assert.deepEqual(m10.externals, []);
    assert.deepEqual(m10.workTabs, []);
    assert.deepEqual(m10.assistantViews, []);

    // Title derivation cleans URL-as-label and clamps overlong titles
    assert.equal(deriveInAppTabTitle("https://pocket.example.com/a", "https://pocket.example.com/a"), "pocket.example.com");
    assert.equal(deriveInAppTabTitle("https://pocket.example.com/a", "  项目   说明  "), "项目 说明");
    assert.ok(deriveInAppTabTitle("https://pocket.example.com/a", "超".repeat(120)).length <= 80);
    assert.ok(IN_APP_LINK_TITLE_HINT.includes("内置浏览器") && IN_APP_LINK_TITLE_HINT.includes("系统浏览器"));
  });

  test("seeded PBT: 80 randomized URL/modifier/mode/capability combinations uphold security and routing invariants", () => {
    const rand = makeSeededPrng(0x20260b23);
    const safeHosts = ["pocket.example.com", "docs.example.org", "localhost:4173", "127.0.0.1:8080"];
    const badSchemes = ["javascript:", "JAVASCRIPT:", "data:text/html,", "file:///", "vbscript:", "blob:https://x/"];
    for (let i = 0; i < 80; i += 1) {
      const isMalicious = rand() < 0.35;
      const isNonHttp = !isMalicious && rand() < 0.2;
      const url = isMalicious
        ? `${badSchemes[Math.floor(rand() * badSchemes.length)]}payload-${i}`
        : isNonHttp
          ? rand() < 0.5
            ? `mailto:user${i}@pocket.example.com`
            : `tel:+155501${String(i).padStart(2, "0")}`
          : `${rand() < 0.5 ? "https" : "http"}://${safeHosts[Math.floor(rand() * safeHosts.length)]}/p/${i}?k=v`;
      const altKey = rand() < 0.25;
      const shiftKey = rand() < 0.25;
      const forceExternal = rand() < 0.2;
      const inAppAvailable = rand() < 0.7;
      const workbenchMode = rand() < 0.5 ? "work" : "assistant";

      const m = makeMockDeps({
        isInAppAvailable: () => inAppAvailable,
        getWorkbenchMode: () => workbenchMode,
      });
      const dec = resolveLinkRouteDecision(url, { event: { altKey, shiftKey }, forceExternal }, m.deps);
      const exec = openChatOrDocUrl(url, { event: { altKey, shiftKey }, forceExternal }, m.deps);
      assert.deepEqual(exec, dec);

      if (isMalicious) {
        assert.equal(dec.action, "blocked");
        assert.equal(m.workTabs.length + m.assistantViews.length + m.externals.length, 0);
      } else if (isNonHttp || altKey || shiftKey || forceExternal || !inAppAvailable) {
        assert.equal(dec.action, "external");
        assert.deepEqual(m.externals, [url]);
        assert.equal(m.workTabs.length + m.assistantViews.length, 0);
      } else {
        assert.equal(dec.action, "in_app");
        assert.equal(m.externals.length, 0);
        if (workbenchMode === "assistant") {
          assert.equal(m.assistantViews.length, 1);
          assert.equal(m.workTabs.length, 0);
        } else {
          assert.equal(m.workTabs.length, 1);
          assert.equal(m.assistantViews.length, 0);
        }
      }
    }
  });
});

describe("Real Vite + Headless Chrome E2E: Markdown, Notice, DocViewer & Terminal default to built-in browser", () => {
  test("real pointer clicks across all 5 surfaces route http(s) in-app by default, Alt/Shift/mailto/H5 externally, and block evil protocols", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      assert.ok(!process.env.CI, "desktop CI must have Chromium available");
      t.skip("Chromium unavailable");
      return;
    }

    const HARNESS_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>In-App Link Default E2E</title></head><body><div id="test" class="v3" style="padding:16px"></div><script type="module" src="/__inapp_link_e2e.tsx"></script></body></html>`;
    const VIRTUAL_RELAY = `
      export const isDirectConnected = () => false;
      export const getInteractiveRpcRoute = () => "relay";
      export const rpcCall = async () => ({});
      export function subscribeStream(_device, stream, params, receive) {
        if (stream === "terminal") {
          window.__TERM_SUBS__.set(params.agent, receive);
          return () => window.__TERM_SUBS__.delete(params.agent);
        }
        return () => {};
      }
    `;
    const HARNESS_TSX = `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { shellStore, setWorkbenchMode, closeAssistantInlineBrowser } from "/src/shell/shellStore.ts";
      import { localHostIdStore } from "/src/lib/fonts.ts";
      import { browserSpacesStore } from "/src/lib/browserSpaces.ts";
      localHostIdStore.set("remote-studio");
      import { RichMarkdown } from "/src/lib/markdown.tsx";
      import { AssistantInlineProseNotice } from "/src/components/AssistantInlineProseNotice.tsx";
      import { PocketDocViewer } from "/src/components/FilePreviewRenderers.tsx";
      import { TerminalSurface } from "/src/components/TerminalSurface.tsx";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/shell.css";
      import "/src/styles/assistant-call.css";
      import "/src/styles/file-preview.css";

      window.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("stub"); } };
      window.__TERM_SUBS__ = new Map();
      const externals = [];
      window.open = (url, target, opts) => {
        externals.push({ url: String(url), target, opts });
        return null;
      };

      const URLS = {
        mdLink: "https://pocket.example.com/md-link",
        mdBare: "https://pocket.example.com/md-bare",
        mdCode: "https://pocket.example.com/md-code",
        mdFence: "https://pocket.example.com/md-fence",
        mdMail: "mailto:docs@pocket.example.com",
        noticeInline: "https://pocket.example.com/notice-inline",
        noticeDetail: "https://pocket.example.com/notice-detail",
        noticeBody: "https://pocket.example.com/notice-body",
        docLink: "https://pocket.example.com/doc-link",
        docMail: "mailto:doc@pocket.example.com",
        termLink: "https://pocket.example.com/term-link",
      };

      const mdText = [
        "普通链接：[产品文档](" + URLS.mdLink + ") 与裸地址 " + URLS.mdBare + " 与邮件 [发信](" + URLS.mdMail + ")",
        "",
        "反引号地址：\`" + URLS.mdCode + "\`",
        "",
        "危险拦截：[脚本](javascript:alert(1)) [数据](data:text/html,boom)",
        "",
        "~~~text",
        URLS.mdFence,
        "~~~",
      ].join("\\n");

      const inlineAnchorNotice = {
        id: "n-inline",
        ts: Date.now(),
        kind: "done",
        title: "任务完成",
        body: "请查看 @锚点 与 [行内通知链接](" + URLS.noticeInline + ") 以及 [拦截](javascript:alert(2))",
        verdict: "ok",
        triageTier: 1,
        presentation: "inline_prose",
        anchors: [{ id: "a1", label: "锚点", status: "done", targetKind: "task", targetId: "t1" }],
        collapsibleDetails: [
          { id: "d1", label: "明细", status: "info", summary: "详见 [明细链接](" + URLS.noticeDetail + ")" },
        ],
      };

      const bodyNotice = {
        id: "n-body",
        ts: Date.now(),
        kind: "reminder",
        title: "早报",
        body: "完整简报请见 [简报链接](" + URLS.noticeBody + ")",
        verdict: "ok",
        triageTier: 1,
        presentation: "inline_prose",
      };

      const previewDoc = {
        parseMs: 3,
        blocks: [
          {
            kind: "paragraph",
            runs: [
              { text: "安全文档链接", href: URLS.docLink },
              { text: " · " },
              { text: "邮件联系", href: URLS.docMail },
              { text: " · " },
              { text: "恶意脚本", href: "javascript:alert(3)" },
              { text: " · " },
              { text: "恶意数据", href: "data:text/html,evil" },
              { text: " · " },
              { text: "本地文件注入", href: "file:///etc/passwd" },
            ],
          },
        ],
      };

      const termAgent = {
        key: "remote-studio/hc:term1",
        localId: "term1",
        source: "hc",
        deviceId: "remote-studio",
        deviceName: "Remote Studio",
        harness: "shell",
        isShell: true,
      };

      const root = createRoot(document.getElementById("test"));
      flushSync(() => {
        root.render(
          React.createElement(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "12px" } },
            React.createElement("section", { id: "sec-md" }, React.createElement(RichMarkdown, { text: mdText })),
            React.createElement(
              "section",
              { id: "sec-notice" },
              React.createElement(AssistantInlineProseNotice, {
                notice: inlineAnchorNotice,
                onOpenAgent: () => {},
                onOpenTask: () => {},
              }),
              React.createElement(AssistantInlineProseNotice, {
                notice: bodyNotice,
                onOpenAgent: () => {},
                onOpenTask: () => {},
              }),
            ),
            React.createElement(
              "section",
              { id: "sec-doc" },
              React.createElement(PocketDocViewer, { doc: previewDoc, fileName: "spec.docx" }),
            ),
            React.createElement(
              "section",
              { id: "sec-term", style: { width: "680px", height: "200px", position: "relative" } },
              React.createElement(TerminalSurface, { agent: termAgent, active: true, focused: true }),
            ),
          ),
        );
      });

      window.__E2E__ = {
        URLS,
        feedTerminalLine: (text) => {
          const sub = window.__TERM_SUBS__.get(termAgent.key);
          if (!sub) return false;
          sub({ kind: "terminal_data", data: btoa(text), seq: 1 });
          return true;
        },
        setTauri: (enabled) => {
          if (enabled) {
            window.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error("stub"); } };
          } else {
            delete window.__TAURI_INTERNALS__;
          }
        },
        setMode: (mode) => {
          closeAssistantInlineBrowser();
          setWorkbenchMode(mode, { sync: false });
        },
        resetRecorded: () => {
          externals.length = 0;
          closeAssistantInlineBrowser();
          shellStore.set((s) => ({ ...s, tabs: [], active: null }));
        },
        snapshot: () => {
          const st = shellStore.get();
          const webTabs = st.tabs
            .filter((t) => t.kind === "web")
            .map((t) => ({ id: t.id, url: t.url, title: t.title, active: st.active === t.id, browserSpaceId: t.browserSpaceId }));
          const inline = st.assistantInlineBrowser;
          const inlineSpace =
            inline && inline.kind === "native-browser"
              ? browserSpacesStore.get().spaces.find((sp) => sp.id === inline.browserSpaceId) ?? null
              : null;
          const unsafeAnchors = Array.from(document.querySelectorAll("a"))
            .map((a) => a.getAttribute("href") || "")
            .filter((href) => /^(?:javascript:|data:|vbscript:|file:)/i.test(href.trim()));
          return {
            webTabs,
            externals: [...externals],
            inlineBrowser: inline,
            inlineSpaceTabUrls: inlineSpace ? inlineSpace.tabs.map((tb) => tb.url) : [],
            unsafeAnchors,
            ctxMenuLabels: Array.from(document.querySelectorAll("[data-term-ctx-menu] .menu-item")).map((b) =>
              (b.textContent || "").trim(),
            ),
          };
        },
        pointOf: (selector) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          el.scrollIntoView({ block: "center" });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
        termRowPoint: (rowIndex) => {
          const screen = document.querySelector("#sec-term .xterm-screen");
          if (!screen) return null;
          screen.scrollIntoView({ block: "center" });
          const r = screen.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          const domRows = screen.querySelectorAll(".xterm-rows > div");
          const rowEl = domRows[rowIndex];
          if (rowEl) {
            const rr = rowEl.getBoundingClientRect();
            if (rr.height > 0) return { x: r.left + 90, y: rr.top + rr.height / 2 };
          }
          const rowsCount = Math.max(1, domRows.length || Math.round(r.height / 18));
          const rowHeight = r.height / rowsCount;
          return { x: r.left + 90, y: r.top + (rowIndex + 0.5) * rowHeight };
        },
        openTermContextMenuAt: (pt) => {
          const screen = document.querySelector("#sec-term .xterm-screen");
          if (!screen) return false;
          screen.dispatchEvent(
            new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: pt.x, clientY: pt.y, button: 2 }),
          );
          return true;
        },
      };
    `;

    const port = await reserveLoopbackPort();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-inapp-link-vite-"));
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      define: { __POCKET_TARGET__: JSON.stringify("desktop"), __APP_VERSION__: JSON.stringify("test") },
      resolve: { alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") } },
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
      optimizeDeps: {
        entries: [
          "src/lib/markdown.tsx",
          "src/components/AssistantInlineProseNotice.tsx",
          "src/components/FilePreviewRenderers.tsx",
          "src/components/TerminalSurface.tsx",
        ],
        include: ["react", "react-dom", "react-dom/client"],
      },
      plugins: [
        {
          name: "inapp-link-e2e-harness",
          enforce: "pre",
          resolveId(source, importer) {
            if (source === "/__inapp_link_e2e.tsx") return source;
            if (importer?.endsWith("/TerminalSurface.tsx") && source === "../lib/relay") return "virtual:inapp-term-relay";
            return null;
          },
          load(id) {
            if (id === "/__inapp_link_e2e.tsx") return HARNESS_TSX;
            if (id === "virtual:inapp-term-relay") return VIRTUAL_RELAY;
            return null;
          },
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (req.url !== "/") return next();
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(HARNESS_HTML);
            });
          },
        },
      ],
    });
    await vite.listen();
    const page: HeadlessCdpSession = await launchRenderer(chromeBin);
    try {

    const url = `http://127.0.0.1:${port}/`;
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.navigate", { url });
    await page.waitFor("Boolean(window.__E2E__)");

    const clickSelector = async (selector: string, modifiers = 0) => {
      const pt = await page.evalJson(`window.__E2E__.pointOf(${JSON.stringify(selector)})`);
      assert.ok(pt, `element not found for selector: ${selector}`);
      for (const type of ["mousePressed", "mouseReleased"] as const) {
        await page.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1, modifiers });
      }
    };

    // 1. Verify ZERO unsafe anchors across Markdown, AssistantInlineProseNotice, and PocketDocViewer
    const initial = await page.evalJson("window.__E2E__.snapshot()");
    assert.deepEqual(initial.unsafeAnchors, [], "zero javascript:/data:/file: anchors may render");

    // 2. Tauri Desktop + Workbench Mode: ALL 6 chat/doc/code/notice/preview link types open in built-in WebTab by default
    await page.evalJson('window.__E2E__.setTauri(true); window.__E2E__.setMode("work"); window.__E2E__.resetRecorded();');
    await clickSelector('#sec-md a[href="https://pocket.example.com/md-link"]');
    await clickSelector('#sec-md a[href="https://pocket.example.com/md-bare"]');
    await clickSelector("#sec-md .md-code-link");
    await clickSelector("#sec-md .md-pre-open");
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-inline"]');
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-detail"]');
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-body"]');
    await clickSelector('#sec-doc a[href="https://pocket.example.com/doc-link"]');

    await page.waitFor("window.__E2E__.snapshot().webTabs.length === 8");
    const workSnap = await page.evalJson("window.__E2E__.snapshot()");
    assert.deepEqual(
      workSnap.webTabs.map((w: { url: string }) => w.url),
      [
        "https://pocket.example.com/md-link",
        "https://pocket.example.com/md-bare",
        "https://pocket.example.com/md-code",
        "https://pocket.example.com/md-fence",
        "https://pocket.example.com/notice-inline",
        "https://pocket.example.com/notice-detail",
        "https://pocket.example.com/notice-body",
        "https://pocket.example.com/doc-link",
      ],
      "every Markdown, code, notice, and file preview link must open in-app WebTab by default",
    );
    assert.equal(workSnap.webTabs[7].active, true, "most recently clicked WebTab must become active immediately");
    assert.equal(workSnap.webTabs[0].title, "产品文档", "Markdown link label should populate tab title");
    assert.deepEqual(workSnap.externals, [], "default desktop clicks must not trigger external browser");

    // 3. Alt/Option-click, Shift-click, and mailto: escape hatches -> external system browser
    await page.evalJson("window.__E2E__.resetRecorded();");
    const escapeCases: Array<[string, number, string]> = [
      ['#sec-md a[href="https://pocket.example.com/md-link"]', 1, "https://pocket.example.com/md-link"], // Alt = 1
      ["#sec-md .md-code-link", 1, "https://pocket.example.com/md-code"],
      ["#sec-md .md-pre-open", 1, "https://pocket.example.com/md-fence"],
      ['#sec-notice a[href="https://pocket.example.com/notice-inline"]', 8, "https://pocket.example.com/notice-inline"], // Shift = 8
      ['#sec-doc a[href="https://pocket.example.com/doc-link"]', 1, "https://pocket.example.com/doc-link"],
      ['#sec-md a[href="mailto:docs@pocket.example.com"]', 0, "mailto:docs@pocket.example.com"],
      ['#sec-doc a[href="mailto:doc@pocket.example.com"]', 0, "mailto:doc@pocket.example.com"],
    ];
    for (let i = 0; i < escapeCases.length; i += 1) {
      const [sel, mods] = escapeCases[i]!;
      await clickSelector(sel, mods);
      await page.waitFor(`window.__E2E__.snapshot().externals.length === ${i + 1}`);
    }
    const escapeSnap = await page.evalJson("window.__E2E__.snapshot()");
    assert.equal(escapeSnap.webTabs.length, 0, "Alt/Shift/mailto clicks must not open in-app WebTabs");
    assert.deepEqual(
      escapeSnap.externals.map((e: { url: string }) => e.url),
      escapeCases.map((c) => c[2]),
    );

    // 4. Tauri Desktop + Pure Assistant Mode: clicks open/extend `assistantInlineBrowser` so user sees page right away
    await page.evalJson('window.__E2E__.setMode("assistant"); window.__E2E__.resetRecorded();');
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-inline"]');
    await page.waitFor("window.__E2E__.snapshot().inlineBrowser?.url === 'https://pocket.example.com/notice-inline'");
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-body"]');
    await page.waitFor("window.__E2E__.snapshot().inlineBrowser?.url === 'https://pocket.example.com/notice-body'");
    const asstSnap = await page.evalJson("window.__E2E__.snapshot()");
    assert.equal(asstSnap.inlineBrowser?.kind, "native-browser");
    assert.deepEqual(asstSnap.inlineSpaceTabUrls, [
      "https://pocket.example.com/notice-inline",
      "https://pocket.example.com/notice-body",
    ]);
    assert.deepEqual(asstSnap.externals, []);

    // 5. Real TerminalSurface xterm links (zero sleeps via distinct rows):
    //    - Right-click context menu: primary "在内置浏览器打开" -> in-app, secondary "在系统浏览器打开" -> external
    //    - Ctrl/Cmd+Click -> in-app WebTab; Ctrl/Cmd+Alt+Click -> external system browser
    await page.evalJson('window.__E2E__.setMode("work"); window.__E2E__.resetRecorded();');
    await page.waitFor(
      "window.__E2E__.feedTerminalLine('R0  https://pocket.example.com/term-ctx-inapp\\r\\nR1  https://pocket.example.com/term-ctx-ext\\r\\nR2  https://pocket.example.com/term-click-inapp\\r\\nR3  https://pocket.example.com/term-click-alt\\r\\n')",
    );
    await page.waitFor("Boolean(document.querySelector('#sec-term .xterm-screen'))");
    await page.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // 5a. Context menu primary action ("在内置浏览器打开") -> in-app WebTab
    const ptRow0 = await page.evalJson("window.__E2E__.termRowPoint(0)");
    assert.ok(ptRow0, "terminal row 0 point must be measurable");
    await page.evalJson(`window.__E2E__.openTermContextMenuAt(${JSON.stringify(ptRow0)})`);
    await page.waitFor("window.__E2E__.snapshot().ctxMenuLabels.includes('在内置浏览器打开')");
    const ctxSnap = await page.evalJson("window.__E2E__.snapshot()");
    assert.ok(ctxSnap.ctxMenuLabels.includes("在内置浏览器打开"), "terminal context menu primary label must open in-app");
    assert.ok(ctxSnap.ctxMenuLabels.includes("在系统浏览器打开"), "terminal context menu must keep external escape hatch");
    await clickSelector("[data-term-ctx-menu] .menu-item:nth-child(1)");
    await page.waitFor("window.__E2E__.snapshot().webTabs.some((t) => t.url === 'https://pocket.example.com/term-ctx-inapp')");

    // 5b. Context menu secondary action ("在系统浏览器打开") -> external system browser
    await page.evalJson("window.__E2E__.resetRecorded();");
    const ptRow1 = await page.evalJson("window.__E2E__.termRowPoint(1)");
    assert.ok(ptRow1, "terminal row 1 point must be measurable");
    await page.evalJson(`window.__E2E__.openTermContextMenuAt(${JSON.stringify(ptRow1)})`);
    await page.waitFor("window.__E2E__.snapshot().ctxMenuLabels.includes('在系统浏览器打开')");
    await clickSelector("[data-term-ctx-menu] .menu-item:nth-child(2)");
    await page.waitFor("window.__E2E__.snapshot().externals.some((e) => e.url === 'https://pocket.example.com/term-ctx-ext')");
    assert.equal((await page.evalJson("window.__E2E__.snapshot()")).webTabs.length, 0);

    // 5c. Ctrl/Cmd+Click -> in-app WebTab
    await page.evalJson("window.__E2E__.resetRecorded();");
    const ptRow2 = await page.evalJson("window.__E2E__.termRowPoint(2)");
    assert.ok(ptRow2, "terminal row 2 point must be measurable");
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await page.send("Input.dispatchMouseEvent", { type, x: ptRow2.x, y: ptRow2.y, button: "left", clickCount: 1, modifiers: 2 });
    }
    await page.waitFor("window.__E2E__.snapshot().webTabs.some((t) => t.url === 'https://pocket.example.com/term-click-inapp')");
    assert.equal((await page.evalJson("window.__E2E__.snapshot()")).externals.length, 0);

    // 5d. Ctrl/Cmd+Alt+Click (modifiers: 2 | 1 = 3) -> external system browser
    await page.evalJson("window.__E2E__.resetRecorded();");
    const ptRow3 = await page.evalJson("window.__E2E__.termRowPoint(3)");
    assert.ok(ptRow3, "terminal row 3 point must be measurable");
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await page.send("Input.dispatchMouseEvent", { type, x: ptRow3.x, y: ptRow3.y, button: "left", clickCount: 1, modifiers: 3 });
    }
    await page.waitFor("window.__E2E__.snapshot().externals.some((e) => e.url === 'https://pocket.example.com/term-click-alt')");
    assert.equal((await page.evalJson("window.__E2E__.snapshot()")).webTabs.length, 0);

    // 6. H5 / Pure Web Browser Fallback (`!__TAURI_INTERNALS__`): clicks gracefully fall back to openExternalUrl
    await page.evalJson("window.__E2E__.setTauri(false); window.__E2E__.resetRecorded();");
    await clickSelector('#sec-md a[href="https://pocket.example.com/md-link"]');
    await clickSelector("#sec-md .md-code-link");
    await clickSelector('#sec-notice a[href="https://pocket.example.com/notice-inline"]');
    await clickSelector('#sec-doc a[href="https://pocket.example.com/doc-link"]');
    await page.waitFor("window.__E2E__.snapshot().externals.length === 4");
    const h5Snap = await page.evalJson("window.__E2E__.snapshot()");
    assert.equal(h5Snap.webTabs.length, 0, "H5 web mode must not open broken placeholder WebTabs");
    assert.deepEqual(
      h5Snap.externals.map((e: { url: string }) => e.url),
      [
        "https://pocket.example.com/md-link",
        "https://pocket.example.com/md-code",
        "https://pocket.example.com/notice-inline",
        "https://pocket.example.com/doc-link",
      ],
    );

    assert.deepEqual(page.pageErrors, [], "zero uncaught page errors");
    assert.deepEqual(page.consoleErrors, [], "zero console errors");
    } finally {
      await page.close();
      vite.httpServer?.closeAllConnections?.();
      await vite.close();
      try { fs.rmSync(cacheDir, RM_OPTS); } catch { /* ignore */ }
    }
  });
});
