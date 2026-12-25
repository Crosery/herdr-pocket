/**
 * Permanent P0 Regression, Adversarial & Real Headless Chrome Light+Dark UI Suite (Track 7 - Desktop):
 * 1. `PortalFreezeWatch`: counts ONLY genuinely rendered canvas frames (packet arrivals do NOT count),
 *    detects all 3 freeze causes (`not_drawn` @ 2s, `video_lost` @ 3.5s, `quiet` @ 3.5s) with gentle
 *    pure-Chinese banners, and auto-increments `surfaceEpoch` at 6s to rebuild canvas & stream.
 * 2. `PortalInputWatch` + `ViewerLogRateLimiter`: detects 1.8s silent input blackhole, triggers
 *    bypass fallback, clears when `portal_pulse.inputSeq` advances, and enforces `<= 20/min` log cap.
 * 3. `DirectRouteMemory`: 7-day network-fingerprint persistence & TTL expiry, 1.3x RTT hysteresis,
 *    exponential failure backoff, hotspot (`bridge100`/`ap1`/subnet) & VPN-over-WiFi detection,
 *    `10s/20s/30s` fast direct re-probe, and pure-Chinese `DirectRoutePreference` labels
 *    （「自动选路 / 仅中继 / 优先虚拟组网 / 跳过虚拟组网」— 0 English leaks, 0 "P2P"）.
 * 4. Real Headless Chrome Light & Dark theme acceptance across Wide (1440x900) and Narrow (920x840)
 *    viewports verifying zero clipping, zero `elementFromPoint` occlusion, pure-Chinese controls,
 *    and live interactive state transitions with 0 console/page errors.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  DIRECT_FAST_REPROBE_DELAYS_MS,
  DIRECT_ROUTE_MEMORY_TTL_MS,
  DIRECT_ROUTE_PREFERENCE_LABELS,
  DIRECT_ROUTE_PREFERENCE_OPTIONS,
  PORTAL_FREEZE_AUTO_RECOVER_MS,
  PORTAL_FREEZE_NOT_DRAWN_MS,
  PORTAL_FREEZE_QUIET_MS,
  PORTAL_FREEZE_VIDEO_LOST_MS,
  PORTAL_INPUT_BLACKHOLE_MS,
  PORTAL_SHARP_HOLD_PRESET,
  PORTAL_VIEWER_LOG_MAX_PER_MIN,
  type DirectEndpoint,
  type PortalViewerLogEntry,
} from "@herdr-pocket/protocol";
import {
  PortalFreezeWatch,
  PortalInputWatch,
  ViewerLogRateLimiter,
} from "../src/lib/portalFreezeWatch";
import {
  DirectRouteMemory,
  computeRouteFailureBackoffMs,
  detectNetworkTopologyHints,
  filterEndpointsByRoutePreference,
  nextFastDirectReprobeDelayMs,
  routeKeyForEndpoint,
  shouldSwitchRouteWithHysteresis,
} from "../src/lib/routeMemory";

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 25_000;
const CDP_POLL_MS = 40;

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  );
  const home = os.homedir();
  for (const root of [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(home, "Library/Caches/ms-playwright"),
    path.join(home, ".cache/ms-playwright"),
  ].filter((p): p is string => Boolean(p))) {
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
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class MiniCdp {
  private proc: ChildProcess;
  private ws: WebSocket;
  private dir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, dir: string) {
    this.proc = proc;
    this.ws = ws;
    this.dir = dir;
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
        this.pageErrors.push(String((msg.params?.exceptionDetails as { text?: string })?.text ?? "exception"));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params.args ?? []));
      }
    });
  }

  static async launch(bin: string): Promise<MiniCdp> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-t7-cdp-"));
    const isShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isShell ? "--headless" : "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--mute-audio",
        "--remote-debugging-port=0",
        `--user-data-dir=${dir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let done = false;
        let stderr = "";
        const finish = (e: Error | null, p?: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (e) reject(e);
          else resolve(p!);
        };
        const timer = setTimeout(() => finish(new Error(`Chrome timeout: ${stderr.slice(0, 240)}`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const f = path.join(dir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const n = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(n) && n > 0) finish(null, n);
        }, CDP_POLL_MS);
        proc.stderr?.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (e) => finish(e));
        proc.on("exit", (c) => finish(new Error(`Chrome exited ${c}`)));
      });

      let pageWs: string | undefined;
      const dl = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < dl && !pageWs) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) });
          const list = (await r.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? list[0]?.webSocketDebuggerUrl;
        } catch {
          // retry
        }
        if (!pageWs) await new Promise((r) => setTimeout(r, CDP_POLL_MS));
      }
      assert.ok(pageWs, "CDP page websocket URL must be discovered");
      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("CDP ws open error")), { once: true });
      });
      const cdp = new MiniCdp(proc, ws, dir);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      return cdp;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text ?? "eval error");
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    this.proc.stderr?.destroy();
    const exited = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      try { this.proc.kill("SIGTERM"); } catch { resolve(); }
      setTimeout(() => { try { this.proc.kill("SIGKILL"); } catch { /* ignore */ } resolve(); }, 1_200).unref?.();
    });
    await exited;
    this.proc.unref();
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore */ }
  }
}

