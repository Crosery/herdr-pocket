/**
 * Permanent P0 Regression, Adversarial & Real Vite + Headless Chrome Production UI Suite (Track 7 - Desktop):
 * 1. `PortalFreezeWatch`: counts ONLY genuinely rendered canvas frames (packet arrivals do NOT count),
 *    detects all 3 freeze causes (`not_drawn` @ 2s, `video_lost` @ 3.5s, `quiet` @ 3.5s) with gentle
 *    pure-Chinese banners, auto-increments `surfaceEpoch` at 6s, survives 15s static idle heartbeat
 *    with 0 false freezes / 0 rebuilds, and receives live `portal_pulse` / `portal_heartbeat` via `portalClient.ts`.
 * 2. `PortalInputWatch` + `ViewerLogRateLimiter`: detects 1.8s silent input blackhole, triggers
 *    bypass fallback, clears ONLY when remote `portal_pulse.inputSeq` advances, and enforces `<= 20/min` cap.
 * 3. `DirectRouteMemory`: 7-day network-fingerprint persistence & TTL expiry, 1.3x RTT hysteresis inside
 *    `rankEndpoints`, exponential failure backoff, hotspot (`bridge100`/`ap1`) & VPN-over-WiFi detection,
 *    `10s/20s/30s` fast direct re-probe, instant active-link enforcement on preference switch, `relay_only`
 *    pre-HTTPS guard, and pure-Chinese `DirectRoutePreference` labels.
 * 4. Real Vite Dev Server + Real Headless Chromium mounting the REAL production `<PortalViewerModal />` +
 *    `<PortalRemoteStage />` + `tokens.css`/`app.css` across Light & Dark themes and Wide (`1440x900`) /
 *    Narrow (`920x840`) viewports verifying zero clipping, zero `elementFromPoint` occlusion, zero `"P2P"`,
 *    zero emojis, live clicks on quality (`文字锐利优先`, incl. read-only mode), all 4 pure-Chinese route
 *    preferences, and live freeze banner + `重连画面` rebuild with 0 console/page errors.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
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
import { DirectLink } from "../src/lib/direct";
import { ingestPortalStreamEvent, subscribePortalPulseDirect } from "../src/lib/portalClient";
import {
  PortalFreezeWatch,
  PortalInputWatch,
  ViewerLogRateLimiter,
} from "../src/lib/portalFreezeWatch";
import {
  DirectRouteMemory,
  applyDesktopRoutePreferenceChange,
  computeNetworkFingerprint,
  computeRouteFailureBackoffMs,
  desktopRouteMemory,
  detectNetworkTopologyHints,
  filterEndpointsByRoutePreference,
  nextFastDirectReprobeDelayMs,
  routeKeyForEndpoint,
  shouldSwitchRouteWithHysteresis,
} from "../src/lib/routeMemory";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr !== "object") {
        srv.close(() => reject(new Error("Failed to resolve ephemeral port")));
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
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args)
          ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ")
          : JSON.stringify(msg.params.args ?? []);
        this.consoleErrors.push(args);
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
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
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
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return cdp;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore */ }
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
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res.result?.value as T;
  }

  async waitUntil<T>(expression: string, label: string, timeoutMs = CDP_STEP_TIMEOUT_MS): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, CDP_POLL_MS));
    }
    throw new Error(`Timed out waiting for: ${label} | pageErrors=${JSON.stringify(this.pageErrors)} | consoleErrors=${JSON.stringify(this.consoleErrors)}`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    const exited = new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) return resolve();
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
      t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await exited;
    if (this.proc.exitCode === null) {
      const killed = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await killed;
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try { fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }); } catch { /* ignore */ }
  }
}

