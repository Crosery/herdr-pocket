/**
 * Layer 4 Multi-Component Browser Live Resilience End-to-End Suite.
 *
 * Wires real `CdpSession` (over loopback WebSocket mock CDP server) +
 * real `AiBrowserEngine` + real `PortalManager` + `aiBrowserPip` + `browserTabBadges`
 * to pin:
 *   - E2E-1: Dogfood #2 Retina (>250KB) thumbnail survival (`captureThumbnail` -> `getStatus({ includePreviews: true })`, zero `clip.scale < 1`)
 *   - E2E-2: Dogfood #3 + #4 viewport resize (`1953x1314` survives `agentWorking` via #230 queue+flush) + 10 read-only hover evals non-blocking behind slow write lock
 *   - E2E-3: CLI/unattributed `ai-2` 3-tab PiP + `1..6` Tab Badges end-to-end flow (surface -> badges `[1, 2, 3]` -> dismiss -> handoff auto re-surface)
 *
 * Run directly from repository root (zero external loader or flags required):
 *   node --test tests/e2e/browser-live-resilience.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WebSocket as WsSocket } from "ws";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (works in main checkout & clean worktrees)
// ---------------------------------------------------------------------------

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

let fallbackHostdPkgUrl: string | null = null;
try {
  if (!existsSync(resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
    const dotGitPath = resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : resolve(gitDir, "..", "..", "..");
        const mainPkg = resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  }
} catch {
  fallbackHostdPkgUrl = null;
}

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
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        fallbackHostdPkgUrl &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
      }
      if (
        code === "ERR_MODULE_NOT_FOUND" &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+(?:\?.*)?$/i.test(specifier)
      ) {
        for (const ext of [".ts", ".tsx"]) {
          try {
            return nextResolve(specifier + ext, context);
          } catch {
            // try next extension
          }
        }
      }
      throw err;
    }
  },
});

// ---------------------------------------------------------------------------
// Production Module Imports
// ---------------------------------------------------------------------------

const { WebSocketServer } = await import("ws");
const { CdpSession } = await import("../../apps/hostd/src/portal/cdpBrowser.ts");
const { AiBrowserEngine } = await import("../../apps/hostd/src/aiBrowserEngine.ts");
const { PortalManager } = await import("../../apps/hostd/src/portal/index.ts");

import type { CdpBrowserPool } from "../../apps/hostd/src/portal/cdpBrowser.ts";
import type { PortalItem, PortalStreamEvent } from "../../packages/protocol/src/index.ts";

// ---------------------------------------------------------------------------
// Deterministic Real Retina Baseline JPEG Generator (> 250 KB, Spec-Compliant)
// ---------------------------------------------------------------------------

/**
 * Generates a genuinely decodable ITU-T T.81 baseline 3-component (YCbCr 4:4:4)
 * Retina JPEG exceeding 250 KB with rich non-solid pixel contrast so any real
 * post-capture JPEG decoder/downscaler (`jpeg-js`, `sips`, Chromium, etc.) can
 * decode and resize it cleanly.
 */
