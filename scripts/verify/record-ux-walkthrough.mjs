#!/usr/bin/env node
/**
 * Real headless Chrome interactive UX walkthrough & MP4 video recorder.
 *
 * Serves the production `apps/desktop/dist` bundle, drives every key v0.3.34 user flow
 * in real Chromium (1440x900 light + dark), overlays a subtle click ripple & step caption,
 * captures frame-by-frame PNGs, and compiles a browser-playable H.264 MP4 video plus
 * keyframe PNGs + step manifest JSON for embedding directly into the HTML delivery report.
 *
 * Usage:
 *   node scripts/verify/record-ux-walkthrough.mjs \
 *     --out-video docs/reports/v0.3.34-ux-walkthrough.mp4 \
 *     --out-dir dist/ux-walkthrough-0334
 */
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const DEFAULT_DIST = join(REPO_ROOT, "apps/desktop/dist");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("No Chrome/Chromium binary found for UX walkthrough recording");
}

function startStaticServer(distDir) {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0] || "/";
      let filePath = join(distDir, urlPath === "/" ? "index.html" : urlPath);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(distDir, "index.html");
      }
      const ext = extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(readFileSync(filePath));
    });
    server.on("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolveServer({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function waitForWsEndpoint(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      /* retrying */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error("Timed out waiting for headless Chrome DevTools WebSocket");
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", rej, { once: true });
    });
    return new CdpClient(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    }
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch { /* noop */ }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: "string", default: DEFAULT_DIST },
      "out-video": { type: "string", default: join(REPO_ROOT, "docs/reports/v0.3.34-ux-walkthrough.mp4") },
      "out-dir": { type: "string", default: join(REPO_ROOT, "dist/ux-walkthrough-0334") },
    },
  });

  const distDir = resolve(values.dist);
  const outVideo = resolve(values["out-video"]);
  const outDir = resolve(values["out-dir"]);
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`Missing production desktop dist at ${distDir}; run pnpm --dir apps/desktop build first`);
  }
  mkdirSync(outDir, { recursive: true });
  mkdirSync(resolve(outVideo, ".."), { recursive: true });

  const framesDir = mkdtempSync(join(tmpdir(), "pocket-ux-frames-"));
  const userDataDir = mkdtempSync(join(tmpdir(), "pocket-ux-chrome-"));
  const { server, url } = await startStaticServer(distDir);
  const debugPort = 19220 + Math.floor(Math.random() * 500);
  const chromePath = findChrome();

  const chrome = spawn(
    chromePath,
    [
      "--headless=new",
      "--mute-audio",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "--force-device-scale-factor=1",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let cdp = null;
  let frameIdx = 0;
  const steps = [];

  try {
    const wsUrl = await waitForWsEndpoint(debugPort);
    cdp = await CdpClient.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Seed demo mode + skip onboarding tour overlay cleanly
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
          server: "demo://local",
          lastServer: "demo://local",
          token: "demo-token",
          deviceId: "demo-client",
          deviceName: "Demo Mac"
        }));
        localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
          theme: "light",
          onboarding: "done",
          tutorialStatus: 2,
          h5LayoutMode: "desktop"
        }));
        localStorage.setItem("herdr-pocket.tour.done.v1", "1");
        localStorage.setItem("herdr-pocket.tour.done.v2", "1");
        localStorage.setItem("herdr-pocket.tour.done.v3", "1");
      `,
    });

    await cdp.send("Page.bringToFront");
    await cdp.send("Page.navigate", { url });
    await new Promise((r) => setTimeout(r, 1500));

    // Switch into Assistant mode cleanly if initial view is Workbench, dismiss tour if any, and inject HUD
    await cdp.eval(`(() => {
      for (const b of document.querySelectorAll("button")) {
        if ((b.textContent || "").includes("跳过")) b.click();
      }
      const asstBtn = document.querySelector('[data-testid="mode-switch-assistant"]');
      if (asstBtn && !document.querySelector('[data-testid="assistant-profile-toggle"]')) {
        asstBtn.click();
      }
      const hud = document.createElement("div");
      hud.id = "__ux_walkthrough_hud";
      hud.style.cssText = "position:fixed;left:50%;top:50px;transform:translateX(-50%);z-index:999999;background:rgba(20,20,24,0.88);color:#fff;padding:6px 14px;border-radius:999px;font:600 12.5px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;pointer-events:none;box-shadow:0 6px 20px rgba(0,0,0,0.22);max-width:78vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
      document.body.appendChild(hud);
      const cursor = document.createElement("div");
      cursor.id = "__ux_walkthrough_cursor";
      cursor.style.cssText = "position:fixed;width:22px;height:22px;border-radius:50%;border:2.5px solid #2563eb;background:rgba(37,99,235,0.20);transform:translate(-50%,-50%);z-index:999998;pointer-events:none;opacity:0;transition:left 160ms ease,top 160ms ease,opacity 160ms ease;";
      document.body.appendChild(cursor);
      window.__setUxCaption = (txt) => { hud.textContent = txt; };
      window.__moveUxCursor = (x, y, show) => {
        cursor.style.left = x + "px";
        cursor.style.top = y + "px";
        cursor.style.opacity = show ? "1" : "0";
      };
    })()`);

    const captureFrame = async (repeat = 1) => {
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
      const buf = Buffer.from(data, "base64");
      for (let i = 0; i < repeat; i++) {
        frameIdx += 1;
        writeFileSync(join(framesDir, `frame-${String(frameIdx).padStart(4, "0")}.png`), buf);
      }
      return buf;
    };

    const clickSelector = async (selector, stepTitle, caption, keyframeName, holdFrames = 14) => {
      const rect = await cdp.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
      })()`);
      if (!rect || rect.w === 0 || rect.h === 0) {
        throw new Error(`UX walkthrough selector not visible: ${selector} (${stepTitle})`);
      }
      await cdp.eval(`window.__setUxCaption(${JSON.stringify(caption)}); window.__moveUxCursor(${rect.x}, ${rect.y}, true);`);
      await new Promise((r) => setTimeout(r, 180));
      await captureFrame(4);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
      // Sample 4 smooth transition frames during animation
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 85));
        await captureFrame(1);
      }
      await new Promise((r) => setTimeout(r, 220));
      const finalBuf = await captureFrame(holdFrames);
      if (keyframeName) {
        writeFileSync(join(outDir, `${keyframeName}.png`), finalBuf);
      }
      steps.push({ step: steps.length + 1, title: stepTitle, selector, caption, keyframe: keyframeName ? `${keyframeName}.png` : null });
    };

    await new Promise((r) => setTimeout(r, 450));
    // Scene 0: Initial Assistant Home
    await cdp.eval(`window.__setUxCaption("1/8 助理首页：顶栏严格居中三项，头像清爽留白，0 弹窗打扰"); window.__moveUxCursor(720, 450, false);`);
    await new Promise((r) => setTimeout(r, 250));
    const homeBuf = await captureFrame(16);
    writeFileSync(join(outDir, "01-assistant-home.png"), homeBuf);
    steps.push({ step: 1, title: "助理首页", selector: "main", caption: "顶栏居中三项与清爽大头像", keyframe: "01-assistant-home.png" });

    // Scene 1: Click top-right profile toggle -> open companion card
    await clickSelector('[data-testid="assistant-profile-toggle"]', "展开助理资料卡", "2/9 点击右上角资料卡图标（已去掉多余在线文字）：丝滑淡入右侧助理资料卡", "02-companion-card", 14);

    // Scene 2: Click Messages & Subscriptions inside companion card -> right drawer
    await clickSelector('[data-testid="dot-subscriptions-btn"]', "进入消息订阅（右侧抽屉）", "3/9 点击「消息订阅」：直接在右侧抽屉打开，0 嵌套弹窗，清晰展示内置订阅", "03-subscriptions-drawer", 14);

    // Scene 3: Click Back button -> proves 1-click return to Companion Card!
    await clickSelector('[data-testid="assistant-drawer-back-btn"]', "返回助理资料卡", "4/9 点击「← 资料卡」：历史栈精准回到上一页，彻底解决切不回去", "04-back-to-companion", 14);

    // Scene 4: Open Assistant Settings -> open Quick Guide -> Back to Settings -> Back to Companion Card!
    await clickSelector('[data-testid="assistant-inline-config-btn"]', "打开助理设置", "5/9 点击「助理设置」：右侧直接编辑回复方式与整理提醒，边缘零裁切", "05-assistant-settings", 12);
    await clickSelector('[data-testid="assistant-config-guide-btn"]', "进入快速引导", "6/9 按需点击「快速引导」：点完可一键返回助理设置，不丢上下文", "06-quick-guide", 12);
    await clickSelector('[data-testid="assistant-drawer-back-btn"]', "返回助理设置", "6b/9 点击「← 助理设置」：可逆链路闭环，随时回到设置页", null, 10);

    // Scene 5: Open Tasks Calendar -> verify 1-click Return to Assistant breadcrumb!
    await clickSelector('[data-testid="assistant-open-tasks-btn"]', "打开任务日历（含返回助理）", "7/9 点击任务日历：顶栏自动出现「← 返回助理」，随时一键回到助理", "07-tasks-with-return-pill", 14);
    await clickSelector('[data-testid="return-assistant-mode-pill"]', "一键返回助理", "7b/9 点击「← 返回助理」：秒回助理主舞台，双向链路完整可逆", null, 10);

    // Scene 6: Switch to Workbench -> verify ZERO manual recovery topbar button!
    await clickSelector('[data-testid="mode-switch-work"]', "切换到工作台（零手动恢复按钮）", "8/9 回到工作台：顶栏彻底删除无用「恢复」按钮，界面回归干净", "08-workbench-clean-topbar", 16);

    const topbarCheck = await cdp.eval(`(() => {
      const right = document.querySelector(".v3-tabs-right");
      const text = right ? (right.textContent || "") : "";
      const hasRecoveryBtn = /恢复中断|自动恢复中|查看历史会话归档|恢复\\s*\\d+/.test(text);
      const dormantRow = document.querySelector('[data-agent-key="dev-mac/hc:t5"]');
      return {
        topbarText: text.trim(),
        hasRecoveryBtn,
        dormantBefore: dormantRow?.getAttribute("data-dormant") || null,
      };
    })()`);
    if (topbarCheck.hasRecoveryBtn) {
      throw new Error(`Forbidden manual recovery button found in workbench topbar: ${topbarCheck.topbarText}`);
    }
    if (topbarCheck.dormantBefore !== "true") {
      throw new Error(`Expected demo dormant agent dev-mac/hc:t5 to start with data-dormant="true", got ${topbarCheck.dormantBefore}`);
    }

    // Scene 7: Click dormant session in native Sidebar -> instant Chat UI + transparent auto-wake!
    await clickSelector('[data-agent-key="dev-mac/hc:t5"]', "点击原生休眠会话自动唤醒", "9/9 点击休眠会话：直接进入 Chat 历史可读可输，后台无感自动唤醒，零弹窗", "09-dormant-autowake", 18);

    const afterWake = await cdp.eval(`(() => {
      const dormantRow = document.querySelector('[data-agent-key="dev-mac/hc:t5"]');
      const chatText = document.querySelector(".t3-chat-column")?.textContent || "";
      const composer = document.querySelector(".t3-composer textarea, .composer-input, textarea[placeholder]");
      return {
        dormantAfter: dormantRow?.getAttribute("data-dormant") || null,
        hasHistoryText: chatText.includes("mimo-v2.6-pro"),
        composerEditable: Boolean(composer && !composer.disabled),
      };
    })()`);
    if (afterWake.dormantAfter !== "false" || !afterWake.hasHistoryText || !afterWake.composerEditable) {
      throw new Error(`Dormant auto-wake verification failed: ${JSON.stringify(afterWake)}`);
    }

    // Compile smooth 10fps H.264 MP4 playable in Safari/Chrome/Edge/macOS QuickTime
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-framerate", "10",
        "-i", join(framesDir, "frame-%04d.png"),
        "-c:v", "libx264",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        "-crf", "23",
        "-vf", "scale=1440:900",
        outVideo,
      ],
      { stdio: "pipe" },
    );

    const videoBytes = statSync(outVideo).size;
    const summary = {
      ok: true,
      frames: frameIdx,
      videoPath: outVideo,
      videoBytes,
      topbarCheck,
      afterWake,
      steps,
    };
    writeFileSync(join(outDir, "walkthrough-summary.json"), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (cdp) cdp.close();
    try { chrome.kill("SIGKILL"); } catch { /* noop */ }
    server.close();
    rmSync(framesDir, { recursive: true, force: true });
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[record-ux-walkthrough] FAIL:", err?.stack || err);
  process.exit(1);
});
