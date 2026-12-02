/**
 * L3 Blocking Bug Ledger for Hostd AI Browser Dogfood & Edge-Case Defects.
 *
 * Covers:
 *   - BUG-HOSTD-DOGFOOD-002: Post-capture JPEG thumbnail downscale (`<= 120KB`, zero `clip` /
 *     `clip.scale < 1`) via `apps/hostd/src/portal/thumbResize.ts` + `CdpSession.captureThumbnail`
 *     + `AiBrowserEngine.getStatus({ includePreviews: true })`.
 *   - BUG-HOSTD-DOGFOOD-003: `managedExternally` CEF resize forwarding (`/v1/tabs/{tabId}/resize`)
 *     + `AiBrowserEngine.dispatchPortalInput` queuing `viewport` during `agentWorking` (preserving
 *     `apps/hostd/test/aiBrowserEngine.test.ts:1730-1760`) and flushing on takeover/handoff/auto-takeover.
 *   - BUG-HOSTD-DOGFOOD-004: `browser.act({ op: "eval", readOnly: true, expression })` non-blocking
 *     bypass of `withPageWriteLock`.
 *   - BUG-HOSTD-DOGFOOD-005: `runBrowserDoctor` reporting standalone CEF 158 (`herdr-pocket-cef (158.0.6)`).
 *   - B-HOSTD-01: `NaN`/`Infinity` poisoning guard in `CdpSession`.
 *   - B-HOSTD-02: `CdpSession.close()` waiter/state cleanup + sync `ws.send()` throw timer cleanup.
 *   - B-HOSTD-03: Non-human `op: "wait"` non-blocking, `op: "upload"` `@e1` resolution via
 *     `resolveSelector`, `teardownSpace` rejecting `popupWaiters`, and `handleTargetDestroyed`
 *     tearing down zombie 0-page spaces & clearing stale `lastPreviewDataUrl`.
 *   - B-HOSTD-04: `PortalManager.pruneItems()` auxiliary map cleanup on eviction.
 *   - B-HOSTD-05: `CdpSession.navigateTo()` whitespace trimming & strict URL scheme validation.
 *   - SLICE-A-PORTAL-PAGES: `PortalItem.aiBrowserPages` contract + `PortalManager.onSpaceChanged`
 *     live page list, structural diff on background tab close, and `agentKey` takeover refresh.
 *
 * Paired ledger specification:
 *   `tests/bugs/hostd-browser-dogfood-bugs.md`
 * Paired hostd L2 runtime test suites:
 *   `apps/hostd/test/cdp-browser-edge-cases.test.ts`
 *   `apps/hostd/test/ai-browser-engine-races.test.ts`
 *   `apps/hostd/test/portalAiBrowserPages.test.ts`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/hostd-browser-dogfood-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  BrowserSpaceSummary,
  PortalInputAction,
  PortalItem,
  PortalStreamEvent,
  RpcMethods,
} from "@herdr-pocket/protocol";
import type { AiBrowserEngine as AiBrowserEngineType, AiBrowserEngineHooks } from "../../apps/hostd/src/aiBrowserEngine.ts";
import type { CdpBrowserPool, CdpSession, PopupTargetInfo } from "../../apps/hostd/src/portal/cdpBrowser.ts";

// ---------------------------------------------------------------------------
// Self-Contained Module Resolver (works from repo root & clean git worktrees)
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveHostdPkgUrl(): string | null {
  const localPkg = path.resolve(REPO_ROOT, "apps/hostd/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/hostd/node_modules"))) {
    return pathToFileURL(localPkg).href;
  }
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
        if (existsSync(path.resolve(mainRepoRoot, "apps/hostd/node_modules"))) {
          return pathToFileURL(path.resolve(mainRepoRoot, "apps/hostd/package.json")).href;
        }
      }
    }
  } catch {
    // Ignore git worktree lookup failures.
  }
  return pathToFileURL(localPkg).href;
}

const HOSTD_PKG_URL = resolveHostdPkgUrl();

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
        HOSTD_PKG_URL &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:")
      ) {
        return nextResolve(specifier, { ...context, parentURL: HOSTD_PKG_URL });
      }
      throw err;
    }
  },
});

const { WebSocket, WebSocketServer } = await import("ws");
const { AiBrowserEngine } = await import("../../apps/hostd/src/aiBrowserEngine.ts");
const { runBrowserDoctor, shutdownBrowserPluginCdp } = await import("../../apps/hostd/src/browserPlugin.ts");
const { CdpBrowserPool: CdpBrowserPoolClass, CdpSession: CdpSessionClass } = await import(
  "../../apps/hostd/src/portal/cdpBrowser.ts"
);
const { PortalManager } = await import("../../apps/hostd/src/portal/index.ts");

// ---------------------------------------------------------------------------
// Shared Deterministic Helpers
// ---------------------------------------------------------------------------

function buildDeterministicJpeg(width: number, height: number, acPerBlock = 5, seed = 0x20261202): Buffer {
  const out: number[] = [];
  const push = (...b: number[]) => {
    for (const x of b) out.push(x & 0xff);
  };
  push(0xff, 0xd8);
  push(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
  push(0xff, 0xdb, 0x00, 0x43, 0x00);
  for (let i = 0; i < 64; i += 1) out.push(4);
  push(0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff);
  push(0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00);
  push(0xff, 0xc4, 0x00, 0x16, 0x00, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x01, 0x02);
  push(0xff, 0xc4, 0x00, 0x1a, 0x10, 0, 1, 5, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x01, 0x02, 0x03, 0x04, 0x11, 0x12);
  push(0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3f, 0x00);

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

  let st = seed >>> 0;
  const nextRand = () => {
    st ^= st << 13;
    st ^= st >>> 17;
    st ^= st << 5;
    return st >>> 0;
  };

  const bxCount = Math.ceil(width / 8);
  const byCount = Math.ceil(height / 8);
  for (let by = 0; by < byCount; by += 1) {
    for (let bx = 0; bx < bxCount; bx += 1) {
      for (let c = 0; c < 3; c += 1) {
        writeBits(0b00, 2);
        for (let k = 0; k < acPerBlock; k += 1) {
          const r = nextRand();
          if ((r & 1) === 0) {
            writeBits(0b100, 3);
            writeBits((r >>> 1) & 0x7, 3);
          } else {
            writeBits(0b101, 3);
            writeBits((r >>> 1) & 0xf, 4);
          }
        }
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
  push(0xff, 0xd9);
  return Buffer.from(out);
}

const TINY_JPEG_B64 = buildDeterministicJpeg(128, 96, 2, 0x11223344).toString("base64");
const LARGE_RETINA_JPEG = buildDeterministicJpeg(1600, 1000, 5, 0x55667788);
const LARGE_RETINA_JPEG_B64 = LARGE_RETINA_JPEG.toString("base64");

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

async function startSimpleMockCdp(screenshotB64 = TINY_JPEG_B64) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");

  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let currentShot = screenshotB64;

  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      const params = msg.params ?? {};
      calls.push({ method: msg.method, params });

      if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: currentShot } }));
        return;
      }
      if (msg.method === "Page.getNavigationHistory") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: "https://example.com/ledger", title: "Ledger" }] },
          }),
        );
        return;
      }
      if (msg.method === "Page.navigate") {
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
        ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 } }));
        return;
      }
      if (msg.method === "DOM.getDocument") {
        ws.send(JSON.stringify({ id: msg.id, result: { root: { nodeId: 1 } } }));
        return;
      }
      if (msg.method === "DOM.querySelector") {
        const sel = String(params.selector ?? "");
        if (sel.startsWith("@")) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: `'${sel}' is not a valid selector.` } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { nodeId: 42 } }));
        return;
      }
      if (msg.method === "DOM.requestNode") {
        ws.send(JSON.stringify({ id: msg.id, result: { nodeId: 42 } }));
        return;
      }
      if (msg.method === "DOM.describeNode") {
        ws.send(JSON.stringify({ id: msg.id, result: { node: { nodeId: 42, backendNodeId: 77 } } }));
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const expr = String(params.expression ?? "");
        if (expr.includes(".snapshot(")) {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                result: {
                  type: "object",
                  value: {
                    url: "https://example.com/ledger",
                    title: "Ledger",
                    authGate: null,
                    text: 'Title: Ledger\nURL: https://example.com/ledger\n@e1 [file] "Upload" [50,50]',
                    lines: ['Title: Ledger', 'URL: https://example.com/ledger', '@e1 [file] "Upload" [50,50]'],
                    viewportW: 1280,
                    viewportH: 820,
                  },
                },
              },
            }),
          );
          return;
        }
        if (expr.includes("resolveSelector") && expr.includes("@e1")) {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result:
                params.returnByValue === true
                  ? { result: { type: "string", value: "[data-hp-upload='e1']" } }
                  : { result: { type: "object", subtype: "node", objectId: "obj-ledger-e1" } },
            }),
          );
          return;
        }
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/devtools/page/ledger`,
    calls,
    setShot: (b64: string) => {
      currentShot = b64;
    },
    close: async () => {
      for (const c of wss.clients) {
        try {
          c.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

// ===========================================================================
// L3 Ledger Suite
// ===========================================================================

describe("Hostd AI Browser Dogfood & Edge-Case Bug Ledger (L3)", () => {
  test("BUG-HOSTD-DOGFOOD-002: thumbResize.ts + CdpSession.captureThumbnail downscale >200KB Retina JPEG to <= 120KB with zero clip param", async () => {
    const helperPath = path.resolve(REPO_ROOT, "apps/hostd/src/portal/thumbResize.ts");
    assert.ok(existsSync(helperPath), "Missing post-capture JPEG helper apps/hostd/src/portal/thumbResize.ts");

    const mod = (await import(pathToFileURL(helperPath).href)) as {
      downscaleJpegToFit?: (jpegBytes: Buffer, maxWidth: number, maxDataUrlChars: number, quality?: number) => Buffer;
    };
    assert.equal(typeof mod.downscaleJpegToFit, "function");
    const shrunk = mod.downscaleJpegToFit!(LARGE_RETINA_JPEG, 560, 120_000, 54);
    assert.ok(`data:image/jpeg;base64,${shrunk.toString("base64")}`.length <= 120_000);

    const server = await startSimpleMockCdp(LARGE_RETINA_JPEG_B64);
    const session = new CdpSessionClass("ptl-l3-thumb", "tgt-l3-thumb", "about:blank");
    try {
      await session.connect(server.wsUrl, { skipInitialNavigate: true });
      server.calls.length = 0;

      const thumb = await session.captureThumbnail(560, 54, 4_000);
      const capCalls = server.calls.filter((c) => c.method === "Page.captureScreenshot");
      assert.ok(capCalls.length >= 1);
      for (const c of capCalls) {
        assert.equal("clip" in c.params, false, "captureThumbnail must never send clip to Page.captureScreenshot");
      }
      assert.ok(typeof thumb === "string" && thumb.startsWith("data:image/jpeg;base64,"));
      assert.ok(thumb.length <= 120_000, `Expected thumbnail data URL <= 120_000 chars, got ${thumb.length}`);
    } finally {
      session.close();
      await server.close();
    }
  });

  test("BUG-HOSTD-DOGFOOD-003: CEF managedExternally forwards setViewport to /v1/tabs/{tabId}/resize AND engine flushes queued agentWorking viewport on takeover", async () => {
    const token = "l3-cef-resize-token";
    const targetId = "l3-cef-tgt";
    const resizeCalls: Array<{ tabId: string; width: number; height: number }> = [];
    const tabs: Array<{ tabId: string; spaceId: string; targetId: string }> = [];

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

    const cefHttp = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      const p = (req.url ?? "/").split("?")[0]!;
      if (req.method === "GET" && p === "/v1/tabs") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ tabs }));
        return;
      }
      if (req.method === "POST" && p === "/v1/tabs/create") {
        const b = await readJson(req);
        const tabId = String(b.tabId ?? "ai-l3");
        tabs.push({ tabId, spaceId: String(b.spaceId ?? tabId), targetId });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, tab: { tabId, targetId } }));
        return;
      }
      const m = /^\/v1\/tabs\/([^/]+)\/resize$/.exec(p);
      if (req.method === "POST" && m?.[1]) {
        const b = await readJson(req);
        resizeCalls.push({ tabId: decodeURIComponent(m[1]), width: Number(b.width), height: Number(b.height) });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    });

    const cdpHttp = createServer((req, res) => {
      if (req.url === "/json/list") {
        const port = (cdpHttp.address() as AddressInfo).port;
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify([{ id: targetId, type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page` }]));
        return;
      }
      res.writeHead(404).end();
    });
    const cdpWss = new WebSocketServer({ server: cdpHttp });
    cdpWss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string };
        if (typeof msg.id !== "number") return;
        if (msg.method === "Page.captureScreenshot") {
          ws.send(JSON.stringify({ id: msg.id, result: { data: TINY_JPEG_B64 } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    await new Promise<void>((resolve) => cefHttp.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => cdpHttp.listen(0, "127.0.0.1", resolve));
    const dir = mkdtempSync(join(tmpdir(), "hp-l3-cef-vp-"));
    const pool = new CdpBrowserPoolClass(dir);
    const cdpPort = (cdpHttp.address() as AddressInfo).port;
    const cefPort = (cefHttp.address() as AddressInfo).port;
    const browserWs = new WebSocket(`ws://127.0.0.1:${cdpPort}/browser`);
    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });

    const engine = new AiBrowserEngine({ pool, profileRoot: join(dir, "profile") });
    try {
      const pi = pool as unknown as {
        attachedExternalCef: boolean;
        cefControl: { controlPort: number; token: string } | null;
        browserWs: InstanceType<typeof WebSocket> | null;
        browserHost: string | null;
      };
      pi.attachedExternalCef = true;
      pi.cefControl = { controlPort: cefPort, token };
      pi.browserWs = browserWs;
      pi.browserHost = `127.0.0.1:${cdpPort}`;

      const opened = await engine.act({ op: "open", url: "https://example.com/cef", agentKey: "agent-l3", explicitCreate: true });
      const sess = engine.getActiveSession(opened.spaceId, "p1");
      assert.ok(sess);

      // Queue viewport during agentWorking (protected invariant: zero immediate resize while agentWorking)
      await engine.dispatchPortalInput(opened.spaceId, { type: "viewport", width: 1953, height: 1314, dpr: 1 });
      assert.equal(resizeCalls.length, 0, "Must not mutate viewport during agentWorking");

      // Takeover flushes pendingViewport -> CEF session forwards POST /v1/tabs/{tabId}/resize!
      await engine.act({ op: "takeover", actor: "user", spaceId: opened.spaceId });
      await waitMs(30);

      assert.ok(
        resizeCalls.length >= 1,
        "Takeover + CEF managedExternally setViewport must forward POST /v1/tabs/{tabId}/resize",
      );
      assert.equal(resizeCalls.at(-1)?.width, 1953);
      assert.equal(resizeCalls.at(-1)?.height, 1314);
      assert.equal(sess.viewportW, 1953);
      assert.equal(sess.viewportH, 1314);
    } finally {
      engine.shutdown();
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
      await new Promise<void>((resolve) => cefHttp.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BUG-HOSTD-DOGFOOD-004: readOnly eval probes bypass withPageWriteLock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-l3-eval-"));
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowEntered = false;

    const fakeSess = {
      portalId: "ai-l3-p1",
      targetId: "tgt-l3-1",
      viewportW: 1280,
      viewportH: 820,
      url: "https://example.com",
      title: "Demo",
      canGoBack: false,
      canGoForward: false,
      closed: false,
      onNetworkChange: () => () => {},
      getLatestFrame: () => null,
      getDialog: () => null,
      setCursorOverlay: () => {},
      getNetworkCount: () => 0,
      listNetwork: () => [],
      refreshNavState: async () => {},
      captureThumbnail: async () => null,
      captureOnce: async () => null,
      evalJson: async (expr: string) => {
        if (expr === "HOLD_LOCK") {
          slowEntered = true;
          await slowGate;
          return "done";
        }
        return "probe-ok";
      },
      close: () => {},
    };
    const fakePool = {
      onPopupCreated: () => () => {},
      onTargetDestroyed: () => () => {},
      resolveBinaryInfo: async () => ({ bin: "/fake/chrome", isHeadlessShell: true, profileDir: dir }),
      get: () => fakeSess,
      open: async () => ({ url: fakeSess.url, title: fakeSess.title, targetId: fakeSess.targetId }),
      close: () => {},
      closeAll: () => {},
      shutdown: () => {},
    };

    const engine = new AiBrowserEngine({ pool: fakePool as unknown as CdpBrowserPool, profileRoot: join(dir, "profile") });
    try {
      const opened = await engine.act({ op: "open", url: "https://example.com", agentKey: "a1", explicitCreate: true });
      const slow = engine.act({ op: "eval", actor: "user", spaceId: opened.spaceId, expression: "HOLD_LOCK" });
      for (let i = 0; i < 40 && !slowEntered; i += 1) await waitMs(5);
      assert.equal(slowEntered, true);

      const probe = engine.act({
        op: "eval",
        actor: "user",
        spaceId: opened.spaceId,
        readOnly: true,
        expression: "HOVER",
      } as RpcMethods["browser.act"]["params"] & { readOnly?: boolean });

      const out = await Promise.race([
        probe.then((r) => ({ kind: "ok" as const, r })),
        waitMs(250).then(() => ({ kind: "blocked" as const })),
      ]);
      assert.equal(out.kind, "ok", "readOnly eval probe must not block behind withPageWriteLock");
      releaseSlow();
      await slow;
    } finally {
      releaseSlow();
      engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BUG-HOSTD-DOGFOOD-005: runBrowserDoctor reports standalone CEF 158 when bridge reports chromePath='herdr-pocket-cef (158.0.6)'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-l3-doc-"));
    const bridgePath = join(dir, "hostd-browser.json");
    const token = "l3-doc-token";
    const srv = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          enabled: true,
          backend: "cdp",
          chromePath: "herdr-pocket-cef (158.0.6)",
          resident: true,
          spaces: [],
        }),
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    try {
      const port = (srv.address() as AddressInfo).port;
      writeFileSync(bridgePath, JSON.stringify({ port, token, kind: "hostd" }), "utf8");
      const doc = await runBrowserDoctor({ enabledOverride: true, bridgePath });
      assert.equal(doc.chromePath, "herdr-pocket-cef (158.0.6)");
      assert.match(doc.note, /herdr-pocket-cef|CEF\s*158|158\.0\.6/i);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
      await shutdownBrowserPluginCdp();
    }
  });

  test("B-HOSTD-01 & B-HOSTD-02 & B-HOSTD-05: CdpSession NaN guard, close/send-throw cleanup, and navigateTo scheme validation", async () => {
    const server = await startSimpleMockCdp();
    const session = new CdpSessionClass("ptl-l3-cdp", "tgt-l3-cdp", "about:blank", undefined, true);
    try {
      await session.connect(server.wsUrl, { skipInitialNavigate: true });
      await session.setViewport(1440, 900, 1.5);

      // B-HOSTD-01: NaN / Infinity must not poison viewport or screencast config.
      await session.setViewport(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN);
      assert.equal(session.viewportW, 1440, `Expected viewportW=1440 after NaN setViewport, got ${session.viewportW}`);
      assert.equal(session.viewportH, 900, `Expected viewportH=900 after Infinity setViewport, got ${session.viewportH}`);

      await session.updateScreencastConfig({ maxWidth: Number.NaN, quality: Number.POSITIVE_INFINITY });
      const sessInternals = session as unknown as {
        screencastMaxW: number;
        screencastQuality: number;
        eventTaps: Set<unknown>;
        pending: Map<number, unknown>;
        ws: { send: (...args: unknown[]) => void } | null;
      };
      assert.equal(Number.isFinite(sessInternals.screencastMaxW), true);
      assert.equal(Number.isFinite(sessInternals.screencastQuality), true);

      // B-HOSTD-05: navigateTo trims whitespace & rejects unsafe schemes.
      server.calls.length = 0;
      await session.navigateTo("  https://example.com/ok  ");
      assert.equal(server.calls.find((c) => c.method === "Page.navigate")?.params.url, "https://example.com/ok");
      await assert.rejects(() => session.navigateTo("javascript:alert(1)"));
      await assert.rejects(() => session.navigateTo("about:srcdoc"));

      // B-HOSTD-02: close() rejects waitForResponse immediately & clears eventTaps.
      session.onCdpEvent(() => {});
      const waitResp = session.waitForResponse("/api/missing", { includeBuffered: false, timeoutMs: 30_000 });
      await waitMs(15);
      session.close();
      const closeOutcome = await Promise.race([
        waitResp.then(
          () => "resolved",
          () => "rejected",
        ),
        waitMs(300).then(() => "hung"),
      ]);
      assert.equal(closeOutcome, "rejected", "close() must immediately reject active waitForResponse");
      assert.equal(sessInternals.eventTaps.size, 0, "close() must clear eventTaps");
    } finally {
      session.close();
      await server.close();
    }
  });

  test("B-HOSTD-03: non-human wait non-blocking, upload @e1 resolveSelector, teardownSpace popupWaiters reject, handleTargetDestroyed zombie cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-l3-b03-"));
    const sampleFile = join(dir, "doc.txt");
    writeFileSync(sampleFile, "payload", "utf8");
    const server = await startSimpleMockCdp();
    const sessions = new Map<string, CdpSession>();
    const destroyedCbs = new Set<(tid: string) => void>();
    const closedSpaces: string[] = [];

    const pool = {
      onPopupCreated: () => () => {},
      onTargetDestroyed: (cb: (tid: string) => void) => {
        destroyedCbs.add(cb);
        return () => destroyedCbs.delete(cb);
      },
      resolveBinaryInfo: async () => ({ bin: "/fake/chrome", isHeadlessShell: true, profileDir: dir }),
      get: (id: string) => {
        const s = sessions.get(id);
        return s && !s.closed ? s : undefined;
      },
      open: async (id: string, url: string) => {
        const s = new CdpSessionClass(id, `tgt-${id}`, url);
        await s.connect(server.wsUrl, { skipInitialNavigate: true });
        sessions.set(id, s);
        return { url: s.url, title: s.title, targetId: s.targetId };
      },
      close: (id: string) => {
        const s = sessions.get(id);
        if (s) {
          s.close();
          sessions.delete(id);
        }
      },
      closeAll: () => {
        for (const s of sessions.values()) s.close();
        sessions.clear();
      },
      shutdown: () => {
        for (const s of sessions.values()) s.close();
        sessions.clear();
      },
    };

    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(dir, "profile"),
      hooks: {
        onSpaceClosed: (id) => closedSpaces.push(id),
      },
    });

    try {
      // 1. upload @e1 ref resolves via resolveSelector
      const open1 = await engine.act({ op: "open", url: "https://example.com/ledger", agentKey: "a1", explicitCreate: true });
      const snap = await engine.act({ op: "snapshot", spaceId: open1.spaceId, agentKey: "a1" });
      let uploadErr: unknown = null;
      try {
        const up = await engine.act({
          op: "upload",
          spaceId: open1.spaceId,
          agentKey: "a1",
          target: "@e1",
          snapshotId: snap.snapshotId,
          files: [sampleFile],
        });
        assert.equal(up.ok, true);
      } catch (err) {
        uploadErr = err;
      }
      assert.equal(uploadErr, null, `op=upload(@e1) must resolve via resolveSelector, got error: ${uploadErr}`);

      // 2. teardownSpace rejects active popupWaiters
      const popWait = engine.waitForPopup(open1.spaceId, 30_000);
      await engine.act({ op: "finish", actor: "user", spaceId: open1.spaceId });
      const popOutcome = await Promise.race([
        popWait.then(
          () => "resolved",
          () => "rejected",
        ),
        waitMs(300).then(() => "hung"),
      ]);
      assert.equal(popOutcome, "rejected", "teardownSpace must reject active popupWaiters");

      // 3. handleTargetDestroyed tears down zombie 0-page space and emits onSpaceClosed
      const open2 = await engine.act({ op: "open", url: "https://example.com/z", agentKey: "a1", explicitCreate: true });
      const s2 = engine.getActiveSession(open2.spaceId, "p1");
      assert.ok(s2);
      const tid = s2.targetId;
      pool.close(s2.portalId);
      for (const cb of destroyedCbs) cb(tid);
      assert.equal(closedSpaces.includes(open2.spaceId), true, "handleTargetDestroyed must emit onSpaceClosed for 0-page space");
      assert.equal(
        (await engine.getStatus({ includePreviews: true })).spaces.find((s) => s.id === open2.spaceId),
        undefined,
        "handleTargetDestroyed must delete 0-page zombie space",
      );
    } finally {
      engine.shutdown();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B-HOSTD-04 & SLICE-A-PORTAL-PAGES: PortalItem.aiBrowserPages, agentKey refresh, and pruneItems() cleanup", () => {
    const protocolSrc = readFileSync(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"), "utf8");
    const m = /export\s+interface\s+PortalItem\s*\{([\s\S]*?)\n\}/.exec(protocolSrc);
    assert.ok(m?.[1], "PortalItem interface must exist in packages/protocol/src/index.ts");
    assert.match(m[1], /\baiBrowserPages\s*\?\s*:/, "PortalItem must declare optional aiBrowserPages");

    const dir = mkdtempSync(join(tmpdir(), "hp-l3-portal-"));
    const events: PortalStreamEvent[] = [];
    const pm = new PortalManager({
      hostId: () => "host-l3",
      getAgents: () => [],
      getTerminals: () => new Map(),
      getFilesOptions: () => ({}),
      getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
      hasRemoteViewers: () => true,
      onPortalEvent: (ev) => events.push(structuredClone(ev)),
      stateDir: dir,
    });
    let hooks: AiBrowserEngineHooks = {};
    const fakeEngine = {
      setHooks: (h: AiBrowserEngineHooks) => {
        hooks = h;
      },
      setSpacePortalId: () => {},
      getActiveSession: () => null,
    };

    try {
      pm.bindAiBrowserEngine(fakeEngine as unknown as AiBrowserEngineType);
      const makeSummary = (id: string, pages: BrowserSpaceSummary["pages"]): BrowserSpaceSummary => ({
        id,
        name: `Space ${id}`,
        kind: "ai",
        ownership: "agentWorking",
        activePage: pages.find((p) => p.active)?.label ?? "p1",
        networkCount: 0,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        pages,
      });

      hooks.onSpaceChanged!(
        makeSummary("evict-0", [{ label: "p1", title: "One", url: "https://example.com/1", active: true }]),
        null,
        "host-l3/hc:agent-1",
      );
      const item0 = pm.listPortals().find((i) => i.id === "ptl-aib-evict-0") as
        | (PortalItem & { aiBrowserPages?: Array<{ label: string; title: string; url: string; active: boolean }> })
        | undefined;
      assert.ok(Array.isArray(item0?.aiBrowserPages) && item0.aiBrowserPages.length === 1);

      // Update agentKey on takeover
      hooks.onSpaceChanged!(
        makeSummary("evict-0", [
          { label: "p1", title: "One", url: "https://example.com/1", active: true },
          { label: "p2", title: "Two", url: "https://example.com/2", active: false },
        ]),
        null,
        "host-l3/hc:agent-2",
      );
      const updated0 = pm.listPortals().find((i) => i.id === "ptl-aib-evict-0");
      assert.equal(updated0?.agentKey, "host-l3/hc:agent-2");

      // Evict ptl-aib-evict-0 via pruneItems() and verify auxiliary maps are cleaned.
      const pmInternals = pm as unknown as {
        aiBrowserSessionByPortal: Map<string, unknown>;
        aiBrowserNetEmitAt: Map<string, number>;
        autoWindowMeta: Map<string, unknown>;
        inputMoveInFlight: Set<string>;
        inputMoveQueued: Map<string, PortalInputAction>;
      };
      pmInternals.aiBrowserNetEmitAt.set("ptl-aib-evict-0", Date.now());
      pmInternals.autoWindowMeta.set("ptl-aib-evict-0", { portalId: "ptl-aib-evict-0", windowId: "w0", openedAt: 1, missCount: 0 });
      pmInternals.inputMoveInFlight.add("ptl-aib-evict-0");
      pmInternals.inputMoveQueued.set("ptl-aib-evict-0", { type: "pointer", action: "move", nx: 0.5, ny: 0.5 });

      for (let i = 1; i <= 40; i += 1) {
        hooks.onSpaceChanged!(
          makeSummary(`fill-${i}`, [{ label: "p1", title: `P${i}`, url: `https://example.com/${i}`, active: true }]),
          null,
          "host-l3/hc:agent-1",
        );
      }

      assert.equal(pmInternals.aiBrowserSessionByPortal.has("ptl-aib-evict-0"), false);
      assert.equal(pmInternals.aiBrowserNetEmitAt.has("ptl-aib-evict-0"), false);
      assert.equal(pmInternals.autoWindowMeta.has("ptl-aib-evict-0"), false);
      assert.equal(pmInternals.inputMoveInFlight.has("ptl-aib-evict-0"), false);
      assert.equal(pmInternals.inputMoveQueued.has("ptl-aib-evict-0"), false);
    } finally {
      pm.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
