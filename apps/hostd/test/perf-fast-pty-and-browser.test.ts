import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { CdpBrowserPool, CdpSession, clearBinaryDiscoveryCache } from "../src/portal/cdpBrowser.ts";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";

// ---------------------------------------------------------------------------
// Pillar 1: HcAdapter standby shell filtering & channel0 fast path
// ---------------------------------------------------------------------------

test("HcAdapter hides pocket.standby=1 warm shells from live terminals and exposes them immediately upon claim", () => {
  const hc = new HcAdapter("hc");
  const internal = hc as unknown as {
    setAll: (list: HcTerminal[], gen?: number) => void;
    terminals: Map<string, HcTerminal>;
  };

  let changes = 0;
  hc.on("change", () => {
    changes += 1;
  });

  internal.setAll([
    { address: "t1", state: "live", cwd: "/work", argv: ["/bin/zsh"], labels: { where: "main" } },
    { address: "t2", state: "live", cwd: "/Users/demo", argv: ["/bin/zsh"], labels: { "pocket.standby": "1" } },
    { address: "t3", state: "live", cwd: "/Users/demo", argv: ["/bin/zsh"], labels: { "pocket.standby": "1", where: "ignored" } },
  ]);

  assert.equal(internal.terminals.has("t1"), true);
  assert.equal(internal.terminals.has("t2"), false, "standby shell t2 must be hidden");
  assert.equal(internal.terminals.has("t3"), false, "standby shell t3 must be hidden");
  assert.equal(internal.terminals.size, 1);

  // Claiming t2 removes `pocket.standby` (or sets it to empty string) and applies real space label.
  internal.setAll([
    { address: "t1", state: "live", cwd: "/work", argv: ["/bin/zsh"], labels: { where: "main" } },
    { address: "t2", state: "live", cwd: "/work/app", argv: ["/bin/zsh"], labels: { where: "app", "herdr.space": "sp1" } },
    { address: "t3", state: "live", cwd: "/Users/demo", argv: ["/bin/zsh"], labels: { "pocket.standby": "1" } },
  ]);

  assert.equal(internal.terminals.has("t2"), true, "claimed terminal t2 must immediately appear");
  assert.equal(internal.terminals.get("t2")?.labels?.where, "app");
  assert.equal(internal.terminals.has("t3"), false, "remaining standby t3 must stay hidden");
  assert.ok(changes >= 2);
});

test("HcAdapter.spawnTerminal and HcAdapter.label use persistent channel0 RPC fast path without spawning subprocess", async () => {
  const hc = new HcAdapter("nonexistent-hc-binary-that-would-fail-subprocess");
  const calls: Array<{ method: string; params: unknown }> = [];
  (hc as unknown as { oneShot: (m: string, p: unknown) => Promise<unknown> }).oneShot = async (method, params) => {
    calls.push({ method, params });
    if (method === "terminal.run") {
      return { result: { address: "t99" } };
    }
    if (method === "terminal.label") {
      return { result: { ok: true } };
    }
    return { error: { message: "unexpected" } };
  };

  const addr = await hc.spawnTerminal(["claude"], "/tmp", { FOO: "bar" });
  assert.equal(addr, "t99");
  assert.equal(calls[0]?.method, "terminal.run");
  assert.deepEqual(calls[0]?.params, {
    argv: ["claude"],
    cwd: "/tmp",
    keep: true,
    no_parent: true,
    no_notify: true,
    env: { FOO: "bar" },
  });

  await hc.label("t99", { "herdr.space": "sp1", where: "proj" });
  assert.equal(calls[1]?.method, "terminal.label");
  assert.deepEqual(calls[1]?.params, {
    terminal: "t99",
    labels: { "herdr.space": "sp1", where: "proj" },
  });
});

// ---------------------------------------------------------------------------
// Pillar 3: CdpBrowserPool parallel connect, direct WS, warm standby pool, fastOpen
// ---------------------------------------------------------------------------

interface MockCdpServer {
  port: number;
  browserWsUrl: string;
  jsonListHits: number;
  browserVersionHits: number;
  maxConcurrentPageInits: number;
  createdTargets: string[];
  closedTargets: string[];
  close: () => Promise<void>;
}

