/**
 * Failing-First Hostd CDP Session & Thumbnail Resize Edge-Case Tests.
 *
 * Covers:
 *   - Dogfood #2: Post-capture JPEG downscale (`<= 120KB`, zero `clip.scale < 1`) via
 *     `apps/hostd/src/portal/thumbResize.ts` (`downscaleJpegToFit`) and `CdpSession.captureThumbnail()`.
 *   - Dogfood #3: `managedExternally` CEF resize forwarding (`POST /v1/tabs/{tabId}/resize`)
 *     and `viewportW`/`viewportH` sync instead of silently returning early.
 *   - B-HOSTD-01: `NaN`/`Infinity` poisoning guard across `setViewport()`,
 *     `updateScreencastConfig()`, and `dispatchInput({ type: "wheel" | "pointer" })`.
 *   - B-HOSTD-02: `CdpSession.close()` immediately rejects active `waitForResponse()` promises
 *     and clears `eventTaps`/`pendingMove`/`pendingWheel`; synchronous `ws.send()` throws
 *     immediately clean up `pending` entries and timeout timers.
 *   - B-HOSTD-05: `CdpSession.navigateTo()` trims whitespace, rejects unsafe schemes
 *     (`javascript:`, `data:`, `vbscript:`), and allows only `about:blank` for `about:*`.
 *
 * Paired repository-level bug ledger:
 *   `tests/bugs/hostd-browser-dogfood-bugs.md`
 *
 * Run standalone or via hostd test suite:
 *   node --test apps/hostd/test/cdp-browser-edge-cases.test.ts
 *   pnpm --filter @herdr-pocket/hostd test
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { WebSocket as WsSocket } from "ws";

// Support running directly inside a clean git worktree whose shared main checkout holds node_modules.
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
if (!existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
  const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
  const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
  let fallbackHostdPkgUrl: string | null = null;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/hostd/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          fallbackHostdPkgUrl = pathToFileURL(mainPkg).href;
        }
      }
    }
  } catch {
    // Ignore worktree lookup failure and let default Node resolution run.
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
      } catch (err) {
        if (
          fallbackHostdPkgUrl &&
          !specifier.startsWith("node:") &&
          !specifier.startsWith("./") &&
          !specifier.startsWith("../") &&
          !specifier.startsWith("/") &&
          !specifier.startsWith("file:")
        ) {
          return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
        }
        throw err;
      }
    },
  });
}

const { WebSocket, WebSocketServer } = await import("ws");
const { CdpBrowserPool, CdpSession } = await import("../src/portal/cdpBrowser.ts");

// ---------------------------------------------------------------------------
// Deterministic Standards-Compliant Baseline JPEG Fixture Generator
// ---------------------------------------------------------------------------

/**
 * Generates a 100% standards-compliant ITU-T T.81 Baseline DCT JPEG (SOF0, 3-component
 * YCbCr 4:4:4) with deterministic xorshift32 AC entropy so standard JPEG decoders decode
 * structured pixels cleanly and large Retina sizes exceed 200 KB deterministically.
 */
