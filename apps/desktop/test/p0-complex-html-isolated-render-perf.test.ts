/**
 * Permanent regression & real-Chrome performance suite for Complex HTML Out-of-Process Rendering (`TICK-B8-2`).
 *
 * Verifies:
 * 1. Pure O(N) `analyzeHtmlPreviewComplexity` and `shouldUseIsolatedNativeHtmlPreview` (unit + 200-trial seeded PBT),
 *    including `< 2 MiB` GPU-heavy HTML (84 backdrop-filter, 72 filter: blur, 115 @keyframes, 450 box-shadow,
 *    104 <svg>, <canvas>, requestAnimationFrame) and full scheme validation (`http://`, `https://`, `pocket-local://`).
 * 2. Real Headless Chrome Desktop mode (`browserSupported: true`): `< 2 MiB` complex & remote in-memory HTML upgrades
 *    via `issueMemHtmlPreviewUrl` directly into `<IsolatedHtmlPreviewStage>` (0 inline `<iframe>`, 0 blocking card),
 *    enforces `<= 28` char Rust `label_for` surface IDs, eliminates dark-mode white flash, hides immediately on modal
 *    overlay (`overlayStore`), closes strictly once on unmount, and dedupes **100 redundant identical resize ticks
 *    into strictly 1 `browserSetBounds` IPC call** (emitting +1 on real size change).
 * 3. Real Headless Chrome Web/H5 fallback (`browserSupported: false`): `.viewer-html-frame` computes
 *    `contain: strict` and `isolation: isolate`, renders a non-blocking heavy-hint bar without overlapping the frame,
 *    and passes Light & Dark visual/hit-test verification with zero console/page errors.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  analyzeHtmlPreviewComplexity,
  HARD_BLOCK_INLINE_HTML_IFRAME_BYTES,
  hashHtmlPreviewSource,
  HTML_COMPLEX_SCORE_THRESHOLD,
  INLINE_HTML_IFRAME_MAX_BYTES,
  isIsolatedNativeHtmlPreviewUrl,
  resolveInlineHtmlPreviewDecision,
  shouldUseIsolatedNativeHtmlPreview,
} from "../src/lib/htmlPreview.ts";
import {
  BROWSER_SURFACE_ID_MAX_LEN,
  BROWSER_SURFACE_ID_RE,
  isValidBrowserSurfaceId,
} from "../src/lib/isolatedHtmlSurfaceId.ts";
import { native } from "../src/lib/native.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

/** Exact count profile modeled after a 1.78 MiB interactive glassmorphism HTML blueprint. */
const HEAVY_BLUEPRINT_SIGNAL_COUNTS = {
  backdropFilter: 84,
  blurFilter: 72,
  keyframes: 115,
  boxShadow: 450,
  svg: 104,
  canvas: 1,
  targetBytes: 1_866_000,
} as const;

/** Number of identical-rect resize ticks fired to prove IPC storm elimination. */
const REDUNDANT_RESIZE_TICK_COUNT = 100;

/** Upper bound (ms) verifying `analyzeHtmlPreviewComplexity` runs in fast linear O(N) time on ~1.8 MiB input. */
const COMPLEXITY_SCAN_BUDGET_MS = 250;