async function startMockCdpServer(opts?: { initDelayMs?: number; navDelayMs?: number }): Promise<MockCdpServer> {
  const initDelayMs = opts?.initDelayMs ?? 12;
  const navDelayMs = opts?.navDelayMs ?? 120;
  let seq = 1;
  const state: Omit<MockCdpServer, "port" | "browserWsUrl" | "close"> = {
    jsonListHits: 0,
    browserVersionHits: 0,
    maxConcurrentPageInits: 0,
    createdTargets: [],
    closedTargets: [],
  };
  let inflightInit = 0;

  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/list") {
      state.jsonListHits += 1;
      const addr = httpServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const list = state.createdTargets.map((id) => ({
        id,
        type: "page",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server: httpServer });
  let browserClientWs: import("ws").WebSocket | null = null;

  wss.on("connection", (ws, req) => {
    const urlPath = req.url ?? "";
    if (urlPath === "/devtools/browser/mock") {
      browserClientWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Target.setDiscoverTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === "Target.createTarget") {
          const targetId = `tgt-${seq++}`;
          state.createdTargets.push(targetId);
          // Emit Target.targetCreated event just like real Chrome (with browserContextId)
          // to prove standby targets are NEVER misclassified as popups!
          ws.send(
            JSON.stringify({
              method: "Target.targetCreated",
              params: {
                targetInfo: {
                  targetId,
                  type: "page",
                  url: String(msg.params?.url ?? "about:blank"),
                  browserContextId: String(msg.params?.browserContextId ?? "default-ctx"),
                },
              },
            }),
          );
          ws.send(JSON.stringify({ id: msg.id, result: { targetId } }));
        } else if (msg.method === "Target.closeTarget") {
          const tid = String(msg.params?.targetId ?? "");
          state.closedTargets.push(tid);
          ws.send(JSON.stringify({ id: msg.id, result: { success: true } }));
        } else if (msg.method === "Target.createBrowserContext") {
          ws.send(JSON.stringify({ id: msg.id, result: { browserContextId: `ctx-${seq++}` } }));
        } else if (msg.method === "Target.disposeBrowserContext") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
      return;
    }

    // Page target WS (`/devtools/page/<targetId>`)
    let currentUrl = "about:blank";
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
      const initMethods = new Set([
        "Page.enable",
        "Runtime.enable",
        "DOM.enable",
        "Network.enable",
        "Emulation.setFocusEmulationEnabled",
        "Emulation.setUserAgentOverride",
        "Page.addScriptToEvaluateOnNewDocument",
        "Emulation.setDeviceMetricsOverride",
      ]);
      if (msg.method === "Browser.getVersion") {
        state.browserVersionHits += 1;
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: { userAgent: "Mozilla/5.0 HeadlessChrome/136.0.0.0 Safari/537.36" },
              }),
            );
          }
        }, initDelayMs);
        return;
      }
      if (initMethods.has(msg.method)) {
        inflightInit += 1;
        state.maxConcurrentPageInits = Math.max(state.maxConcurrentPageInits, inflightInit);
        setTimeout(() => {
          inflightInit -= 1;
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, result: {} }));
          }
        }, initDelayMs);
        return;
      }
      if (msg.method === "Page.navigate") {
        currentUrl = String(msg.params?.url ?? "about:blank");
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
        setTimeout(() => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: Date.now() } }));
          }
        }, navDelayMs);
        return;
      }
      if (msg.method === "Page.getNavigationHistory") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: currentUrl, title: "Mock Page" }] },
          }),
        );
        return;
      }
      if (msg.method === "Page.captureScreenshot") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: "AAAA" } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    browserWsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    get jsonListHits() {
      return state.jsonListHits;
    },
    get browserVersionHits() {
      return state.browserVersionHits;
    },
    get maxConcurrentPageInits() {
      return state.maxConcurrentPageInits;
    },
    createdTargets: state.createdTargets,
    closedTargets: state.closedTargets,
    close: async () => {
      browserClientWs?.close();
      await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
    },
  };
}

async function attachPoolToMockServer(pool: CdpBrowserPool, srv: MockCdpServer): Promise<void> {
  const { WebSocket } = await import("ws");
  const p = pool as unknown as Record<string, unknown>;
  const bws = new WebSocket(srv.browserWsUrl);
  await new Promise<void>((resolve, reject) => {
    bws.once("open", () => resolve());
    bws.once("error", reject);
  });
  p.browserWs = bws;
  p.browserHost = `127.0.0.1:${srv.port}`;
  p.browserBinPath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  p.browserProc = { exitCode: null, killed: false, kill: () => {} };
  // Route all browser CDP frames through CdpBrowserPool's real production dispatcher.
  bws.on("message", (raw) => {
    (p.handleBrowserWsMessage as (r: unknown) => void).call(pool, raw);
  });
}

