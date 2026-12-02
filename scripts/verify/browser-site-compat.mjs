#!/usr/bin/env node
/**
 * Standalone opt-in live 20-site mainstream web & HTML5 video compatibility runner.
 *
 * Uses the production codec discovery, clean User-Agent, Sec-CH-UA Client Hints, and
 * Chromium launch argument builders from `apps/hostd/src/portal/cdpBrowser.ts` to test
 * 20 public mainstream websites live over CDP — including Bilibili HTML5 video playback
 * (`BV1ZH11z9E8u`, asserting `videoReadyState >= 3` and `unsupportedMsg === false`).
 *
 * Usage:
 *   node scripts/verify/browser-site-compat.mjs [--json] [--timeout 15000] [--min-pass-rate 0.8]
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function resolveMainRepoRoot() {
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        return existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
      }
    }
  } catch {
    // Fall back to current repo root.
  }
  return REPO_ROOT;
}

const MAIN_REPO_ROOT = resolveMainRepoRoot();
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

const FALLBACK_PARENTS = ["apps/hostd", "apps/desktop"]
  .map((rel) => {
    const local = path.resolve(REPO_ROOT, rel);
    if (existsSync(path.join(local, "node_modules"))) {
      return pathToFileURL(path.join(local, "package.json")).href;
    }
    const main = path.resolve(MAIN_REPO_ROOT, rel);
    if (existsSync(path.join(main, "node_modules"))) {
      return pathToFileURL(path.join(main, "package.json")).href;
    }
    return null;
  })
  .filter(Boolean);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        for (const parentURL of FALLBACK_PARENTS) {
          try {
            return nextResolve(specifier, { ...context, parentURL });
          } catch {
            // Try next fallback package root.
          }
        }
      }
      throw err;
    }
  },
});

const { WebSocket } = await import("ws");
const {
  buildChromiumClientHintsMetadata,
  buildChromiumLaunchArgs,
  buildCleanChromiumUserAgent,
  classifyBrowserMediaCapabilities,
  findFullCodecChromiumBinary,
} = await import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/portal/cdpBrowser.ts")).href);
const { detectUnsupportedHtml5PlayerText } = await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/browserMediaCompat.ts")).href
);

const USAGE = `Usage: node scripts/verify/browser-site-compat.mjs [options]

Live 20-site mainstream website & HTML5 video compatibility benchmark over CDP.

Options:
  --timeout <ms>          Per-site navigation timeout in ms (default: 15000)
  --min-pass-rate <ratio> Minimum overall pass ratio 0..1 (default: 0.8)
  --only <names>          Comma-separated subset of site names to run
  --json                  Print machine-readable JSON summary
  -h, --help              Show this help message
`;

export const LIVE_COMPAT_20_SITES = [
  {
    name: "Bilibili Video",
    url: "https://www.bilibili.com/video/BV1ZH11z9E8u",
    category: "media",
    requireVideoReadyState: 3,
    critical: true,
  },
  { name: "Bilibili Home", url: "https://www.bilibili.com/", category: "media" },
  { name: "Douyin", url: "https://www.douyin.com/", category: "media" },
  { name: "Xiaohongshu", url: "https://www.xiaohongshu.com/explore", category: "media" },
  { name: "Weibo", url: "https://weibo.com/", category: "media" },
  {
    name: "W3Schools MP4",
    url: "https://www.w3schools.com/html/mov_bbb.mp4",
    category: "media",
    requireVideoReadyState: 2,
  },
  { name: "GitHub", url: "https://github.com/", category: "web" },
  {
    name: "MDN",
    url: "https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API",
    category: "web",
  },
  { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/HTML5_video", category: "web" },
  { name: "Baidu", url: "https://www.baidu.com/", category: "web" },
  { name: "Bing", url: "https://www.bing.com/", category: "web" },
  { name: "Juejin", url: "https://juejin.cn/", category: "web" },
  { name: "Zhihu", url: "https://www.zhihu.com/", category: "web" },
  { name: "Cloudflare Docs", url: "https://developers.cloudflare.com/", category: "web" },
  { name: "React Docs", url: "https://react.dev/", category: "web" },
  { name: "CSDN", url: "https://www.csdn.net/", category: "web" },
  { name: "Apple CN", url: "https://www.apple.com.cn/", category: "web" },
  { name: "NPM", url: "https://www.npmjs.com/", category: "web" },
  { name: "V2EX", url: "https://www.v2ex.com/", category: "web" },
  { name: "YouTube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", category: "video" },
];

class SimpleCdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Set();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
        else entry.resolve(msg.result);
        return;
      }
      if (typeof msg.method === "string") {
        for (const fn of this.eventListeners) fn(msg.method, msg.params ?? {});
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    return new SimpleCdpClient(ws);
  }

  send(method, params = {}, timeoutMs = 12_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(cb) {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP connection closed"));
    }
    this.pending.clear();
    this.eventListeners.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function resolvePageWsUrl(host, targetId) {
  const listUrl = `http://${host}/json/list`;
  for (let i = 0; i < 12; i += 1) {
    try {
      const res = await fetch(listUrl, { signal: AbortSignal.timeout(1500) });
      const list = await res.json();
      const hit = Array.isArray(list) ? list.find((t) => t.id === targetId && t.webSocketDebuggerUrl) : null;
      if (hit?.webSocketDebuggerUrl) return hit.webSocketDebuggerUrl;
    } catch {
      // retry shortly
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return `ws://${host}/devtools/page/${targetId}`;
}

async function launchFullCodecBrowser(bin, runtimeDir) {
  const needsNoSandbox =
    process.platform === "linux" ||
    (typeof process.getuid === "function" && process.getuid() === 0) ||
    existsSync("/.dockerenv");
  const initialUa = buildCleanChromiumUserAgent(null, process.platform);
  const args = buildChromiumLaunchArgs({
    isHeadlessShell: false,
    runtimeDir,
    viewportW: 1280,
    viewportH: 820,
    needsNoSandbox,
    userAgent: initialUa,
    headed: false,
    muteAudio: false,
  });

  const proc = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const wsEndpoint = await new Promise((resolve, reject) => {
    let settled = false;
    let buf = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Timed out waiting for Chromium DevTools endpoint"));
    }, 20_000);
    proc.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Chromium exited early with code ${code ?? "null"}`));
    });
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.stderr?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(buf);
      if (m?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });

  return { proc, wsEndpoint };
}

async function probeSite(browserClient, browserHost, site, cleanUa, userAgentMetadata, timeoutMs) {
  const startedAt = Date.now();
  const created = await browserClient.send("Target.createTarget", { url: "about:blank" }, 10_000);
  const targetId = created?.targetId;
  if (!targetId) {
    throw new Error("Target.createTarget returned no targetId");
  }

  let pageClient = null;
  try {
    const pageWs = await resolvePageWsUrl(browserHost, targetId);
    pageClient = await SimpleCdpClient.connect(pageWs);

    await pageClient.send("Page.enable", {});
    await pageClient.send("Runtime.enable", {});
    await pageClient.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await pageClient.send("Emulation.setUserAgentOverride", {
      userAgent: cleanUa,
      userAgentMetadata,
      acceptLanguage: "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    });
    await pageClient.send("Page.addScriptToEvaluateOnNewDocument", {
      source:
        "try{Object.defineProperty(navigator,'webdriver',{get:()=>false,configurable:true});if(!window.chrome){window.chrome={};}if(!window.chrome.runtime){window.chrome.runtime={};}}catch(_e){}",
    });

    let resolveLoad = () => {};
    const loadPromise = new Promise((resolve) => {
      resolveLoad = resolve;
    });
    const offEvent = pageClient.onEvent((method) => {
      if (method === "Page.loadEventFired" || method === "Page.frameStoppedLoading") {
        resolveLoad();
      }
    });

    const navRes = await pageClient.send("Page.navigate", { url: site.url }, timeoutMs);
    if (navRes?.errorText) {
      offEvent();
      return {
        name: site.name,
        url: site.url,
        category: site.category,
        critical: Boolean(site.critical),
        ok: false,
        durationMs: Date.now() - startedAt,
        reason: `navigation error: ${navRes.errorText}`,
      };
    }

    await Promise.race([
      loadPromise,
      new Promise((r) => setTimeout(r, Math.min(timeoutMs, 10_000))),
    ]);
    offEvent();

    // Let client-side frameworks & video players initialize.
    await new Promise((r) => setTimeout(r, site.requireVideoReadyState ? 2_000 : 800));

    const evalPageDiag = async () => {
      const res = await pageClient.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const v = document.createElement("video");
            const videos = Array.from(document.querySelectorAll("video"));
            let maxReady = -1;
            let videoWidth = 0;
            let videoHeight = 0;
            let videoError = null;
            for (const el of videos) {
              if (el.paused) {
                try { const p = el.play(); if (p && typeof p.catch === "function") p.catch(() => {}); } catch {}
              }
              if (el.readyState > maxReady) {
                maxReady = el.readyState;
                videoWidth = el.videoWidth || 0;
                videoHeight = el.videoHeight || 0;
              }
              if (el.error) videoError = el.error.code;
            }
            const bodyText = ((document.body && document.body.innerText) || "").slice(0, 4000);
            return {
              url: window.location.href,
              title: document.title || "",
              readyState: document.readyState || "",
              ua: navigator.userAgent || "",
              textLen: bodyText.trim().length,
              bodyText,
              canPlayH264: v.canPlayType('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
              canPlayHevc: v.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"'),
              videoCount: videos.length,
              videoReadyState: maxReady,
              videoWidth,
              videoHeight,
              videoError,
            };
          })()`,
          returnByValue: true,
          awaitPromise: true,
        },
        8_000,
      );
      return res?.result?.value ?? null;
    };

    let diag = await evalPageDiag();
    if (site.requireVideoReadyState) {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline && (!diag || diag.videoReadyState < site.requireVideoReadyState)) {
        await new Promise((r) => setTimeout(r, 700));
        diag = await evalPageDiag();
      }
    }

    const finalUrl = String(diag?.url ?? "");
    const title = String(diag?.title ?? "");
    const ua = String(diag?.ua ?? "");
    const bodyText = String(diag?.bodyText ?? "");
    const hasHeadlessUa = /headless/i.test(ua);
    const unsupportedMsg = detectUnsupportedHtml5PlayerText(bodyText);
    const isChromeError = finalUrl.startsWith("chrome-error://");
    const videoReadyState = typeof diag?.videoReadyState === "number" ? diag.videoReadyState : -1;

    let ok = !isChromeError && !hasHeadlessUa && !unsupportedMsg && (title.length > 0 || (diag?.textLen ?? 0) > 20 || videoReadyState >= 2);
    let reason = "ok";
    if (isChromeError) {
      ok = false;
      reason = `chrome error page (${finalUrl})`;
    } else if (hasHeadlessUa) {
      ok = false;
      reason = `Headless leaked in navigator.userAgent`;
    } else if (unsupportedMsg) {
      ok = false;
      reason = "unsupported HTML5 player banner detected";
    } else if (site.requireVideoReadyState && videoReadyState < site.requireVideoReadyState) {
      ok = false;
      reason = `videoReadyState=${videoReadyState} (< ${site.requireVideoReadyState})`;
    } else if (!ok) {
      reason = "empty page document";
    }

    return {
      name: site.name,
      url: site.url,
      finalUrl,
      category: site.category,
      critical: Boolean(site.critical),
      ok,
      reason,
      title: title.slice(0, 80),
      canPlayH264: String(diag?.canPlayH264 ?? ""),
      videoCount: Number(diag?.videoCount ?? 0),
      videoReadyState,
      videoWidth: Number(diag?.videoWidth ?? 0),
      videoHeight: Number(diag?.videoHeight ?? 0),
      unsupportedMsg,
      hasHeadlessUa,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      name: site.name,
      url: site.url,
      category: site.category,
      critical: Boolean(site.critical),
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    pageClient?.close();
    await browserClient.send("Target.closeTarget", { targetId }, 4_000).catch(() => {});
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      timeout: { type: "string", default: "15000" },
      "min-pass-rate": { type: "string", default: "0.8" },
      only: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: false,
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const timeoutMs = Math.max(4_000, Number(values.timeout) || 15_000);
  const minPassRate = Math.min(1, Math.max(0, Number(values["min-pass-rate"]) || 0.8));
  const onlySet = values.only
    ? new Set(
        String(values.only)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
    : null;

  const sites = onlySet
    ? LIVE_COMPAT_20_SITES.filter((s) => onlySet.has(s.name.toLowerCase()))
    : LIVE_COMPAT_20_SITES;

  const bin = await findFullCodecChromiumBinary(process.platform, process.env);
  if (!bin) {
    console.error("FAIL: No full-codec system Chromium binary (Chrome/Edge/Brave/Arc) found.");
    process.exit(1);
  }
  const caps = classifyBrowserMediaCapabilities(bin);
  const runtimeDir = mkdtempSync(path.join(tmpdir(), "hp-site-compat-"));
  mkdirSync(runtimeDir, { recursive: true });

  let proc = null;
  let browserClient = null;
  try {
    const launched = await launchFullCodecBrowser(bin, runtimeDir);
    proc = launched.proc;
    const browserHost = new URL(launched.wsEndpoint).host;
    browserClient = await SimpleCdpClient.connect(launched.wsEndpoint);

    const ver = await browserClient.send("Browser.getVersion", {}, 5_000).catch(() => ({}));
    const cleanUa = buildCleanChromiumUserAgent(ver?.userAgent ?? null, process.platform);
    const userAgentMetadata = buildChromiumClientHintsMetadata(cleanUa, process.platform);

    const results = [];
    for (const site of sites) {
      const r = await probeSite(browserClient, browserHost, site, cleanUa, userAgentMetadata, timeoutMs);
      results.push(r);
      if (!values.json) {
        const tag = r.ok ? "PASS" : "FAIL";
        const extra = r.requireVideoReadyState || r.videoReadyState >= 0
          ? ` videoReadyState=${r.videoReadyState} unsupportedMsg=${Boolean(r.unsupportedMsg)}`
          : "";
        console.log(`[${tag}] ${r.name} (${r.durationMs}ms) - ${r.reason}${extra}`);
      }
    }

    const passed = results.filter((r) => r.ok).length;
    const total = results.length;
    const passRate = total > 0 ? passed / total : 0;
    const bilibiliVideo = results.find((r) => r.name === "Bilibili Video");
    const bilibiliOk = bilibiliVideo ? bilibiliVideo.ok : true;
    const overallOk = passRate >= minPassRate && bilibiliOk;

    const summary = {
      ok: overallOk,
      browserBin: bin,
      capabilities: caps,
      cleanUserAgent: cleanUa,
      passed,
      total,
      passRate: Number((passRate * 100).toFixed(1)),
      minPassRate: Number((minPassRate * 100).toFixed(1)),
      bilibiliVideoOk: bilibiliOk,
      results,
    };

    if (values.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log("");
      console.log(`Browser: ${bin} (proprietaryCodecs=${caps.proprietaryCodecs}, h264=${caps.h264}, aac=${caps.aac})`);
      console.log(`Result: ${passed}/${total} (${summary.passRate}%) | Threshold: ${summary.minPassRate}% | Bilibili Video: ${bilibiliOk ? "PASS" : "FAIL"}`);
    }

    process.exitCode = overallOk ? 0 : 1;
  } finally {
    browserClient?.close();
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      rmSync(runtimeDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