function buildHeavyBlueprintHtml(opts: {
  backdropFilter: number;
  blurFilter: number;
  keyframes: number;
  boxShadow: number;
  svg: number;
  canvas: number;
  includeRaf?: boolean;
  includeGraphicsLib?: boolean;
  extraPaddingBytes?: number;
}): string {
  const cssParts: string[] = [];
  for (let i = 0; i < opts.backdropFilter; i += 1) {
    cssParts.push(`.g${i}{backdrop-filter:blur(18px);}`);
  }
  for (let i = 0; i < opts.blurFilter; i += 1) {
    cssParts.push(`.b${i}{filter:saturate(1.1) blur(12px);}`);
  }
  for (let i = 0; i < opts.keyframes; i += 1) {
    cssParts.push(`@keyframes k${i}{0%{opacity:.4}100%{opacity:1}}`);
  }
  for (let i = 0; i < opts.boxShadow; i += 1) {
    cssParts.push(`.s${i}{box-shadow:0 8px 24px rgba(0,0,0,.18);}`);
  }
  const bodyParts: string[] = [];
  for (let i = 0; i < opts.svg; i += 1) {
    bodyParts.push(`<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>`);
  }
  for (let i = 0; i < opts.canvas; i += 1) {
    bodyParts.push(`<canvas width="320" height="180"></canvas>`);
  }
  const scriptParts: string[] = [];
  if (opts.includeRaf) {
    scriptParts.push("function tick(){requestAnimationFrame(tick);}");
  }
  if (opts.includeGraphicsLib) {
    scriptParts.push("const scene = window.three?.Scene || window.echarts || 'webgl2';");
  }
  const pad = opts.extraPaddingBytes && opts.extraPaddingBytes > 0
    ? `<!--${"p".repeat(opts.extraPaddingBytes)}-->`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${cssParts.join("")}</style></head><body>${bodyParts.join("")}${pad}<script>${scriptParts.join("")}</script></body></html>`;
}

describe("TICK-B8-2: Complex HTML out-of-process isolated rendering & IPC deduplication", () => {
  test("analyzeHtmlPreviewComplexity detects <2 MiB GPU-heavy HTML in O(N) while keeping simple HTML low-score", () => {
    const simpleHtml = "<!doctype html><html><body><h1>Hello</h1><p>Plain preview</p></body></html>";
    const simpleRes = analyzeHtmlPreviewComplexity(simpleHtml, Buffer.byteLength(simpleHtml, "utf8"));
    assert.equal(simpleRes.isHeavy, false);
    assert.equal(simpleRes.score, 0);
    assert.deepEqual(simpleRes.reasons, []);
    assert.equal(simpleRes.metrics.backdropFilterCount, 0);
    assert.equal(simpleRes.metrics.blurFilterCount, 0);
    assert.equal(simpleRes.metrics.keyframesCount, 0);
    assert.equal(simpleRes.metrics.canvasCount, 0);
    assert.equal(simpleRes.metrics.svgCount, 0);

    const baseBlueprint = buildHeavyBlueprintHtml({
      backdropFilter: HEAVY_BLUEPRINT_SIGNAL_COUNTS.backdropFilter,
      blurFilter: HEAVY_BLUEPRINT_SIGNAL_COUNTS.blurFilter,
      keyframes: HEAVY_BLUEPRINT_SIGNAL_COUNTS.keyframes,
      boxShadow: HEAVY_BLUEPRINT_SIGNAL_COUNTS.boxShadow,
      svg: HEAVY_BLUEPRINT_SIGNAL_COUNTS.svg,
      canvas: HEAVY_BLUEPRINT_SIGNAL_COUNTS.canvas,
      includeRaf: true,
      includeGraphicsLib: true,
    });
    const padding = Math.max(0, HEAVY_BLUEPRINT_SIGNAL_COUNTS.targetBytes - Buffer.byteLength(baseBlueprint, "utf8"));
    const blueprintHtml = buildHeavyBlueprintHtml({
      backdropFilter: HEAVY_BLUEPRINT_SIGNAL_COUNTS.backdropFilter,
      blurFilter: HEAVY_BLUEPRINT_SIGNAL_COUNTS.blurFilter,
      keyframes: HEAVY_BLUEPRINT_SIGNAL_COUNTS.keyframes,
      boxShadow: HEAVY_BLUEPRINT_SIGNAL_COUNTS.boxShadow,
      svg: HEAVY_BLUEPRINT_SIGNAL_COUNTS.svg,
      canvas: HEAVY_BLUEPRINT_SIGNAL_COUNTS.canvas,
      includeRaf: true,
      includeGraphicsLib: true,
      extraPaddingBytes: padding,
    });
    const byteLen = Buffer.byteLength(blueprintHtml, "utf8");
    assert.ok(
      byteLen < INLINE_HTML_IFRAME_MAX_BYTES,
      `Blueprint fixture must be strictly < 2 MiB (${INLINE_HTML_IFRAME_MAX_BYTES}), got ${byteLen}`,
    );

    const t0 = performance.now();
    const heavyRes = analyzeHtmlPreviewComplexity(blueprintHtml, byteLen);
    const elapsedMs = performance.now() - t0;

    assert.ok(
      elapsedMs < COMPLEXITY_SCAN_BUDGET_MS,
      `O(N) complexity analysis on ~1.8 MiB HTML must finish < ${COMPLEXITY_SCAN_BUDGET_MS}ms, took ${elapsedMs.toFixed(1)}ms`,
    );
    assert.equal(heavyRes.isHeavy, true);
    assert.ok(heavyRes.score >= HTML_COMPLEX_SCORE_THRESHOLD);
    assert.equal(heavyRes.metrics.backdropFilterCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.backdropFilter);
    assert.equal(heavyRes.metrics.blurFilterCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.blurFilter);
    assert.equal(heavyRes.metrics.keyframesCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.keyframes);
    assert.equal(heavyRes.metrics.boxShadowCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.boxShadow);
    assert.equal(heavyRes.metrics.svgCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.svg);
    assert.equal(heavyRes.metrics.canvasCount, HEAVY_BLUEPRINT_SIGNAL_COUNTS.canvas);
    assert.ok(heavyRes.metrics.rafCount >= 1);
    assert.ok(heavyRes.metrics.graphicsLibMatches >= 1);
    assert.ok(heavyRes.reasons.length >= 6);

    // Existing >2 MiB / >8 MiB inline decision contracts MUST remain 100% intact.
    assert.equal(INLINE_HTML_IFRAME_MAX_BYTES, 2 * 1024 * 1024);
    assert.equal(HARD_BLOCK_INLINE_HTML_IFRAME_BYTES, 8 * 1024 * 1024);
    assert.equal(
      resolveInlineHtmlPreviewDecision({ isHtml: true, preview: true, isTabActive: true, byteSize: byteLen }).mode,
      "inline-iframe",
    );
  });

  test("shouldUseIsolatedNativeHtmlPreview & PBT (200 trials): isolates http/https/pocket-local, rejects blob/data, respects forceInline & monotonicity", () => {
    const inlineDec = resolveInlineHtmlPreviewDecision({
      isHtml: true,
      preview: true,
      isTabActive: true,
      byteSize: 1_500_000,
    });
    const heavyDec = resolveInlineHtmlPreviewDecision({
      isHtml: true,
      preview: true,
      isTabActive: true,
      byteSize: 4 * 1024 * 1024,
    });
    const hiddenDec = resolveInlineHtmlPreviewDecision({
      isHtml: true,
      preview: true,
      isTabActive: false,
      byteSize: 1_500_000,
    });

    // Accepted schemes on Tauri Desktop (including < 2 MiB!)
    for (const url of [
      "http://127.0.0.1:4321/preview/blueprint.html",
      "https://pocket.example.com/preview/report.html",
      "pocket-local://localhost/cap/mem-deadbeef01/blueprint.html",
      "http://pocket-local.localhost/cap/abc123/blueprint.html",
    ]) {
      assert.equal(isIsolatedNativeHtmlPreviewUrl(url), true, `Must allow isolated preview URL: ${url}`);
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: true,
          previewUrl: url,
          htmlDecision: inlineDec,
        }),
        true,
        `Desktop MUST default to isolated native preview for <2 MiB URL: ${url}`,
      );
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: true,
          previewUrl: url,
          htmlDecision: heavyDec,
        }),
        true,
      );
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: true,
          previewUrl: url,
          htmlDecision: inlineDec,
          forceInline: true,
        }),
        false,
        `forceInline=true MUST be respected for URL: ${url}`,
      );
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: false,
          previewUrl: url,
          htmlDecision: inlineDec,
        }),
        false,
      );
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: true,
          previewUrl: url,
          htmlDecision: hiddenDec,
        }),
        false,
      );
    }

    // Rejected schemes, traversal, CRLF, credentials, port bypasses & malformed URLs
    for (const badUrl of [
      "",
      "   ",
      null,
      undefined,
      "blob:https://pocket.example.com/1111-2222",
      "data:text/html,<h1>x</h1>",
      "javascript:alert(1)",
      "file:///workspace/demo/report.html",
      "pocket-local://localhost/file?path=/workspace/demo/report.html",
      "pocket-local://localhost/cap/../../etc/passwd",
      "pocket-local://localhost/cap/%2e%2e/%2e%2e/etc/passwd",
      "pocket-local://localhost/cap/a/..%2f..%2fetc/passwd",
      "pocket-local://localhost/cap/mem-1\r\nX-Injected: 1",
      "https://pocket.example.com/preview.html\r\nX-Injected: 1",
      "pocket-local://user:pass@localhost/cap/mem-1",
      "https://user:pass@pocket.example.com/preview.html",
      "pocket-local://localhost:9999/cap/mem-1",
      "http://pocket-local.localhost:9999/cap/mem-1",
      "pocket-local://localhost/cap/mem-1\\..\\secret.html",
      "http://pocket-local.localhost/file?path=/workspace/demo/report.html",
      "http://pocket-local.localhost/cap/../../etc/passwd",
      "http://tauri.localhost/index.html",
      "http://ipc.localhost/cmd",
      "http://asset.localhost/a.png",
    ]) {
      assert.equal(isIsolatedNativeHtmlPreviewUrl(badUrl), false, `Must reject URL: ${String(badUrl)}`);
      assert.equal(
        shouldUseIsolatedNativeHtmlPreview({
          browserSupported: true,
          previewUrl: badUrl,
          htmlDecision: heavyDec,
        }),
        false,
      );
    }

    // Opting out of default isolation (`preferIsolatedNative: false`) still isolates heavy <2 MiB complexity
    assert.equal(
      shouldUseIsolatedNativeHtmlPreview({
        browserSupported: true,
        previewUrl: "pocket-local://localhost/cap/abc/page.html",
        htmlDecision: inlineDec,
        preferIsolatedNative: false,
        complexity: { isHeavy: true },
      }),
      true,
    );
    assert.equal(
      shouldUseIsolatedNativeHtmlPreview({
        browserSupported: true,
        previewUrl: "pocket-local://localhost/cap/abc/page.html",
        htmlDecision: inlineDec,
        preferIsolatedNative: false,
        complexity: { isHeavy: false },
      }),
      false,
    );

    // 200-trial seeded PBT: complexity score is strictly monotonic in GPU/DOM signals and byteSize
    const complexityGen = makeGen((rng) => ({
      value: {
        backdrop: rng.int(0, 15),
        blur: rng.int(0, 15),
        keyframes: rng.int(0, 20),
        boxShadow: rng.int(0, 60),
        svg: rng.int(0, 25),
        canvas: rng.int(0, 3),
        addBackdrop: rng.int(0, 10),
        addCanvas: rng.int(0, 2),
        addBytes: rng.int(0, 3 * 1024 * 1024),
        baseBytes: rng.int(0, 2 * 1024 * 1024),
      },
      children: () => [],
    }));

    assertProperty(
      complexityGen,
      (s) => {
        const htmlBase = buildHeavyBlueprintHtml({
          backdropFilter: s.backdrop,
          blurFilter: s.blur,
          keyframes: s.keyframes,
          boxShadow: s.boxShadow,
          svg: s.svg,
          canvas: s.canvas,
        });
        const htmlMore = buildHeavyBlueprintHtml({
          backdropFilter: s.backdrop + s.addBackdrop,
          blurFilter: s.blur,
          keyframes: s.keyframes,
          boxShadow: s.boxShadow,
          svg: s.svg,
          canvas: s.canvas + s.addCanvas,
        });
        const r1 = analyzeHtmlPreviewComplexity(htmlBase, s.baseBytes);
        const r2 = analyzeHtmlPreviewComplexity(htmlMore, s.baseBytes + s.addBytes);

        assert.equal(r1.isHeavy, r1.score >= HTML_COMPLEX_SCORE_THRESHOLD);
        assert.equal(r2.isHeavy, r2.score >= HTML_COMPLEX_SCORE_THRESHOLD);
        assert.ok(r2.score >= r1.score, `Expected monotonic score: ${r2.score} >= ${r1.score}`);
        if (r1.isHeavy) {
          assert.equal(r2.isHeavy, true, "Heavy classification must remain true after adding more GPU/byte load");
        }
      },
      { name: "html-complexity-monotonicity-pbt", runs: 200 },
    );
  });

  test("hashHtmlPreviewSource distinguishes equal-length middle-of-document edits (ASCII & CJK) deterministically", () => {
    const prefix = "<!doctype html><html><head><meta charset=\"utf-8\"><title>Blueprint</title></head><body>";
    const suffix = "<footer>end-of-document-sentinel-0123456789abcdef0123456789abcdef</footer></body></html>";
    assert.ok(prefix.length > 64 && suffix.length > 64);

    const middleA = `${"a".repeat(512)}X${"b".repeat(512)}`;
    const middleB = `${"a".repeat(512)}Y${"b".repeat(512)}`;
    const docA = `${prefix}${middleA}${suffix}`;
    const docB = `${prefix}${middleB}${suffix}`;
    assert.equal(docA.length, docB.length);
    assert.equal(docA.slice(0, 64), docB.slice(0, 64));
    assert.equal(docA.slice(-64), docB.slice(-64));

    const hashA = hashHtmlPreviewSource(docA);
    const hashB = hashHtmlPreviewSource(docB);
    assert.equal(hashA, hashHtmlPreviewSource(docA), "hashHtmlPreviewSource must be deterministic");
    assert.notEqual(hashA, hashB, "Equal-length 1-char middle edit MUST produce a distinct signature");

    // Multi-byte UTF-16 (CJK) 1-char middle edit sharing low/high structure
    const cjkA = `${prefix}${"测".repeat(256)}甲${"试".repeat(256)}${suffix}`;
    const cjkB = `${prefix}${"测".repeat(256)}乙${"试".repeat(256)}${suffix}`;
    assert.equal(cjkA.length, cjkB.length);
    assert.notEqual(
      hashHtmlPreviewSource(cjkA),
      hashHtmlPreviewSource(cjkB),
      "Equal-length CJK middle edit MUST produce a distinct signature",
    );
  });

  test("native.issueMemHtmlPreviewUrl bridges to Rust register_mem_html_preview command cleanly", async () => {
    assert.equal(await native.issueMemHtmlPreviewUrl("<h1>no-tauri</h1>", "demo.html"), null);

    const prevWin = (globalThis as { window?: unknown }).window;
    const invoked: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          invoked.push({ cmd, args });
          return `pocket-local://localhost/cap/mem-12345678/${encodeURIComponent(String(args.fileName))}`;
        },
      },
    };
    try {
      const url = await native.issueMemHtmlPreviewUrl("<!doctype html><html><body>ok</body></html>", "blueprint.html");
      assert.equal(url, "pocket-local://localhost/cap/mem-12345678/blueprint.html");
      assert.equal(invoked.length, 1);
      assert.equal(invoked[0]?.cmd, "register_mem_html_preview");
      assert.equal(invoked[0]?.args.fileName, "blueprint.html");
      assert.equal(await native.issueMemHtmlPreviewUrl("", "empty.html"), null);
    } finally {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }
  });

  test("Real Chrome: Desktop <2 MiB complex HTML isolates with 100-tick resize IPC dedupe (strictly 1 call), overlay hide, dark zero-white-flash, and Web fallback CSS containment", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useEffect, useMemo, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/file-editor.css";
      import {
        analyzeHtmlPreviewComplexity,
        resolveInlineHtmlPreviewDecision,
        shouldUseIsolatedNativeHtmlPreview,
      } from "./src/lib/htmlPreview";
      import {
        BROWSER_SURFACE_ID_MAX_LEN,
        BROWSER_SURFACE_ID_RE,
        formatIsolatedHtmlSurfaceId,
        IsolatedHtmlPreviewStage,
      } from "./src/components/IsolatedHtmlPreviewStage";
      import { overlayStore } from "./src/components/PocketUI";

      function makeHeavyDoc() {
        const css: string[] = [];
        for (let i = 0; i < 84; i++) css.push(\`.g\${i}{backdrop-filter:blur(18px)}\`);
        for (let i = 0; i < 72; i++) css.push(\`.b\${i}{filter:blur(10px)}\`);
        for (let i = 0; i < 115; i++) css.push(\`@keyframes k\${i}{from{opacity:.5}to{opacity:1}}\`);
        const svgs = Array.from({ length: 104 }, () => '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="5"/></svg>').join("");
        return \`<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#111;color:#fff;font:14px sans-serif}\${css.join("")}</style></head><body><h1>Complex Blueprint</h1><canvas width="120" height="60"></canvas>\${svgs}<script>window.parent.postMessage({ type: "hp-complex-frame-ok" }, "*");</script></body></html>\`;
      }

      const COMPLEX_HTML = makeHeavyDoc();
      const COMPLEX_BYTES = new TextEncoder().encode(COMPLEX_HTML).byteLength;

      const calls: Array<{ op: string; id: string; detail?: unknown }> = [];
      const w = window as unknown as Record<string, unknown>;
      w.__IPC_CALLS__ = calls;
      w.__OVERLAY_STORE__ = overlayStore;
      w.__COMPLEX_BYTES__ = COMPLEX_BYTES;
      w.__WEB_FRAME_OK_COUNT__ = 0;
      window.addEventListener("message", (ev) => {
        if (ev.data && typeof ev.data === "object" && (ev.data as { type?: string }).type === "hp-complex-frame-ok") {
          w.__WEB_FRAME_OK_COUNT__ = Number(w.__WEB_FRAME_OK_COUNT__ || 0) + 1;
        }
      });

      function assertRustLabel(id: string) {
        if (!id || id.length > BROWSER_SURFACE_ID_MAX_LEN || !BROWSER_SURFACE_ID_RE.test(id)) {
          throw new Error("浏览器页面的编号不对");
        }
      }

      function Harness() {
        const [mode, setMode] = useState<"desktop" | "desktop-fixed" | "desktop-hidden-open" | "web" | "unmounted">("desktop");
        const [stageW, setStageW] = useState(820);
        const [stageH, setStageH] = useState(520);
        const [memUrl, setMemUrl] = useState<string | null>(null);

        w.__SET_MODE__ = setMode;
        w.__SET_STAGE_SIZE__ = (nextW: number, nextH: number) => {
          setStageW(nextW);
          setStageH(nextH);
        };

        const browserSupported = mode === "desktop" || mode === "desktop-fixed" || mode === "desktop-hidden-open";
        const complexity = useMemo(
          () => analyzeHtmlPreviewComplexity(COMPLEX_HTML, COMPLEX_BYTES),
          [],
        );
        const htmlDecision = useMemo(
          () =>
            resolveInlineHtmlPreviewDecision({
              isHtml: true,
              preview: true,
              isTabActive: true,
              byteSize: COMPLEX_BYTES,
            }),
          [],
        );

        // Simulate WorkbenchView remote/in-memory HTML upgrade via native.issueMemHtmlPreviewUrl
        useEffect(() => {
          if (!browserSupported) {
            setMemUrl(null);
            return;
          }
          let alive = true;
          void Promise.resolve("pocket-local://localhost/cap/mem-deadbeef01/features-blueprint.html").then((u) => {
            if (alive) setMemUrl(u);
          });
          return () => {
            alive = false;
          };
        }, [browserSupported]);

        const adapter = useMemo(
          () => ({
            browserOpen: async (id: string, url: string, bounds: unknown) => {
              assertRustLabel(id);
              calls.push({ op: "open", id, detail: { url, bounds } });
              if (w.__DEFER_NEXT_OPEN__) {
                w.__DEFER_NEXT_OPEN__ = false;
                await new Promise<void>((resolve) => {
                  w.__RESOLVE_DEFERRED_OPEN__ = resolve;
                });
              }
            },
            browserNavigate: async (id: string, opts: { url: string }) => {
              assertRustLabel(id);
              calls.push({ op: "navigate", id, detail: opts });
            },
            browserSetBounds: async (id: string, bounds: unknown) => {
              assertRustLabel(id);
              calls.push({ op: "bounds", id, detail: bounds });
            },
            browserSetVisible: async (id: string, visible: boolean) => {
              assertRustLabel(id);
              calls.push({ op: "visible", id, detail: visible });
            },
            browserClose: async (id: string) => {
              assertRustLabel(id);
              calls.push({ op: "close", id });
            },
          }),
          [],
        );

        const useIsolated = shouldUseIsolatedNativeHtmlPreview({
          browserSupported,
          previewUrl: memUrl,
          htmlDecision,
          complexity,
        });

        const surfaceId = formatIsolatedHtmlSurfaceId(
          mode === "desktop-fixed" ? 8 : mode === "desktop-hidden-open" ? 9 : 7,
          "dev-local-mac",
          "/workspace/demo/docs/design/herdr-pocket-features-blueprint.html",
        );

        if (mode === "desktop-fixed" && useIsolated && memUrl) {
          return (
            <div
              data-testid="fixed-stage-host"
              style={{
                position: "fixed",
                top: 40,
                left: 40,
                width: 600,
                height: 300,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              <IsolatedHtmlPreviewStage
                surfaceId={surfaceId}
                url={memUrl}
                title="fixed-top-split.html"
                byteSize={COMPLEX_BYTES}
                active={true}
                hidden={false}
                onViewSource={() => {}}
                nativeAdapter={adapter}
              />
            </div>
          );
        }

        if (mode === "desktop-hidden-open" && useIsolated && memUrl) {
          return (
            <div
              style={{
                position: "fixed",
                top: 40,
                left: 40,
                width: 600,
                height: 300,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              <IsolatedHtmlPreviewStage
                surfaceId={surfaceId}
                url={memUrl}
                title="hidden-during-open.html"
                byteSize={COMPLEX_BYTES}
                active={true}
                hidden={false}
                onViewSource={() => {}}
                nativeAdapter={adapter}
              />
            </div>
          );
        }

        return (
          <div style={{ width: "100vw", height: "100vh", padding: 12, boxSizing: "border-box", background: "var(--page)" }}>
            <div
              data-testid="preview-host-box"
              className="viewer-body is-frame"
              style={{ width: stageW, height: stageH, display: "flex", flexDirection: "column", overflow: "hidden" }}
            >
              {mode === "unmounted" ? null : useIsolated && memUrl ? (
                <IsolatedHtmlPreviewStage
                  surfaceId={surfaceId}
                  url={memUrl}
                  title="herdr-pocket-features-blueprint.html"
                  byteSize={COMPLEX_BYTES}
                  active={true}
                  hidden={false}
                  onViewSource={() => {}}
                  nativeAdapter={adapter}
                />
              ) : mode === "web" ? (
                <div className="viewer-html-web-wrap">
                  {complexity.isHeavy ? (
                    <div className="viewer-html-web-hint" data-testid="html-web-heavy-hint">
                      <span className="viewer-html-web-hint-text">
                        复杂页面已启用隔离渲染，如觉卡顿可在新标签页打开
                      </span>
                      <button
                        type="button"
                        className="file-head-btn"
                        data-testid="html-web-open-new-tab-btn"
                        onClick={() => {}}
                      >
                        新标签页打开
                      </button>
                    </div>
                  ) : null}
                  <iframe
                    sandbox="allow-scripts"
                    srcDoc={COMPLEX_HTML}
                    className="viewer-html-frame"
                    title="herdr-pocket-features-blueprint.html"
                  />
                </div>
              ) : null}
            </div>
          </div>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
      w.__HARNESS_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__p0_complex_html_isolated_perf_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-complex-html-isolated-perf-harness",
      resolveId(id) {
        if (id === "/__p0_complex_html_isolated_perf_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__p0_complex_html_isolated_perf_harness.html") {
            const rawHtml =
              '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_complex_html_isolated_perf_harness.tsx"></script></body></html>';
            void server
              .transformIndexHtml("/__p0_complex_html_isolated_perf_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-complex-html-"));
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
      await cdp.setViewport(1280, 800);
      await cdp.goto(`http://127.0.0.1:${port}/__p0_complex_html_isolated_perf_harness.html`);
      await cdp.waitFor(
        "window.__HARNESS_READY__ === true && window.__IPC_CALLS__.some(c => c.op === 'bounds')",
      );

      // 1) Verify Desktop <2 MiB complex HTML mounts IsolatedHtmlPreviewStage with 0 inline iframe & valid <=28 surfaceId
      const desktopMount = await cdp.evalJson<{
        bytes: number;
        iframeCount: number;
        guardCardCount: number;
        surfaceId: string;
        badgeText: string;
        barOverlapsStage: boolean;
        openCount: number;
        boundsCount: number;
      }>(`(() => {
        const root = document.querySelector('[data-testid="html-isolated-in-place-preview"]');
        const bar = document.querySelector('.viewer-isolated-html-bar');
        const stage = document.querySelector('.viewer-isolated-html-stage');
        const barRect = bar ? bar.getBoundingClientRect() : null;
        const stageRect = stage ? stage.getBoundingClientRect() : null;
        return {
          bytes: window.__COMPLEX_BYTES__,
          iframeCount: document.querySelectorAll('iframe.viewer-html-frame').length,
          guardCardCount: document.querySelectorAll('[data-testid="html-heavy-safe-preview-card"]').length,
          surfaceId: root?.getAttribute('data-surface-id') || '',
          badgeText: root?.textContent || '',
          barOverlapsStage: Boolean(barRect && stageRect && barRect.bottom > stageRect.top + 1),
          openCount: window.__IPC_CALLS__.filter(c => c.op === 'open').length,
          boundsCount: window.__IPC_CALLS__.filter(c => c.op === 'bounds').length,
        };
      })()`);

      assert.ok(desktopMount.bytes < INLINE_HTML_IFRAME_MAX_BYTES, "Fixture must be < 2 MiB");
      assert.equal(desktopMount.iframeCount, 0, "Desktop MUST mount 0 in-process viewer-html-frame iframes");
      assert.equal(desktopMount.guardCardCount, 0, "Desktop MUST NOT show blocking safe-guard card");
      assert.ok(isValidBrowserSurfaceId(desktopMount.surfaceId), `Invalid surfaceId: ${desktopMount.surfaceId}`);
      assert.ok(desktopMount.surfaceId.length <= 28, `surfaceId must be <= 28 chars, got ${desktopMount.surfaceId.length}`);
      assert.ok(desktopMount.badgeText.includes("独立进程安全预览"), "Must preserve isolated preview label");
      assert.equal(desktopMount.barOverlapsStage, false, "Top bar MUST NOT overlap isolated stage canvas");
      assert.equal(desktopMount.openCount, 1);
      assert.equal(desktopMount.boundsCount, 1);

      // 2) Dark mode zero-white-flash check on .viewer-isolated-html-stage
      const darkBg = await cdp.evalJson<string>(`(() => {
        document.documentElement.setAttribute('data-theme', 'dark');
        const stage = document.querySelector('.viewer-isolated-html-stage');
        return stage ? getComputedStyle(stage).backgroundColor : '';
      })()`);
      assert.notEqual(darkBg, "rgb(255, 255, 255)", `Dark theme stage must not flash white, got ${darkBg}`);
      assert.notEqual(darkBg, "", "Dark theme stage must have a resolved surface background");
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', 'light')`);

      // 3) 100 redundant resize ticks with identical rect across real rAF frames -> strictly 1 browserSetBounds call!
      const dedupeResult = await cdp.evalJson<{
        boundsAfter100IdenticalTicks: number;
        boundsAfterRealResize: number;
        lastRect: { x: number; y: number; width: number; height: number } | null;
      }>(`(async () => {
        for (let i = 0; i < ${REDUNDANT_RESIZE_TICK_COUNT}; i++) {
          window.dispatchEvent(new Event('resize'));
          // Every 10 ticks, flush real animation frames so rAF callbacks actually execute and test lastSentBoundsRef dedupe
          if (i % 10 === 9) {
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const boundsAfter100IdenticalTicks = window.__IPC_CALLS__.filter(c => c.op === 'bounds').length;

        // Now perform a genuine size change -> must emit strictly 1 additional browserSetBounds call
        window.__SET_STAGE_SIZE__(940, 600);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
        const boundsCalls = window.__IPC_CALLS__.filter(c => c.op === 'bounds');
        return {
          boundsAfter100IdenticalTicks,
          boundsAfterRealResize: boundsCalls.length,
          lastRect: boundsCalls.length ? boundsCalls[boundsCalls.length - 1].detail : null,
        };
      })()`);

      assert.equal(
        dedupeResult.boundsAfter100IdenticalTicks,
        1,
        `100 redundant identical resize ticks MUST emit strictly 1 browserSetBounds IPC call, got ${dedupeResult.boundsAfter100IdenticalTicks}`,
      );
      assert.equal(
        dedupeResult.boundsAfterRealResize,
        2,
        `Real resize MUST emit exactly 1 additional browserSetBounds IPC call (total 2), got ${dedupeResult.boundsAfterRealResize}`,
      );
      assert.equal(dedupeResult.lastRect?.width, 940);

      // 4) Modal overlay immediately hides native surface, restores & re-syncs cleanly, and unmount closes strictly once
      const lifecycle = await cdp.evalJson<{
        hiddenOnOverlay: boolean;
        shownAfterOverlayClose: boolean;
        boundsAfterHideShow: number;
        closeCount: number;
      }>(`(async () => {
        const beforeHide = window.__IPC_CALLS__.length;
        window.__OVERLAY_STORE__.set({ open: 1 });
        await new Promise((r) => setTimeout(r, 30));
        const hiddenOnOverlay = window.__IPC_CALLS__.slice(beforeHide).some(c => c.op === 'visible' && c.detail === false);

        const beforeShow = window.__IPC_CALLS__.length;
        window.__OVERLAY_STORE__.set({ open: 0 });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))));
        const shownAfterOverlayClose = window.__IPC_CALLS__.slice(beforeShow).some(c => c.op === 'visible' && c.detail === true);
        const boundsAfterHideShow = window.__IPC_CALLS__.filter(c => c.op === 'bounds').length;

        window.__SET_MODE__('unmounted');
        await new Promise((r) => setTimeout(r, 40));
        const closeCount = window.__IPC_CALLS__.filter(c => c.op === 'close').length;
        return { hiddenOnOverlay, shownAfterOverlayClose, boundsAfterHideShow, closeCount };
      })()`);

      assert.equal(lifecycle.hiddenOnOverlay, true, "Modal overlay MUST immediately hide child WebView");
      assert.equal(lifecycle.shownAfterOverlayClose, true, "Closing modal overlay MUST re-show child WebView");
      assert.ok(lifecycle.boundsAfterHideShow >= 3, "Hide->show MUST reset bounds cache and re-sync cleanly");
      assert.equal(lifecycle.closeCount, 1, "Unmount MUST close native WebView strictly once");

      // 4b) P1-1 regression: fixed-geometry stage (identical CSS {x,y,w,h}) MUST re-emit browserSetBounds when ONLY viewport height changes (macOS AppKit parent_h flip)
      await cdp.setViewport(1280, 720);
      await cdp.evalJson(`(() => {
        window.__IPC_CALLS__.length = 0;
        window.__SET_MODE__('desktop-fixed');
      })()`);
      await cdp.waitFor("window.__IPC_CALLS__.some(c => c.op === 'bounds')");
      const beforeVhResize = await cdp.evalJson<{
        boundsCount: number;
        rect: { x: number; y: number; width: number; height: number } | null;
      }>(`(() => {
        const b = window.__IPC_CALLS__.filter(c => c.op === 'bounds');
        return { boundsCount: b.length, rect: b.length ? b[b.length - 1].detail : null };
      })()`);
      assert.equal(beforeVhResize.boundsCount, 1);

      // Change ONLY viewport height (720 -> 900); fixed CSS box rect stays strictly identical!
      await cdp.setViewport(1280, 900);
      await cdp.waitFor("window.__IPC_CALLS__.filter(c => c.op === 'bounds').length >= 2");
      const afterVhResize = await cdp.evalJson<{
        boundsCount: number;
        rect: { x: number; y: number; width: number; height: number } | null;
      }>(`(() => {
        const b = window.__IPC_CALLS__.filter(c => c.op === 'bounds');
        return { boundsCount: b.length, rect: b.length ? b[b.length - 1].detail : null };
      })()`);
      assert.equal(
        afterVhResize.boundsCount,
        2,
        `Viewport-height-only resize (720->900) MUST re-emit browserSetBounds for AppKit parent_h flip, got ${afterVhResize.boundsCount}`,
      );
      assert.deepEqual(
        afterVhResize.rect,
        beforeVhResize.rect,
        "Fixed stage CSS rect stayed identical while viewport height changed",
      );

      // 4c) P1-1 regression: if overlay opens while browserOpen is in-flight, resolving open hides immediately with 0 wasted browserSetBounds
      const hiddenDuringOpen = await cdp.evalJson<{
        boundsWhileHidden: number;
        visibleFalseSent: boolean;
        boundsAfterOverlayCloses: number;
      }>(`(async () => {
        window.__SET_MODE__('unmounted');
        await new Promise((r) => setTimeout(r, 30));
        window.__IPC_CALLS__.length = 0;
        window.__DEFER_NEXT_OPEN__ = true;
        window.__SET_MODE__('desktop-hidden-open');
        await new Promise((r) => setTimeout(r, 60));
        window.__OVERLAY_STORE__.set({ open: 1 });
        await new Promise((r) => setTimeout(r, 20));
        window.__RESOLVE_DEFERRED_OPEN__();
        await new Promise((r) => setTimeout(r, 50));
        const boundsWhileHidden = window.__IPC_CALLS__.filter(c => c.op === 'bounds').length;
        const visibleFalseSent = window.__IPC_CALLS__.some(c => c.op === 'visible' && c.detail === false);
        window.__OVERLAY_STORE__.set({ open: 0 });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
        const boundsAfterOverlayCloses = window.__IPC_CALLS__.filter(c => c.op === 'bounds').length;
        window.__SET_MODE__('unmounted');
        await new Promise((r) => setTimeout(r, 30));
        return { boundsWhileHidden, visibleFalseSent, boundsAfterOverlayCloses };
      })()`);
      assert.equal(hiddenDuringOpen.boundsWhileHidden, 0, "Resolving browserOpen while hidden MUST skip wasted browserSetBounds");
      assert.equal(hiddenDuringOpen.visibleFalseSent, true, "Resolving browserOpen while hidden MUST call browserSetVisible(false)");
      assert.equal(hiddenDuringOpen.boundsAfterOverlayCloses, 1, "Closing overlay afterwards MUST cleanly sync bounds once");

      await cdp.setViewport(1280, 800);

      // 5) Web/H5 fallback (`browserSupported: false`): contain: strict + isolation: isolate + non-blocking hint in Light & Dark
      for (const theme of ["light", "dark"] as const) {
        const webCheck = await cdp.evalJson<{
          contain: string;
          isolation: string;
          hintVisible: boolean;
          hintOverlapsIframe: boolean;
          buttonInViewport: boolean;
          buttonHitOk: boolean;
          frameOk: boolean;
        }>(`(async () => {
          document.documentElement.setAttribute('data-theme', '${theme}');
          window.__SET_MODE__('web');
          await new Promise((r) => setTimeout(r, 120));
          const iframe = document.querySelector('iframe.viewer-html-frame');
          const hint = document.querySelector('[data-testid="html-web-heavy-hint"]');
          const btn = document.querySelector('[data-testid="html-web-open-new-tab-btn"]');
          const style = iframe ? getComputedStyle(iframe) : null;
          const ir = iframe ? iframe.getBoundingClientRect() : null;
          const hr = hint ? hint.getBoundingClientRect() : null;
          const br = btn ? btn.getBoundingClientRect() : null;
          const hit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null;
          const frameOk = Number(window.__WEB_FRAME_OK_COUNT__ || 0) >= 1;
          return {
            contain: style ? style.contain : '',
            isolation: style ? style.isolation : '',
            hintVisible: Boolean(hint && hr && hr.height > 0),
            hintOverlapsIframe: Boolean(hr && ir && hr.bottom > ir.top + 1),
            buttonInViewport: Boolean(br && br.left >= 0 && br.top >= 0 && br.right <= window.innerWidth && br.bottom <= window.innerHeight),
            buttonHitOk: Boolean(btn && hit && (hit === btn || btn.contains(hit))),
            frameOk,
          };
        })()`);

        assert.equal(webCheck.contain, "strict", `[${theme}] .viewer-html-frame MUST compute contain: strict`);
        assert.equal(webCheck.isolation, "isolate", `[${theme}] .viewer-html-frame MUST compute isolation: isolate`);
        assert.equal(webCheck.hintVisible, true, `[${theme}] Web fallback heavy hint MUST be visible`);
        assert.equal(webCheck.hintOverlapsIframe, false, `[${theme}] Heavy hint MUST NOT overlap iframe`);
        assert.equal(webCheck.buttonInViewport, true, `[${theme}] New-tab button MUST NOT clip viewport`);
        assert.equal(webCheck.buttonHitOk, true, `[${theme}] New-tab button MUST pass elementFromPoint hit-test`);
        assert.equal(webCheck.frameOk, true, `[${theme}] Web fallback iframe MUST execute complex HTML cleanly`);
      }

      assert.deepEqual(cdp.pageErrors, [], `Zero page errors expected, got: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `Zero console errors expected, got: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      if (cdp) await cdp.close();
      if (vite) await vite.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true });
    }
  });
});