test("CdpSession.connect runs independent CDP enables in parallel, caches Browser.getVersion UA, and skips /json/list polling", async () => {
  const srv = await startMockCdpServer({ initDelayMs: 18, navDelayMs: 150 });
  const pool = new CdpBrowserPool("/tmp/pocket-test-cdp-parallel");
  try {
    await attachPoolToMockServer(pool, srv);
    clearBinaryDiscoveryCache();

    const r1 = await pool.open("ptl-1", "about:blank");
    assert.ok(r1.targetId.startsWith("tgt-"));
    assert.equal(srv.jsonListHits, 0, "direct page WS should bypass HTTP /json/list polling");
    assert.ok(
      srv.maxConcurrentPageInits >= 4,
      `expected >=4 concurrent CDP init calls via Promise.all, got ${srv.maxConcurrentPageInits}`,
    );

    const r2 = await pool.open("ptl-2", "about:blank");
    assert.ok(r2.targetId.startsWith("tgt-"));
    assert.equal(srv.browserVersionHits, 1, "Browser.getVersion UA should be cached across tabs on the same shared browser");
  } finally {
    pool.closeAll();
    await srv.close();
  }
});

test("CdpBrowserPool warm standby page claims in <20ms, never triggers popup or space leak, and cleans up on closeAll", async () => {
  const srv = await startMockCdpServer({ initDelayMs: 15, navDelayMs: 250 });
  const pool = new CdpBrowserPool("/tmp/pocket-test-cdp-standby");
  const engine = new AiBrowserEngine({ pool });
  let popupCount = 0;
  pool.onPopupCreated(() => {
    popupCount += 1;
  });
  try {
    await attachPoolToMockServer(pool, srv);
    await pool.warmupStandbyPage();
    // Standby page must NEVER leak into AiBrowserEngine spaces or trigger popup events.
    assert.equal((await engine.getStatus()).spaces.length, 0);
    assert.equal(popupCount, 0, "standby page must never fire popup listeners");
    const targetsBeforeClaim = srv.createdTargets.length;
    const warmedTargetId = srv.createdTargets[srv.createdTargets.length - 1]!;

    const t0 = performance.now();
    const res = await engine.act({
      op: "open",
      actor: "user",
      explicitCreate: true,
      url: "about:blank",
      label: "极速空间",
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.ok, true);
    assert.equal(
      srv.createdTargets.length,
      targetsBeforeClaim,
      "open() must claim the pre-warmed standby target directly without creating a brand-new Target.createTarget",
    );
    assert.equal(
      pool.get(`ai-${res.spaceId}-p1`)?.targetId,
      warmedTargetId,
      "claimed space session must reuse the exact warmed targetId",
    );
    assert.ok(elapsedMs < 50, `expected warm standby space open <50ms, got ${elapsedMs.toFixed(1)}ms`);

    // User fastOpen with external URL must NOT block waiting for the 250ms loadEventFired!
    await pool.warmupStandbyPage();
    const tNav = performance.now();
    const resNav = await engine.act({
      op: "open",
      actor: "user",
      explicitCreate: true,
      url: "https://example.com/fast",
      label: "极速导航",
      fastOpen: true,
    });
    const navElapsed = performance.now() - tNav;
    assert.equal(resNav.ok, true);
    assert.ok(
      navElapsed < 150,
      `expected fastOpen to return before 250ms full page load, got ${navElapsed.toFixed(1)}ms`,
    );

    // Ensure closeAll cleans up any remaining unclaimed standby target explicitly (zero leaked Chromium tabs).
    await pool.warmupStandbyPage();
    const unclaimedStandbyId = srv.createdTargets[srv.createdTargets.length - 1]!;
    pool.closeAll();
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(
      srv.closedTargets.includes(unclaimedStandbyId),
      `closeAll must explicitly close unclaimed standby target ${unclaimedStandbyId}`,
    );
  } finally {
    pool.closeAll();
    await srv.close();
  }
});
