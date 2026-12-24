/**
 * Permanent P0 regression + Real Headless Chrome UI acceptance suite for TICK-B15 Track 3
 * (`TICK-B15-ACP-MODEL-CATALOG-INSTANT-SWR`).
 *
 * Verifies:
 * 1. Desktop & Mobile client SWR caches NEVER poison the 60s normal cache with empty `models: []`
 *    or `harnesses: []`, guard transient empty retries only for `ACP_CLIENT_EMPTY_RETRY_MS` (2s),
 *    preserve existing non-empty caches on failure/empty responses, and push live updates via
 *    `subscribeAcpCatalogCache`.
 * 2. Real Vite + Headless Chrome (Light & Dark themes) verifies `AssistantUnifiedModelPopover`:
 *    - Never stays trapped on 「正在检测…」 when cached models exist or after an initial `[]` timeout;
 *    - Immediately renders cached Antigravity models + subtle refresh icon while background scanning runs;
 *    - Live-updates open popover via `subscribeAcpCatalogCache` to show `Gemini Neon`, `Gemini Carbon`,
 *      `Gemini Hydrogen`, and `Claude Opus 5.5` with zero need to close/reopen;
 *    - Passes strict 0-clipping, 0-occlusion (`elementFromPoint`), real model click state transition,
 *      0 console errors, and 0 uncaught page errors in BOTH Light and Dark themes!
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import type { AcpHarnessInfoView, AcpModelOptionView } from "@herdr-pocket/protocol";
import {
  ACP_CLIENT_EMPTY_RETRY_MS,
  ACP_CLIENT_FASTSCAN_SWR_FRESH_MS,
  ACP_CLIENT_SWR_FRESH_MS,
  clearAcpDiscoveryCache,
  fetchAcpHarnesses,
  fetchAcpModels,
  getAcpCatalogClearGen,
  getCachedAcpHarnesses,
  getCachedAcpModelsMap,
  subscribeAcpCatalogCache,
} from "../src/lib/assistant.ts";
import { settingsStore } from "../src/lib/store.ts";
import {
  createMobileAcpCatalogClient,
  MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES,
} from "../../mobile/src/lib/acpCatalogClient.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
/** Max wait (ms) for Chrome's graceful CDP `Browser.close` before forcing teardown. */
const BROWSER_GRACEFUL_CLOSE_TIMEOUT_MS = 1_500;