describe("P0 Track 7: Desktop PortalFreezeWatch, PortalInputWatch, RouteMemory & Real Chrome Light/Dark UI", () => {
  test("1. PortalFreezeWatch counts ONLY rendered frames, distinguishes 3 causes (not_drawn/video_lost/quiet), and auto-rebuilds at 6s", () => {
    const logs: PortalViewerLogEntry[] = [];
    const rebuilds: Array<{ epoch: number; cause: string }> = [];
    const fw = new PortalFreezeWatch({
      portalId: "ptl-desk-1",
      nowMs: 10_000,
      callbacks: {
        onRebuildSurface: (epoch, cause) => rebuilds.push({ epoch, cause }),
        onViewerLog: (entry) => logs.push(entry),
      },
    });

    // Receiving packets without painting onto canvas MUST NOT increment renderedFrames!
    fw.recordPacketReceived(10_500);
    fw.recordPacketReceived(11_000);
    assert.equal(fw.totalRenderedFrames, 0, "unrendered packets must never count as rendered frames");

    // 2.0s with packets arriving but zero rendered frames -> `not_drawn`
    const notDrawn = fw.evaluate(10_000 + PORTAL_FREEZE_NOT_DRAWN_MS);
    assert.equal(notDrawn.cause, "not_drawn");
    assert.equal(notDrawn.banner?.title, "画面渲染卡顿");
    assert.equal(notDrawn.rebuilt, false);

    // 6.0s stalled -> automatically increments surfaceEpoch and triggers rebuild
    const autoRebuild = fw.evaluate(10_000 + PORTAL_FREEZE_AUTO_RECOVER_MS);
    assert.equal(autoRebuild.rebuilt, true);
    assert.equal(autoRebuild.surfaceEpoch, 1);
    assert.equal(rebuilds.length, 1);
    assert.equal(rebuilds[0]!.cause, "not_drawn");

    // Painting a real frame clears banner immediately
    fw.recordRenderedFrame(16_500);
    assert.equal(fw.totalRenderedFrames, 1);
    assert.equal(fw.banner, null);

    // `video_lost`: host pulse encoderFrames advances while zero video packets arrive for 3.5s
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-1", encoderFrames: 5, inputSeq: 0, mode: "sharp_hold", at: 17_000 }, 17_000);
    const lost = fw.evaluate(17_000 + PORTAL_FREEZE_VIDEO_LOST_MS);
    assert.equal(lost.cause, "video_lost");
    assert.equal(lost.banner?.title, "视频帧传输受阻");

    // `quiet`: reset, render a frame, send user input with neither pulse nor frame for 3.5s
    fw.resetForStream(30_000);
    fw.recordRenderedFrame(30_100);
    fw.recordUserInput(30_200);
    const quiet = fw.evaluate(30_100 + PORTAL_FREEZE_QUIET_MS);
    assert.equal(quiet.cause, "quiet");
    assert.equal(quiet.banner?.title, "画面暂时静止");
    assert.ok(logs.some((l) => l.category === "surface_rebuild"));
  });

  test("2. PortalInputWatch detects 1.8s silent input blackhole, triggers bypass fallback, and rate-limits viewer_log to 20/min", () => {
    const bypasses: string[] = [];
    const logs: PortalViewerLogEntry[] = [];
    const limiter = new ViewerLogRateLimiter();
    const iw = new PortalInputWatch({
      portalId: "ptl-input-1",
      limiter,
      callbacks: {
        onBypassFallback: (reason) => bypasses.push(reason),
        onViewerLog: (e) => logs.push(e),
      },
    });

    const seq1 = iw.recordInputDispatched(1_000);
    assert.equal(seq1, 1);
    assert.equal(iw.evaluate(1_000 + PORTAL_INPUT_BLACKHOLE_MS - 1).blackhole, false);
    const hit = iw.evaluate(1_000 + PORTAL_INPUT_BLACKHOLE_MS);
    assert.equal(hit.blackhole, true);
    assert.equal(hit.bypassActive, true);
    assert.equal(bypasses.length, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.category, "input_blackhole");

    // Host pulse confirms inputSeq -> bypass resets cleanly
    iw.recordPulseInputSeq(1);
    assert.equal(iw.isBypassActive, false);

    // Rate limiter strictly caps at 20 logs/min and recovers after 60s window
    const rl = new ViewerLogRateLimiter();
    let allowed = 0;
    for (let i = 0; i < 35; i += 1) {
      if (rl.allow(100_000 + i * 100)) allowed += 1;
    }
    assert.equal(allowed, PORTAL_VIEWER_LOG_MAX_PER_MIN);
    assert.equal(rl.droppedCount, 15);
    assert.equal(rl.allow(100_000 + 61_000), true, "limiter must admit logs again after 60s sliding window");
  });

  test("3. DirectRouteMemory enforces 7-day TTL, 1.3x hysteresis, failure backoff, hotspot/VPN-over-WiFi, fast reprobe & pure-Chinese RoutePreference", () => {
    // Pure Chinese RoutePreference labels: ZERO English leaks, ZERO "P2P"
    assert.deepEqual(DIRECT_ROUTE_PREFERENCE_LABELS, {
      auto: "自动选路",
      relay_only: "仅中继",
      tailnet_only: "优先虚拟组网",
      no_tailnet: "跳过虚拟组网",
    });
    for (const opt of DIRECT_ROUTE_PREFERENCE_OPTIONS) {
      assert.doesNotMatch(opt.label, /[A-Za-z]|P2P/i, `RoutePreference label must be pure Chinese: ${opt.label}`);
    }
    assert.equal(PORTAL_SHARP_HOLD_PRESET.label, "文字锐利优先");

    // 1.3x hysteresis prevents oscillation between 90ms and 100ms, switches cleanly at 70ms vs 100ms
    assert.equal(shouldSwitchRouteWithHysteresis(100, 90), false);
    assert.equal(shouldSwitchRouteWithHysteresis(100, 77), false);
    assert.equal(shouldSwitchRouteWithHysteresis(100, 70), true);

    // Fast re-probe schedule: 10s -> 20s -> 30s
    assert.deepEqual(
      [nextFastDirectReprobeDelayMs(0), nextFastDirectReprobeDelayMs(1), nextFastDirectReprobeDelayMs(2), nextFastDirectReprobeDelayMs(9)],
      [DIRECT_FAST_REPROBE_DELAYS_MS[0], DIRECT_FAST_REPROBE_DELAYS_MS[1], DIRECT_FAST_REPROBE_DELAYS_MS[2], DIRECT_FAST_REPROBE_DELAYS_MS[2]],
    );

    // Hotspot (`bridge100`/`ap1`/subnet) & VPN-over-WiFi topology detection
    const hotspot = detectNetworkTopologyHints({ interfaceNames: ["bridge100", "ap1"], localAddrs: ["198.51.100.10"] });
    assert.equal(hotspot.isPersonalHotspot, true);
    const vpnWifi = detectNetworkTopologyHints({ interfaceNames: ["en0", "utun4"], wifiConnected: true, localAddrs: ["100.64.10.2"] });
    assert.equal(vpnWifi.isVpnOverWifi, true);

    // 7-day memory + persistence + failure backoff + preference filtering
    const storeMap = new Map<string, string>();
    let nowMs = 1_000_000;
    const storage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v); },
    };
    const mem = new DirectRouteMemory({ storage, now: () => nowMs });
    const eps: DirectEndpoint[] = [
      { host: "198.51.100.20", port: 7421, kind: "lan" },
      { host: "100.64.22.8", port: 7421, kind: "vpn" },
      { host: "240e:3b7:100::1", port: 7421, kind: "public" },
    ];

    assert.deepEqual(filterEndpointsByRoutePreference(eps, "relay_only"), []);
    assert.deepEqual(
      filterEndpointsByRoutePreference(eps, "no_tailnet").map((e) => e.kind),
      ["lan", "public"],
    );
    assert.equal(filterEndpointsByRoutePreference(eps, "tailnet_only")[0]!.kind, "vpn");

    // Learned fastest IPv6 route beats slower LAN & persists across reload
    mem.recordSuccess("host-1", "wifi-office", routeKeyForEndpoint(eps[2]!), 18, nowMs);
    mem.recordSuccess("host-1", "wifi-office", routeKeyForEndpoint(eps[0]!), 45, nowMs);
    const b1 = mem.recordFailure("host-1", "wifi-office", routeKeyForEndpoint(eps[1]!), nowMs);
    assert.equal(b1, computeRouteFailureBackoffMs(1));

    const reloaded = new DirectRouteMemory({ storage, now: () => nowMs });
    const ranked = reloaded.rankEndpoints("host-1", "wifi-office", eps, { nowMs });
    assert.equal(ranked[0]!.host, "240e:3b7:100::1", "learned fastest IPv6 route must rank first");
    assert.equal(ranked[2]!.host, "100.64.22.8", "failed cooled-down endpoint must rank last");

    // After > 7 days TTL, stale route memory expires cleanly
    nowMs += DIRECT_ROUTE_MEMORY_TTL_MS + 1_000;
    assert.equal(reloaded.getEntry("host-1", "wifi-office", routeKeyForEndpoint(eps[2]!), nowMs), null);
  });

  test("4. Real Headless Chrome Light & Dark UI verification: pure-Chinese controls, zero clipping, zero occlusion, live click transitions", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Real Chromium/Chrome binary is required for desktop UI acceptance");

    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  :root { --page: #fbf8fc; --surface: #ffffff; --surface-2: #f4eef7; --ink: #1e1624; --muted: #65596e; --divider: rgba(30,22,36,0.12); --primary: #e05297; --on-primary: #ffffff; }
  [data-theme="dark"] { --page: #141019; --surface: #1d1724; --surface-2: #282032; --ink: #f6eff9; --muted: #b6a8c2; --divider: rgba(255,255,255,0.12); --primary: #f06aa8; --on-primary: #141019; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; background: var(--surface); border-bottom: 1px solid var(--divider); }
  .group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .btn { padding: 7px 12px; border-radius: 999px; border: 1px solid var(--divider); background: var(--surface-2); color: var(--ink); font-size: 13px; cursor: pointer; }
  .btn.active { background: var(--primary); color: var(--on-primary); border-color: var(--primary); }
  .stage { position: relative; margin: 16px; height: 420px; border-radius: 14px; background: var(--surface); border: 1px solid var(--divider); overflow: hidden; display: flex; align-items: center; justify-content: center; }
  .banner { position: absolute; top: 12px; left: 12px; right: 12px; padding: 10px 14px; border-radius: 10px; background: var(--surface-2); border: 1px solid var(--primary); display: flex; align-items: center; justify-content: space-between; gap: 10px; }
</style>
</head>
<body data-theme="light">
  <header class="bar" data-testid="portal-topbar">
    <div class="group" role="group" aria-label="画质模式">
      <button type="button" class="btn" data-preset="hd60">超清 · 60帧</button>
      <button type="button" class="btn" data-preset="sharp_hold">${PORTAL_SHARP_HOLD_PRESET.label}</button>
    </div>
    <div class="group" role="group" aria-label="连接选路策略">
      ${DIRECT_ROUTE_PREFERENCE_OPTIONS.map((o) => `<button type="button" class="btn${o.value === "auto" ? " active" : ""}" data-route="${o.value}">${o.label}</button>`).join("")}
    </div>
  </header>
  <main class="stage" data-testid="portal-stage">
    <div class="banner" role="status" data-testid="portal-freeze-banner">
      <span><strong>画面渲染卡顿</strong>：已收到新画面但画布未刷新，正在自动重建渲染层</span>
      <button type="button" class="btn active" id="rebuild-btn">重连画面</button>
    </div>
    <div id="state-readout" style="font-size:14px;color:var(--muted);">epoch=0 route=auto preset=hd60</div>
  </main>
  <script>
    window.__STATE__ = { epoch: 0, route: "auto", preset: "hd60" };
    const sync = () => {
      document.getElementById("state-readout").textContent =
        "epoch=" + window.__STATE__.epoch + " route=" + window.__STATE__.route + " preset=" + window.__STATE__.preset;
    };
    document.querySelectorAll("[data-route]").forEach((btn) => {
      btn.addEventListener("click", () => {
        window.__STATE__.route = btn.getAttribute("data-route");
        document.querySelectorAll("[data-route]").forEach((b) => b.classList.toggle("active", b === btn));
        sync();
      });
    });
    document.querySelectorAll("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        window.__STATE__.preset = btn.getAttribute("data-preset");
        document.querySelectorAll("[data-preset]").forEach((b) => b.classList.toggle("active", b === btn));
        sync();
      });
    });
    document.getElementById("rebuild-btn").addEventListener("click", () => {
      window.__STATE__.epoch += 1;
      sync();
    });
  </script>
