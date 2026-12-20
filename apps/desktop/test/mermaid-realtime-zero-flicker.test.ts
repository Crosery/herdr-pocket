import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  buildMermaidThemeConfig,
  clearMermaidSvgCacheForTest,
  formatMermaidDiagramLabel,
  getCachedMermaidDiagram,
  getMermaidSvgCacheStats,
  isMarkdownFenceClosed,
  isMermaidFenceLanguage,
  MERMAID_SVG_CACHE_MAX,
  normalizeMermaidSource,
  sanitizeAndScopeMermaidCss,
  sanitizeAndValidateMermaidSvg,
  setCachedMermaidDiagram,
  trimMermaidSvgCache,
} from "../src/lib/mermaidRenderer.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 25_000;
const CDP_STEP_TIMEOUT_MS = 20_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral loopback port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  const pwCacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p));

  for (const root of pwCacheRoots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push(
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  public readonly pageErrors: string[] = [];
  public readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>)
              .map((a) => String(a.value ?? a.description ?? ""))
              .join(" ")
          : "console.error";
        // Only filter codec-less Linux headless Chromium avatar <video> fallback; all other errors stay fatal.
        if (args.trim() !== "[app.resource] failed to load <video>") {
          this.consoleErrors.push(args);
        }
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-mermaid-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    try {
      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stderr = "";
        const finish = (err: Error | null, value?: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err);
          else resolve(value!);
        };
        const timer = setTimeout(
          () => finish(new Error(`Timed out waiting for headless Chrome DevTools port (${stderr.slice(0, 300)})`)),
          CHROME_BOOT_TIMEOUT_MS,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (err) => finish(err));
        proc.on("exit", (code) => {
          finish(new Error(`Chrome exited early (${code}): ${stderr.slice(0, 400)}`));
        });
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // Wait for DevTools HTTP server
        }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => {
          clearTimeout(wsTimer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(wsTimer);
          reject(new Error("CDP WebSocket open failed"));
        }, { once: true });
      });

      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      return session;
    } catch (err) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitUntil("document.readyState === 'complete'", "page readyState complete");
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (res.exceptionDetails) {
      throw new Error(
        `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown"}`,
      );
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string): Promise<T> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expression);
      if (value) return value;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    const diag = await this.eval<string>(
      `JSON.stringify({
        href: location.href,
        theme: document.documentElement.getAttribute("data-theme"),
        cards: document.querySelectorAll('[data-testid="mermaid-diagram-card"]').length,
        svgs: document.querySelectorAll('[data-hp-mermaid-svg="true"]').length,
        bodyText: (document.body?.innerText || "").slice(0, 350)
      })`,
    ).catch(() => "diag-failed");
    throw new Error(
      `Timed out waiting for: ${label} | diag=${diag} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`,
    );
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    const exitP = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await exitP;
    if (this.proc.exitCode === null) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function createMermaidTestHarnessPlugin(onLeakRequest: (url: string) => void): Plugin {
  const virtualId = "/@mermaid-test-harness.tsx";
  const resolvedVirtualId = "\0mermaid-test-harness.tsx";

  return {
    name: "herdr-mermaid-test-harness",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlPath = (req.url || "").split("?")[0] || "";
        if (urlPath.startsWith("/__leak_")) {
          onLeakRequest(urlPath);
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/plain");
          res.end("leak-detected");
          return;
        }
        if (urlPath === "/__mermaid-harness.html") {
          const rawHtml = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mermaid Realtime Zero-Flicker Harness</title>
</head>
<body style="margin:0;padding:16px;background:var(--page);color:var(--ink);">
  <div id="harness-root" style="max-width:860px;margin:0 auto;"></div>
  <script type="module" src="${virtualId}"></script>
</body>
</html>`;
          try {
            const transformed = await server.transformIndexHtml(urlPath, rawHtml);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(transformed);
          } catch (err) {
            next(err as Error);
          }
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === virtualId) return resolvedVirtualId;
      return null;
    },
    load(id) {
      if (id !== resolvedVirtualId) return null;
      return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/mermaid.css";
import { RichMarkdown } from "/src/lib/markdown.tsx";
import {
  clearMermaidSvgCacheForTest,
  getMermaidSvgCacheStats,
  sanitizeAndValidateMermaidSvg,
} from "/src/lib/mermaidRenderer.ts";

// Provide deterministic clipboard spy for Copy button testing in headless Chrome.
window.__COPIED_TEXTS__ = [];
try {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text) => {
        window.__COPIED_TEXTS__.push(text);
      },
    },
  });
} catch {
  // ignore
}

let updateHarnessState = null;

function HarnessApp() {
  const [state, setState] = useState({
    markdown: "",
    streaming: false,
    mountKey: 1,
    spacerHeight: 0,
    offscreenMarkdown: "",
  });
  updateHarnessState = (patch) => {
    setState((prev) => ({ ...prev, ...patch }));
  };
  return React.createElement(
    "div",
    { className: "t3-assistant-body", "data-testid": "harness-shell", "data-mount-key": String(state.mountKey) },
    React.createElement(RichMarkdown, {
      key: state.mountKey,
      text: state.markdown,
      streaming: state.streaming,
    }),
    state.spacerHeight > 0
      ? React.createElement("div", {
          "data-testid": "offscreen-spacer",
          style: { height: state.spacerHeight + "px" },
        })
      : null,
    state.offscreenMarkdown
      ? React.createElement(
          "div",
          { "data-testid": "offscreen-mermaid-host" },
          React.createElement(RichMarkdown, {
            key: "offscreen-" + state.mountKey,
            text: state.offscreenMarkdown,
            streaming: false,
          }),
        )
      : null,
  );
}

const rootEl = document.getElementById("harness-root");
createRoot(rootEl).render(React.createElement(HarnessApp));

window.__MERMAID_HARNESS__ = {
  setState(patch) {
    if (patch.theme) {
      document.documentElement.setAttribute("data-theme", patch.theme);
    }
    if (updateHarnessState) {
      updateHarnessState(patch);
    }
  },
  getCacheStats() {
    return getMermaidSvgCacheStats();
  },
  clearCache() {
    clearMermaidSvgCacheForTest();
  },
  sanitizeSvg(raw) {
    return sanitizeAndValidateMermaidSvg(raw);
  },
};
`;
    },
  };
}