function buildDeterministicBaselineJpeg(width: number, height: number, acPerBlock = 5, seed = 0x12345678): Buffer {
  const out: number[] = [];
  const pushBytes = (...bytes: number[]) => {
    for (const b of bytes) out.push(b & 0xff);
  };
  const pushU16 = (val: number) => {
    out.push((val >> 8) & 0xff, val & 0xff);
  };

  // SOI
  pushBytes(0xff, 0xd8);
  // APP0 (JFIF 1.01)
  pushBytes(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
  // DQT (table 0, 8-bit, fine quantization so output holds rich texture)
  pushBytes(0xff, 0xdb, 0x00, 0x43, 0x00);
  for (let i = 0; i < 64; i += 1) out.push(4);
  // SOF0 (Baseline DCT, 8-bit precision, 3 components 4:4:4)
  pushBytes(0xff, 0xc0, 0x00, 0x11, 0x08);
  pushU16(height);
  pushU16(width);
  pushBytes(0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00);
  // DHT DC table 0: len 2 -> 0x00(00), 0x01(01); len 3 -> 0x02(100)
  pushBytes(0xff, 0xc4, 0x00, 0x16, 0x00);
  pushBytes(0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  pushBytes(0x00, 0x01, 0x02);
  // DHT AC table 0: len 2 -> 0x00(00); len 3 -> 0x01..0x04,0x11; len 4 -> 0x12(1110)
  pushBytes(0xff, 0xc4, 0x00, 0x1a, 0x10);
  pushBytes(0, 1, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  pushBytes(0x00, 0x01, 0x02, 0x03, 0x04, 0x11, 0x12);
  // SOS (3 components, DC/AC table 0)
  pushBytes(0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3f, 0x00);

  let bitBuf = 0;
  let bitCount = 0;
  const writeBits = (code: number, len: number) => {
    bitBuf = (bitBuf << len) | (code & ((1 << len) - 1));
    bitCount += len;
    while (bitCount >= 8) {
      bitCount -= 8;
      const byte = (bitBuf >> bitCount) & 0xff;
      out.push(byte);
      if (byte === 0xff) out.push(0x00);
    }
  };

  let state = seed >>> 0;
  const nextRand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  const blocksX = Math.ceil(width / 8);
  const blocksY = Math.ceil(height / 8);
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      for (let c = 0; c < 3; c += 1) {
        // DC diff = 0 (category 0 -> code 00)
        writeBits(0b00, 2);
        for (let k = 0; k < acPerBlock; k += 1) {
          const r = nextRand();
          if ((r & 1) === 0) {
            // sym 0x03 (run=0, size=3): huff 100 + 3 bits
            writeBits(0b100, 3);
            writeBits((r >>> 1) & 0x7, 3);
          } else {
            // sym 0x04 (run=0, size=4): huff 101 + 4 bits
            writeBits(0b101, 3);
            writeBits((r >>> 1) & 0xf, 4);
          }
        }
        // EOB (sym 0x00 -> code 00)
        writeBits(0b00, 2);
      }
    }
  }
  if (bitCount > 0) {
    const pad = 8 - bitCount;
    const byte = ((bitBuf << pad) | ((1 << pad) - 1)) & 0xff;
    out.push(byte);
    if (byte === 0xff) out.push(0x00);
  }
  // EOI
  pushBytes(0xff, 0xd9);
  return Buffer.from(out);
}

/** Parses width and height from a JPEG buffer's SOF0/SOF1/SOF2 marker. */
function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) break;
    const marker = buf[i]!;
    i += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= buf.length) break;
    const segLen = (buf[i]! << 8) | buf[i + 1]!;
    if (segLen < 2 || i + segLen > buf.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen >= 7) {
        const height = (buf[i + 3]! << 8) | buf[i + 4]!;
        const width = (buf[i + 5]! << 8) | buf[i + 6]!;
        return { width, height };
      }
    }
    i += segLen;
  }
  return null;
}

const SMALL_VALID_JPEG = buildDeterministicBaselineJpeg(320, 200, 2, 0x24681357);
const SMALL_VALID_JPEG_B64 = SMALL_VALID_JPEG.toString("base64");
const LARGE_RETINA_JPEG = buildDeterministicBaselineJpeg(1600, 1000, 5, 0x13572468);
const LARGE_RETINA_JPEG_B64 = LARGE_RETINA_JPEG.toString("base64");

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

// ---------------------------------------------------------------------------
// Mock CDP WebSocket Server Helper
// ---------------------------------------------------------------------------

interface RecordedCdpCall {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

interface MockCdpServer {
  wsUrl: string;
  calls: RecordedCdpCall[];
  setScreenshotData: (b64: string) => void;
  setDelayForMethod: (method: string, ms: number) => void;
  pushEvent: (method: string, params: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startMockCdpServer(): Promise<MockCdpServer> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric port from mock CDP WebSocketServer");
  }