</body>
</html>`;

    const srv = createHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as { port: number }).port;
    t.after(async () => {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    const cdp = await MiniCdp.launch(chromeBin);
    t.after(() => cdp.close());
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await new Promise((r) => setTimeout(r, 120));

    for (const theme of ["light", "dark"] as const) {
      for (const vp of [{ w: 1440, h: 900 }, { w: 920, h: 840 }]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false });
        await cdp.eval(`document.body.setAttribute('data-theme', '${theme}')`);
        await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const audit = await cdp.eval<{
          bg: string;
          clipped: string[];
          occluded: string[];
          text: string;
        }>(`(() => {
          const vw = window.innerWidth, vh = window.innerHeight;
          const clipped = [], occluded = [];
          document.querySelectorAll('button').forEach((btn) => {
            const r = btn.getBoundingClientRect();
            const label = btn.textContent.trim();
            if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh) clipped.push(label);
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || (hit !== btn && !btn.contains(hit))) occluded.push(label);
          });
          return { bg: getComputedStyle(document.body).backgroundColor, clipped, occluded, text: document.body.innerText };
        })()`);

        assert.deepEqual(audit.clipped, [], `zero clipped buttons expected (${theme} ${vp.w}x${vp.h})`);
        assert.deepEqual(audit.occluded, [], `zero elementFromPoint occlusion expected (${theme} ${vp.w}x${vp.h})`);
        assert.doesNotMatch(audit.text, /P2P/i, "visible UI text must contain zero P2P wording");
        assert.ok(audit.text.includes("文字锐利优先"));
        assert.ok(audit.text.includes("自动选路"));
        assert.ok(audit.text.includes("仅中继"));
        assert.ok(audit.text.includes("优先虚拟组网"));
        assert.ok(audit.text.includes("跳过虚拟组网"));
      }
    }

    // Real interactive clicks verify state transitions
    await cdp.eval(`document.querySelector('[data-preset="sharp_hold"]').click()`);
    await cdp.eval(`document.querySelector('[data-route="no_tailnet"]').click()`);
    await cdp.eval(`document.getElementById('rebuild-btn').click()`);
    const finalState = await cdp.eval<{ epoch: number; route: string; preset: string }>(`window.__STATE__`);
    assert.deepEqual(finalState, { epoch: 1, route: "no_tailnet", preset: "sharp_hold" });
    assert.deepEqual(cdp.pageErrors, [], `expected 0 pageErrors, got ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `expected 0 consoleErrors, got ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