const ANTIGRAVITY_LIVE_MODELS: AcpModelOptionView[] = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high", "xhigh"] },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
  ...Array.from({ length: 24 }, (_, i) => ({
    id: `agy-model-${i + 5}`,
    label: `Antigravity Model ${i + 5}`,
    thinkingLevels: ["low", "medium", "high"],
  })),
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("TICK-B15 Track 3: Client SWR empty-poison protection, live subscription & Real Chrome popover acceptance", () => {
  test("Desktop SWR cache never poisons 60s cache with empty [], preserves existing non-empty harnesses/models, allows retry after ACP_CLIENT_EMPTY_RETRY_MS, and notifies subscribers", async () => {
    assert.equal(ACP_CLIENT_EMPTY_RETRY_MS, 2_000);
    assert.equal(ACP_CLIENT_FASTSCAN_SWR_FRESH_MS, 5_000);
    assert.equal(ACP_CLIENT_SWR_FRESH_MS, 60_000);

    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    const origServer = settingsStore.get().server;

    let fakeNow = 1_750_000_000_000;
    let modelFetches = 0;
    let harnessFetches = 0;
    let modelMode: "empty" | "full" | "throw" = "empty";
    let harnessMode: "fastscan" | "full" | "empty" = "fastscan";
    let notifyCount = 0;

    Date.now = () => fakeNow;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/assistant/acp/models")) {
        modelFetches += 1;
        if (modelMode === "throw") throw new Error("timeout");
        if (modelMode === "empty") return jsonResponse({ deviceId: "host-1", harness: "antigravity", models: [] });
        return jsonResponse({ deviceId: "host-1", harness: "antigravity", models: ANTIGRAVITY_LIVE_MODELS });
      }
      if (url.includes("/v1/assistant/acp/harnesses")) {
        harnessFetches += 1;
        if (harnessMode === "empty") return jsonResponse({ deviceId: "host-1", harnesses: [] });
        const harness: AcpHarnessInfoView = {
          id: "antigravity",
          label: "Antigravity",
          command: "agy",
          args: ["acp"],
          available: true,
          probeStatus: "installed",
          version: "1.9.0",
          supportsModelSelect: true,
          supportsSessionResume: true,
          ...(harnessMode === "full" ? { models: ANTIGRAVITY_LIVE_MODELS } : {}),
        };
        return jsonResponse({ deviceId: "host-1", harnesses: [harness] });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const unsub = subscribeAcpCatalogCache(() => {
      notifyCount += 1;
    });

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      clearAcpDiscoveryCache();
      notifyCount = 0;

      // 1. First timeout/empty response returns [] and MUST NOT poison the 60s normal cache!
      const m1 = await fetchAcpModels("antigravity", "host-1", false);
      assert.equal(m1.models.length, 0);
      assert.equal(modelFetches, 1);
      assert.equal(getCachedAcpModelsMap("host-1").antigravity, undefined, "empty [] MUST NEVER enter 60s models cache");

      // 2. Within ACP_CLIENT_EMPTY_RETRY_MS (1s < 2s): short retry guard avoids tight-loop spam
      fakeNow += 1_000;
      const mGuard = await fetchAcpModels("antigravity", "host-1", false);
      assert.equal(mGuard.models.length, 0);
      assert.equal(modelFetches, 1);

      // 3. Past ACP_CLIENT_EMPTY_RETRY_MS (2s): retry fires immediately and populates all 28 models + notifies!
      fakeNow += ACP_CLIENT_EMPTY_RETRY_MS;
      modelMode = "full";
      const m2 = await fetchAcpModels("antigravity", "host-1", false);
      assert.equal(modelFetches, 2, "must retry immediately once ACP_CLIENT_EMPTY_RETRY_MS elapses");
      assert.equal(m2.models.length, 28);
      assert.equal(getCachedAcpModelsMap("host-1").antigravity?.length, 28);
      assert.ok(notifyCount >= 1, "populating models must notify subscribeAcpCatalogCache listeners");

      // 4. Subsequent transient failure or empty [] MUST preserve existing 28 cached models!
      modelMode = "empty";
      const mRefreshEmpty = await fetchAcpModels("antigravity", "host-1", true);
      assert.equal(mRefreshEmpty.models.length, 28, "transient empty response must preserve existing non-empty cached models");
      modelMode = "throw";
      const mRefreshErr = await fetchAcpModels("antigravity", "host-1", true);
      assert.equal(mRefreshErr.models.length, 28, "transient error must preserve existing non-empty cached models");

      // 5. Harnesses SWR: background refresh notifies subscribers and empty [] NEVER wipes existing harnesses!
      clearAcpDiscoveryCache();
      notifyCount = 0;
      harnessMode = "fastscan";
      const h1 = await fetchAcpHarnesses("host-1", false);
      assert.equal(h1.harnesses.length, 1);
      assert.equal(harnessFetches, 1);
      assert.equal(notifyCount, 1);

      // Background SWR after 5s fastScan TTL populates all 28 models & broadcasts via subscribeAcpCatalogCache!
      fakeNow += ACP_CLIENT_FASTSCAN_SWR_FRESH_MS + 500;
      harnessMode = "full";
      await fetchAcpHarnesses("host-1", false);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(harnessFetches, 2);
      assert.equal(getCachedAcpHarnesses("host-1")[0]?.models?.length, 28);
      assert.equal(getCachedAcpModelsMap("host-1").antigravity?.length, 28);
      assert.ok(notifyCount >= 2, "background SWR completion must broadcast to subscribeAcpCatalogCache");

      // Transient empty harnesses response MUST NOT wipe cached harnesses!
      harnessMode = "empty";
      const hEmpty = await fetchAcpHarnesses("host-1", true);
      assert.equal(hEmpty.harnesses.length, 1);
      assert.equal(hEmpty.harnesses[0]?.models?.length, 28, "empty harnesses response must NEVER clobber existing cached harnesses");

      // 6. QA P0-4: refresh=true MUST NOT reuse an in-flight refresh=false promise; stale request settled after clearAcpDiscoveryCache() MUST NOT poison cache!
      clearAcpDiscoveryCache();
      let releaseSlowNormal!: () => void;
      let releaseSlowRefresh!: () => void;
      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("refresh=1")) {
          await new Promise<void>((r) => { releaseSlowRefresh = r; });
          return jsonResponse({ deviceId: "host-1", harness: "antigravity", models: ANTIGRAVITY_LIVE_MODELS });
        }
        await new Promise<void>((r) => { releaseSlowNormal = r; });
        return jsonResponse({ deviceId: "host-1", harness: "antigravity", models: [{ id: "stale-normal-model", label: "Stale Normal" }] });
      }) as typeof fetch;

      const pNormal = fetchAcpModels("antigravity", "host-1", false);
      const pForce = fetchAcpModels("antigravity", "host-1", true);
      assert.equal(seenUrls.length, 2, "refresh=true MUST launch a distinct network call instead of reusing in-flight refresh=false");
      assert.ok(seenUrls.some((u) => u.includes("refresh=1")));
      releaseSlowRefresh();
      await pForce;
      assert.equal(getCachedAcpModelsMap("host-1").antigravity?.length, 28);

      // Clear cache BEFORE pNormal settles -> pNormal MUST NOT write stale model back into cache!
      const genBeforeClear = getAcpCatalogClearGen();
      clearAcpDiscoveryCache();
      assert.ok(getAcpCatalogClearGen() > genBeforeClear);
      releaseSlowNormal();
      await pNormal;
      assert.equal(getCachedAcpModelsMap("host-1").antigravity, undefined, "stale request settled after clearAcpDiscoveryCache must NEVER repopulate cache");

      // 7. QA P0-5: switching server/deviceId in settingsStore immediately clears ACP cache & broadcasts!
      let switchNotified = 0;
      const unsubSwitch = subscribeAcpCatalogCache(() => { switchNotified += 1; });
      try {
        settingsStore.set({ server: "https://other.example.com" });
        assert.ok(switchNotified >= 1, "server switch must synchronously clear ACP cache and notify subscribers");
      } finally {
        unsubSwitch();
      }
    } finally {
      unsub();
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      settingsStore.set({ server: origServer });
      clearAcpDiscoveryCache();
    }
  });

  test("Mobile SWR catalog client maintains full parity: zero empty-poison, 2s retry guard, refresh isolation, clearGen fence, scope-key reset & mirrored modelsCache keys", async () => {
    assert.equal(MOBILE_ACP_MAX_EMPTY_AUTO_RETRIES, 3);
    const origDateNow = Date.now;
    let fakeNow = 1_750_000_000_000;
    Date.now = () => fakeNow;

    let failModels = true;
    let calls = 0;
    let pushes = 0;
    let pairingScope = "https://pocket.example.com::phone-1::gen1";
    let releaseSlowMobile: (() => void) | null = null;
    const mobileUrls: string[] = [];

    const mobileClient = createMobileAcpCatalogClient({
      getServer: () => "https://pocket.example.com",
      getScopeKey: () => pairingScope,
      isDemo: () => false,
      mockHarnesses: async () => ({ deviceId: "mock", harnesses: [] }),
      mockModels: async () => ({ deviceId: "mock", harness: "antigravity", models: [] }),
      requestApi: async <T>(reqPath: string): Promise<T> => {
        calls += 1;
        mobileUrls.push(reqPath);
        if (releaseSlowMobile && !reqPath.includes("refresh=1")) {
          const wait = new Promise<void>((r) => {
            const orig = releaseSlowMobile!;
            releaseSlowMobile = () => { orig(); r(); };
          });
          await wait;
          return { deviceId: "host-1", harness: "antigravity", models: [{ id: "stale-mobile", label: "Stale" }] } as T;
        }
        if (reqPath.includes("/models")) {
          if (failModels) return { deviceId: "host-1", harness: "antigravity", models: [] } as T;
          return { deviceId: "host-1", harness: "antigravity", models: ANTIGRAVITY_LIVE_MODELS } as T;
        }
        return {
          deviceId: "mac-resolved",
          harnesses: [{
            id: "antigravity",
            label: "Antigravity",
            command: "agy",
            args: ["acp"],
            available: true,
            probeStatus: "installed",
            supportsModelSelect: true,
            supportsSessionResume: true,
            models: ANTIGRAVITY_LIVE_MODELS,
          }],
        } as T;
      },
    });
    const unsub = mobileClient.subscribeAcpCatalogCache(() => { pushes += 1; });

    try {
      const r1 = await mobileClient.fetchAcpModels("antigravity", "host-1", false);
      assert.equal(r1.models.length, 0);
      assert.equal(mobileClient.getCachedAcpModelsMap("host-1").antigravity, undefined);
      assert.ok(mobileClient.getAcpModelsRetryAfterMs("antigravity", "host-1") > 0);

      // Guarded within 2s
      fakeNow += 1_000;
      await mobileClient.fetchAcpModels("antigravity", "host-1", false);
      assert.equal(calls, 1);

      // Retries after 2s -> populates & notifies
      fakeNow += ACP_CLIENT_EMPTY_RETRY_MS;
      failModels = false;
      const r2 = await mobileClient.fetchAcpModels("antigravity", "host-1", false);
      assert.equal(calls, 2);
      assert.equal(r2.models.length, 28);
      assert.equal(pushes, 1);

      // Subsequent empty response preserves non-empty 28 models
      failModels = true;
      const r3 = await mobileClient.fetchAcpModels("antigravity", "host-1", true);
      assert.equal(r3.models.length, 28);

      // Product P1-3: fetchAcpHarnesses(undefined) returning deviceId="mac-resolved" mirrors models under BOTH __auto__ AND mac-resolved!
      mobileClient.clearAcpDiscoveryCache();
      await mobileClient.fetchAcpHarnesses(undefined, false);
      assert.equal(mobileClient.getCachedAcpModelsMap(undefined).antigravity?.length, 28);
      assert.equal(mobileClient.getCachedAcpModelsMap("mac-resolved").antigravity?.length, 28, "Mobile must mirror modelsCache under mergedRes.deviceId");

      // QA P0-4: refresh=true bypasses in-flight refresh=false AND clearGen blocks stale write-back!
      mobileClient.clearAcpDiscoveryCache();
      failModels = false;
      releaseSlowMobile = () => {};
      const slowNormal = mobileClient.fetchAcpModels("antigravity", "host-1", false);
      const fastForce = mobileClient.fetchAcpModels("antigravity", "host-1", true);
      await fastForce;
      assert.equal(mobileClient.getCachedAcpModelsMap("host-1").antigravity?.length, 28);
      mobileClient.clearAcpDiscoveryCache();
      const releaseFn = releaseSlowMobile;
      releaseSlowMobile = null;
      releaseFn?.();
      await slowNormal;
      assert.equal(mobileClient.getCachedAcpModelsMap("host-1").antigravity, undefined, "stale mobile response after clear must not repopulate cache");

      // QA P0-5: pairing/token scope change clears cache & notifies subscribers!
      await mobileClient.fetchAcpHarnesses("host-1", false);
      assert.equal(mobileClient.getCachedAcpHarnesses("host-1").length, 1);
      const pushesBefore = pushes;
      pairingScope = "https://pocket.example.com::phone-2::gen2";
      assert.deepEqual(mobileClient.getCachedAcpHarnesses("host-1"), []);
      assert.ok(pushes > pushesBefore, "pairing scope change must clear cache and notify subscribers");
    } finally {
      unsub();
      Date.now = origDateNow;
    }
  });

  test("Real Vite + Headless Chrome (Light + Dark): AssistantUnifiedModelPopover renders cached models immediately, recovers from empty [], live-updates via subscribeAcpCatalogCache without sticking on 「正在检测…」, with 0 clipping & 0 occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/assistant-call.css";
      import {
        clearAcpDiscoveryCache,
        fetchAcpHarnesses,
        getAcpCatalogClearGen,
        getCachedAcpHarnesses,
        subscribeAcpCatalogCache,
      } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { AssistantUnifiedModelPopover } from "./src/components/AssistantUnifiedModelPopover";

      const MODELS_28 = ${JSON.stringify(ANTIGRAVITY_LIVE_MODELS)};
      const HOST_B_MODELS = [{ id: "host-b-alpha", label: "Host B Alpha", isDefault: true, thinkingLevels: ["low", "high"] }];
      const w = window;
      let modelFetchCount = 0;
      let refreshModelFetchCount = 0;
      let hostBModelFetchCount = 0;
      let serverReturnFull = false;
      let holdRefreshResolve = null;

      settingsStore.set({ server: "https://pocket.example.com" });
      clearAcpDiscoveryCache();

      window.fetch = async (input) => {
        const url = String(input);
        if (url.includes("/v1/assistant/acp/models")) {
          if (url.includes("deviceId=host-b")) {
            hostBModelFetchCount += 1;
            w.__HOST_B_MODEL_FETCHES__ = hostBModelFetchCount;
            return new Response(JSON.stringify({ deviceId: "host-b", harness: "antigravity", models: HOST_B_MODELS }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          modelFetchCount += 1;
          w.__MODEL_FETCH_COUNT__ = modelFetchCount;
          if (url.includes("refresh=1")) {
            refreshModelFetchCount += 1;
            w.__REFRESH_MODEL_FETCH_COUNT__ = refreshModelFetchCount;
            await new Promise((resolve) => { holdRefreshResolve = resolve; });
            return new Response(JSON.stringify({ deviceId: "host-mac", harness: "antigravity", models: MODELS_28 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (!serverReturnFull) {
            return new Response(JSON.stringify({ deviceId: "host-mac", harness: "antigravity", models: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ deviceId: "host-mac", harness: "antigravity", models: MODELS_28 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/assistant/acp/harnesses")) {
          const harnesses = serverReturnFull
            ? [{
                id: "antigravity",
                label: "Antigravity",
                command: "agy",
                args: ["acp"],
                available: true,
                probeStatus: "installed",
                version: "1.9.0",
                supportsModelSelect: true,
                supportsSessionResume: true,
                models: MODELS_28,
              }]
            : [];
          return new Response(JSON.stringify({ deviceId: "host-mac", harnesses }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      };

      w.__MODEL_FETCH_COUNT__ = 0;
      w.__REFRESH_MODEL_FETCH_COUNT__ = 0;
      w.__HOST_B_MODEL_FETCHES__ = 0;
      w.__SELECTED__ = null;

      function TestHarness() {
        const [deviceId, setDeviceId] = useState("host-mac");
        const [harnesses, setHarnesses] = useState([]);
        const [scanning, setScanning] = useState(true);
        const [selected, setSelected] = useState({ harness: "antigravity", model: "" });
        const scopeRef = React.useRef({ deviceId: "host-mac", clearGen: getAcpCatalogClearGen() });

        useEffect(() => {
          const sync = () => {
            const cg = getAcpCatalogClearGen();
            const latest = getCachedAcpHarnesses(deviceId);
            if (scopeRef.current.deviceId !== deviceId || scopeRef.current.clearGen !== cg) {
              scopeRef.current = { deviceId, clearGen: cg };
              setHarnesses(latest);
              return;
            }
            if (latest.length > 0) setHarnesses(latest);
          };
          sync();
          return subscribeAcpCatalogCache(sync);
        }, [deviceId]);

        w.__ALLOW_FULL_MODELS__ = () => { serverReturnFull = true; };
        w.__TRIGGER_LIVE_SWR_PUSH__ = async () => {
          serverReturnFull = true;
          await fetchAcpHarnesses("host-mac", true);
        };
        w.__SET_SCANNING__ = (flag) => setScanning(Boolean(flag));
        w.__RELEASE_MANUAL_REFRESH__ = () => { holdRefreshResolve?.(); holdRefreshResolve = null; };
        w.__SWITCH_DEVICE__ = (nextDev) => setDeviceId(nextDev);
        w.__CLEAR_CACHE__ = () => clearAcpDiscoveryCache();
        w.__TRIGGER_EMPTY_HARNESS_FETCH__ = async () => {
          serverReturnFull = false;
          const res = await fetchAcpHarnesses("host-mac", true);
          if (res.harnesses.length > 0) setHarnesses(res.harnesses);
        };

        return React.createElement(
          "div",
          { style: { padding: 24, display: "flex", justifyContent: "center", alignItems: "flex-start", minHeight: "100vh", background: "var(--bg)" } },
          React.createElement(AssistantUnifiedModelPopover, {
            embedded: false,
            cfg: {
              rev: 1,
              executionMode: "acp",
              acp: { harness: selected.harness, model: selected.model, deviceId, effort: "high", fallbacks: [], fallbackToModel: true, permissionMode: "auto" },
              providers: [],
              models: [],
              voice: { enabled: false, provider: null, voice: null, speed: 1 },
              settings: { confirm: "never", plugins: { herdr: true, uniflo: true, browser: false, workspace: false, webfetch: false, webhooks: false } },
              warnings: [],
            },
            harnesses,
            scanningHarnesses: scanning,
            onRefreshHarnesses: () => {},
            driverMode: "model",
            activeAgentKey: null,
            onSelectAcp: (h, m) => {
              const next = { harness: h, model: m || "" };
              w.__SELECTED__ = next;
              setSelected(next);
            },
            onSelectEffort: () => {},
            onSelectHttpModel: () => {},
          }),
        );
      }

      createRoot(document.getElementById("root")).render(React.createElement(TestHarness));
      w.__HARNESS_READY__ = true;
    `;

    const HARNESS_HTML_PATH = "/__p0_acp_popover_harness.html";
    const HARNESS_ENTRY_ID = "/__p0_acp_popover_entry.tsx";
    const virtualFile = path.join(DESKTOP_ROOT, "__p0_acp_popover_entry.tsx");
    const virtualPlugin: Plugin = {
      name: "p0-acp-popover-harness",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === HARNESS_HTML_PATH) {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ACP Popover Acceptance</title></head><body style="margin:0"><div id="root"></div><script type="module" src="${HARNESS_ENTRY_ID}"></script></body></html>`;
            void server
              .transformIndexHtml(HARNESS_HTML_PATH, rawHtml)
              .then((html) => {
                res.setHeader("Content-Type", "text/html; charset=utf-8");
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
      resolveId(id) {
        if (id === HARNESS_ENTRY_ID || id === virtualFile) return virtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return harnessEntry;
        return null;
      },
    };

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-acp-popover-"));
    const port = await reserveLoopbackPort();
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    try {
      vite = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir: viteCacheDir,
        configFile: false,
        plugins: [react(), virtualPlugin],
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: {
            "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
          },
        },
        server: { host: "127.0.0.1", port, strictPort: true, watch: null, hmr: false },
        logLevel: "silent",
      });
      await vite.listen();

      browser = await HeadlessCdpSession.launch(chromeBin);
      await browser.setViewport(1280, 840);
      await browser.goto(`http://127.0.0.1:${port}${HARNESS_HTML_PATH}`);
      await browser.waitFor("window.__HARNESS_READY__ === true");

      // Wait for initial empty [] fetch to settle
      await browser.waitFor("window.__MODEL_FETCH_COUNT__ >= 1");

      // Proves empty [] does NOT block retries in AssistantUnifiedModelPopover:
      // flip backend to return 28 models and verify automatic retry after ACP_CLIENT_EMPTY_RETRY_MS populates UI!
      await browser.evalJson("window.__ALLOW_FULL_MODELS__()");
      await browser.waitFor("window.__MODEL_FETCH_COUNT__ >= 2", 8_000);
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="ump-model-antigravity-gemini-4-neon"]'))`);

      // Also exercise live push via subscribeAcpCatalogCache from background fetchAcpHarnesses while scanningHarnesses=true
      await browser.evalJson("window.__TRIGGER_LIVE_SWR_PUSH__()");
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="assistant-driver-acp-section"]')?.innerText?.includes("28 个模型"))`);

      // Verify ALL key Antigravity models appeared LIVE inside the already-open popover,
      // and header shows cached count + subtle refresh icon instead of 「正在检测…」!
      const liveState = await browser.evalJson(`(() => {
        const pop = document.querySelector('[data-testid="assistant-unified-picker-popover"]');
        const hd = pop?.querySelector('[data-testid="assistant-driver-acp-section"]');
        const text = pop?.innerText || "";
        return {
          hasNeon: Boolean(pop?.querySelector('[data-testid="ump-model-antigravity-gemini-4-neon"]')),
          hasCarbon: Boolean(pop?.querySelector('[data-testid="ump-model-antigravity-gemini-4-carbon"]')),
          hasHydrogen: Boolean(pop?.querySelector('[data-testid="ump-model-antigravity-gemini-4-hydrogen"]')),
          hasOpus: Boolean(pop?.querySelector('[data-testid="ump-model-antigravity-claude-opus-5-5"]')),
          headerText: hd?.innerText || "",
          hasSpinIcon: Boolean(pop?.querySelector('[data-testid="ump-pane-refreshing-icon"]')),
          stuckDetecting: text.includes("正在检测…"),
        };
      })()`);
      assert.equal(liveState.hasNeon, true, "Gemini 4 Neon must render live via subscribeAcpCatalogCache");
      assert.equal(liveState.hasCarbon, true, "Gemini 4 Carbon must render live via subscribeAcpCatalogCache");
      assert.equal(liveState.hasHydrogen, true, "Gemini 4 Hydrogen must render live via subscribeAcpCatalogCache");
      assert.equal(liveState.hasOpus, true, "Claude Opus 5.5 must render live via subscribeAcpCatalogCache");
      assert.equal(liveState.stuckDetecting, false, "open popover with cached models MUST NEVER stay stuck on 正在检测…");
      assert.ok(liveState.headerText.includes("28 个模型"), `expected 28 个模型 in header, got: ${liveState.headerText}`);
      assert.equal(liveState.hasSpinIcon, true, "while scanningHarnesses=true with cached models, subtle refresh icon must show");

      // Transient empty harnesses fetch MUST NOT wipe visible models back to empty/正在检测…
      await browser.evalJson("window.__TRIGGER_EMPTY_HARNESS_FETCH__()");
      const afterEmpty = await browser.evalJson(`Boolean(document.querySelector('[data-testid="ump-model-antigravity-gemini-4-neon"]'))`);
      assert.equal(afterEmpty, true, "transient empty harnesses fetch must NEVER wipe visible cached models");

      // Real interaction: click Gemini 4 Neon & assert state transition
      await browser.evalJson(`document.querySelector('[data-testid="ump-model-antigravity-gemini-4-neon"]').click()`);
      const selected = await browser.evalJson("window.__SELECTED__");
      assert.deepEqual(selected, { harness: "antigravity", model: "gemini-4-neon" });

      // Product P1-1: clicking manual refresh button MUST keep all 28 models visible (0 flash-to-empty) while refresh=1 is in-flight!
      await browser.evalJson(`document.querySelector('button[aria-label="重新检测智能体"]').click()`);
      await browser.waitFor("window.__REFRESH_MODEL_FETCH_COUNT__ >= 1");
      const visibleDuringRefresh = await browser.evalJson(`Boolean(document.querySelector('[data-testid="ump-model-antigravity-gemini-4-neon"]'))`);
      assert.equal(visibleDuringRefresh, true, "manual refresh MUST preserve visible 28 models with zero flash-to-empty");
      await browser.evalJson("window.__RELEASE_MANUAL_REFRESH__()");

      // Light + Dark theme geometry, zero-clipping & elementFromPoint zero-occlusion gate
      for (const theme of ["light", "dark"] as const) {
        await browser.evalJson(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
        await new Promise((r) => setTimeout(r, 40));
        const audit = await browser.evalJson(`(() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const pop = document.querySelector('[data-testid="assistant-unified-picker-popover"]');
          const pr = pop.getBoundingClientRect();
          const clipped = [];
          const occluded = [];
          const popOut = pr.left < 0 || pr.top < 0 || pr.right > vw || pr.bottom > vh;
          const btns = Array.from(pop.querySelectorAll("button"));
          for (const btn of btns) {
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            // Only test buttons currently scrolled into the visible clip box of their scroll parent
            const list = btn.closest(".v3-ump-list, .v3-ump-rail");
            const lr = list ? list.getBoundingClientRect() : pr;
            if (r.bottom <= lr.top + 1 || r.top >= lr.bottom - 1) continue;
            if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
              clipped.push({ text: btn.innerText.slice(0, 30), r: { l: r.left, t: r.top, r: r.right, b: r.bottom } });
            }
            const cx = Math.min(Math.max(r.left + r.width / 2, lr.left + 2), lr.right - 2);
            const cy = Math.min(Math.max(r.top + r.height / 2, lr.top + 2), lr.bottom - 2);
            const hit = document.elementFromPoint(cx, cy);
            if (!hit || (hit !== btn && !btn.contains(hit))) {
              occluded.push({ text: btn.innerText.slice(0, 30), hitTag: hit?.tagName, hitClass: hit?.className });
            }
          }
          return { popOut, clipped, occluded, checkedButtons: btns.length };
        })()`);
        assert.equal(audit.popOut, false, `[${theme}] popover must stay strictly inside viewport`);
        assert.deepEqual(audit.clipped, [], `[${theme}] zero buttons may clip outside viewport`);
        assert.deepEqual(audit.occluded, [], `[${theme}] zero buttons may be occluded on elementFromPoint hit-test`);
        assert.ok(audit.checkedButtons >= 5);
      }

      // QA P0-5: switching activeDeviceId from host-mac -> host-b MUST clear host-mac's 28 models (0 cross-host bleed) and load host-b!
      await browser.evalJson(`window.__SWITCH_DEVICE__("host-b")`);
      await browser.waitFor("window.__HOST_B_MODEL_FETCHES__ >= 1");
      await browser.waitFor(`Boolean(document.querySelector('[data-testid="ump-model-antigravity-host-b-alpha"]'))`);
      const bledFromHostA = await browser.evalJson(`Boolean(
        document.querySelector('[data-testid="ump-model-antigravity-gemini-4-carbon"]') ||
        document.querySelector('[data-testid="ump-model-antigravity-gemini-4-hydrogen"]') ||
        document.querySelector('[data-testid="ump-model-antigravity-agy-model-5"]')
      )`);
      assert.equal(bledFromHostA, false, "switching activeDeviceId must NOT leak previous host's cached models");

      assert.deepEqual(browser.consoleErrors, [], "zero console errors allowed");
      assert.deepEqual(browser.pageErrors, [], "zero uncaught page errors allowed");
    } finally {
      if (browser) {
        const bAny = browser as unknown as {
          proc?: {
            stdout?: { destroy?: () => void };
            stderr?: { destroy?: () => void };
            kill?: (sig?: string) => void;
            unref?: () => void;
          };
          ws?: { close?: () => void };
          pending?: Map<number, { reject: (err: Error) => void }>;
        };
        try {
          let closeTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            browser.send("Browser.close").catch(() => {}),
            new Promise<void>((resolve) => {
              closeTimer = setTimeout(resolve, BROWSER_GRACEFUL_CLOSE_TIMEOUT_MS);
              closeTimer.unref?.();
            }),
          ]);
          if (closeTimer) clearTimeout(closeTimer);
        } catch {
          // ignore best-effort graceful browser close
        }
        try {
          await browser.close();
        } catch {
          try { bAny.proc?.kill?.("SIGKILL"); } catch { /* ignore */ }
        }
        try { bAny.ws?.close?.(); } catch { /* ignore */ }
        try {
          if (bAny.pending) {
            for (const slot of bAny.pending.values()) slot.reject(new Error("CDP session closed"));
            bAny.pending.clear();
          }
        } catch { /* ignore */ }
        try { bAny.proc?.stdout?.destroy?.(); } catch { /* ignore */ }
        try { bAny.proc?.stderr?.destroy?.(); } catch { /* ignore */ }
        try { bAny.proc?.unref?.(); } catch { /* ignore */ }
      }
      if (vite) {
        try { vite.httpServer?.closeIdleConnections?.(); } catch { /* ignore */ }
        try { vite.httpServer?.closeAllConnections?.(); } catch { /* ignore */ }
        try { await vite.close(); } catch { /* ignore */ }
        try { vite.httpServer?.unref?.(); } catch { /* ignore */ }
      }
      try { fs.rmSync(viteCacheDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
