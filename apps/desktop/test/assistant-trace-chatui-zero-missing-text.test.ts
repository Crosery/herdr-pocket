import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { buildAssistantActivityGroupRow } from "../src/lib/assistantExecProgress.ts";
import { buildDeepSeekHeaderSummary, classifyTraceEntry } from "../src/lib/compactTraceMode.ts";
import {
  buildMobileInterleavedTraceTimeline,
  classifyMobileToolIconName,
} from "../../mobile/src/lib/mobileCompanion.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      const cssContent = fs.readFileSync(new URL(url), "utf8");
      return { format: "module", source: `export default ${JSON.stringify(cssContent)};`, shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STYLES_DIR = path.resolve(DESKTOP_ROOT, "src/styles");

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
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
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MinimalCdpBrowser {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
      }
    });
  }

  static async launch(bin: string): Promise<MinimalCdpBrowser> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-trace-cdp-"));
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
          20_000,
        );
        const poll = setInterval(() => {
          const activePortFile = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(activePortFile)) return;
          const firstLine = fs.readFileSync(activePortFile, "utf8").split(/\r?\n/)[0]?.trim();
          const parsed = Number(firstLine);
          if (Number.isInteger(parsed) && parsed > 0) finish(null, parsed);
        }, 40);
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
      const listDeadline = Date.now() + 8_000;
      while (Date.now() < listDeadline) {
        try {
          const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(2_000),
          });
          const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
          if (pageTarget?.webSocketDebuggerUrl) {
            pageWs = pageTarget.webSocketDebuggerUrl;
            break;
          }
        } catch {
          // retry until DevTools HTTP endpoint accepts connections
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(pageWs, "no CDP page target available");

      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const wsTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 5_000);
        ws.addEventListener("open", () => {
          clearTimeout(wsTimer);
          resolve();
        }, { once: true });
        ws.addEventListener("error", () => {
          clearTimeout(wsTimer);
          reject(new Error("CDP WebSocket open failed"));
        }, { once: true });
      });

      const browser = new MinimalCdpBrowser(proc, ws, userDataDir);
      await browser.send("Page.enable");
      await browser.send("Runtime.enable");
      return browser;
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
      this.pending.set(id, { resolve, reject });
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

  async setHtml(html: string): Promise<void> {
    const tree = (await this.send("Page.getFrameTree")) as { frameTree: { frame: { id: string } } };
    await this.send("Page.setDocumentContent", {
      frameId: tree.frameTree.frame.id,
      html,
    });
    await this.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate exception: ${res.exceptionDetails.text ?? "unknown"}`);
    }
    return res.result?.value as T;
  }

  async capturePng(): Promise<Buffer> {
    const res = (await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
    })) as { data: string };
    return Buffer.from(res.data, "base64");
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/** Pure Node PNG decoder (zlib.inflateSync, supports 8-bit RGB & RGBA with filters 0..4). */
function decodePngRgba(png: Buffer): { width: number; height: number; data: Uint8Array } {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.subarray(0, 8).equals(sig), "Invalid PNG signature");
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.subarray(pos + 4, pos + 8).toString("ascii");
    const body = png.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8]!;
      colorType = body[9]!;
    } else if (type === "IDAT") {
      idatParts.push(body);
    } else if (type === "IEND") {
      break;
    }
  }
  assert.equal(bitDepth, 8, `Unsupported PNG bit depth: ${bitDepth}`);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp > 0, `Unsupported PNG colorType: ${colorType}`);

  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);

  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const v = raw[rowIn + x]!;
      const left = x >= bpp ? recon[rowOut + x - bpp]! : 0;
      const up = y > 0 ? recon[rowOut - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? recon[rowOut - stride + x - bpp]! : 0;
      let out = v;
      if (filter === 1) out = (v + left) & 0xff;
      else if (filter === 2) out = (v + up) & 0xff;
      else if (filter === 3) out = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) out = (v + paeth(left, up, upLeft)) & 0xff;
      recon[rowOut + x] = out;
    }
  }

  if (bpp === 4) return { width, height, data: recon };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i]!;
    rgba[j + 1] = recon[i + 1]!;
    rgba[j + 2] = recon[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

function measureBoxInkRatio(
  img: { width: number; height: number; data: Uint8Array },
  rect: { left: number; top: number; width: number; height: number },
  bgRgb: [number, number, number],
): number {
  const x0 = Math.max(0, Math.floor(rect.left));
  const y0 = Math.max(0, Math.floor(rect.top));
  const x1 = Math.min(img.width, Math.ceil(rect.left + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.top + rect.height));
  const total = Math.max(1, (x1 - x0) * (y1 - y0));
  let ink = 0;
  const [br, bg, bb] = bgRgb;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * img.width + x) * 4;
      const dr = Math.abs(img.data[idx]! - br);
      const dg = Math.abs(img.data[idx + 1]! - bg);
      const db = Math.abs(img.data[idx + 2]! - bb);
      if (dr + dg + db >= 36) ink += 1;
    }
  }
  return ink / total;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function parseRgbCss(raw: string): { rgb: [number, number, number]; alpha: number } {
  const m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i.exec(raw);
  assert.ok(m, `Could not parse CSS rgb color: "${raw}"`);
  return {
    rgb: [Number(m[1]), Number(m[2]), Number(m[3])],
    alpha: m[4] !== undefined ? Number(m[4]) : 1,
  };
}

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

describe("Assistant trace real-browser pixel ink, WCAG contrast, non-destructive shimmer, and cross-stack invariants", () => {
  test("real headless Chromium pixel probe: Light/Dark/390px/Unfocused render 100% opaque non-transparent text with ink >= 1.5%, WCAG >= 4.0, zero 3-layer pure-thinking stacking, and working non-destructive shimmer overlay", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chromium/Chrome binary must be available for real-browser pixel verification");

    const { AssistantTurnProgressPreview, AssistantLiveTurnFooter } = await import("../src/views/AssistantView");
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");

    const baseTs = 1_760_000_000_000;

    // 7 representative cards covering every real failure mode from screenshots & QA
    const card1LivePureThinking: AssistantItem = {
      id: "card-1-live-pure",
      ts: baseTs + 5_000,
      role: "assistant",
      text: "",
      thinking: "Selecting the right identity details\n\nChecking persona rules.",
      thinkingStreaming: true,
      streaming: true,
    };

    const card2EmptyThinking: AssistantItem = {
      id: "card-2-empty-think",
      ts: baseTs + 2_000,
      role: "assistant",
      text: "",
      streaming: true,
      traceSteps: [
        { id: "empty-th-1", title: "思考过程", kind: "thinking", status: "running", detail: "   ", content: "   ", startedAt: baseTs },
      ],
    };

    const card3SubSecondSettled: AssistantItem = {
      id: "card-3-subsec",
      ts: baseTs,
      role: "assistant",
      text: "好的。",
      thinking: "Quick greeting check.",
      streaming: false,
    };

    const card4Settled5s: AssistantItem = {
      id: "card-4-settled-5s",
      ts: baseTs + 5_000,
      role: "assistant",
      text: "早，我在呢。",
      thinking: "Greet the user warmly and concisely.",
      streaming: false,
    };

    const card5LiveMultiStep: AssistantItem = {
      id: "card-5-multi-live",
      ts: baseTs + 12_000,
      role: "assistant",
      text: "",
      streaming: true,
      traceSteps: [
        { id: "m-th-1", title: "思考过程", kind: "thinking", status: "done", content: "先检查仓库状态再打开页面确认。", startedAt: baseTs, durationMs: 1200 },
        { id: "m-cmd-1", title: "执行命令 · git status", kind: "command", status: "done", detail: "working tree clean", startedAt: baseTs + 1200, durationMs: 800 },
        { id: "m-read-1", title: "读取了文件 apps/desktop/src/App.tsx", kind: "read", status: "done", detail: "240 lines", startedAt: baseTs + 2000, durationMs: 500 },
        { id: "m-web-1", title: "操作浏览器 · https://pocket.example.com/status", kind: "browser", status: "running", startedAt: baseTs + 2500 },
      ],
    };

    const card6SettledMultiCollapsed: AssistantItem = {
      id: "card-6-multi-settled",
      ts: baseTs + 15_000,
      role: "assistant",
      text: "所有检查均已通过。",
      streaming: false,
      traceSteps: [
        { id: "s-th-1", title: "思考过程", kind: "thinking", status: "done", content: "确认各项指标正常。", startedAt: baseTs, durationMs: 1000 },
        { id: "s-cmd-1", title: "执行命令 · pnpm typecheck", kind: "command", status: "done", startedAt: baseTs + 1000, durationMs: 3000 },
      ],
    };

    const card7SingleParaMultiHeading: AssistantItem = {
      id: "card-7-stream-headings",
      ts: baseTs + 6_000,
      role: "assistant",
      text: "",
      thinking: "<signature>opaque-sig-block</signature>**Initial Heading**\nChecking first detail\n**Second Heading****Active Final Heading**",
      thinkingStreaming: true,
      streaming: true,
    };

    const renderCard = (id: string, node: ReturnType<typeof createElement>) =>
      `<section class="qa-card" data-card="${id}">${renderToStaticMarkup(node)}</section>`;

    const cardsHtml = [
      renderCard("1-live-pure", createElement(AssistantTurnProgressPreview, { item: card1LivePureThinking, isTurnActive: true, busyLabel: "正在思考" })),
      renderCard("2-empty-think", createElement(AssistantTurnProgressPreview, { item: card2EmptyThinking, isTurnActive: true, busyLabel: "正在思考" })),
      renderCard("3-subsec", createElement(CompactTraceViewport, { mode: "deepseek", row: buildAssistantActivityGroupRow(card3SubSecondSettled, { isTurnActive: false, startedAt: baseTs }), groupActive: false })),
      renderCard("4-settled-5s", createElement(CompactTraceViewport, { mode: "deepseek", row: buildAssistantActivityGroupRow(card4Settled5s, { isTurnActive: false, startedAt: baseTs }), groupActive: false })),
      renderCard("5-multi-live", createElement(AssistantTurnProgressPreview, { item: card5LiveMultiStep, isTurnActive: true, busyLabel: "正在读取页面…" })),
      renderCard("6-multi-settled", createElement(AssistantTurnProgressPreview, { item: card6SettledMultiCollapsed, isTurnActive: false })),
      renderCard("7-stream-headings", createElement(AssistantTurnProgressPreview, { item: card7SingleParaMultiHeading, isTurnActive: true, busyLabel: "正在思考" })),
      renderCard("8-live-footer", createElement(AssistantLiveTurnFooter, { active: true, busyLabel: "正在分析结果，规划下一步…", startedAt: baseTs - 12_000 })),
    ].join("\n");

    const tokensCss = fs.readFileSync(path.join(STYLES_DIR, "tokens.css"), "utf8").replace(/@font-face\s*\{[^}]*\}/g, "");
    const compactCss = fs.readFileSync(path.join(STYLES_DIR, "compact-trace.css"), "utf8");
    const assistantCss = fs.readFileSync(path.join(STYLES_DIR, "assistant-call.css"), "utf8");

    const makeDocument = (theme: "light" | "dark", extraRootAttrs = "") => `<!doctype html>
<html data-theme="${theme}" ${extraRootAttrs}>
<head>
<meta charset="utf-8" />
<style>
${tokensCss}
${compactCss}
${assistantCss}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--page);
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
.qa-stage {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 720px;
}
.qa-card {
  width: 100%;
  background: var(--page);
  padding: 6px 8px;
}
</style>
</head>
<body>
<main class="qa-stage">${cardsHtml}</main>
</body>
</html>`;

    const browser = await MinimalCdpBrowser.launch(chromeBin);
    try {
      const matrices: Array<{
        name: string;
        theme: "light" | "dark";
        width: number;
        height: number;
        extraRootAttrs?: string;
        expectShimmerHidden: boolean;
      }> = [
        { name: "light-1280", theme: "light", width: 1280, height: 1100, expectShimmerHidden: false },
        { name: "dark-1280", theme: "dark", width: 1280, height: 1100, expectShimmerHidden: false },
        { name: "light-390", theme: "light", width: 390, height: 1100, expectShimmerHidden: false },
        {
          name: "dark-unfocused-1280",
          theme: "dark",
          width: 1280,
          height: 1100,
          extraRootAttrs: 'data-app-focused="false" data-idle="1"',
          expectShimmerHidden: true,
        },
      ];

      for (const m of matrices) {
        await browser.setViewport(m.width, m.height);
        await browser.setHtml(makeDocument(m.theme, m.extraRootAttrs ?? ""));

        const audit = await browser.eval<{
          bgColor: string;
          card1RowCount: number;
          card1HasViewport: boolean;
          card2Text: string;
          card2HasSep: boolean;
          card3FooterText: string;
          card4Text: string;
          card5Text: string;
          card7Text: string;
          shimmerDecorStates: Array<{ ariaHidden: string | null; display: string; maskImage: string }>;
          textSpans: Array<{
            card: string;
            cls: string;
            text: string;
            color: string;
            opacity: string;
            bgClip: string;
            webkitBgClip: string;
            rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
          }>;
        }>(`(() => {
          const bgColor = getComputedStyle(document.body).backgroundColor;
          const card1 = document.querySelector('[data-card="1-live-pure"]');
          const card2 = document.querySelector('[data-card="2-empty-think"]');
          const card3 = document.querySelector('[data-card="3-subsec"]');
          const card4 = document.querySelector('[data-card="4-settled-5s"]');
          const card5 = document.querySelector('[data-card="5-multi-live"]');
          const card7 = document.querySelector('[data-card="7-stream-headings"]');

          const shimmerDecorStates = [...document.querySelectorAll('.ctv-shimmer-decor')].map((el) => {
            const sweep = el.querySelector('.ctv-shimmer-sweep');
            const swStyle = sweep ? getComputedStyle(sweep) : null;
            return {
              ariaHidden: el.getAttribute('aria-hidden'),
              display: getComputedStyle(el).display,
              maskImage: swStyle ? (swStyle.maskImage || swStyle.webkitMaskImage || '') : '',
            };
          });

          const selectors = [
            '.ctv-ds-head-lead',
            '.ctv-ds-head-snippet',
            '.ctv-ds-verb',
            '.ctv-ds-summary',
            '.ctv-ds-footer-text',
            '.ctv-ds-settled-meta',
            '.asst-live-turn-phase',
          ];
          const seen = new Set();
          const textSpans = [];
          for (const sel of selectors) {
            for (const el of document.querySelectorAll(sel)) {
              const target = el.querySelector('.ctv-shimmer-base') || el;
              if (seen.has(target)) continue;
              seen.add(target);
              const rect = target.getBoundingClientRect();
              const cs = getComputedStyle(target);
              const cardEl = target.closest('[data-card]');
              textSpans.push({
                card: cardEl ? cardEl.getAttribute('data-card') : 'unknown',
                cls: el.className,
                text: (target.textContent || '').trim(),
                color: cs.color,
                opacity: cs.opacity,
                bgClip: cs.backgroundClip,
                webkitBgClip: cs.webkitBackgroundClip || '',
                rect: {
                  left: rect.left,
                  top: rect.top,
                  right: rect.right,
                  bottom: rect.bottom,
                  width: rect.width,
                  height: rect.height,
                },
              });
            }
          }

          return {
            bgColor,
            card1RowCount: card1.querySelectorAll('button').length,
            card1HasViewport: Boolean(card1.querySelector('[data-testid="compact-trace-deepseek-viewport"]')),
            card2Text: (card2.textContent || '').replace(/\\s+/g, ' ').trim(),
            card2HasSep: Boolean(card2.querySelector('.ctv-ds-sep')),
            card3FooterText: (card3.querySelector('[data-testid="compact-trace-deepseek-footer"]')?.textContent || '').trim(),
            card4Text: (card4.textContent || '').replace(/\\s+/g, ' ').trim(),
            card5Text: (card5.textContent || '').replace(/\\s+/g, ' ').trim(),
            card7Text: (card7.textContent || '').replace(/\\s+/g, ' ').trim(),
            shimmerDecorStates,
            textSpans,
          };
        })()`);

        // 1. Structural assertions inside real browser DOM
        assert.equal(audit.card1RowCount, 1, `[${m.name}] Live single pure-thinking must render 1 single disclosure row (never 3 stacked rows)`);
        assert.equal(audit.card1HasViewport, false, `[${m.name}] Live single pure-thinking must not stack a duplicate viewport row`);
        assert.ok(audit.card2Text.includes("思考中…"), `[${m.name}] Empty thinking must still show 思考中…`);
        assert.ok(!audit.card2Text.includes("思考过程"), `[${m.name}] Empty thinking must NEVER concatenate 思考过程 onto 思考中…: got "${audit.card2Text}"`);
        assert.equal(audit.card2HasSep, false, `[${m.name}] Empty thinking must not render a dangling separator dot`);
        assert.equal(audit.card3FooterText, "用时 <1 秒", `[${m.name}] <1s settled pure-thinking must keep visible footer meta`);
        assert.ok(!audit.card4Text.includes("已完成深度思考"), `[${m.name}] Settled pure-thinking must use clean 思考过程`);
        assert.ok(!audit.card4Text.includes("已完成，共 1 步"), `[${m.name}] Settled pure-thinking must not repeat 已完成，共 1 步`);
        assert.ok(audit.card4Text.includes("用时 5 秒"), `[${m.name}] Settled 5s pure-thinking must display 用时 5 秒`);
        assert.ok(!audit.card5Text.includes("执行命令"), `[${m.name}] Double verb '运行命令 · 执行命令' must be eliminated: "${audit.card5Text}"`);
        assert.ok(!audit.card5Text.includes("读取了文件"), `[${m.name}] Double verb '读取文件 · 读取了文件' must be eliminated: "${audit.card5Text}"`);
        assert.ok(!audit.card5Text.includes("操作浏览器"), `[${m.name}] Double verb '正在查阅网页 · 操作浏览器' must be eliminated: "${audit.card5Text}"`);
        assert.ok(audit.card7Text.includes("Active Final Heading"), `[${m.name}] Streaming single-paragraph thinking must track latest heading after **** split: "${audit.card7Text}"`);
        assert.ok(!audit.card7Text.includes("<signature>"), `[${m.name}] <signature> must be stripped from preview`);

        // 2. Non-destructive shimmer overlay checks
        assert.ok(audit.shimmerDecorStates.length >= 4, `[${m.name}] Expected live shimmer overlay spans`);
        for (const dec of audit.shimmerDecorStates) {
          assert.equal(dec.ariaHidden, "true", `[${m.name}] Shimmer overlay must be aria-hidden="true"`);
          if (m.expectShimmerHidden) {
            assert.equal(dec.display, "none", `[${m.name}] Unfocused/paused state must hide shimmer overlay via display:none`);
          } else {
            assert.notEqual(dec.display, "none", `[${m.name}] Active focused state must mount shimmer overlay`);
            assert.match(dec.maskImage, /linear-gradient/i, `[${m.name}] Shimmer sweep must use mask-image linear-gradient`);
          }
        }

        // 3. Computed style + WCAG contrast + real PNG ink pixel ratio >= 1.5% for EVERY text span
        const bgRgb = parseRgbCss(audit.bgColor).rgb;
        const pngBuf = await browser.capturePng();
        const decoded = decodePngRgba(pngBuf);

        assert.ok(audit.textSpans.length >= 16, `[${m.name}] Expected >= 16 visible trace text spans, got ${audit.textSpans.length}`);
        for (const span of audit.textSpans) {
          assert.ok(span.text.length > 0, `[${m.name}] Span ${span.card} (${span.cls}) must have non-empty text`);
          assert.equal(Number(span.opacity), 1, `[${m.name}] Span ${span.card} "${span.text}" must remain opacity=1 (no dimming)`);
          assert.notEqual(span.bgClip, "text", `[${m.name}] Span ${span.card} "${span.text}" must not use background-clip: text`);
          assert.notEqual(span.webkitBgClip, "text", `[${m.name}] Span ${span.card} "${span.text}" must not use -webkit-background-clip: text`);

          const fg = parseRgbCss(span.color);
          assert.ok(fg.alpha >= 0.9, `[${m.name}] Span ${span.card} "${span.text}" color alpha must be >= 0.9, got ${fg.alpha}`);
          const ratio = contrastRatio(fg.rgb, bgRgb);
          assert.ok(
            ratio >= 4.0,
            `[${m.name}] Span ${span.card} "${span.text}" contrast ${ratio.toFixed(2)} < 4.0 (fg=${span.color}, bg=${audit.bgColor})`,
          );

          assert.ok(span.rect.width > 4 && span.rect.height >= 10, `[${m.name}] Span ${span.card} "${span.text}" collapsed rect ${JSON.stringify(span.rect)}`);
          assert.ok(span.rect.left >= 0 && span.rect.right <= m.width + 1, `[${m.name}] Span ${span.card} "${span.text}" clipped outside viewport ${m.width}px: ${JSON.stringify(span.rect)}`);

          const inkRatio = measureBoxInkRatio(decoded, span.rect, bgRgb);
          assert.ok(
            inkRatio >= 0.015,
            `[${m.name}] Real PNG ink probe FAILED for ${span.card} "${span.text}": ink ratio ${(inkRatio * 100).toFixed(2)}% < 1.5% (rect=${JSON.stringify(span.rect)})`,
          );
        }
      }
    } finally {
      await browser.close();
    }
  });

  test("stylesheet integrity: ZERO color:transparent + currentColor across all desktop CSS files", () => {
    const cssFiles = listCssFiles(STYLES_DIR);
    assert.ok(cssFiles.length > 0);
    const violations: string[] = [];
    for (const file of cssFiles) {
      const clean = fs
        .readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "")
        .replace(/@media[^{]*\{/g, "")
        .replace(/@container[^{]*\{/g, "");
      for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sel = (m[1] ?? "").trim();
        const body = (m[2] ?? "").trim();
        const hasTransparent = /(?:^|;|\s)(?:color|-webkit-text-fill-color)\s*:\s*transparent\b/i.test(body);
        if (hasTransparent && /\bcurrentColor\b/i.test(body)) {
          violations.push(`${path.relative(DESKTOP_ROOT, file)} :: ${sel}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  test("cross-stack pure behavior: double-verb dedupe, single-paragraph streaming preview, mobile showTailPlanning=false on 0-tool turns, and semantic mobile icons", () => {
    // 1. Desktop double-verb dedupe
    const cmdEntry = classifyTraceEntry({
      kind: "tool",
      id: "dv-1",
      ts: 100,
      step: { id: "dv-1", callId: "c1", name: "run_command", category: "run", summary: "执行命令 · git status", input: {}, running: false, isError: false, ts: 100 },
    });
    assert.equal(cmdEntry.verb, "运行命令");
    assert.equal(cmdEntry.summary, "git status");

    const readEntry = classifyTraceEntry({
      kind: "tool",
      id: "dv-2",
      ts: 200,
      step: { id: "dv-2", callId: "c2", name: "read_file", category: "read", summary: "读取了文件 apps/desktop/src/App.tsx", input: {}, running: false, isError: false, ts: 200 },
    });
    assert.equal(readEntry.verb, "读取文件");
    assert.equal(readEntry.summary, "apps/desktop/src/App.tsx");

    // 2. Desktop active header dedupe for browser tool
    const webStep = { id: "dv-3", callId: "c3", name: "browser_act", category: "web" as const, summary: "操作浏览器 · https://pocket.example.com", input: {}, running: true, isError: false, ts: 300 };
    const webRow = buildAssistantActivityGroupRow(
      {
        id: "web-item",
        ts: 300,
        role: "assistant",
        text: "",
        streaming: true,
        traceSteps: [{ id: "dv-3", title: "操作浏览器 · https://pocket.example.com", kind: "browser", status: "running", startedAt: 300 }],
      },
      { isTurnActive: true, startedAt: 300 },
    );
    const webHdr = buildDeepSeekHeaderSummary({ ...webRow, activeStep: webStep }, [classifyTraceEntry({ kind: "tool", id: "dv-3", step: webStep, ts: 300 })], true);
    assert.equal(webHdr.leadText, "正在查阅网页");
    assert.equal(webHdr.snippet, "https://pocket.example.com");

    // 3. Single-paragraph streaming preview tracks latest line and strips <signature> / ****
    const streamThink = classifyTraceEntry({
      kind: "thinking",
      id: "st-1",
      ts: 400,
      streaming: true,
      text: "<signature>abc123</signature>**Phase 1**\nInspecting logs\n**Phase 2****Phase 3**",
    });
    assert.equal(streamThink.summary, "Phase 3");

    // 4. Mobile timeline: 0-tool pure thinking turn MUST NOT trigger showTailPlanning
    const mobilePure = buildMobileInterleavedTraceTimeline({
      steps: [],
      traceSteps: [{ id: "m-th-1", title: "思考过程", kind: "thinking", status: "done", content: "分析完成" }],
      isTurnActive: true,
    });
    assert.equal(mobilePure.toolCount, 0);
    assert.equal(mobilePure.showTailPlanning, false, "0-tool pure-thinking turn must never trigger showTailPlanning");

    // 5. Mobile empty thinking does not glue 思考过程 into preview, and icons never return 'atom'
    const mobileEmpty = buildMobileInterleavedTraceTimeline({
      steps: [],
      traceSteps: [{ id: "m-th-empty", title: "思考过程", kind: "thinking", status: "running", detail: "  ", content: "  " }],
      isTurnActive: true,
    });
    assert.equal(mobileEmpty.entries[0]?.preview, "");
    assert.equal(mobileEmpty.entries[0]?.iconName, "head-lightbulb-outline");
    assert.equal(classifyMobileToolIconName("执行命令 · git status", "command"), "console");
    assert.equal(classifyMobileToolIconName("联网搜索 · 文档", "search"), "magnify");
    assert.equal(classifyMobileToolIconName("截取画面", "browser"), "camera-outline");
    assert.equal(classifyMobileToolIconName("读取文件 src/app.ts", "read"), "file-document-outline");
  });

  test("PBT: across 80 randomized live & settled assistant turns, header/verb/footer never emit empty text or generic 思考中… 思考过程 duplication", async () => {
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");
    const gen = makeGen((rng) => {
      const toolCount = rng.int(0, 5);
      const thoughtCount = rng.int(1, 3);
      const isLive = rng.bool();
      const emptyThink = rng.bool();
      const baseTs = 1_760_000_000_000;
      const traceSteps: AssistantTraceStep[] = [];
      for (let i = 0; i < thoughtCount; i += 1) {
        traceSteps.push({
          id: `pbt-th-${i}`,
          title: "思考过程",
          kind: "thinking",
          status: isLive && i === thoughtCount - 1 && toolCount === 0 ? "running" : "done",
          content: emptyThink ? "   " : `分析节点 #${i + 1}`,
          startedAt: baseTs + i * 500,
          durationMs: 400,
        });
      }
      for (let j = 0; j < toolCount; j += 1) {
        traceSteps.push({
          id: `pbt-tl-${j}`,
          title: j % 2 === 0 ? `执行命令 · check-${j + 1}` : `读取了文件 src/mod-${j + 1}.ts`,
          kind: j % 2 === 0 ? "command" : "read",
          status: isLive && j === toolCount - 1 ? "running" : "done",
          detail: `out-${j + 1}`,
          startedAt: baseTs + (thoughtCount + j) * 500,
          durationMs: 300,
        });
      }
      return { value: { isLive, traceSteps, baseTs }, children: () => [] };
    });

    assertProperty(
      gen,
      ({ isLive, traceSteps, baseTs }) => {
        const row = buildAssistantActivityGroupRow(
          {
            id: "pbt-item",
            ts: baseTs + traceSteps.length * 500,
            role: "assistant",
            text: isLive ? "" : "完成。",
            traceSteps,
            streaming: isLive,
          },
          { isTurnActive: isLive, busyLabel: isLive ? "正在分析结果，规划下一步…" : null, startedAt: baseTs },
        );
        const html = renderToStaticMarkup(
          createElement(CompactTraceViewport, { mode: "deepseek", row, groupActive: isLive }),
        );
        assert.ok(html.includes('data-testid="compact-trace-deepseek-header"'));
        assert.ok(html.includes('data-testid="compact-trace-deepseek-footer"'));
        assert.ok(!html.includes("思考中…</span><span class=\"ctv-ds-head-snippet\" title=\"思考过程\""));
        assert.ok(!html.includes("执行命令 · check-"));
        assert.ok(!html.includes("读取了文件 src/mod-"));
      },
      { name: "trace-zero-empty-or-double-verb", runs: 80 },
    );
  });
});