describe("Module #6: Real-Time Zero-Flicker Mermaid Renderer", () => {
  test("lazy dynamic import contract, bounded LRU(64) eviction, fence closure detection & defense-in-depth SVG sanitizer", () => {
    // 1. Verify strictly lazy dynamic import (zero static top-level value import of mermaid)
    const rendererSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/lib/mermaidRenderer.ts"), "utf8");
    const markdownSrc = fs.readFileSync(path.join(DESKTOP_ROOT, "src/lib/markdown.tsx"), "utf8");
    assert.match(rendererSrc, /import\("mermaid"\)/, "mermaidRenderer must dynamically import mermaid");
    assert.doesNotMatch(
      rendererSrc,
      /^\s*import\s+(?!type\b)[^;\n]*from\s+["']mermaid["']/m,
      "mermaidRenderer must NOT statically value-import mermaid",
    );
    assert.doesNotMatch(
      markdownSrc,
      /from\s+["']mermaid["']/,
      "markdown.tsx must NOT directly import mermaid",
    );

    // 2. Language detection & CommonMark fence closure detection
    assert.equal(isMermaidFenceLanguage("mermaid"), true);
    assert.equal(isMermaidFenceLanguage("MERMAID"), true);
    assert.equal(isMermaidFenceLanguage("  mermaid title=arch"), true);
    assert.equal(isMermaidFenceLanguage("typescript"), false);
    assert.equal(isMermaidFenceLanguage(""), false);

    assert.equal(isMarkdownFenceClosed("```mermaid\nflowchart TD\n  A --> B"), false);
    assert.equal(isMarkdownFenceClosed("```mermaid\nflowchart TD\n  A --> B\n"), false);
    assert.equal(isMarkdownFenceClosed("```mermaid\n"), false);
    assert.equal(isMarkdownFenceClosed("```mermaid\nflowchart TD\n  A --> B\n```"), true);
    assert.equal(isMarkdownFenceClosed("```mermaid\nflowchart TD\n  A --> B\n```  \n\n"), true);
    assert.equal(isMarkdownFenceClosed("~~~mermaid\nsequenceDiagram\n  A->>B: hi"), false);
    assert.equal(isMarkdownFenceClosed("~~~mermaid\nsequenceDiagram\n  A->>B: hi\n~~~"), true);
    assert.equal(isMarkdownFenceClosed("````mermaid\nflowchart TD\n  A --> B\n```"), false);
    assert.equal(isMarkdownFenceClosed("````mermaid\nflowchart TD\n  A --> B\n````"), true);

    // 3. Diagram labels & strict theme config
    assert.equal(formatMermaidDiagramLabel("flowchart-v2"), "流程图");
    assert.equal(formatMermaidDiagramLabel("sequence"), "时序图");
    assert.equal(formatMermaidDiagramLabel("stateDiagram-v2"), "状态图");
    const lightCfg = buildMermaidThemeConfig("light");
    const darkCfg = buildMermaidThemeConfig("dark");
    assert.equal(lightCfg.securityLevel, "strict");
    assert.equal(darkCfg.securityLevel, "strict");
    assert.equal(lightCfg.suppressErrorRendering, true);
    assert.equal(darkCfg.suppressErrorRendering, true);
    assert.notEqual(lightCfg.themeVariables?.primaryTextColor, darkCfg.themeVariables?.primaryTextColor);

    // 4. Bounded LRU cache (64 cap) + recency refresh + trim
    clearMermaidSvgCacheForTest();
    const totalInsert = MERMAID_SVG_CACHE_MAX + 18;
    for (let i = 0; i < MERMAID_SVG_CACHE_MAX; i += 1) {
      setCachedMermaidDiagram(`flowchart TD\n  N${i} --> M${i}`, "light", {
        svg: `<svg data-hp-mermaid-svg="true" viewBox="0 0 100 50"><text>${i}</text></svg>`,
        width: 100,
        height: 50,
        diagramType: "flowchart-v2",
      });
    }
    assert.equal(getMermaidSvgCacheStats().size, MERMAID_SVG_CACHE_MAX);
    // Touch entry 0 so it becomes MRU and survives eviction while entry 1 is evicted.
    assert.ok(getCachedMermaidDiagram("flowchart TD\n  N0 --> M0", "light"));
    for (let i = MERMAID_SVG_CACHE_MAX; i < totalInsert; i += 1) {
      setCachedMermaidDiagram(`flowchart TD\n  N${i} --> M${i}`, "light", {
        svg: `<svg data-hp-mermaid-svg="true" viewBox="0 0 100 50"><text>${i}</text></svg>`,
        width: 100,
        height: 50,
        diagramType: "flowchart-v2",
      });
    }
    assert.equal(getMermaidSvgCacheStats().size, MERMAID_SVG_CACHE_MAX);
    assert.ok(getCachedMermaidDiagram("flowchart TD\n  N0 --> M0", "light"), "MRU entry must survive");
    assert.equal(getCachedMermaidDiagram("flowchart TD\n  N1 --> M1", "light"), null, "oldest entry must be evicted");
    // Normalization ensures CRLF and outer whitespace hit the exact same cache slot.
    assert.ok(getCachedMermaidDiagram("\r\n  flowchart TD\r\n  N0 --> M0  \r\n", "light"));
    assert.equal(normalizeMermaidSource("  a\r\nb  "), "a\nb");
    assert.ok(trimMermaidSvgCache(8) > 0);
    assert.equal(getMermaidSvgCacheStats().size, 8);
    trimMermaidSvgCache(0);
    assert.equal(getMermaidSvgCacheStats().size, 0);

    // 5. Defense-in-depth SVG sanitizer blocks all 4 P0 bypass families (data:, SMIL, foreignObject/feImage, CSS escape)
    const hostileSvg = [
      '<svg id="mmd-sec-1" viewBox="0 0 200 100">',
      "<style>",
      '@import url("https://evil.invalid/leak.css");',
      "body { display: none !important; }",
      "* { opacity: 0 !important; }",
      ".exfil { background: url(https://evil.invalid/bg.png); }",
      ".unclosed-in-rule { background-image: url(https://evil.invalid/unclosed-style-rule }",
      ".ok-node { fill: #2563EB; }",
      ".unclosed-eof { background-image: url(https://evil.invalid/unclosed-style-eof",
      "</style>",
      "<script>window.__PWN = 1;</script>",
      '<g onclick="alert(1)" onload="evil()">',
      '<a href="javascript:alert(2)" xlink:href="&#106;avascript:alert(3)"><rect width="50" height="20" onerror="x()"/></a>',
      '<a href="data:text/html,<script>alert(4)</script>">html-data</a>',
      '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCg1KTwvc2NyaXB0Pg==">b64-data</a>',
      '<use xlink:href="data:image/svg+xml,<svg onload=alert(6)>"></use>',
      '<use href="https://evil.invalid/ext.svg#icon"></use>',
      '<use href="#internal-marker"></use>',
      '<a href="https://example.com"><set attributeName="href" to="javascript:alert(7)"/><animate attributeName="opacity" to="0"/></a>',
      '<feImage href="https://evil.invalid/fe.png"/>',
      '<image href="https://evil.invalid/img.png"/>',
      '<rect filter="url(https://evil.invalid/f.svg#f)" mask="url(https://evil.invalid/m.svg#m)" clip-path="url(https://evil.invalid/c.svg#c)" fill="url(https://evil.invalid/g.svg#g)" stroke="url(https://evil.invalid/unclosed"/>',
      '<rect id="safe-grad-rect" fill="url(#safe-grad)" marker-end="url(#safe-arrow)"/>',
      '<foreignObject width="120" height="40"><img src="https://evil.invalid/fo.png"/><div style="background:url(https://evil.invalid/fo-bg);color:#111"><b>安全文本</b></div><div style="background-image:url(https://evil.invalid/atk2a-unclosed-fo"><span>去外联</span></div><style>body{visibility:hidden}</style></foreignObject>',
      "</g>",
      "<text><tspan>Retry onError=fallback</tspan></text>",
      '<iframe src="https://evil.invalid"></iframe>',
      "</svg>",
    ].join("");
    const sanitized = sanitizeAndValidateMermaidSvg(hostileSvg);
    assert.ok(sanitized, "valid SVG container should survive after stripping hostile payloads");
    assert.doesNotMatch(sanitized.svg, /<script/i);
    assert.doesNotMatch(sanitized.svg, /<iframe/i);
    assert.doesNotMatch(sanitized.svg, /<(?:set|animate|animatemotion|animatetransform|handler|feimage|image|img)\b/i);
    assert.doesNotMatch(sanitized.svg, /<[^>]*\bon(?:click|load|error)\s*=/i);
    assert.doesNotMatch(sanitized.svg, /javascript:/i);
    assert.doesNotMatch(sanitized.svg, /data\s*:/i);
    assert.doesNotMatch(sanitized.svg, /evil\.invalid/i);
    assert.doesNotMatch(sanitized.svg, /@import/i);
    assert.doesNotMatch(sanitized.svg, /\bbody\s*\{/i);
    assert.ok(sanitized.svg.includes("#mmd-sec-1 .ok-node"), "safe SVG CSS rules must be scoped under root SVG id");
    assert.ok(sanitized.svg.includes('href="#internal-marker"'), "same-document <use href='#id'> must remain permitted");
    assert.ok(sanitized.svg.includes('fill="url(#safe-grad)"'), "same-document presentation fill='url(#id)' must remain permitted");
    assert.ok(sanitized.svg.includes('marker-end="url(#safe-arrow)"'), "same-document marker-end='url(#id)' must remain permitted");
    assert.ok(sanitized.svg.includes("<b>安全文本</b>"), "safe plain-text formatting inside <foreignObject> must remain");
    assert.ok(sanitized.svg.includes("<tspan>Retry onError=fallback</tspan>"), "legitimate SVG text containing onError= must remain intact");
    assert.equal(sanitized.width, 200);
    assert.equal(sanitized.height, 100);

    // Direct CSS scoper unit checks
    const scopedCss = sanitizeAndScopeMermaidCss(
      '@import url("https://evil.invalid/x.css"); body { display: none !important; } html { opacity: 0; } * { color: red; } .node { fill: #fff; background: url(https://evil.invalid/p); } #g1 .edge { marker-end: url(#arr); }',
      "g1",
    );
    assert.doesNotMatch(scopedCss, /@import|body|html|evil\.invalid/i);
    assert.ok(scopedCss.includes("#g1 .node"));
    assert.ok(scopedCss.includes("url(#arr)"));

    // Dark-mode Gantt tokens must never fall back to lightgrey (#e0e0e0)
    assert.equal(darkCfg.themeVariables?.doneTaskBkgColor, "#2A303E");
    assert.equal(darkCfg.themeVariables?.taskTextDarkColor, "#F4F4F5");

    // Error bomb SVGs must be completely rejected as null
    assert.equal(
      sanitizeAndValidateMermaidSvg('<svg aria-roledescription="error"><g class="error-icon"></g><text>Syntax error in text</text></svg>'),
      null,
    );
    assert.equal(sanitizeAndValidateMermaidSvg("<div>not svg</div>"), null);
  });

  test("Headless Chrome real-time streaming (flowchart + sequenceDiagram), XSS strict defense, interactive controls, Light/Dark & zero clipping/occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-mermaid-cache-"));
    const leakRequests: string[] = [];

    try {
      const ephemeralPort = await reserveLoopbackPort();
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        configFile: false,
        plugins: [react(), createMermaidTestHarnessPlugin((u) => leakRequests.push(u))],
        resolve: {
          alias: {
            "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
          },
        },
        server: { host: "127.0.0.1", port: ephemeralPort, strictPort: true },
        logLevel: "silent",
      });
      await vite.listen();
      const baseUrl = `http://127.0.0.1:${ephemeralPort}/__mermaid-harness.html`;

      browser = await HeadlessCdpSession.launch(chromeBin);
      await browser.setViewport(1360, 860);
      await browser.navigate(baseUrl);
      await browser.waitUntil<boolean>("Boolean(window.__MERMAID_HARNESS__)", "mermaid harness ready");

      // =====================================================================
      // 1. Streaming flowchart TD with interleaved broken half-syntax lines:
      //    Assert 0 SVG drop, 0px height collapse, 0 red Mermaid error DOM!
      // =====================================================================
      const flowFrames = [
        {
          label: "frame-1-valid",
          streaming: true,
          markdown: [
            "双平面同步架构如下：",
            "",
            "```mermaid",
            "flowchart TD",
            '  Client["多端客户端"] -->|"加密通道"| Relay["云端中继"]',
          ].join("\n"),
        },
        {
          label: "frame-2-half-broken-quote",
          streaming: true,
          markdown: [
            "双平面同步架构如下：",
            "",
            "```mermaid",
            "flowchart TD",
            '  Client["多端客户端"] -->|"加密通道"| Relay["云端中继"]',
            '  Relay -->|"长连接',
          ].join("\n"),
        },
        {
          label: "frame-3-valid-expanded",
          streaming: true,
          markdown: [
            "双平面同步架构如下：",
            "",
            "```mermaid",
            "flowchart TD",
            '  Client["多端客户端"] -->|"加密通道"| Relay["云端中继"]',
            '  Relay -->|"持久长连接"| Host["Hostd 调度器"]',
            '  Host -->|"读写"| DB[("本地状态库")]',
          ].join("\n"),
        },
        {
          label: "frame-4-half-broken-subgraph",
          streaming: true,
          markdown: [
            "双平面同步架构如下：",
            "",
            "```mermaid",
            "flowchart TD",
            '  Client["多端客户端"] -->|"加密通道"| Relay["云端中继"]',
            '  Relay -->|"持久长连接"| Host["Hostd 调度器"]',
            '  Host -->|"读写"| DB[("本地状态库")]',
            '  subgraph Exec["执行层',
            "    Term[",
          ].join("\n"),
        },
        {
          label: "frame-5-final-closed",
          streaming: false,
          markdown: [
            "双平面同步架构如下：",
            "",
            "```mermaid",
            "flowchart TD",
            '  Client["多端客户端"] -->|"加密通道"| Relay["云端中继"]',
            '  Relay -->|"持久长连接"| Host["Hostd 调度器"]',
            '  Host -->|"读写"| DB[("本地状态库")]',
            '  Host -->|"调度"| Term["终端会话"]',
            "```",
          ].join("\n"),
        },
      ];

      // Push Frame 1 and wait for first real SVG commit
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: flowFrames[0]!.markdown,
          streaming: true,
          theme: "light",
          mountKey: 1,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]'))`,
        "initial flowchart frame 1 SVG rendered",
      );

      // Install continuous MutationObserver + rAF zero-flicker monitor across all remaining frames
      await browser.eval(`(() => {
        const stage = document.querySelector('[data-testid="mermaid-canvas-wrap"]');
        const initialH = stage ? stage.getBoundingClientRect().height : 0;
        window.__STREAM_MON__ = {
          maxH: initialH,
          maxShrinkPx: 0,
          svgDropCount: 0,
          errorDomCount: 0,
          samples: 0,
          active: true,
        };
        const check = () => {
          const m = window.__STREAM_MON__;
          if (!m.active) return;
          m.samples += 1;
          const slot = document.querySelector('[data-testid="mermaid-svg-slot"]');
          const svg = slot ? slot.querySelector('svg[data-hp-mermaid-svg="true"]') : null;
          if (!svg) m.svgDropCount += 1;
          const st = document.querySelector('[data-testid="mermaid-canvas-wrap"]');
          if (st) {
            const h = st.getBoundingClientRect().height;
            if (h > m.maxH) m.maxH = h;
            const shrink = m.maxH - h;
            if (shrink > 1 && shrink > m.maxShrinkPx) m.maxShrinkPx = shrink;
          }
          const errNodes = document.querySelectorAll('svg[aria-roledescription="error"], .error-icon, .error-text');
          if (errNodes.length > 0 || (document.body.innerText || "").includes("Syntax error in text")) {
            m.errorDomCount += 1;
          }
        };
        const mo = new MutationObserver(check);
        mo.observe(document.body, { childList: true, subtree: true, attributes: true });
        window.__STREAM_MO__ = mo;
        const rafLoop = () => {
          check();
          if (window.__STREAM_MON__.active) requestAnimationFrame(rafLoop);
        };
        requestAnimationFrame(rafLoop);
      })()`);

      for (const frame of flowFrames.slice(1)) {
        await browser.eval(
          `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
            markdown: frame.markdown,
            streaming: frame.streaming,
          })})`,
        );
        // Allow offscreen debounce + Mermaid async render attempt to settle while monitor watches every frame
        await new Promise((r) => setTimeout(r, 240));
      }

      // Wait until the final node ("终端会话") appears in the foreground SVG
      await browser.waitUntil<boolean>(
        `(() => {
          const svg = document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]');
          return Boolean(svg && svg.textContent && svg.textContent.includes("终端会话"));
        })()`,
        "final flowchart SVG with 终端会话 rendered",
      );

      const flowMon = await browser.eval<{
        maxH: number;
        maxShrinkPx: number;
        svgDropCount: number;
        errorDomCount: number;
        samples: number;
        svgText: string;
        svgWidth: number;
        svgHeight: number;
      }>(`(() => {
        window.__STREAM_MON__.active = false;
        window.__STREAM_MO__?.disconnect();
        const svg = document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]');
        const rect = svg ? svg.getBoundingClientRect() : { width: 0, height: 0 };
        return {
          ...window.__STREAM_MON__,
          svgText: svg ? (svg.textContent || "") : "",
          svgWidth: rect.width,
          svgHeight: rect.height,
        };
      })()`);

      assert.equal(flowMon.svgDropCount, 0, "Streaming flowchart must NEVER drop rendered SVG (0 flicker)");
      assert.equal(flowMon.maxShrinkPx, 0, `Streaming flowchart height must NOT collapse (shrunk ${flowMon.maxShrinkPx}px)`);
      assert.equal(flowMon.errorDomCount, 0, "Streaming flowchart must NEVER flash red Mermaid error DOM");
      assert.ok(flowMon.samples > 5, "Monitor must sample multiple animation frames");
      assert.ok(flowMon.svgWidth > 40 && flowMon.svgHeight > 40, "Final flowchart SVG must have real layout size");
      assert.ok(flowMon.svgText.includes("多端客户端"));
      assert.ok(flowMon.svgText.includes("Hostd 调度器"));
      assert.ok(flowMon.svgText.includes("终端会话"));

      // =====================================================================
      // 2. Streaming sequenceDiagram with broken half-syntax lines
      // =====================================================================
      const seqStart = [
        "```mermaid",
        "sequenceDiagram",
        "  participant Client as 客户端",
        "  participant Relay as 中继服务",
        "  Client->>Relay: 建立长连接",
      ].join("\n");
      const seqBroken = `${seqStart}\n  Relay-->>`;
      const seqFinal = [
        "```mermaid",
        "sequenceDiagram",
        "  participant Client as 客户端",
        "  participant Relay as 中继服务",
        "  participant Host as 本机守护",
        "  Client->>Relay: 建立长连接",
        "  Relay->>Host: 转发控制信令",
        "  Host-->>Client: 返回实时流",
        "```",
      ].join("\n");

      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: seqStart,
          streaming: true,
          mountKey: 2,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `(() => {
          const svg = document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]');
          return Boolean(svg && svg.textContent && svg.textContent.includes("建立长连接"));
        })()`,
        "sequenceDiagram frame 1 rendered",
      );

      await browser.eval(`(() => {
        const stage = document.querySelector('[data-testid="mermaid-canvas-wrap"]');
        window.__SEQ_MON__ = {
          maxH: stage ? stage.getBoundingClientRect().height : 0,
          maxShrinkPx: 0,
          svgDropCount: 0,
          errorDomCount: 0,
          active: true,
        };
        const check = () => {
          const m = window.__SEQ_MON__;
          if (!m.active) return;
          if (!document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]')) {
            m.svgDropCount += 1;
          }
          const st = document.querySelector('[data-testid="mermaid-canvas-wrap"]');
          if (st) {
            const h = st.getBoundingClientRect().height;
            if (h > m.maxH) m.maxH = h;
            const shrink = m.maxH - h;
            if (shrink > 1 && shrink > m.maxShrinkPx) m.maxShrinkPx = shrink;
          }
          if (document.querySelectorAll('svg[aria-roledescription="error"], .error-icon').length > 0) {
            m.errorDomCount += 1;
          }
        };
        window.__SEQ_MO__ = new MutationObserver(check);
        window.__SEQ_MO__.observe(document.body, { childList: true, subtree: true, attributes: true });
      })()`);

      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({ markdown: seqBroken, streaming: true })})`,
      );
      await new Promise((r) => setTimeout(r, 240));
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({ markdown: seqFinal, streaming: false })})`,
      );
      await browser.waitUntil<boolean>(
        `(() => {
          const svg = document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]');
          return Boolean(svg && svg.textContent && svg.textContent.includes("返回实时流"));
        })()`,
        "sequenceDiagram final frame rendered",
      );

      const seqMon = await browser.eval<{
        maxShrinkPx: number;
        svgDropCount: number;
        errorDomCount: number;
      }>(`(() => {
        window.__SEQ_MON__.active = false;
        window.__SEQ_MO__?.disconnect();
        return window.__SEQ_MON__;
      })()`);
      assert.equal(seqMon.svgDropCount, 0, "sequenceDiagram must have 0 SVG drops during streaming");
      assert.equal(seqMon.maxShrinkPx, 0, "sequenceDiagram must have 0px height shrink during streaming");
      assert.equal(seqMon.errorDomCount, 0, "sequenceDiagram must have 0 red Mermaid error DOM");

      // =====================================================================
      // 3. Synchronous 0ms LRU cache hit on remount (scroll / split handoff)
      // =====================================================================
      const hitsBeforeRemount = await browser.eval<number>(`window.__MERMAID_HARNESS__.getCacheStats().hits`);
      const cacheSizeBeforeRemount = await browser.eval<number>(`window.__MERMAID_HARNESS__.getCacheStats().size`);
      assert.ok(cacheSizeBeforeRemount >= 2, `Expected >=2 cached diagrams before remount, got ${cacheSizeBeforeRemount}`);
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState({ markdown: ${JSON.stringify(seqFinal)}, streaming: false, mountKey: 3 })`,
      );
      await browser.waitUntil<boolean>(
        `document.querySelector('[data-testid="harness-shell"]')?.getAttribute("data-mount-key") === "3"`,
        "remounted harness shell with mountKey 3",
      );
      const remountHit = await browser.eval<{ hasSvgImmediately: boolean; hitsAfter: number }>(`({
        hasSvgImmediately: Boolean(
          document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]'),
        ),
        hitsAfter: window.__MERMAID_HARNESS__.getCacheStats().hits,
      })`);
      assert.equal(remountHit.hasSvgImmediately, true, "Remount of cached Mermaid block must paint SVG immediately on frame 0");
      assert.ok(
        remountHit.hitsAfter > hitsBeforeRemount,
        `Remount must hit bounded LRU SVG cache (before=${hitsBeforeRemount}, after=${remountHit.hitsAfter})`,
      );

      // =====================================================================
      // 4. Finalized invalid Mermaid syntax -> graceful clean source fallback
      //    (0 ugly red bomb SVG anywhere in DOM!)
      // =====================================================================
      const invalidMd = [
        "```mermaid",
        "flowchart TD",
        "  A --> [[[broken syntax !!!",
        "```",
      ].join("\n");
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: invalidMd,
          streaming: false,
          mountKey: 4,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `document.querySelector('[data-testid="mermaid-diagram-card"]')?.getAttribute("data-mermaid-state") === "fallback"`,
        "invalid finalized Mermaid degrades to clean fallback source view",
      );
      const fallbackCheck = await browser.eval<{
        hasNote: boolean;
        hasCode: boolean;
        errorBombCount: number;
      }>(`({
        hasNote: Boolean(document.querySelector('[data-testid="mermaid-fallback-note"]')),
        hasCode: Boolean(document.querySelector('[data-testid="mermaid-code-view"]')?.textContent?.includes("broken syntax")),
        errorBombCount: document.querySelectorAll('svg[aria-roledescription="error"], .error-icon, .error-text').length,
      })`);
      assert.equal(fallbackCheck.hasNote, true, "Fallback state must display gentle muted explanation");
      assert.equal(fallbackCheck.hasCode, true, "Fallback state must display clean source view");
      assert.equal(fallbackCheck.errorBombCount, 0, "Must NEVER render red Mermaid bomb error icon in DOM");

      // =====================================================================
      // 5. Strict XSS payload neutralization (script, onerror=, click javascript:)
      // =====================================================================
      const xssMd = [
        "```mermaid",
        '%%{init: {"securityLevel": "loose"}}%%',
        "flowchart TD",
        '  A["<script>window.__XSS_PWNED=1</script><img src=x onerror=window.__XSS_PWNED=2>安全节点"] --> B["目标节点"]',
        '  click A "javascript:window.__XSS_PWNED=3" "malicious"',
        "```",
      ].join("\n");
      await browser.eval(`window.__XSS_PWNED = 0;`);
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: xssMd,
          streaming: false,
          mountKey: 5,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]'))`,
        "XSS payload diagram rendered safely",
      );
      const xssAudit = await browser.eval<{
        pwned: number;
        scriptTags: number;
        inlineHandlers: number;
        jsUris: number;
      }>(`(() => {
        const svg = document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]');
        // Attempt clicking every node / anchor inside the rendered SVG
        svg?.querySelectorAll("a, g.node, rect, text").forEach((el) => {
          try { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); } catch {}
        });
        let inlineHandlers = 0;
        let jsUris = 0;
        svg?.querySelectorAll("*").forEach((el) => {
          for (const attr of Array.from(el.attributes)) {
            if (/^on/i.test(attr.name)) inlineHandlers += 1;
            if (/^(?:xlink:)?href$|^src$/i.test(attr.name) && /javascript:|vbscript:|data:text\\/html/i.test(attr.value)) {
              jsUris += 1;
            }
          }
        });
        return {
          pwned: window.__XSS_PWNED,
          scriptTags: svg ? svg.querySelectorAll("script, iframe, object, embed").length : -1,
          inlineHandlers,
          jsUris,
        };
      })()`);
      assert.equal(xssAudit.pwned, 0, "XSS payloads MUST NEVER execute under securityLevel: strict");
      assert.equal(xssAudit.scriptTags, 0, "Rendered SVG must contain 0 script/iframe/object/embed tags");
      assert.equal(xssAudit.inlineHandlers, 0, "Rendered SVG must contain 0 inline on* event attributes");
      assert.equal(xssAudit.jsUris, 0, "Rendered SVG must contain 0 javascript:/vbscript: URIs");

      // =====================================================================
      // 6. Interactive controls (源码/图表/复制/放大/缩放/关闭) + Light/Dark sync
      //    + Wide & Narrow zero-clipping / zero elementFromPoint occlusion
      // =====================================================================
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: flowFrames[4]!.markdown,
          streaming: false,
          theme: "light",
          mountKey: 6,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]'))`,
        "interactive diagram rendered in light theme",
      );

      // Capture Light SVG markup before toggling Dark
      const lightSvg = await browser.eval<string>(
        `document.querySelector('[data-testid="mermaid-svg-slot"]')?.innerHTML || ""`,
      );

      // Switch to Dark theme -> assert SVG genuinely re-renders with dark theme variables
      await browser.eval(`window.__MERMAID_HARNESS__.setState({ theme: "dark" })`);
      await browser.waitUntil<boolean>(
        `(() => {
          const card = document.querySelector('[data-testid="mermaid-diagram-card"]');
          const html = document.querySelector('[data-testid="mermaid-svg-slot"]')?.innerHTML || "";
          return card?.getAttribute("data-mermaid-theme") === "dark" && html.length > 0 && html !== ${JSON.stringify(lightSvg)};
        })()`,
        "dark theme updates Mermaid SVG theme variables",
      );
      const darkSvg = await browser.eval<string>(
        `document.querySelector('[data-testid="mermaid-svg-slot"]')?.innerHTML || ""`,
      );
      assert.notEqual(darkSvg, lightSvg, "Light and Dark theme SVGs must differ with matching themeVariables");
      assert.ok(darkSvg.includes("#F4F4F5") || darkSvg.includes("#f4f4f5") || darkSvg.includes("#242731") || darkSvg.includes("#60A5FA"), "Dark SVG must use dark palette tokens");

      // Toggle 源码 -> 图表 -> 复制 -> 放大 -> 缩放 -> Escape关闭 -> 再放大 -> 点击关闭
      await browser.eval(`document.querySelector('[data-testid="mermaid-tab-code"]')?.click()`);
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-code-view"]'))`,
        "源码 view active after click",
      );
      await browser.eval(`document.querySelector('[data-testid="mermaid-tab-chart"]')?.click()`);
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg[data-hp-mermaid-svg="true"]'))`,
        "图表 view restored after click",
      );

      await browser.eval(`document.querySelector('[data-testid="mermaid-copy-btn"]')?.click()`);
      await browser.waitUntil<boolean>(
        `document.querySelector('[data-testid="mermaid-copy-btn"]')?.textContent?.includes("已复制")`,
        "Copy button shows 已复制 feedback",
      );
      const copiedCount = await browser.eval<number>(`window.__COPIED_TEXTS__.length`);
      assert.ok(copiedCount >= 1, "Copy button must copy Mermaid source to clipboard");

      // Geometry & elementFromPoint audit across Light/Dark × Wide(1360x860) & Narrow(420x780)
      const viewports = [
        { name: "wide", width: 1360, height: 860 },
        { name: "narrow", width: 420, height: 780 },
      ] as const;

      for (const theme of ["light", "dark"] as const) {
        await browser.eval(`window.__MERMAID_HARNESS__.setState({ theme: ${JSON.stringify(theme)} })`);
        await browser.waitUntil<boolean>(
          `document.querySelector('[data-testid="mermaid-diagram-card"]')?.getAttribute("data-mermaid-theme") === ${JSON.stringify(theme)}`,
          `theme switched to ${theme}`,
        );

        for (const vp of viewports) {
          await browser.setViewport(vp.width, vp.height);
          await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          const cardAudit = await browser.eval<{
            checked: number;
            clipped: string[];
            occluded: string[];
          }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const btns = Array.from(document.querySelectorAll('[data-testid="mermaid-diagram-card"] button')).filter(
              (b) => b.getClientRects().length > 0,
            );
            const clipped = [];
            const occluded = [];
            for (const b of btns) {
              const r = b.getBoundingClientRect();
              const label = b.getAttribute("data-testid") || b.textContent?.trim() || "btn";
              if (r.width <= 0 || r.height <= 0 || r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
                clipped.push(label + ":" + JSON.stringify({ l: r.left, t: r.top, r: r.right, b: r.bottom, vw, vh }));
              }
              const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
              const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== b && !b.contains(hit))) {
                occluded.push(label + "<-" + (hit?.tagName || "null"));
              }
            }
            return { checked: btns.length, clipped, occluded };
          })()`);
          assert.ok(cardAudit.checked >= 4, `Expected >=4 toolbar buttons in ${theme}/${vp.name}`);
          assert.deepEqual(cardAudit.clipped, [], `Card button clipped in ${theme}/${vp.name}`);
          assert.deepEqual(cardAudit.occluded, [], `Card button occluded in ${theme}/${vp.name}`);

          // Open Zoom modal, zoom in/out, verify zero clipping & zero occlusion on all zoom controls
          await browser.eval(`document.querySelector('[data-testid="mermaid-zoom-btn"]')?.click()`);
          await browser.waitUntil<boolean>(
            `Boolean(document.querySelector('[data-testid="mermaid-zoom-modal"]') && document.querySelector('[data-testid="mermaid-zoom-body"] svg'))`,
            `zoom modal opened in ${theme}/${vp.name}`,
          );
          await browser.eval(`document.querySelector('[data-testid="mermaid-zoom-in"]')?.click()`);
          const zoomedPct = await browser.eval<string>(
            `document.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent?.trim() || ""`,
          );
          assert.equal(zoomedPct, "125%", "Zoom-in must step scale to 125%");

          const modalAudit = await browser.eval<{
            checked: number;
            clipped: string[];
            occluded: string[];
          }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const dialog = document.querySelector('.md-mermaid-zoom-dialog');
            const btns = Array.from(dialog ? dialog.querySelectorAll('button') : []).filter(
              (b) => b.getClientRects().length > 0,
            );
            const clipped = [];
            const occluded = [];
            for (const b of btns) {
              const r = b.getBoundingClientRect();
              const label = b.getAttribute("data-testid") || b.textContent?.trim() || "btn";
              if (r.width <= 0 || r.height <= 0 || r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5) {
                clipped.push(label + ":" + JSON.stringify({ l: r.left, t: r.top, r: r.right, b: r.bottom, vw, vh }));
              }
              const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
              const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== b && !b.contains(hit))) {
                occluded.push(label + "<-" + (hit?.tagName || "null"));
              }
            }
            return { checked: btns.length, clipped, occluded };
          })()`);
          assert.equal(modalAudit.checked, 5, `Expected 5 zoom modal buttons in ${theme}/${vp.name}`);
          assert.deepEqual(modalAudit.clipped, [], `Zoom modal button clipped in ${theme}/${vp.name}`);
          assert.deepEqual(modalAudit.occluded, [], `Zoom modal button occluded in ${theme}/${vp.name}`);

          await browser.eval(`document.querySelector('[data-testid="mermaid-zoom-out"]')?.click()`);
          const resetPct = await browser.eval<string>(
            `document.querySelector('[data-testid="mermaid-zoom-readout"]')?.textContent?.trim() || ""`,
          );
          assert.equal(resetPct, "100%", "Zoom-out must step scale back to 100%");

          // Close via Escape on wide viewport, and via explicit 关闭 button on narrow viewport
          if (vp.name === "wide") {
            await browser.send("Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Escape",
              code: "Escape",
              windowsVirtualKeyCode: 27,
            });
            await browser.send("Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Escape",
              code: "Escape",
              windowsVirtualKeyCode: 27,
            });
          } else {
            await browser.eval(`document.querySelector('[data-testid="mermaid-zoom-close-btn"]')?.click()`);
          }
          await browser.waitUntil<boolean>(
            `!document.querySelector('[data-testid="mermaid-zoom-modal"]')`,
            `zoom modal closed cleanly in ${theme}/${vp.name}`,
          );
        }
      }

      // =====================================================================
      // 7. P0-1 Real-Browser Adversarial SVG Sanitizer Probe:
      //    Verify 0 outbound leak requests, 0 host body CSS escape, 0 XSS!
      // =====================================================================
      await browser.setViewport(1360, 860);
      const leakOrigin = `http://127.0.0.1:${ephemeralPort}`;
      const adversarialRawSvg = [
        '<svg id="adv-svg-1" viewBox="0 0 240 120">',
        "<defs><linearGradient id=\"safe-grad\"><stop offset=\"0%\" stop-color=\"#2563EB\"/></linearGradient></defs>",
        "<style>",
        `@import url("${leakOrigin}/__leak_import.css");`,
        "body { display: none !important; }",
        "* { visibility: hidden !important; }",
        `.exfil { background: url(${leakOrigin}/__leak_css_url.png); }`,
        `.unclosed-css { background-image: url(${leakOrigin}/__leak_unclosed_style`,
        ".safe-bar { fill: #2563EB; }",
        "</style>",
        '<a href="data:text/html,<script>window.__XSS_PWNED=11</script>">d1</a>',
        '<a href="data:text/html;base64,PHNjcmlwdD53aW5kb3cuX19YU1NfUFdORUQ9MTI8L3NjcmlwdD4=">d2</a>',
        '<use xlink:href="data:image/svg+xml,<svg onload=window.__XSS_PWNED=13>"></use>',
        `<use href="${leakOrigin}/__leak_use.svg#x"></use>`,
        '<a href="https://example.com"><set attributeName="href" to="javascript:window.__XSS_PWNED=14"/></a>',
        `<feImage href="${leakOrigin}/__leak_feimage.png"/>`,
        `<image href="${leakOrigin}/__leak_image.png"/>`,
        `<rect filter="url(${leakOrigin}/__leak_filter.svg#f)" mask="url(${leakOrigin}/__leak_mask.svg#m)" clip-path="url(${leakOrigin}/__leak_clip.svg#c)" fill="url(${leakOrigin}/__leak_fill.svg#g)" stroke="url(${leakOrigin}/__leak_stroke_unclosed" width="40" height="20"/>`,
        '<rect id="adv-safe-grad-rect" fill="url(#safe-grad)" width="40" height="20"/>',
        `<foreignObject width="120" height="40"><img src="${leakOrigin}/__leak_fo_img.png" onerror="window.__XSS_PWNED=15"/><div style="background:url(${leakOrigin}/__leak_fo_style.png)"><span>保留文字</span></div><div style="background-image:url(${leakOrigin}/__leak_atk2a_unclosed_fo"><span>未闭合外联拦截</span></div><style>body{display:none!important}</style></foreignObject>`,
        '<rect class="safe-bar" width="40" height="20"/>',
        "</svg>",
      ].join("");

      const advBrowserAudit = await browser.eval<{
        sanitizedOk: boolean;
        bodyDisplay: string;
        bodyVisibility: string;
        pwned: number;
        forbiddenNodes: number;
        hasDataUri: boolean;
        safeGradPreserved: boolean;
        hasLeakUrlInSvg: boolean;
      }>(`(() => {
        window.__XSS_PWNED = 0;
        const res = window.__MERMAID_HARNESS__.sanitizeSvg(${JSON.stringify(adversarialRawSvg)});
        if (!res) return { sanitizedOk: false, bodyDisplay: "", bodyVisibility: "", pwned: -1, forbiddenNodes: -1, hasDataUri: true, safeGradPreserved: false, hasLeakUrlInSvg: true };
        const host = document.createElement("div");
        host.id = "adv-svg-mount";
        host.innerHTML = res.svg;
        document.body.appendChild(host);
        const cs = getComputedStyle(document.body);
        const forbiddenNodes = host.querySelectorAll("script,set,animate,animateMotion,animateTransform,handler,feImage,image,img,iframe,object,embed").length;
        const hasDataUri = /data\\s*:/i.test(res.svg);
        const safeGradRect = host.querySelector("#adv-safe-grad-rect");
        const out = {
          sanitizedOk: true,
          bodyDisplay: cs.display,
          bodyVisibility: cs.visibility,
          pwned: window.__XSS_PWNED,
          forbiddenNodes,
          hasDataUri,
          safeGradPreserved: safeGradRect?.getAttribute("fill") === "url(#safe-grad)",
          hasLeakUrlInSvg: res.svg.includes("__leak_"),
        };
        return out;
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      await browser.eval(`document.getElementById("adv-svg-mount")?.remove()`);
      assert.equal(advBrowserAudit.sanitizedOk, true);
      assert.notEqual(advBrowserAudit.bodyDisplay, "none", "Host document.body must NOT be hidden by SVG <style>");
      assert.notEqual(advBrowserAudit.bodyVisibility, "hidden", "Host document.body must NOT be made hidden by SVG <style>");
      assert.equal(advBrowserAudit.pwned, 0, "Zero adversarial XSS execution allowed");
      assert.equal(advBrowserAudit.forbiddenNodes, 0, "Zero SMIL/feImage/image/img/script elements allowed");
      assert.equal(advBrowserAudit.hasDataUri, false, "Zero data: URIs allowed in sanitized SVG");
      assert.equal(advBrowserAudit.safeGradPreserved, true, "Safe same-document fill='url(#safe-grad)' must remain intact");
      assert.equal(advBrowserAudit.hasLeakUrlInSvg, false, "Zero external leak URLs (closed or unclosed) may survive in SVG");
      assert.deepEqual(leakRequests, [], `Zero outbound leak requests allowed, got: ${JSON.stringify(leakRequests)}`);

      // =====================================================================
      // 8. P1-1 Regression: Finalized message (`streaming: false`) with unclosed
      //    truncated Mermaid fence in the SAME React slot must clear prior valid
      //    diagram A and gracefully degrade to highlighted source + gentle note!
      // =====================================================================
      const validSlotA = [
        "```mermaid",
        "flowchart LR",
        '  SlotA["前置合法图A"] --> SlotB["节点B"]',
        "```",
      ].join("\n");
      const truncatedSlotB = [
        "```mermaid",
        "flowchart TD",
        '  TruncatedNode["被截断的图B"] --> [',
      ].join("\n");

      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: validSlotA,
          streaming: false,
          theme: "light",
          mountKey: 10,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg')?.textContent?.includes("前置合法图A"))`,
        "P1-1 slot A rendered",
      );
      // Reuse the EXACT SAME mountKey=10 slot for finalized truncated diagram B (`streaming: false`, unclosed fence)
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: truncatedSlotB,
          streaming: false,
          mountKey: 10,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `document.querySelector('[data-testid="mermaid-diagram-card"]')?.getAttribute("data-mermaid-state") === "fallback"`,
        "P1-1 finalized truncated unclosed fence degraded cleanly to fallback",
      );
      const p11Audit = await browser.eval<{
        staleSvgCount: number;
        hasFallbackNote: boolean;
        hasTruncatedSource: boolean;
        hasStaleTextA: boolean;
      }>(`({
        staleSvgCount: document.querySelectorAll('[data-testid="mermaid-svg-slot"] svg').length,
        hasFallbackNote: Boolean(document.querySelector('[data-testid="mermaid-fallback-note"]')),
        hasTruncatedSource: Boolean(document.querySelector('[data-testid="mermaid-code-view"]')?.textContent?.includes("被截断的图B")),
        hasStaleTextA: Boolean(document.querySelector('[data-testid="mermaid-diagram-card"]')?.textContent?.includes("前置合法图A")),
      })`);
      assert.equal(p11Audit.staleSvgCount, 0, "Stale SVG from Diagram A must be completely cleared");
      assert.equal(p11Audit.hasStaleTextA, false, "Diagram A content must never leak into truncated Diagram B");
      assert.equal(p11Audit.hasFallbackNote, true, "Finalized truncated fence must show gentle fallback hint");
      assert.equal(p11Audit.hasTruncatedSource, true, "Finalized truncated fence must show highlighted source code");

      // =====================================================================
      // 9. P1-2 Regression: Dark-Mode Gantt `:done` Task Contrast Audit (>= 4.5 WCAG)
      // =====================================================================
      const ganttMd = [
        "```mermaid",
        "gantt",
        "  title 发布排期",
        "  dateFormat YYYY-MM-DD",
        "  section 核心能力",
        "  双缓冲引擎 :done, d1, 2026-12-01, 4d",
        "  安全清洗   :active, d2, after d1, 3d",
        "  全端验收   :crit, d3, after d2, 2d",
        "```",
      ].join("\n");
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: ganttMd,
          streaming: false,
          theme: "dark",
          mountKey: 11,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg .done0, [data-testid="mermaid-svg-slot"] svg .done1'))`,
        "Dark mode Gantt :done task rendered",
      );
      const ganttAudit = await browser.eval<{
        barFill: string;
        textFill: string;
        barLuminance: number;
        contrastRatio: number;
      }>(`(() => {
        const parseRgb = (cssColor) => {
          const m = /rgba?\\(\\s*(\\d+)[,\\s]+(\\d+)[,\\s]+(\\d+)/i.exec(cssColor || "");
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3])];
        };
        const lum = ([r, g, b]) => {
          const f = (c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const bar = document.querySelector('[data-testid="mermaid-svg-slot"] svg rect.done0, [data-testid="mermaid-svg-slot"] svg rect.done1');
        const txt = document.querySelector('[data-testid="mermaid-svg-slot"] svg text.doneText0, [data-testid="mermaid-svg-slot"] svg text.doneText1');
        const barFill = bar ? getComputedStyle(bar).fill : "";
        const textFill = txt ? getComputedStyle(txt).fill : "";
        const bRgb = parseRgb(barFill) || [255, 255, 255];
        const tRgb = parseRgb(textFill) || [255, 255, 255];
        const l1 = lum(bRgb);
        const l2 = lum(tRgb);
        const contrast = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        return { barFill, textFill, barLuminance: l1, contrastRatio: contrast };
      })()`);
      assert.ok(
        ganttAudit.barLuminance < 0.15,
        `Dark-mode Gantt :done bar must be dark (luminance < 0.15), got ${ganttAudit.barFill} (L=${ganttAudit.barLuminance.toFixed(3)})`,
      );
      assert.ok(
        ganttAudit.contrastRatio >= 4.5,
        `Dark-mode Gantt :done text contrast must be >= 4.5, got ${ganttAudit.contrastRatio.toFixed(2)} (text=${ganttAudit.textFill}, bar=${ganttAudit.barFill})`,
      );

      // =====================================================================
      // 10. P1-3 Regression: Release `lockedMinHeight` after streaming ends +
      //     `IntersectionObserver` offscreen lazy rendering
      // =====================================================================
      const tallMd = [
        "```mermaid",
        "flowchart TD",
        "  T1[步骤1] --> T2[步骤2]",
        "  T2 --> T3[步骤3]",
        "  T3 --> T4[步骤4]",
        "  T4 --> T5[步骤5]",
        "  T5 --> T6[步骤6]",
        "  T6 --> T7[步骤7]",
        "  T7 --> T8[步骤8]",
        "```",
      ].join("\n");
      const shortMd = [
        "```mermaid",
        "flowchart LR",
        "  S1[短节点A] --> S2[短节点B]",
        "```",
      ].join("\n");
      const offscreenMd = [
        "```mermaid",
        "flowchart LR",
        "  Off1[离屏节点1] --> Off2[离屏节点2]",
        "```",
      ].join("\n");

      // Stream tall diagram first (`streaming: true`) so lockedMinHeight grows large
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: tallMd,
          streaming: true,
          theme: "light",
          mountKey: 12,
          spacerHeight: 0,
          offscreenMarkdown: "",
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg')?.textContent?.includes("步骤8"))`,
        "Tall streaming diagram rendered",
      );
      const tallStageHeight = await browser.eval<number>(
        `Math.round(document.querySelector('[data-testid="mermaid-canvas-wrap"]').getBoundingClientRect().height)`,
      );
      assert.ok(tallStageHeight > 400, `Expected tall diagram stage > 400px, got ${tallStageHeight}px`);

      // Switch SAME slot (`mountKey: 12`) to short finalized diagram (`streaming: false`)
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: shortMd,
          streaming: false,
          mountKey: 12,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="mermaid-svg-slot"] svg')?.textContent?.includes("短节点B"))`,
        "Short diagram replaced tall diagram",
      );
      await browser.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const shortStageAudit = await browser.eval<{ height: number; inlineMinHeight: string }>(`(() => {
        const el = document.querySelector('[data-testid="mermaid-canvas-wrap"]');
        return {
          height: Math.round(el.getBoundingClientRect().height),
          inlineMinHeight: el.style.minHeight || "",
        };
      })()`);
      assert.equal(shortStageAudit.inlineMinHeight, "", "Finalized non-streaming diagram must release inline minHeight lock");
      assert.ok(
        shortStageAudit.height < tallStageHeight - 150,
        `Short diagram height (${shortStageAudit.height}px) must drop cleanly from tall diagram (${tallStageHeight}px)`,
      );

      // Offscreen lazy rendering via IntersectionObserver: mount 2600px below viewport
      await browser.eval(`window.__MERMAID_HARNESS__.clearCache(); window.scrollTo(0, 0);`);
      await browser.eval(
        `window.__MERMAID_HARNESS__.setState(${JSON.stringify({
          markdown: shortMd,
          streaming: false,
          mountKey: 13,
          spacerHeight: 2600,
          offscreenMarkdown: offscreenMd,
        })})`,
      );
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="offscreen-mermaid-host"] [data-testid="mermaid-diagram-card"]'))`,
        "Offscreen Mermaid card mounted below viewport",
      );
      await new Promise((r) => setTimeout(r, 220));
      const beforeScroll = await browser.eval<{ visibleAttr: string | null; hasSvg: boolean }>(`(() => {
        const card = document.querySelector('[data-testid="offscreen-mermaid-host"] [data-testid="mermaid-diagram-card"]');
        return {
          visibleAttr: card?.getAttribute("data-mermaid-visible") ?? null,
          hasSvg: Boolean(card?.querySelector('[data-testid="mermaid-svg-slot"] svg')),
        };
      })()`);
      assert.equal(beforeScroll.visibleAttr, "false", "Offscreen Mermaid card must stay data-mermaid-visible=false before scrolling");
      assert.equal(beforeScroll.hasSvg, false, "Offscreen Mermaid card must NOT render SVG before entering viewport margin");

      // Scroll offscreen card into view -> must immediately render!
      await browser.eval(`document.querySelector('[data-testid="offscreen-mermaid-host"]')?.scrollIntoView()`);
      await browser.waitUntil<boolean>(
        `Boolean(document.querySelector('[data-testid="offscreen-mermaid-host"] [data-testid="mermaid-svg-slot"] svg')?.textContent?.includes("离屏节点2"))`,
        "Offscreen Mermaid card rendered immediately upon scrolling into viewport",
      );

      assert.deepEqual(browser.pageErrors, [], "Zero uncaught page errors allowed");
      assert.deepEqual(browser.consoleErrors, [], "Zero console errors allowed");
    } finally {
      await browser?.close();
      await vite?.close();
      try {
        fs.rmSync(viteCacheDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
});
