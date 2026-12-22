/**
 * Permanent cross-contract regression suite for Heavy HTML Isolated Preview `surfaceId`.
 *
 * Reproduces the production P0 failure where WorkbenchView passed raw file paths
 * (`file-html:<id>:<device>:<absPath>`, >32 chars with `/` and `.`) into Tauri
 * `browser_open`, causing `apps/desktop/src-tauri/src/browser.rs::label_for` to reject
 * 100% of >2 MiB HTML previews with "浏览器页面的编号不对".
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  BROWSER_SURFACE_ID_MAX_LEN,
  BROWSER_SURFACE_ID_RE,
  formatIsolatedHtmlSurfaceId,
  isValidBrowserSurfaceId,
  normalizeBrowserSurfaceId,
} from "../src/lib/isolatedHtmlSurfaceId.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

/** Exact JS mirror of `apps/desktop/src-tauri/src/browser.rs::label_for`. */
function assertRustLabelForContract(id: string): string {
  const ok =
    id.length > 0 &&
    id.length <= BROWSER_SURFACE_ID_MAX_LEN &&
    BROWSER_SURFACE_ID_RE.test(id);
  if (!ok) {
    throw new Error("浏览器页面的编号不对");
  }
  return `browser-${id}`;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("formatIsolatedHtmlSurfaceId & normalizeBrowserSurfaceId satisfy Rust label_for across real, CJK, Windows, and 200 seeded random paths", () => {
  const exactFailingPath =
    "/workspace/brain/9f884a33-c166-497f-84d8-6fa5a1dc7081/v0.3.46-beta.5-delivery-report.html";
  const idA = formatIsolatedHtmlSurfaceId(1, "dev-local-mac", exactFailingPath);
  assert.ok(isValidBrowserSurfaceId(idA), `Expected valid surface ID, got ${idA}`);
  assert.ok(idA.length <= 28, `Expected <= 28 chars, got ${idA.length} (${idA})`);
  assert.match(idA, /^html:1:[0-9a-f]{12}$/);
  assert.equal(assertRustLabelForContract(idA), `browser-${idA}`);

  // Short valid IDs must pass through normalizeBrowserSurfaceId untouched (backwards compat).
  assert.equal(normalizeBrowserSurfaceId("html-preview-1"), "html-preview-1");
  assert.equal(normalizeBrowserSurfaceId("panel-web"), "panel-web");
  assert.equal(normalizeBrowserSurfaceId("w:k3x9"), "w:k3x9");

  // Raw invalid path (>32 chars, contains `/` and `.`) must normalize deterministically to 23 chars.
  const rawInvalid = `file-html:1:local:${exactFailingPath}`;
  assert.equal(isValidBrowserSurfaceId(rawInvalid), false);
  const normalized = normalizeBrowserSurfaceId(rawInvalid);
  assert.equal(normalized.length, 23);
  assert.match(normalized, /^html:n:[0-9a-f]{16}$/);
  assert.equal(normalizeBrowserSurfaceId(rawInvalid), normalized);
  assert.equal(assertRustLabelForContract(normalized), `browser-${normalized}`);

  // Edge cases: 400-char nested CJK, Windows backslashes, spaces, dots, empty strings.
  const edgePaths = [
    `${"/深层目录/中文报告 2026.12.22".repeat(18)}/最终交付报告.v0.3.46-beta.5.html`,
    "C:\\Projects\\My Reports (Final)\\v0.3.46-beta.5\\delivery report #1.html",
    "../../../relative/../dot.html",
    "",
  ];
  const seen = new Set<string>();
  for (let i = 0; i < edgePaths.length; i += 1) {
    const formatted = formatIsolatedHtmlSurfaceId(i + 1, "host-edge", edgePaths[i]!);
    assert.ok(isValidBrowserSurfaceId(formatted));
    assert.ok(formatted.length <= 28);
    assertRustLabelForContract(formatted);
    seen.add(formatted);
  }
  assert.equal(seen.size, edgePaths.length, "Distinct edge paths must produce distinct surface IDs");

  // 200 seeded random paths property test.
  const rng = mulberry32(0x304605);
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/_-. ()中文测试";
  const generated = new Set<string>();
  for (let n = 0; n < 200; n += 1) {
    const segCount = 2 + Math.floor(rng() * 8);
    const segs: string[] = [];
    for (let s = 0; s < segCount; s += 1) {
      const len = 4 + Math.floor(rng() * 32);
      let seg = "";
      for (let k = 0; k < len; k += 1) {
        seg += alphabet[Math.floor(rng() * alphabet.length)]!;
      }
      segs.push(seg);
    }
    const syntheticPath = `/${segs.join("/")}/report-${n}.html`;
    const fid = formatIsolatedHtmlSurfaceId(n, `host-${n % 5}`, syntheticPath);
    assert.ok(isValidBrowserSurfaceId(fid), `Invalid formatted ID: ${fid}`);
    assert.ok(fid.length <= 28, `Formatted ID exceeded 28 chars: ${fid}`);
    assertRustLabelForContract(fid);

    const nid = normalizeBrowserSurfaceId(`file-html:${n}:host:${syntheticPath}`);
    assert.ok(isValidBrowserSurfaceId(nid), `Invalid normalized ID: ${nid}`);
    assertRustLabelForContract(nid);
    generated.add(fid);
  }
  assert.equal(generated.size, 200, "200 distinct random paths must map to 200 distinct surface IDs");
});

test("Real Chrome <IsolatedHtmlPreviewStage> mounts formatted AND raw-path IDs through Rust label_for adapter with 0 errors", async (t) => {
  const chromeBin = findHeadlessChromeBinary();
  if (!chromeBin) {
    t.skip("Headless Chromium binary unavailable in this environment");
    return;
  }

  const harnessEntry = `
    import React, { useMemo, useState } from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import "./src/styles/file-editor.css";
    import {
      BROWSER_SURFACE_ID_MAX_LEN,
      BROWSER_SURFACE_ID_RE,
      formatIsolatedHtmlSurfaceId,
      IsolatedHtmlPreviewStage,
    } from "./src/components/IsolatedHtmlPreviewStage";

    function rustLabelFor(id: string) {
      if (!id || id.length > BROWSER_SURFACE_ID_MAX_LEN || !BROWSER_SURFACE_ID_RE.test(id)) {
        throw new Error("浏览器页面的编号不对");
      }
      return "browser-" + id;
    }

    const calls: Array<{ op: string; id: string; detail?: unknown }> = [];
    (window as unknown as Record<string, unknown>).__ADAPTER_CALLS__ = calls;

    function Harness() {
      const [mode, setMode] = useState<"formatted" | "raw" | "unmounted">("formatted");
      const [rev, setRev] = useState(1);
      const [active, setActive] = useState(true);

      const adapter = useMemo(() => ({
        browserOpen: async (id: string, url: string, bounds: unknown) => {
          rustLabelFor(id);
          calls.push({ op: "open", id, detail: { url, bounds } });
        },
        browserNavigate: async (id: string, opts: { url: string }) => {
          rustLabelFor(id);
          calls.push({ op: "navigate", id, detail: opts });
        },
        browserSetBounds: async (id: string, bounds: unknown) => {
          rustLabelFor(id);
          calls.push({ op: "bounds", id, detail: bounds });
        },
        browserSetVisible: async (id: string, visible: boolean) => {
          rustLabelFor(id);
          calls.push({ op: "visible", id, detail: visible });
        },
        browserClose: async (id: string) => {
          rustLabelFor(id);
          calls.push({ op: "close", id });
        },
      }), []);

      const rawPath = "/workspace/brain/9f884a33-c166-497f-84d8-6fa5a1dc7081/v0.3.46-beta.5-delivery-report.html";
      const surfaceId = mode === "formatted"
        ? formatIsolatedHtmlSurfaceId(42, "macbook-host", rawPath)
        : "file-html:42:macbook-host:" + rawPath;

      return (
        <div style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", gap: 8, padding: 8 }}>
            <button type="button" data-testid="btn-nav" onClick={() => setRev((r) => r + 1)}>nav</button>
            <button type="button" data-testid="btn-hide" onClick={() => setActive(false)}>hide</button>
            <button type="button" data-testid="btn-show" onClick={() => setActive(true)}>show</button>
            <button type="button" data-testid="btn-raw" onClick={() => setMode("raw")}>raw</button>
            <button type="button" data-testid="btn-unmount" onClick={() => setMode("unmounted")}>unmount</button>
          </div>
          <div style={{ flex: 1, minHeight: 300, display: "flex", flexDirection: "column" }}>
            {mode !== "unmounted" ? (
              <IsolatedHtmlPreviewStage
                surfaceId={surfaceId}
                url={"http://pocket-local.localhost/cap/demo/report.html#r" + rev}
                title="v0.3.46-beta.5-delivery-report.html"
                byteSize={5_400_000}
                active={active}
                hidden={false}
                onViewSource={() => {}}
                nativeAdapter={adapter}
              />
            ) : null}
          </div>
        </div>
      );
    }

    createRoot(document.getElementById("root")!).render(<Harness />);
    (window as unknown as Record<string, unknown>).__ISOLATED_HTML_READY__ = true;
  `;

  const virtualFile = path.join(DESKTOP_ROOT, "__p0_isolated_html_surface_id_harness.tsx");
  const virtualPlugin: Plugin = {
    name: "hp-isolated-html-surface-id-harness",
    resolveId(id) {
      if (id === "/__p0_isolated_html_surface_id_harness.tsx" || id === virtualFile) return virtualFile;
      return null;
    },
    load(id) {
      if (id === virtualFile) return harnessEntry;
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/__p0_isolated_html_surface_id_harness.html") {
          const rawHtml =
            '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_isolated_html_surface_id_harness.tsx"></script></body></html>';
          void server
            .transformIndexHtml("/__p0_isolated_html_surface_id_harness.html", rawHtml)
            .then((html) => {
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch((err) => {
              res.statusCode = 500;
              res.end(String(err));
            });
          return;
        }
        next();
      });
    },
  };

  const port = await reserveLoopbackPort();
  const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-isolated-html-"));
  let vite: ViteDevServer | null = null;
  let cdp: HeadlessCdpSession | null = null;

  try {
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1024, 720);
    await cdp.goto(`http://127.0.0.1:${port}/__p0_isolated_html_surface_id_harness.html`);
    await cdp.waitFor(
      "window.__ISOLATED_HTML_READY__ === true && Array.isArray(window.__ADAPTER_CALLS__) && window.__ADAPTER_CALLS__.some(c => c.op === 'open')",
    );

    // Trigger navigate, hide, show, resize, switch to raw 140-char path, then unmount.
    await cdp.evalJson(`document.querySelector('[data-testid="btn-nav"]')?.click()`);
    await cdp.waitFor("window.__ADAPTER_CALLS__.some(c => c.op === 'navigate')");
    await cdp.evalJson(`document.querySelector('[data-testid="btn-hide"]')?.click()`);
    await cdp.waitFor("window.__ADAPTER_CALLS__.some(c => c.op === 'visible' && c.detail === false)");
    await cdp.evalJson(`document.querySelector('[data-testid="btn-show"]')?.click()`);
    await cdp.setViewport(1200, 760);
    await cdp.waitFor("window.__ADAPTER_CALLS__.filter(c => c.op === 'bounds').length >= 2");

    const formattedState = await cdp.evalJson<{ surfaceId: string; alertCount: number }>(`(() => ({
      surfaceId: document.querySelector('[data-testid="html-isolated-in-place-preview"]')?.getAttribute('data-surface-id') || '',
      alertCount: document.querySelectorAll('[role="alert"]').length,
    }))()`);
    assert.match(formattedState.surfaceId, /^html:42:[0-9a-f]{12}$/);
    assert.equal(formattedState.alertCount, 0);

    // Switch to raw 140-char path -> defensive normalizeBrowserSurfaceId prevents Rust rejection.
    await cdp.evalJson(`document.querySelector('[data-testid="btn-raw"]')?.click()`);
    await cdp.waitFor(
      "window.__ADAPTER_CALLS__.some(c => c.op === 'open' && typeof c.id === 'string' && c.id.startsWith('html:n:'))",
    );
    const rawState = await cdp.evalJson<{ surfaceId: string; alertCount: number }>(`(() => ({
      surfaceId: document.querySelector('[data-testid="html-isolated-in-place-preview"]')?.getAttribute('data-surface-id') || '',
      alertCount: document.querySelectorAll('[role="alert"]').length,
    }))()`);
    assert.match(rawState.surfaceId, /^html:n:[0-9a-f]{16}$/);
    assert.equal(rawState.alertCount, 0);

    // Unmount -> closes cleanly with valid surfaceId.
    await cdp.evalJson(`document.querySelector('[data-testid="btn-unmount"]')?.click()`);
    await cdp.waitFor("window.__ADAPTER_CALLS__.filter(c => c.op === 'close').length >= 2");

    const calls = await cdp.evalJson<Array<{ op: string; id: string }>>(`window.__ADAPTER_CALLS__`);
    assert.ok(calls.length >= 6);
    for (const c of calls) {
      assert.ok(isValidBrowserSurfaceId(c.id), `Adapter received invalid surfaceId: ${c.id}`);
    }
    assert.deepEqual(cdp.pageErrors, []);
    assert.deepEqual(cdp.consoleErrors, []);
  } finally {
    if (cdp) await cdp.close();
    if (vite) await vite.close();
    fs.rmSync(viteCacheDir, { recursive: true, force: true });
  }
});