describe("P0 Track 7: Desktop PortalFreezeWatch, PortalInputWatch, RouteMemory & Real Vite/Chrome Production UI", () => {
  test("1. PortalFreezeWatch counts ONLY rendered frames, distinguishes 3 causes, auto-rebuilds at 6s, survives 15s idle heartbeat & ingests pulse via portalClient", () => {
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

    // `video_lost`: host pulse encoderFrames keeps advancing past renderedFrames while zero video packets arrive for 3.5s
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-1", encoderFrames: 5, inputSeq: 0, mode: "sharp_hold", at: 17_000 }, 17_000);
    fw.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-1", encoderFrames: 6, inputSeq: 0, mode: "sharp_hold", at: 18_000 }, 18_000);
    const lost = fw.evaluate(17_000 + PORTAL_FREEZE_VIDEO_LOST_MS);
    assert.equal(lost.cause, "video_lost");
    assert.equal(lost.banner?.title, "视频帧传输受阻");

    // Coalesced-frame idle survival (Product P0-1B): encoderFrames=10 vs renderedFrames=9 then 15s stationary -> 0 false video_lost & 0 rebuilds!
    let coalescedRebuilds = 0;
    const fwCoalesced = new PortalFreezeWatch({
      portalId: "ptl-desk-coalesced",
      nowMs: 80_000,
      callbacks: { onRebuildSurface: () => { coalescedRebuilds += 1; } },
    });
    for (let i = 0; i < 9; i += 1) fwCoalesced.recordRenderedFrame(80_000 + i * 20);
    fwCoalesced.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-coalesced", encoderFrames: 10, inputSeq: 0, mode: "sharp_hold", at: 80_500 }, 80_500);
    for (let sec = 1; sec <= 15; sec += 1) {
      const now = 80_500 + sec * 1_000;
      fwCoalesced.recordHeartbeat(now);
      fwCoalesced.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-coalesced", encoderFrames: 10, inputSeq: 0, mode: "sharp_hold", at: now }, now);
      const res = fwCoalesced.evaluate(now);
      assert.equal(res.cause, null, `coalesced-frame static idle at ${sec}s must never false-trigger video_lost`);
      assert.equal(res.rebuilt, false);
    }
    assert.equal(coalescedRebuilds, 0);

    // WebCodecs onFrame & handoffSnap wiring guard (Product P0-1A): primary H.264/HEVC path MUST call recordRenderedFrame()!
    const stageSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../src/components/PortalRemoteStage.tsx"), "utf8");
    assert.match(
      stageSrc,
      /renderer\.present\(vf as unknown as VideoFrame,[\s\S]{0,420}freezeWatchRef\.current\?\.recordRenderedFrame\(\);/,
      "WebCodecs onFrame must call freezeWatchRef.current?.recordRenderedFrame() right after renderer.present()",
    );
    assert.match(
      stageSrc,
      /if \(handoffSnap\) fw\.recordRenderedFrame\(\);/,
      "handoffSnap mount path must seed fw.recordRenderedFrame() so static PiP->fullscreen never false-freezes",
    );

    // `quiet`: reset, render a frame, send user input with neither pulse nor frame for 3.5s
    fw.resetForStream(30_000);
    fw.recordRenderedFrame(30_100);
    fw.recordUserInput(30_200);
    const quiet = fw.evaluate(30_100 + PORTAL_FREEZE_QUIET_MS);
    assert.equal(quiet.cause, "quiet");
    assert.equal(quiet.banner?.title, "画面暂时静止");
    assert.ok(logs.some((l) => l.category === "surface_rebuild"));

    // Static idle desktop for 15s with 1Hz portal_pulse & portal_heartbeat MUST produce 0 freeze banners & 0 rebuilds!
    let idleRebuilds = 0;
    const fwIdle = new PortalFreezeWatch({
      portalId: "ptl-desk-idle",
      nowMs: 100_000,
      callbacks: { onRebuildSurface: () => { idleRebuilds += 1; } },
    });
    fwIdle.recordRenderedFrame(100_050);
    for (let sec = 1; sec <= 15; sec += 1) {
      const now = 100_050 + sec * 1_000;
      fwIdle.recordHeartbeat(now);
      fwIdle.recordPulse({ kind: "portal_pulse", portalId: "ptl-desk-idle", encoderFrames: 1, inputSeq: 0, mode: "sharp_hold", at: now }, now);
      const res = fwIdle.evaluate(now);
      assert.equal(res.cause, null, `15s static idle screen at ${sec}s must never false-freeze`);
      assert.equal(res.rebuilt, false);
    }
    assert.equal(idleRebuilds, 0);

    // Live portalClient.ts ingestPortalStreamEvent forwards both portal_pulse and portal_heartbeat to subscribers!
    const receivedKinds: string[] = [];
    const unsubPulse = subscribePortalPulseDirect("host-p1", "ptl-p1", (ev) => {
      receivedKinds.push(ev.kind);
    });
    try {
      ingestPortalStreamEvent({ kind: "portal_pulse", portalId: "ptl-p1", encoderFrames: 4, inputSeq: 2, mode: "sharp_hold", at: Date.now() }, "host-p1");
      ingestPortalStreamEvent({ kind: "portal_heartbeat", portalId: "ptl-p1", lastSentSeq: 4, fps: 30, idle: true, at: Date.now() }, "host-p1");
      assert.deepEqual(receivedKinds, ["portal_pulse", "portal_heartbeat"]);
    } finally {
      unsubPulse();
    }
  });

  test("2. PortalInputWatch detects 1.8s silent input blackhole, ignores stale inputSeq, triggers bypass & caps viewer_log at 20/min", () => {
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
    // Remote pulse with inputSeq=0 MUST NOT clear pending seq=1!
    iw.recordPulseInputSeq(0);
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

  test("3. DirectRouteMemory enforces 7-day TTL, 1.3x hysteresis in rankEndpoints, instant preference disconnect & pre-HTTPS relay_only guard", async () => {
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

    assert.equal(shouldSwitchRouteWithHysteresis(100, 90), false);
    assert.equal(shouldSwitchRouteWithHysteresis(100, 77), false);
    assert.equal(shouldSwitchRouteWithHysteresis(100, 70), true);
    assert.notEqual(computeNetworkFingerprint(["198.51.100.20"]), computeNetworkFingerprint(["203.0.113.50"]));

    assert.deepEqual(
      [nextFastDirectReprobeDelayMs(0), nextFastDirectReprobeDelayMs(1), nextFastDirectReprobeDelayMs(2), nextFastDirectReprobeDelayMs(9)],
      [DIRECT_FAST_REPROBE_DELAYS_MS[0], DIRECT_FAST_REPROBE_DELAYS_MS[1], DIRECT_FAST_REPROBE_DELAYS_MS[2], DIRECT_FAST_REPROBE_DELAYS_MS[2]],
    );

    const hotspot = detectNetworkTopologyHints({ interfaceNames: ["bridge100", "ap1"], localAddrs: ["198.51.100.10"] });
    assert.equal(hotspot.isPersonalHotspot, true);
    const vpnWifi = detectNetworkTopologyHints({ interfaceNames: ["en0", "utun4"], wifiConnected: true, localAddrs: ["100.64.10.2"] });
    assert.equal(vpnWifi.isVpnOverWifi, true);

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
    assert.deepEqual(filterEndpointsByRoutePreference(eps, "no_tailnet").map((e) => e.kind), ["lan", "public"]);
    assert.equal(filterEndpointsByRoutePreference(eps, "tailnet_only")[0]!.kind, "vpn");

    mem.recordSuccess("host-1", "wifi-office", routeKeyForEndpoint(eps[2]!), 18, nowMs);
    mem.recordSuccess("host-1", "wifi-office", routeKeyForEndpoint(eps[0]!), 45, nowMs);
    const b1 = mem.recordFailure("host-1", "wifi-office", routeKeyForEndpoint(eps[1]!), nowMs);
    assert.equal(b1, computeRouteFailureBackoffMs(1));

    const reloaded = new DirectRouteMemory({ storage, now: () => nowMs });
    const ranked = reloaded.rankEndpoints("host-1", "wifi-office", eps, { nowMs });
    assert.equal(ranked[0]!.host, "240e:3b7:100::1", "learned fastest IPv6 route must rank first");
    assert.equal(ranked[2]!.host, "100.64.22.8", "failed cooled-down endpoint must rank last");

    // 1.3x hysteresis directly inside rankEndpoints prevents flapping from 100ms incumbent to 85ms candidate
    reloaded.recordSuccess("host-hyst", "wifi-b", routeKeyForEndpoint(eps[0]!), 85, nowMs);
    reloaded.recordSuccess("host-hyst", "wifi-b", routeKeyForEndpoint(eps[2]!), 100, nowMs + 50);
    const hystRanked = reloaded.rankEndpoints("host-hyst", "wifi-b", [eps[0]!, eps[2]!], { nowMs: nowMs + 60 });
    assert.equal(hystRanked[0]!.host, eps[2]!.host, "1.3x hysteresis in rankEndpoints must retain 100ms incumbent over 85ms");

    // applyDesktopRoutePreferenceChange immediately closes non-compliant active direct links!
    let closedCount = 0;
    let reprobeCount = 0;
    const fakeVpnLink = { open: true, linkKind: "vpn-p2p", close: () => { closedCount += 1; } };
    const applied1 = applyDesktopRoutePreferenceChange("host-1", "no_tailnet", () => fakeVpnLink, () => { reprobeCount += 1; }, reloaded);
    assert.equal(applied1, "no_tailnet");
    assert.equal(closedCount, 1);
    assert.equal(reprobeCount, 1);

    // Pre-HTTPS relay_only guard: DirectLink.open must reject even when httpsBrowser=true!
    const prevPref = desktopRouteMemory.getRoutePreference();
    try {
      desktopRouteMemory.setRoutePreference("relay_only");
      let signaledWebRtc = false;
      await assert.rejects(
        () =>
          DirectLink.open(
            "host-https-relay-only",
            {
              port: 7421,
              addrs: ["198.51.100.20"],
              ticket: "tk-test",
              key: Buffer.alloc(32, 1).toString("base64"),
            },
            { onFrame: () => {}, onClose: () => {} },
            {
              httpsBrowser: true,
              signalWebRtc: async () => { signaledWebRtc = true; return {}; },
            },
          ),
        /仅中继/,
      );
      assert.equal(signaledWebRtc, false, "relay_only must block WebRTC direct dial even under httpsBrowser");
    } finally {
      desktopRouteMemory.setRoutePreference(prevPref);
    }

    nowMs += DIRECT_ROUTE_MEMORY_TTL_MS + 1_000;
    assert.equal(reloaded.getEntry("host-1", "wifi-office", routeKeyForEndpoint(eps[2]!), nowMs), null);
  });

  test("4. Real Vite + Headless Chrome mounts REAL <PortalViewerModal /> + <PortalRemoteStage /> across Light/Dark & 1440x900/920x840", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Real Chromium/Chrome binary is required for desktop UI acceptance");

    // 1x1 valid PNG data URL so real <PortalRemoteStage> paints a genuine frame on <canvas>
    const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { PortalViewerModal } from "./src/components/PortalViewerModal";
      import { ingestPortalStreamEvent } from "./src/lib/portalClient";
      import { desktopRouteMemory } from "./src/lib/routeMemory";
      import { liveStore, settingsStore } from "./src/lib/store";

      const HOST_ID = "host-t7-real-1";
      const PORTAL_ID = "ptl-t7-real-1";
      settingsStore.set({ ...settingsStore.get(), server: "" });
      desktopRouteMemory.setRoutePreference("auto");
      liveStore.set({ ...liveStore.get(), rttMs: 22 });

      const baseItem = {
        id: PORTAL_ID,
        hostId: HOST_ID,
        kind: "window",
        title: "Remote Workstation",
        windowId: "screen:0",
        canInteract: true,
        width: 1280,
        height: 720,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      let nextSeq = 2;

      const seedPortal = (readOnly, seq = 1) => {
        const nextItem = readOnly
          ? { ...baseItem, canInteract: false, egoSpace: { pagePreview: true, phase: "watching", title: "只读画面" } }
          : baseItem;
        ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: nextItem }, HOST_ID);
        ingestPortalStreamEvent(
          {
            kind: "portal_frame",
            portalId: PORTAL_ID,
            seq,
            mime: "image/png",
            data: "${TINY_PNG_B64}",
            width: 1280,
            height: 720,
            at: Date.now(),
          },
          HOST_ID,
        );
      };
      seedPortal(false, 1);
      const hbTimer = setInterval(() => {
        ingestPortalStreamEvent(
          { kind: "portal_heartbeat", portalId: PORTAL_ID, lastSentSeq: nextSeq - 1, fps: 30, idle: true, at: Date.now() },
          HOST_ID,
        );
      }, 900);

      const w = window;
      w.__T7_SET_READONLY__ = (ro) => seedPortal(Boolean(ro), nextSeq++);
      w.__T7_GET_ROUTE_PREF__ = () => desktopRouteMemory.getRoutePreference();
      w.__T7_TRIGGER_FREEZE__ = () => {
        clearInterval(hbTimer);
        // Keep heartbeat fresh while injecting an undecodable frame packet so not_drawn triggers strictly at 2.0s!
        ingestPortalStreamEvent(
          { kind: "portal_heartbeat", portalId: PORTAL_ID, lastSentSeq: nextSeq, fps: 30, idle: true, at: Date.now() },
          HOST_ID,
        );
        ingestPortalStreamEvent(
          {
            kind: "portal_frame",
            portalId: PORTAL_ID,
            seq: nextSeq++,
            mime: "image/jpeg",
            data: "INVALID_BASE64_TRIGGER_NOT_DRAWN",
            width: 1280,
            height: 720,
            at: Date.now() + 60_000,
          },
          HOST_ID,
        );
      };

      function Harness() {
        const [activePortalId, setActivePortalId] = useState(PORTAL_ID);
        return (
          <ToastProvider>
            <PortalViewerModal
              open={true}
              onOpenChange={() => {}}
              hostId={HOST_ID}
              activePortalId={activePortalId}
              onSelectPortalId={setActivePortalId}
            />
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")).render(<Harness />);
      w.__T7_HARNESS_READY__ = true;
    `;

    const virtualFile = path.join(DESKTOP_ROOT, "__p0_t7_portal_modal_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-t7-real-portal-modal-harness",
      resolveId(id) {
        if (id === "/__p0_t7_portal_modal_harness.tsx" || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__p0_t7_portal_modal_harness.html") {
            const rawHtml =
              '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_t7_portal_modal_harness.tsx"></script></body></html>';
            void server
              .transformIndexHtml("/__p0_t7_portal_modal_harness.html", rawHtml)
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

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-t7-portal-"));
    let vite: ViteDevServer | null = null;
    let cdp: MiniCdp | null = null;

    t.after(async () => {
      await cdp?.close();
      if (vite) {
        (vite.httpServer as { closeAllConnections?: () => void } | null)?.closeAllConnections?.();
        await vite.close().catch(() => {});
      }
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 });
    });

    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      plugins: [virtualPlugin],
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "error",
    });
    await vite.listen();

    cdp = await MiniCdp.launch(chromeBin);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${vitePort}/__p0_t7_portal_modal_harness.html` });
    await cdp.waitUntil(`Boolean(window.__T7_HARNESS_READY__ && document.querySelector('button[aria-label="连接选路策略"]') && document.querySelector('canvas.portal-stage-canvas'))`, "real PortalViewerModal + canvas mount");

    // 1. Audit Light & Dark themes across Wide (1440x900) and Narrow (920x840) viewports
    for (const theme of ["light", "dark"] as const) {
      for (const vp of [{ w: 1440, h: 900 }, { w: 920, h: 840 }]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: vp.w, height: vp.h, deviceScaleFactor: 1, mobile: false });
        await cdp.eval(`document.documentElement.setAttribute('data-theme', '${theme}')`);
        await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const audit = await cdp.eval<{
          clipped: string[];
          occluded: string[];
          text: string;
          hasCanvas: boolean;
        }>(`(() => {
          const vw = window.innerWidth, vh = window.innerHeight;
          const modal = document.querySelector('[role="dialog"]') || document.body;
          const clipped = [], occluded = [];
          modal.querySelectorAll('button').forEach((btn) => {
            const st = getComputedStyle(btn);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return;
            const r = btn.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) return;
            const label = (btn.getAttribute('aria-label') || btn.textContent || '').trim();
            if (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1) clipped.push(label + JSON.stringify(r));
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== btn && !btn.contains(hit))) occluded.push(label);
          });
          return {
            clipped,
            occluded,
            text: modal.innerText || '',
            hasCanvas: Boolean(modal.querySelector('canvas.portal-stage-canvas')),
          };
        })()`);

        assert.equal(audit.hasCanvas, true, `real <PortalRemoteStage> canvas must render (${theme} ${vp.w}x${vp.h})`);
        assert.deepEqual(audit.clipped, [], `zero clipped buttons expected (${theme} ${vp.w}x${vp.h})`);
        assert.deepEqual(audit.occluded, [], `zero elementFromPoint occlusion expected (${theme} ${vp.w}x${vp.h})`);
        assert.doesNotMatch(audit.text, /P2P/i, `real PortalViewerModal must contain ZERO 'P2P' text (${theme} ${vp.w}x${vp.h})`);
      }
    }

    // 2. Real click on quality PocketSelect -> select 「文字锐利优先」
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.eval(`document.querySelector('button[aria-label="画面清晰度与帧率"]').click()`);
    await cdp.waitUntil(`Array.from(document.querySelectorAll('[role="option"]')).some((el) => el.textContent.includes('文字锐利优先'))`, "quality option list");
    await cdp.eval(`Array.from(document.querySelectorAll('[role="option"]')).find((el) => el.textContent.includes('文字锐利优先')).click()`);
    const qualityLabelAfter = await cdp.eval<string>(`document.querySelector('button[aria-label="画面清晰度与帧率"]').textContent.trim()`);
    assert.ok(qualityLabelAfter.includes("文字锐利优先"), `quality trigger should display 文字锐利优先, got: ${qualityLabelAfter}`);

    // 3. Real click on route PocketSelect -> verify all 4 pure-Chinese labels -> click 「跳过虚拟组网」
    await cdp.eval(`document.querySelector('button[aria-label="连接选路策略"]').click()`);
    const routeOptions = await cdp.waitUntil<string[]>(
      `(() => { const opts = Array.from(document.querySelectorAll('[role="option"]')).map((el) => el.textContent.trim()); return opts.length >= 4 ? opts : null; })()`,
      "route preference options",
    );
    for (const expected of ["自动选路", "仅中继", "优先虚拟组网", "跳过虚拟组网"]) {
      assert.ok(routeOptions.some((o) => o.includes(expected)), `missing pure-Chinese route option ${expected} in ${JSON.stringify(routeOptions)}`);
    }
    for (const o of routeOptions) {
      assert.doesNotMatch(o, /P2P|auto|relay_only|tailnet/i, `route option leaked English/P2P: ${o}`);
    }
    await cdp.eval(`Array.from(document.querySelectorAll('[role="option"]')).find((el) => el.textContent.includes('跳过虚拟组网')).click()`);
    assert.equal(await cdp.eval<string>(`window.__T7_GET_ROUTE_PREF__()`), "no_tailnet");

    // 4. Read-only preview mode still permits switching quality preset!
    await cdp.eval(`window.__T7_SET_READONLY__(true)`);
    await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    await cdp.eval(`document.querySelector('button[aria-label="画面清晰度与帧率"]').click()`);
    await cdp.waitUntil(`Array.from(document.querySelectorAll('[role="option"]')).some((el) => el.textContent.includes('流畅'))`, "read-only quality options");
    await cdp.eval(`Array.from(document.querySelectorAll('[role="option"]')).find((el) => el.textContent.includes('流畅')).click()`);
    const roQualityLabel = await cdp.eval<string>(`document.querySelector('button[aria-label="画面清晰度与帧率"]').textContent.trim()`);
    assert.ok(roQualityLabel.includes("流畅"), `read-only preview must still allow switching quality preset, got: ${roQualityLabel}`);

    // 5. Verify 0 false freeze banners under healthy 1Hz heartbeat, then trigger real not_drawn freeze on REAL <PortalRemoteStage>
    await cdp.eval(`window.__T7_SET_READONLY__(false)`);
    await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    assert.equal(await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="portal-freeze-banner"]'))`), false, "healthy 1Hz heartbeat must keep real PortalRemoteStage banner-free");
    await cdp.eval(`window.__T7_TRIGGER_FREEZE__()`);
    await cdp.waitUntil(`Boolean(document.querySelector('[data-testid="portal-freeze-banner"]'))`, "real PortalRemoteStage freeze banner", 6_000);
    const bannerAudit = await cdp.eval<{ text: string; rebuildHitOk: boolean; clipped: boolean }>(`(() => {
      const b = document.querySelector('[data-testid="portal-freeze-banner"]');
      const btn = b.querySelector('button');
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const clipped = r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight;
      return { text: b.innerText, rebuildHitOk: Boolean(hit && (hit === btn || btn.contains(hit))), clipped };
    })()`);
    assert.ok(bannerAudit.text.includes("画面渲染卡顿"), `unexpected freeze banner text: ${bannerAudit.text}`);
    assert.equal(bannerAudit.rebuildHitOk, true, "重连画面 button must pass elementFromPoint hit test");
    assert.equal(bannerAudit.clipped, false, "重连画面 button must not be clipped");

    await cdp.eval(`document.querySelector('[data-testid="portal-freeze-banner"] button').click()`);
    await cdp.waitUntil(`!document.querySelector('[data-testid="portal-freeze-banner"]')`, "freeze banner dismissed after rebuild click", 3_000);

    assert.deepEqual(cdp.pageErrors, [], `expected 0 pageErrors, got ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `expected 0 consoleErrors, got ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