function synthesizeRetinaJpeg(width = 1280, height = 800, seed = 20261202): Buffer {
  const mcuCols = Math.ceil(width / 8);
  const mcuRows = Math.ceil(height / 8);

  // Deterministic Mulberry32 PRNG (zero Math.random())
  let prngState = seed >>> 0;
  const nextU32 = (): number => {
    prngState = (prngState + 0x6d2b79f5) >>> 0;
    let t = Math.imul(prngState ^ (prngState >>> 15), 1 | prngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };

  const out: number[] = [];
  const pushBytes = (...bytes: number[]) => {
    for (const b of bytes) out.push(b & 0xff);
  };
  const pushU16 = (n: number) => {
    out.push((n >> 8) & 0xff, n & 0xff);
  };

  // SOI
  pushBytes(0xff, 0xd8);
  // APP0 (JFIF 1.01)
  pushBytes(
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  );
  // DQT (table 0, 8-bit, all 1s -> crisp non-zero entropy)
  pushBytes(0xff, 0xdb, 0x00, 0x43, 0x00);
  for (let i = 0; i < 64; i += 1) out.push(1);

  // SOF0 (Baseline DCT, 8-bit, 3 components Y/Cb/Cr 1x1)
  pushBytes(0xff, 0xc0, 0x00, 0x11, 0x08);
  pushU16(height);
  pushU16(width);
  pushBytes(
    0x03,
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
  );

  // DHT DC table 0: symbols 0..9 at canonical lengths 1..10 (never all-1s)
  pushBytes(0xff, 0xc4, 0x00, 0x1d, 0x00);
  pushBytes(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0);
  pushBytes(0, 1, 2, 3, 4, 5, 6, 7, 8, 9);

  // DHT AC table 0: symbols 0x00 (EOB) and 0x01..0x08 (run=0, size=1..8) at lengths 1..9
  pushBytes(0xff, 0xc4, 0x00, 0x1c, 0x10);
  pushBytes(1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0);
  pushBytes(0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08);

  // SOS (3 components all referencing DC 0 / AC 0, Ss=0, Se=63, AhAl=0)
  pushBytes(
    0xff, 0xda, 0x00, 0x0c,
    0x03,
    0x01, 0x00,
    0x02, 0x00,
    0x03, 0x00,
    0x00, 0x3f, 0x00,
  );

  // Byte-stuffed entropy bit writer
  let bitBuf = 0;
  let bitCount = 0;
  const writeBits = (code: number, len: number) => {
    bitBuf = (bitBuf << len) | (code & ((1 << len) - 1));
    bitCount += len;
    while (bitCount >= 8) {
      bitCount -= 8;
      const byte = (bitBuf >>> bitCount) & 0xff;
      out.push(byte);
      if (byte === 0xff) out.push(0x00);
    }
  };

  const writeSignedMagnitude = (val: number, cat: number) => {
    const bits = val >= 0 ? val : val + ((1 << cat) - 1);
    writeBits(bits, cat);
  };

  const canonicalCode = (idx: number): number => ((1 << idx) - 1) << 1;

  const prevDc = [0, 0, 0];
  for (let by = 0; by < mcuRows; by += 1) {
    for (let bx = 0; bx < mcuCols; bx += 1) {
      for (let ch = 0; ch < 3; ch += 1) {
        const r = nextU32();
        const targetDc = ((bx * 7 + by * 13 + ch * 53 + (r & 0x7f)) % 240) - 120;
        const diff = Math.max(-511, Math.min(511, targetDc - prevDc[ch]!));
        prevDc[ch] = prevDc[ch]! + diff;
        if (diff === 0) {
          writeBits(0, 1); // DC category 0
        } else {
          const cat = 32 - Math.clz32(Math.abs(diff));
          writeBits(canonicalCode(cat), cat + 1);
          writeSignedMagnitude(diff, cat);
        }

        // Emit 5 non-zero AC coefficients for crisp multi-frequency texture (>250 KB total)
        for (let k = 0; k < 5; k += 1) {
          const acRand = ((r >>> (k * 5)) & 0x3f) - 32;
          const acVal = acRand === 0 ? 17 : acRand;
          const acCat = 32 - Math.clz32(Math.abs(acVal));
          writeBits(canonicalCode(acCat), acCat + 1);
          writeSignedMagnitude(acVal, acCat);
        }
        // EOB (0x00 -> code 0, len 1)
        writeBits(0, 1);
      }
    }
  }

  // Pad trailing partial byte with 1-bits per JPEG spec
  if (bitCount > 0) {
    const padLen = 8 - bitCount;
    writeBits((1 << padLen) - 1, padLen);
  }

  // EOI
  pushBytes(0xff, 0xd9);
  return Buffer.from(out);
}

// ---------------------------------------------------------------------------
// Loopback Mock CDP Server & LiveMockCdpPool
// ---------------------------------------------------------------------------

interface RecordedCdpMessage {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface MockCdpServerHarness {
  wsUrl: string;
  messages: RecordedCdpMessage[];
  setScreenshotJpegBase64: (b64: string) => void;
  setEvalHandler: (fn: (expr: string, reply: (value: unknown) => void) => void) => void;
  close: () => Promise<void>;
}

async function startMockCdpServer(initialJpegB64: string): Promise<MockCdpServerHarness> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolveReady) => wss.once("listening", () => resolveReady()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric port from loopback mock CDP WebSocketServer");
  }

  let jpegB64 = initialJpegB64;
  let evalHandler: ((expr: string, reply: (value: unknown) => void) => void) | null = null;
  const messages: RecordedCdpMessage[] = [];
  const sockets = new Set<WsSocket>();

  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const id = msg.id;
      const method = msg.method;
      const params = msg.params ?? {};
      messages.push({ id, method, params });

      const reply = (result: Record<string, unknown>) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, result }));
        }
      };

      if (method === "Page.captureScreenshot") {
        reply({ data: jpegB64 });
        return;
      }

      if (method === "Page.getNavigationHistory") {
        reply({
          currentIndex: 0,
          entries: [{ id: 1, url: "https://pocket.example.com/live", title: "Live E2E Page" }],
        });
        return;
      }

      if (method === "Page.getLayoutMetrics") {
        reply({
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 820, scale: 1 },
          visualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 820, scale: 1 },
        });
        return;
      }

      if (method === "Runtime.evaluate") {
        const expr = typeof params.expression === "string" ? params.expression : "";
        if (evalHandler) {
          evalHandler(expr, (value) => reply({ result: { type: typeof value, value } }));
          return;
        }
        reply({ result: { type: "object", value: { ok: true, expr } } });
        return;
      }

      reply({});
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/devtools/page/e2e-target`,
    messages,
    setScreenshotJpegBase64: (b64) => {
      jpegB64 = b64;
    },
    setEvalHandler: (fn) => {
      evalHandler = fn;
    },
    close: async () => {
      for (const s of sockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise<void>((resolveClosed) => wss.close(() => resolveClosed()));
    },
  };
}

class LiveMockCdpPool {
  sessions = new Map<string, InstanceType<typeof CdpSession>>();
  private targetSeq = 1;
  private readonly wsUrl: string;

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
  }

  onPopupCreated(): () => void {
    return () => {};
  }

  onTargetDestroyed(): () => void {
    return () => {};
  }

  async resolveBinaryInfo() {
    return { bin: "/fake/chromium-e2e", isHeadlessShell: true, profileDir: "/fake/profile" };
  }

  get(portalKey: string): InstanceType<typeof CdpSession> | undefined {
    const s = this.sessions.get(portalKey);
    return s && !s.closed ? s : undefined;
  }

  async open(
    portalKey: string,
    url: string,
    opts?: { browserContextId?: string },
  ): Promise<{ url: string; title: string; targetId: string }> {
    const existing = this.get(portalKey);
    if (existing) {
      return { url: existing.url, title: existing.title, targetId: existing.targetId };
    }
    const targetId = `e2e-tgt-${this.targetSeq++}`;
    const sess = new CdpSession(portalKey, targetId, url, opts?.browserContextId);
    await sess.connect(this.wsUrl, { skipInitialNavigate: true });
    sess.url = url;
    sess.title = `Page ${targetId}`;
    this.sessions.set(portalKey, sess);
    return { url: sess.url, title: sess.title, targetId };
  }

  close(portalKey: string): void {
    const s = this.sessions.get(portalKey);
    if (s) {
      s.close();
      this.sessions.delete(portalKey);
    }
  }

  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  shutdown(): void {
    this.closeAll();
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolveDone) => {
    const t = setTimeout(resolveDone, ms);
    t.unref?.();
  });
}

// ---------------------------------------------------------------------------
// E2E Suite
// ---------------------------------------------------------------------------

describe("Browser Live Resilience Multi-Component E2E", () => {
  test("E2E-1 (Dogfood #2): Retina >250KB JPEG survives captureThumbnail -> AiBrowserEngine.getStatus({ includePreviews: true }) with <= 120_000 chars and zero clip.scale < 1", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hp-e2e-thumb-"));
    const retinaJpeg = synthesizeRetinaJpeg(1280, 800, 20261202);
    assert.ok(
      retinaJpeg.byteLength > 250_000,
      `Test precondition: synthesized Retina JPEG must exceed 250KB, got ${retinaJpeg.byteLength} bytes`,
    );
    assert.equal(retinaJpeg[0], 0xff);
    assert.equal(retinaJpeg[1], 0xd8);
    assert.equal(retinaJpeg[retinaJpeg.byteLength - 2], 0xff);
    assert.equal(retinaJpeg[retinaJpeg.byteLength - 1], 0xd9);

    const retinaB64 = retinaJpeg.toString("base64");
    const server = await startMockCdpServer(retinaB64);
    const pool = new LiveMockCdpPool(server.wsUrl);
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(workDir, "profile"),
    });

    try {
      const opened = await engine.act({
        op: "open",
        actor: "agent",
        spaceId: "ai-thumb-1",
        url: "https://pocket.example.com/retina-dashboard",
      });
      assert.equal(opened.ok, true);

      const sess = engine.getActiveSession("ai-thumb-1");
      assert.ok(sess, "Expected live CdpSession attached to ai-thumb-1");

      // 1. Direct captureThumbnail on Retina >250KB screenshot
      const thumb = await sess.captureThumbnail(560, 54, 4_000);
      assert.ok(
        typeof thumb === "string" && thumb.startsWith("data:image/jpeg;base64,"),
        `captureThumbnail must return a valid JPEG data URL, got ${typeof thumb}`,
      );
      assert.ok(
        thumb.length <= 120_000,
        `captureThumbnail must post-capture downscale Retina JPEG to <= 120_000 chars (got ${thumb.length} chars)`,
      );

      // 2. End-to-end AiBrowserEngine.getStatus({ includePreviews: true })
      const status = await engine.getStatus({ includePreviews: true });
      const sp = status.spaces.find((s) => s.id === "ai-thumb-1");
      assert.ok(sp, "Expected ai-thumb-1 in getStatus()");
      assert.ok(
        typeof sp.previewDataUrl === "string" && sp.previewDataUrl.length > 0,
        "AiBrowserEngine.getStatus({ includePreviews: true }) must return a non-empty previewDataUrl for Retina >250KB pages (Dogfood #2)",
      );
      assert.ok(
        sp.previewDataUrl.length <= 120_000,
        `previewDataUrl must fit <= 120_000 chars, got ${sp.previewDataUrl.length}`,
      );
      assert.match(sp.previewDataUrl, /^data:image\/jpeg;base64,/);

      const decoded = Buffer.from(sp.previewDataUrl.slice("data:image/jpeg;base64,".length), "base64");
      assert.ok(
        decoded.byteLength >= 16 && decoded[0] === 0xff && decoded[1] === 0xd8 && decoded[2] === 0xff,
        "Decoded previewDataUrl must start with a valid JPEG SOI header (FF D8 FF)",
      );
      assert.ok(
        decoded[decoded.byteLength - 2] === 0xff && decoded[decoded.byteLength - 1] === 0xd9,
        "Decoded previewDataUrl must end with a valid JPEG EOI marker (FF D9)",
      );

      // 3. Protected-test invariant: ZERO clip.scale < 1 ever sent to CDP Page.captureScreenshot
      const captureCalls = server.messages.filter((m) => m.method === "Page.captureScreenshot");
      assert.ok(captureCalls.length >= 1, "Expected at least one Page.captureScreenshot CDP call");
      const badScaleCalls = captureCalls.filter((c) => {
        const clip = c.params.clip as { scale?: unknown } | undefined;
        return typeof clip?.scale === "number" && clip.scale < 1;
      });
      assert.equal(
        badScaleCalls.length,
        0,
        `Page.captureScreenshot must NEVER pass clip.scale < 1 (found ${badScaleCalls.length} offending call(s))`,
      );
    } finally {
      engine.shutdown();
      await server.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("E2E-2 (Dogfood #3 + #4): 1953x1314 viewport resize survives agentWorking AND 10 read-only hover evals do not starve behind slow write lock", async (t) => {
    const tinyJpegB64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
    ]).toString("base64");

    await t.test("E2E-2a (Dogfood #3): Viewer 1953x1314 resize sent during agentWorking flushes onto CDP session on handoff without second resize (#230)", async () => {
      const workDir = mkdtempSync(join(tmpdir(), "hp-e2e-vp-"));
      const server = await startMockCdpServer(tinyJpegB64);
      const pool = new LiveMockCdpPool(server.wsUrl);
      const engine = new AiBrowserEngine({
        pool: pool as unknown as CdpBrowserPool,
        profileRoot: join(workDir, "profile"),
      });
      const portalEvents: PortalStreamEvent[] = [];
      const portalManager = new PortalManager({
        hostId: () => "host-e2e",
        getAgents: () => [],
        getTerminals: () => new Map(),
        getFilesOptions: () => ({ roots: [workDir] }),
        getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
        hasRemoteViewers: () => true,
        onPortalEvent: (ev) => portalEvents.push(ev),
        stateDir: join(workDir, "portal-state"),
      });
      portalManager.bindAiBrowserEngine(engine);

      try {
        const opened = await engine.act({
          op: "open",
          actor: "agent",
          spaceId: "ai-vp-1",
          url: "https://pocket.example.com/stage",
        });
        assert.equal(opened.ok, true);
        assert.equal(opened.ownership, "agentWorking");

        const portalId = "ptl-aib-ai-vp-1";
        const sess = engine.getActiveSession("ai-vp-1");
        assert.ok(sess, "Expected live CdpSession");
        assert.equal(sess.viewportW, 1280);
        assert.equal(sess.viewportH, 820);

        // Viewer stage resizes to 1953x1314 while Agent is actively working
        await portalManager.sendInput(portalId, {
          type: "viewport",
          width: 1953,
          height: 1314,
          dpr: 1,
        });

        // Agent hands off to user — queued 1953x1314 viewport must flush automatically without requiring a second resize!
        const handoff = await engine.act({
          op: "handoff",
          actor: "agent",
          spaceId: "ai-vp-1",
          reason: "请核对大屏页面",
        });
        assert.equal(handoff.ok, true);

        // Allow microtask/WS round-trip for Emulation.setDeviceMetricsOverride
        for (let i = 0; i < 20 && (sess.viewportW !== 1953 || sess.viewportH !== 1314); i += 1) {
          await waitMs(10);
        }

        assert.equal(
          sess.viewportW,
          1953,
          `Expected CDP session viewportW to reach 1953 after agentWorking resize + handoff (got ${sess.viewportW})`,
        );
        assert.equal(
          sess.viewportH,
          1314,
          `Expected CDP session viewportH to reach 1314 after agentWorking resize + handoff (got ${sess.viewportH})`,
        );

        const cdpOverride = server.messages.find(
          (m) =>
            m.method === "Emulation.setDeviceMetricsOverride" &&
            m.params.width === 1953 &&
            m.params.height === 1314,
        );
        assert.ok(
          cdpOverride,
          "Expected CDP Emulation.setDeviceMetricsOverride(1953x1314) to be delivered over WebSocket",
        );
      } finally {
        portalManager.stop();
        engine.shutdown();
        await server.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await t.test("E2E-2b (Dogfood #4): 10 concurrent read-only hover evals complete immediately without starving behind an active slow page write lock", async () => {
      const workDir = mkdtempSync(join(tmpdir(), "hp-e2e-eval-"));
      const server = await startMockCdpServer(tinyJpegB64);
      const pool = new LiveMockCdpPool(server.wsUrl);
      const engine = new AiBrowserEngine({
        pool: pool as unknown as CdpBrowserPool,
        profileRoot: join(workDir, "profile"),
      });

      let slowWriteStartedResolve!: () => void;
      const slowWriteStarted = new Promise<void>((resolveStarted) => {
        slowWriteStartedResolve = resolveStarted;
      });
      let releaseSlowWrite: (() => void) | null = null;
      let slowWriteReleased = false;

      server.setEvalHandler((expr, reply) => {
        if (expr.includes("__SLOW_WRITE_OP__")) {
          slowWriteStartedResolve();
          const safetyTimer = setTimeout(() => {
            if (!slowWriteReleased) {
              slowWriteReleased = true;
              reply({ done: "slow-write-timeout" });
            }
          }, 1_500);
          safetyTimer.unref?.();
          releaseSlowWrite = () => {
            if (slowWriteReleased) return;
            slowWriteReleased = true;
            clearTimeout(safetyTimer);
            reply({ done: "slow-write-ok" });
          };
          return;
        }
        const m = /__HOVER_PROBE_(\d+)__/.exec(expr);
        if (m) {
          reply({ probe: Number(m[1]), tag: "button" });
          return;
        }
        reply({ ok: true });
      });

      try {
        const opened = await engine.act({
          op: "open",
          actor: "agent",
          spaceId: "ai-eval-1",
          url: "https://pocket.example.com/hover-target",
        });
        assert.equal(opened.ok, true);

        // 1. Start a slow write op that acquires withPageWriteLock("ai-eval-1", "p1")
        const slowWritePromise = engine.act({
          op: "eval",
          actor: "agent",
          spaceId: "ai-eval-1",
          page: "p1",
          expression: "__SLOW_WRITE_OP__",
        });

        // Wait deterministically until the write op is inside CDP (write lock is 100% held)
        await Promise.race([
          slowWriteStarted,
          waitMs(1_000).then(() => {
            throw new Error("Timed out waiting for slow write op to reach mock CDP");
          }),
        ]);

        // 2. While write lock is HELD, dispatch 10 concurrent read-only hover eval probes
        let completedBeforeRelease = 0;
        const hoverPromises = Array.from({ length: 10 }, (_, idx) =>
          engine
            .act({
              op: "eval",
              actor: "user",
              spaceId: "ai-eval-1",
              page: "p1",
              expression: `(__HOVER_PROBE_${idx}__)`,
              readOnly: true,
            } as Parameters<typeof engine.act>[0] & { readOnly: boolean })
            .then((res) => {
              if (!slowWriteReleased) {
                completedBeforeRelease += 1;
              }
              return res;
            }),
        );

        // Wait up to 220ms for all 10 read-only hover evals to finish BEFORE releasing the slow write lock
        const allFinishedBeforeRelease = await Promise.race([
          Promise.all(hoverPromises).then(() => true),
          waitMs(220).then(() => false),
        ]);

        // Always release the slow write lock so teardown is fast and leak-free
        releaseSlowWrite?.();
        const [slowWriteRes, hoverResults] = await Promise.all([
          slowWritePromise,
          Promise.all(hoverPromises),
        ]);

        assert.equal(slowWriteRes.ok, true, "Slow write op should complete cleanly once released");
        assert.equal(
          allFinishedBeforeRelease,
          true,
          `Read-only hover eval probes starved behind active page write lock (only ${completedBeforeRelease}/10 finished before write release)`,
        );
        assert.equal(
          completedBeforeRelease,
          10,
          `All 10 read-only hover evals must complete without waiting for slow write lock (got ${completedBeforeRelease}/10)`,
        );
        for (let i = 0; i < 10; i += 1) {
          assert.equal(hoverResults[i]?.ok, true);
          assert.deepEqual((hoverResults[i] as { value?: unknown })?.value, { probe: i, tag: "button" });
        }
      } finally {
        releaseSlowWrite?.();
        engine.shutdown();
        await server.close();
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  });

  test("E2E-3 (PiP + Tab Badges 1..6): CLI/unattributed ai-2 3 tabs -> PortalManager aiBrowserPages -> PiP surface -> [1,2,3] badges -> dismiss -> handoff auto re-surface", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "hp-e2e-pip-"));
    const tinyJpegB64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
    ]).toString("base64");
    const server = await startMockCdpServer(tinyJpegB64);
    const pool = new LiveMockCdpPool(server.wsUrl);
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(workDir, "profile"),
    });
    const emittedItems = new Map<string, PortalItem>();
    const portalEvents: PortalStreamEvent[] = [];
    const portalManager = new PortalManager({
      hostId: () => "host-e2e-pip",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({ roots: [workDir] }),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev) => {
        portalEvents.push(ev);
        if (ev.kind === "portal_event") {
          if (ev.action === "closed") {
            emittedItems.delete(ev.item.id);
          } else {
            emittedItems.set(ev.item.id, { ...ev.item });
          }
        }
      },
      stateDir: join(workDir, "portal-state"),
    });
    portalManager.bindAiBrowserEngine(engine);

    try {
      // 1. CLI/unattributed Agent (agentKey omitted) opens ai-2 with 3 tabs
      const open1 = await engine.act({
        op: "open",
        actor: "agent",
        spaceId: "ai-2",
        url: "https://pocket.example.com/tab-1",
      });
      assert.equal(open1.ok, true);
      const open2 = await engine.act({
        op: "tabs",
        tabAction: "open",
        actor: "agent",
        spaceId: "ai-2",
        url: "https://pocket.example.com/tab-2",
      });
      assert.equal(open2.ok, true);
      const open3 = await engine.act({
        op: "tabs",
        tabAction: "open",
        actor: "agent",
        spaceId: "ai-2",
        url: "https://pocket.example.com/tab-3",
      });
      assert.equal(open3.ok, true);

      // 2. Verify PortalManager emitted PortalItem carrying aiBrowserPages (3 items)
      const portalId = "ptl-aib-ai-2";
      const portalItem = emittedItems.get(portalId) as
        | (PortalItem & {
            aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }>;
          })
        | undefined;
      assert.ok(portalItem, `Expected PortalManager to emit PortalItem ${portalId}`);
      assert.equal(portalItem.aiBrowserSpaceId, "ai-2");
      assert.equal(portalItem.agentKey, undefined, "CLI/unattributed space should have undefined agentKey");
      assert.equal(portalItem.aiBrowserOwnership, "agentWorking");
      assert.ok(
        Array.isArray(portalItem.aiBrowserPages),
        "PortalManager must populate PortalItem.aiBrowserPages from space.pages (#222 Slice A)",
      );
      assert.equal(
        portalItem.aiBrowserPages.length,
        3,
        `Expected 3 items in PortalItem.aiBrowserPages, got ${portalItem.aiBrowserPages.length}`,
      );
      assert.deepEqual(
        portalItem.aiBrowserPages.map((p) => p.label),
        ["p1", "p2", "p3"],
      );

      // 3. Dynamically import Phase 2 desktop pure helpers (clean ERR_ASSERTION if missing)
      const pipPath = resolve(REPO_ROOT, "apps/desktop/src/lib/aiBrowserPip.ts");
      const badgesPath = resolve(REPO_ROOT, "apps/desktop/src/lib/browserTabBadges.ts");
      assert.ok(existsSync(pipPath), "Missing Phase 2 module apps/desktop/src/lib/aiBrowserPip.ts");
      assert.ok(existsSync(badgesPath), "Missing Phase 2 module apps/desktop/src/lib/browserTabBadges.ts");

      const pipMod = (await import(pathToFileURL(pipPath).href)) as {
        selectFloatingAiBrowserItems?: (input: {
          portalItems: ReadonlyArray<PortalItem>;
          activeTab?: unknown;
          visibleLeaves?: ReadonlyArray<unknown>;
          dismissedById?: Record<string, number>;
          pinnedIds?: ReadonlySet<string>;
          overlaysOpen?: number;
          modalOpen?: boolean;
          nativeSurfaceOccluded?: boolean;
        }) => { items: PortalItem[]; occludedByNative: boolean };
      };
      const badgesMod = (await import(pathToFileURL(badgesPath).href)) as {
        buildBrowserTabBadgeItems?: (
          pages: ReadonlyArray<{ label?: string; title?: string; url?: string; active?: boolean }>,
          maxVisible?: number,
        ) => {
          visible: Array<{ index: number; label: string; title: string; url: string; active: boolean }>;
          overflowCount: number;
          activeIndex: number;
          total: number;
        };
      };

      assert.equal(typeof pipMod.selectFloatingAiBrowserItems, "function");
      assert.equal(typeof badgesMod.buildBrowserTabBadgeItems, "function");

      // 4. selectFloatingAiBrowserItems surfaces CLI/unattributed ai-2 in top-right PiP
      const pipInitial = pipMod.selectFloatingAiBrowserItems!({
        portalItems: [portalItem],
        activeTab: { kind: "agent", id: "tab-agent-main" },
        visibleLeaves: [],
        dismissedById: {},
        pinnedIds: new Set(),
        overlaysOpen: 0,
        modalOpen: false,
        nativeSurfaceOccluded: false,
      });
      assert.equal(pipInitial.occludedByNative, false);
      assert.equal(pipInitial.items.length, 1, "Unattributed CLI space ai-2 must surface in top-right PiP");
      assert.equal(pipInitial.items[0]?.id, portalId);

      // 5. buildBrowserTabBadgeItems produces exact [1, 2, 3] pills from PortalItem.aiBrowserPages
      const badges = badgesMod.buildBrowserTabBadgeItems!(portalItem.aiBrowserPages, 6);
      assert.deepEqual(
        badges.visible.map((b) => b.index),
        [1, 2, 3],
        "Tab badge pills must produce exact [1, 2, 3] indices",
      );
      assert.equal(badges.overflowCount, 0);
      assert.equal(badges.total, 3);
      assert.equal(badges.activeIndex, 3);

      // 6. User dismisses PiP -> hidden while agentWorking
      const dismissedAt = Math.max(Date.now(), portalItem.updatedAt + 1);
      const dismissedById = { [portalId]: dismissedAt };
      const pipDismissed = pipMod.selectFloatingAiBrowserItems!({
        portalItems: [portalItem],
        activeTab: { kind: "agent", id: "tab-agent-main" },
        visibleLeaves: [],
        dismissedById,
        pinnedIds: new Set(),
        overlaysOpen: 0,
        modalOpen: false,
        nativeSurfaceOccluded: false,
      });
      assert.equal(pipDismissed.items.length, 0, "Dismissed PiP must remain hidden while space stays agentWorking");

      // 7. Agent triggers handoff -> PortalManager emits updated item -> PiP re-surfaces automatically!
      await waitMs(8);
      const handoffRes = await engine.act({
        op: "handoff",
        actor: "agent",
        spaceId: "ai-2",
        reason: "请完成二次验证",
      });
      assert.equal(handoffRes.ok, true);

      const handoffPortalItem = emittedItems.get(portalId);
      assert.ok(handoffPortalItem, "Expected updated PortalItem after handoff");
      assert.equal(handoffPortalItem.aiBrowserOwnership, "agentHandoff");
      assert.ok(handoffPortalItem.updatedAt > dismissedAt, "Handoff update must carry timestamp > dismissedAt");

      const pipResurfaced = pipMod.selectFloatingAiBrowserItems!({
        portalItems: [handoffPortalItem],
        activeTab: { kind: "agent", id: "tab-agent-main" },
        visibleLeaves: [],
        dismissedById,
        pinnedIds: new Set(),
        overlaysOpen: 0,
        modalOpen: false,
        nativeSurfaceOccluded: false,
      });
      assert.equal(
        pipResurfaced.items.length,
        1,
        "Dismissed PiP must automatically re-surface when Agent triggers handoff",
      );
      assert.equal(pipResurfaced.items[0]?.id, portalId);
    } finally {
      portalManager.stop();
      engine.shutdown();
      await server.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