  let activeSocket: WsSocket | null = null;
  let screenshotB64 = SMALL_VALID_JPEG_B64;
  const methodDelays = new Map<string, number>();
  const calls: RecordedCdpCall[] = [];
  const timers = new Set<NodeJS.Timeout>();

  wss.on("connection", (ws) => {
    activeSocket = ws;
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
      calls.push({ id, method, params });

      const respond = () => {
        if (ws.readyState !== ws.OPEN) return;
        if (method === "Page.captureScreenshot") {
          ws.send(JSON.stringify({ id, result: { data: screenshotB64 } }));
          return;
        }
        if (method === "Page.getNavigationHistory") {
          ws.send(
            JSON.stringify({
              id,
              result: {
                currentIndex: 0,
                entries: [{ id: 1, url: "https://example.com/demo", title: "Demo Page" }],
              },
            }),
          );
          return;
        }
        if (method === "Page.navigate") {
          ws.send(JSON.stringify({ id, result: { frameId: "f1" } }));
          // Emit loadEventFired right away so navigateTo does not block on 10s waitForLoadSignal.
          ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
          return;
        }
        ws.send(JSON.stringify({ id, result: {} }));
      };

      const delay = methodDelays.get(method) ?? 0;
      if (delay > 0) {
        const t = setTimeout(() => {
          timers.delete(t);
          respond();
        }, delay);
        t.unref?.();
        timers.add(t);
      } else {
        respond();
      }
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/devtools/page/mock-target`,
    calls,
    setScreenshotData: (b64: string) => {
      screenshotB64 = b64;
    },
    setDelayForMethod: (method: string, ms: number) => {
      if (ms <= 0) methodDelays.delete(method);
      else methodDelays.set(method, ms);
    },
    pushEvent: (method, params) => {
      if (activeSocket && activeSocket.readyState === activeSocket.OPEN) {
        activeSocket.send(JSON.stringify({ method, params }));
      }
    },
    close: async () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Dogfood #2: Post-capture JPEG Downscale (<= 120KB, Zero clip.scale < 1)
// ---------------------------------------------------------------------------

test("DOGFOOD-002a: apps/hostd/src/portal/thumbResize.ts exports downscaleJpegToFit() and shrinks >200KB Retina JPEG to <= 120KB valid JPEG", async () => {
  assert.ok(
    LARGE_RETINA_JPEG.byteLength > 200_000,
    `Fixture precondition: expected large valid Retina JPEG > 200KB, got ${LARGE_RETINA_JPEG.byteLength} bytes`,
  );
  const srcDims = parseJpegDimensions(LARGE_RETINA_JPEG);
  assert.deepEqual(srcDims, { width: 1600, height: 1000 });

  const thumbResizePath = path.resolve(REPO_ROOT, "apps/hostd/src/portal/thumbResize.ts");
  assert.ok(
    existsSync(thumbResizePath),
    "Expected post-capture thumbnail resizer module apps/hostd/src/portal/thumbResize.ts to exist",
  );

  const mod = (await import(pathToFileURL(thumbResizePath).href)) as {
    downscaleJpegToFit?: (
      jpegBytes: Buffer,
      maxWidth: number,
      maxDataUrlChars: number,
      quality?: number,
    ) => Buffer;
  };
  assert.equal(
    typeof mod.downscaleJpegToFit,
    "function",
    "thumbResize.ts must export downscaleJpegToFit(jpegBytes, maxWidth, maxDataUrlChars, quality?)",
  );

  const resized = mod.downscaleJpegToFit!(LARGE_RETINA_JPEG, 560, 120_000, 54);
  assert.ok(Buffer.isBuffer(resized) && resized.byteLength > 0, "downscaleJpegToFit must return a non-empty Buffer");
  assert.equal(resized[0], 0xff, "Output must start with JPEG SOI 0xFF");
  assert.equal(resized[1], 0xd8, "Output must start with JPEG SOI 0xD8");
  assert.equal(resized[resized.length - 2], 0xff, "Output must end with JPEG EOI 0xFF");
  assert.equal(resized[resized.length - 1], 0xd9, "Output must end with JPEG EOI 0xD9");

  const dataUrl = `data:image/jpeg;base64,${resized.toString("base64")}`;
  assert.ok(
    dataUrl.length <= 120_000,
    `Downscaled data URL must be <= 120_000 chars so aiBrowserEngine never drops previewDataUrl (got ${dataUrl.length})`,
  );

  const outDims = parseJpegDimensions(resized);
  assert.ok(outDims, "Downscaled JPEG must contain a valid SOF header");
  assert.ok(
    outDims.width <= 560 && outDims.width > 0 && outDims.height > 0,
    `Downscaled JPEG width must be <= 560px (got ${outDims.width}x${outDims.height})`,
  );

  // Already-compact JPEG remains valid and within budget.
  const smallOut = mod.downscaleJpegToFit!(SMALL_VALID_JPEG, 560, 120_000, 54);
  assert.ok(Buffer.isBuffer(smallOut) && smallOut.byteLength > 0);
  assert.ok(`data:image/jpeg;base64,${smallOut.toString("base64")}`.length <= 120_000);
});

test("DOGFOOD-002b: CdpSession.captureThumbnail downscales large Retina JPEG post-capture to <= 120KB with ZERO clip param sent to CDP", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-thumb-1", "tgt-thumb-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await session.setViewport(1600, 1000, 1);
    await waitMs(30);

    server.calls.length = 0;
    server.setScreenshotData(LARGE_RETINA_JPEG_B64);

    const thumb = await session.captureThumbnail(560, 54, 4_000);

    const captureCalls = server.calls.filter((c) => c.method === "Page.captureScreenshot");
    assert.ok(captureCalls.length >= 1, "captureThumbnail must call Page.captureScreenshot");
    for (const call of captureCalls) {
      assert.equal(
        "clip" in call.params,
        false,
        `captureThumbnail must NEVER pass clip to Page.captureScreenshot (preserves protected test & prevents Emulation shrink); got ${JSON.stringify(call.params)}`,
      );
    }

    assert.equal(typeof thumb, "string", "captureThumbnail must return a data URL string");
    assert.ok(
      thumb!.startsWith("data:image/jpeg;base64,"),
      "captureThumbnail must return a data:image/jpeg;base64,... string",
    );
    assert.ok(
      thumb!.length <= 120_000,
      `captureThumbnail must post-downscale >200KB Retina screenshots to <= 120_000 chars so previewDataUrl is never silently dropped (got ${thumb!.length} chars)`,
    );

    const decoded = Buffer.from(thumb!.slice("data:image/jpeg;base64,".length), "base64");
    assert.equal(decoded[0], 0xff);
    assert.equal(decoded[1], 0xd8);
    assert.equal(decoded[decoded.length - 2], 0xff);
    assert.equal(decoded[decoded.length - 1], 0xd9);
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Dogfood #3: managedExternally CEF Resize Forwarding
// ---------------------------------------------------------------------------

test("DOGFOOD-003 (CDP/CEF): managedExternally CEF CdpSession forwards setViewport(1953, 1314, 1) to /v1/tabs/{tabId}/resize and updates viewportW/H", async () => {
  const expectedToken = "cef-resize-test-token";
  const targetId = "cef-target-resize-1";
  const resizeCalls: Array<{ tabId: string; auth: string; width: number; height: number; dpr?: number }> = [];
  const createdTabs: Array<{ tabId: string; spaceId: string; targetId: string }> = [];

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        } catch {
          resolve({});
        }
      });
    });

  // 1. Mock standalone CEF HTTP control server
  const cefServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const auth = String(req.headers.authorization ?? "");
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const urlPath = (req.url ?? "/").split("?")[0]!;
    if (req.method === "GET" && urlPath === "/v1/tabs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tabs: createdTabs }));
      return;
    }
    if (req.method === "POST" && urlPath === "/v1/tabs/create") {
      const body = await readJson(req);
      const tabId = String(body.tabId ?? "ai-cef-3");
      const spaceId = String(body.spaceId ?? tabId);
      createdTabs.push({ tabId, spaceId, targetId });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tab: { tabId, spaceId, targetId } }));
      return;
    }
    const resizeMatch = /^\/v1\/tabs\/([^/]+)\/resize$/.exec(urlPath);
    if (req.method === "POST" && resizeMatch?.[1]) {
      const body = await readJson(req);
      const tabId = decodeURIComponent(resizeMatch[1]);
      resizeCalls.push({
        tabId,
        auth,
        width: Number(body.width),
        height: Number(body.height),
        ...(body.dpr !== undefined ? { dpr: Number(body.dpr) } : {}),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, tab: { tabId, width: body.width, height: body.height, dpr: body.dpr ?? 1 } }));
      return;
    }
    if (req.method === "POST" && /^\/v1\/tabs\/[^/]+\/close$/.test(urlPath)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  // 2. Mock CDP HTTP + WebSocket server (serves /json/list + browser & page WebSockets)
  const cdpCalls: RecordedCdpCall[] = [];
  const cdpHttp = createServer((req, res) => {
    if (req.url === "/json/list") {
      const port = (cdpHttp.address() as AddressInfo).port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: targetId,
            type: "page",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${targetId}`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404).end();
  });
  const cdpWss = new WebSocketServer({ server: cdpHttp });
  cdpWss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      cdpCalls.push({ id: msg.id, method: msg.method, params: msg.params ?? {} });
      if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: SMALL_VALID_JPEG_B64 } }));
        return;
      }
      if (msg.method === "Page.getNavigationHistory") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: "https://example.com/stage", title: "Stage" }] },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => cefServer.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => cdpHttp.listen(0, "127.0.0.1", resolve));

  const dir = mkdtempSync(join(tmpdir(), "hp-cef-resize-"));
  const cefPort = (cefServer.address() as AddressInfo).port;
  const cdpPort = (cdpHttp.address() as AddressInfo).port;
  const pool = new CdpBrowserPool(dir);
  const browserWs = new WebSocket(`ws://127.0.0.1:${cdpPort}/devtools/browser/mock`);
  await new Promise<void>((resolve, reject) => {
    browserWs.once("open", () => resolve());
    browserWs.once("error", reject);
  });

  try {
    // Attach the pool directly to our isolated mock CEF control server + mock CDP server.
    const poolInternals = pool as unknown as {
      attachedExternalCef: boolean;
      cefControl: { controlPort: number; token: string } | null;
      browserWs: InstanceType<typeof WebSocket> | null;
      browserHost: string | null;
    };
    poolInternals.attachedExternalCef = true;
    poolInternals.cefControl = { controlPort: cefPort, token: expectedToken };
    poolInternals.browserWs = browserWs;
    poolInternals.browserHost = `127.0.0.1:${cdpPort}`;

    await pool.open("ptl-aib-ai-cef-3", "https://example.com/stage", { spaceId: "ai-cef-3" });
    const session = pool.get("ptl-aib-ai-cef-3");
    assert.ok(session, "Expected pool.open to attach a live CEF CdpSession");

    cdpCalls.length = 0;
    await session.setViewport(1953, 1314, 1);

    assert.ok(
      resizeCalls.length >= 1,
      "managedExternally CEF CdpSession.setViewport(1953, 1314, 1) must forward POST /v1/tabs/{tabId}/resize instead of silently returning early",
    );
    const lastResize = resizeCalls.at(-1)!;
    assert.equal(lastResize.tabId, "ai-cef-3");
    assert.equal(lastResize.width, 1953);
    assert.equal(lastResize.height, 1314);
    assert.equal(
      session.viewportW,
      1953,
      `CEF session viewportW must update to 1953 after setViewport (got ${session.viewportW})`,
    );
    assert.equal(
      session.viewportH,
      1314,
      `CEF session viewportH must update to 1314 after setViewport (got ${session.viewportH})`,
    );
    assert.equal(
      cdpCalls.some((c) => c.method === "Emulation.setDeviceMetricsOverride"),
      false,
      "CEF-managed sessions must resize via /v1/tabs/{tabId}/resize without calling CDP Emulation.setDeviceMetricsOverride",
    );
  } finally {
    pool.closeAll();
    try {
      browserWs.terminate();
    } catch {
      // ignore
    }
    for (const c of cdpWss.clients) {
      try {
        c.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => cdpWss.close(() => resolve()));
    await new Promise<void>((resolve) => cdpHttp.close(() => resolve()));
    await new Promise<void>((resolve) => cefServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. B-HOSTD-01: NaN / Infinity Poisoning Guard
// ---------------------------------------------------------------------------

test("B-HOSTD-01: setViewport, updateScreencastConfig, and dispatchInput reject NaN/Infinity without poisoning session state", async () => {
  const server = await startMockCdpServer();
  // Use isSoftwareRenderer=true so viewportDpr also exercises the dpr calculation path.
  const session = new CdpSession("ptl-nan-1", "tgt-nan-1", "about:blank", undefined, true);
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await session.setViewport(1440, 900, 1.5);
    assert.equal(session.viewportW, 1440);
    assert.equal(session.viewportH, 900);

    // 1. setViewport with NaN / Infinity must NOT poison viewportW, viewportH, or viewportDpr.
    server.calls.length = 0;
    await session.setViewport(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN);

    assert.equal(
      Number.isFinite(session.viewportW) && session.viewportW === 1440,
      true,
      `setViewport(NaN, Infinity, NaN) must preserve valid viewportW=1440 (got ${session.viewportW})`,
    );
    assert.equal(
      Number.isFinite(session.viewportH) && session.viewportH === 900,
      true,
      `setViewport(NaN, Infinity, NaN) must preserve valid viewportH=900 (got ${session.viewportH})`,
    );
    const internals = session as unknown as {
      viewportDpr: number;
      screencastMaxW: number;
      screencastQuality: number;
      pendingWheel: { x: number; y: number; deltaX: number; deltaY: number } | null;
    };
    assert.equal(
      Number.isFinite(internals.viewportDpr) && internals.viewportDpr >= 1,
      true,
      `setViewport(NaN, Infinity, NaN) must preserve finite viewportDpr (got ${internals.viewportDpr})`,
    );
    await session.setViewport(Number.NEGATIVE_INFINITY, Number.NaN, Number.POSITIVE_INFINITY);
    assert.equal(session.viewportW, 1440, `setViewport(-Infinity, NaN, Infinity) must preserve viewportW=1440 (got ${session.viewportW})`);
    assert.equal(session.viewportH, 900, `setViewport(-Infinity, NaN, Infinity) must preserve viewportH=900 (got ${session.viewportH})`);
    for (const c of server.calls.filter((x) => x.method === "Emulation.setDeviceMetricsOverride")) {
      assert.equal(typeof c.params.width, "number", "CDP setDeviceMetricsOverride width must remain numeric");
      assert.equal(typeof c.params.height, "number", "CDP setDeviceMetricsOverride height must remain numeric");
      assert.equal(typeof c.params.deviceScaleFactor, "number", "CDP deviceScaleFactor must remain numeric");
    }

    // 2. updateScreencastConfig with NaN / Infinity must NOT poison screencastMaxW / screencastQuality.
    await session.updateScreencastConfig({ maxWidth: Number.NaN, quality: Number.POSITIVE_INFINITY });
    await session.updateScreencastConfig({ maxWidth: Number.NEGATIVE_INFINITY, quality: Number.NaN });
    assert.equal(
      Number.isFinite(internals.screencastMaxW) && internals.screencastMaxW >= 640,
      true,
      `updateScreencastConfig(NaN/Infinity) must preserve finite screencastMaxW (got ${internals.screencastMaxW})`,
    );
    assert.equal(
      Number.isFinite(internals.screencastQuality) && internals.screencastQuality >= 40 && internals.screencastQuality <= 90,
      true,
      `updateScreencastConfig(NaN/Infinity) must preserve finite screencastQuality (got ${internals.screencastQuality})`,
    );

    // Trigger startScreencast and verify no null/NaN fields are serialized over CDP.
    server.calls.length = 0;
    const unsub = session.onFrame(() => {});
    await waitMs(30);
    unsub();
    const scStart = server.calls.find((c) => c.method === "Page.startScreencast");
    if (scStart) {
      assert.equal(typeof scStart.params.maxWidth, "number", "Page.startScreencast maxWidth must be finite number");
      assert.equal(typeof scStart.params.maxHeight, "number", "Page.startScreencast maxHeight must be finite number");
      assert.equal(typeof scStart.params.quality, "number", "Page.startScreencast quality must be finite number");
    }

    // 3. dispatchInput wheel & pointer with NaN / Infinity must NOT poison pendingWheel or send null deltas.
    server.calls.length = 0;
    server.setDelayForMethod("Input.dispatchMouseEvent", 30);
    await session.dispatchInput({
      type: "wheel",
      nx: Number.NaN,
      ny: Number.POSITIVE_INFINITY,
      deltaX: Number.NaN,
      deltaY: Number.POSITIVE_INFINITY,
    });
    await session.dispatchInput({
      type: "wheel",
      nx: 0.5,
      ny: 0.5,
      deltaX: 12,
      deltaY: 120,
    });
    await session.dispatchInput({
      type: "pointer",
      action: "move",
      nx: Number.NaN,
      ny: Number.NEGATIVE_INFINITY,
    });
    await waitMs(120);

    const mouseEvents = server.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    for (const ev of mouseEvents) {
      assert.equal(typeof ev.params.x, "number", `mouse event x must be finite number, got ${JSON.stringify(ev.params)}`);
      assert.equal(typeof ev.params.y, "number", `mouse event y must be finite number, got ${JSON.stringify(ev.params)}`);
      if (ev.params.type === "mouseWheel") {
        assert.equal(typeof ev.params.deltaX, "number", `wheel deltaX must be finite number, got ${JSON.stringify(ev.params)}`);
        assert.equal(typeof ev.params.deltaY, "number", `wheel deltaY must be finite number, got ${JSON.stringify(ev.params)}`);
      }
    }
    const validWheel = mouseEvents.find(
      (ev) => ev.params.type === "mouseWheel" && ev.params.deltaX === 12 && ev.params.deltaY === 120,
    );
    assert.ok(
      validWheel,
      "Follow-up valid wheel (12, 120) must not be poisoned into NaN by an earlier NaN/Infinity wheel event",
    );
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 4. B-HOSTD-02: CdpSession.close() & Synchronous ws.send() Throw Cleanup
// ---------------------------------------------------------------------------

test("B-HOSTD-02a: CdpSession.close() immediately rejects active waitForResponse promises and clears eventTaps/pendingMove/pendingWheel", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-close-1", "tgt-close-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    server.setDelayForMethod("Input.dispatchMouseEvent", 200);

    // Queue active move + wheel (first starts in-flight, second queues in pendingMove/pendingWheel).
    await session.dispatchInput({ type: "pointer", action: "move", nx: 0.2, ny: 0.2 });
    await session.dispatchInput({ type: "pointer", action: "move", nx: 0.8, ny: 0.8 });
    await session.dispatchInput({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 100 });
    await session.dispatchInput({ type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 200 });

    let tapFiredAfterClose = false;
    session.onCdpEvent(() => {
      if (session.closed) tapFiredAfterClose = true;
    });

    const waitPromise = session.waitForResponse("/api/never-arrives", {
      includeBuffered: false,
      timeoutMs: 30_000,
    });

    await waitMs(20);
    const closedAt = Date.now();
    session.close();

    const outcome = await Promise.race([
      waitPromise.then(
        () => ({ kind: "resolved" as const }),
        (err: unknown) => ({ kind: "rejected" as const, err }),
      ),
      waitMs(350).then(() => ({ kind: "hung" as const })),
    ]);

    assert.equal(
      outcome.kind,
      "rejected",
      `waitForResponse() must reject immediately when CdpSession.close() is called instead of hanging (got ${outcome.kind} after ${Date.now() - closedAt}ms)`,
    );

    const internals = session as unknown as {
      eventTaps: Set<unknown>;
      pendingMove: unknown;
      pendingWheel: unknown;
    };
    assert.equal(internals.eventTaps.size, 0, "CdpSession.close() must clear eventTaps");
    assert.equal(internals.pendingMove, null, "CdpSession.close() must clear pendingMove");
    assert.equal(internals.pendingWheel, null, "CdpSession.close() must clear pendingWheel");
    assert.equal(tapFiredAfterClose, false);
  } finally {
    session.close();
    await server.close();
  }
});

test("B-HOSTD-02b: synchronous ws.send() throw inside CdpSession.cdp() immediately cleans pending map and timeout timer", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-sendthrow-1", "tgt-sendthrow-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await waitMs(20);

    const internals = session as unknown as {
      ws: { send: (...args: unknown[]) => void } | null;
      pending: Map<number, { timer: NodeJS.Timeout }>;
    };
    assert.ok(internals.ws, "Expected live WebSocket on connected CdpSession");
    internals.ws.send = () => {
      throw new Error("Simulated synchronous ws.send EPIPE");
    };

    const beforeSize = internals.pending.size;
    await assert.rejects(
      () => session.rawCdp("Runtime.evaluate", { expression: "1 + 1" }, 30_000),
      /Simulated synchronous ws\.send EPIPE/,
    );

    assert.equal(
      internals.pending.size,
      beforeSize,
      `Synchronous ws.send() throw must immediately delete its pending entry and clear its timer (leaked ${internals.pending.size - beforeSize} entry/entries)`,
    );
  } finally {
    session.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 5. B-HOSTD-05: CdpSession.navigateTo() Scheme & Whitespace Guard
// ---------------------------------------------------------------------------

test("B-HOSTD-05: CdpSession.navigateTo trims whitespace, rejects unsafe schemes, and permits only about:blank for about:*", async () => {
  const server = await startMockCdpServer();
  const session = new CdpSession("ptl-nav-1", "tgt-nav-1", "about:blank");
  try {
    await session.connect(server.wsUrl, { skipInitialNavigate: true });
    await waitMs(20);
    server.calls.length = 0;

    // 1. Trims leading/trailing whitespace on valid https URLs.
    await session.navigateTo("   https://example.com/trimmed   ");
    const firstNav = server.calls.find((c) => c.method === "Page.navigate");
    assert.equal(
      firstNav?.params.url,
      "https://example.com/trimmed",
      `navigateTo must trim whitespace before scheme check (got ${JSON.stringify(firstNav?.params.url)})`,
    );

    // 2. Rejects dangerous / non-navigable schemes without prepending https://.
    server.calls.length = 0;
    const forbiddenUrls = [
      "javascript:alert(1)",
      "  JAVASCRIPT:void(0)  ",
      "data:text/html,<h1>blocked</h1>",
      "vbscript:msgbox(1)",
      "about:srcdoc",
      "about:config",
      "   ",
    ];
    for (const badUrl of forbiddenUrls) {
      await assert.rejects(
        () => session.navigateTo(badUrl),
        `navigateTo(${JSON.stringify(badUrl)}) must reject unsafe or empty URLs instead of navigating`,
      );
    }
    assert.equal(
      server.calls.filter((c) => c.method === "Page.navigate").length,
      0,
      `Rejected URLs must NEVER emit Page.navigate CDP calls (saw ${JSON.stringify(server.calls.filter((c) => c.method === "Page.navigate"))})`,
    );

    // 3. Allows about:blank and trims bare hostnames safely to https://.
    await session.navigateTo("  about:blank  ");
    await session.navigateTo("  example.com/hello  ");
    const navUrls = server.calls
      .filter((c) => c.method === "Page.navigate")
      .map((c) => c.params.url);
    assert.deepEqual(navUrls, ["about:blank", "https://example.com/hello"]);
  } finally {
    session.close();
    await server.close();
  }
});
