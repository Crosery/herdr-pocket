/**
 * Permanent Track 5 P0 Regression & Real-Chrome Acceptance Suite (Desktop):
 *   1. P0-1 (Real Headless Chrome + Unit): 20 consecutive FLIP collapse-expand rounds on
 *      AiBrowserFloatingPiP + PortalRemoteStage keep expanded stage >= 240x140 (zero 260x23
 *      sliver lock!), and `trackBrowserStageGeometry` flags `260x23` & >1.6x distortion as
 *      `anomalous: true`.
 *   2. P0-2 (Unit): Dual-host identical `ai-2` / `ptl-aib-ai-2` (`host-local` vs `host-remote`)
 *      stays 100% isolated in `portalStore`, frames never cross-contaminate, and closing one
 *      host's `ai-2` leaves the other host's `ai-2` intact.
 *   3. P0-3 (Unit): Strict local-only automatic Chrome Cookie sync (`localHostId === targetHostId`)
 *      refuses cross-host automatic sync with `remote_skipped` and 0 backend calls.
 *   4. P1-6 (Real Headless Chrome + Unit): User `tuck` persists per `${hostId}:${spaceId}`
 *      across Browser Hub modal open/close & tab switch (never popping back), emits telemetry
 *      `action === "tuck"` (strictly separated from in-place `"collapse"`), and 1-click
 *      `expandAll()` restores cleanly.
 *   5. P1-7 (Real Headless Chrome): Synchronous pre-mount gate eliminates 21-23ms ghost flash
 *      when `modalOpen`, `PocketModal` (`modalStackStore`), `overlaysOpen > 0`, or `drawerOpen`
 *      is active (0 `<aside>` mounted, 0 `pip.show` events).
 *   6. P1-8 (Real Headless Chrome): `CompactTraceViewport` streaming clicks expand/collapse
 *      immediately and remain protected by `userToggledRef` across incoming stream tokens,
 *      with ZERO duplicated shimmer text (`批量操作批量操作`, `思考中…思考中…`) and
 *      `aria-hidden="true"` on decorative shimmer layers.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

const FLIP_STRESS_ROUNDS = 20;
const MIN_EXPANDED_STAGE_WIDTH_PX = 240;
const MIN_EXPANDED_STAGE_HEIGHT_PX = 140;
const CHROME_EXIT_WAIT_TIMEOUT_MS = 5_000;
const CLEANUP_RM_MAX_RETRIES = 15;
const CLEANUP_RM_RETRY_DELAY_MS = 50;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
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
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");
const vite = desktopRequire("vite") as typeof import("vite");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-t5-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-t5-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-t5-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-t5-stub:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-t5-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-t5-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-t5-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-t5-stub:tauri-event") {
      return { format: "module", shortCircuit: true, source: "export async function listen() { return () => {}; }" };
    }
    if (url === "herdr-t5-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && /\.tsx?$/.test(url) && !url.includes("/node_modules/")) {
      const fsPath = fileURLToPath(url);
      const raw = readFileSync(fsPath, "utf8");
      const out = ts.transpileModule(raw, {
        fileName: fsPath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
          sourceMap: false,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  STAGE_ASPECT_DISTORTION_MAX_RATIO,
  STAGE_SLIVER_MIN_HEIGHT_PX,
  trackBrowserStageGeometry,
} = await import("../src/lib/browserDiagTelemetry.ts");
const {
  createAutoCookieSyncController,
  isStrictLocalHostCookieSyncAllowed,
} = await import("../src/lib/autoCookieSync.ts");
const {
  dismissPortalInUi,
  filterVisiblePortalItems,
  ingestPortalStreamEvent,
  makePortalKey,
  markPortalClosed,
  portalStore,
  removeAiBrowserSpacePortals,
  selectPortalFrame,
  selectPortalHeartbeat,
  selectPortalItem,
  selectPortalOpenSeq,
  selectPortalOpenedAt,
  selectPortalTicket,
} = await import("../src/lib/portalClient.ts");
const { WEBRTC_FAST_LANE_METHODS } = await import("../src/lib/direct.ts");
const { selectFloatingAiBrowserItems } = await import("../src/lib/aiBrowserPip.ts");
const {
  expandAll,
  floatingDockStore,
  isSpaceFloatingTucked,
  makeFloatingDockSpaceKey,
  selectFloatingOverlaySummary,
  setAgentFloatingTucked,
  setSpaceFloatingTucked,
  toggleTuck,
  updateFloatingAiBrowserLayer,
} = await import("../src/lib/floatingDock.ts");
const { measureUntransformedStageSize } = await import("../src/components/PortalRemoteStage.tsx");
const { shouldRenderFloatingPip } = await import("../src/components/AiBrowserFloatingPiP.tsx");

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROMIUM_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const which = spawnSync("which", ["google-chrome", "chromium", "chromium-browser"], { encoding: "utf8" });
  const first = (which.stdout || "").split(/\r?\n/).find((s) => s.trim() && existsSync(s.trim()));
  return first ? first.trim() : null;
}

class MiniCdp {
  private ws: WebSocket;
  private seq = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  consoleErrors: string[] = [];
  pageErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        result?: unknown;
        error?: { message?: string };
        params?: {
          type?: string;
          args?: Array<{ value?: unknown; description?: string }>;
          exceptionDetails?: { exception?: { description?: string }; text?: string };
        };
      };
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          "exceptionThrown";
        this.pageErrors.push(String(desc));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params?.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        this.consoleErrors.push(text);
      }
    });
  }

  static async connect(wsUrl: string): Promise<MiniCdp> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("CDP WS open timeout")), 10_000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(t);
        reject(new Error(`CDP WS error: ${String(e)}`));
      });
    });
    return new MiniCdp(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    };
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res?.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function withRealChromePage<T>(
  harnessSource: string,
  fn: (cdp: MiniCdp) => Promise<T>,
): Promise<T> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, "Headless Chrome/Chromium binary is required for Track 5 real-browser acceptance");

  const harnessVirtualPath = path.join(DESKTOP_ROOT, "__track5_p0_harness.tsx");
  const viteCacheDir = mkdtempSync(path.join(path.dirname(DESKTOP_PKG_PATH), "node_modules", ".vite-test-t5-"));
  const viteServer = await vite.createServer({
    root: DESKTOP_ROOT,
    cacheDir: viteCacheDir,
    configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
    logLevel: "silent",
    server: {
      port: 0,
      host: "127.0.0.1",
      strictPort: false,
      fs: {
        allow: [DESKTOP_ROOT, REPO_ROOT, viteCacheDir],
      },
    },
    plugins: [
      {
        name: "track5-p0-harness-plugin",
        enforce: "pre",
        resolveId(id) {
          if (id === "/__track5_p0_harness.tsx") return harnessVirtualPath;
          return null;
        },
        load(id) {
          if (id === harnessVirtualPath) return harnessSource;
          return null;
        },
        configureServer(server) {
          server.middlewares.use("/__track5_p0_index.html", (_req, res) => {
            const rawHtml = `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="/__track5_p0_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__track5_p0_index.html", rawHtml)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
              });
          });
        },
      },
    ],
  });
  await viteServer.listen();
  const addr = viteServer.httpServer?.address() as AddressInfo;
  const pageUrl = `http://127.0.0.1:${addr.port}/__track5_p0_index.html`;

  const probeSrv = createServer();
  await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", r));
  const debugPort = (probeSrv.address() as AddressInfo).port;
  await new Promise<void>((r) => probeSrv.close(() => r()));

  const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-t5-chrome-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--mute-audio",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,820",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const exitPromise = new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }
    proc.once("exit", () => resolve());
    proc.once("error", () => resolve());
  });

  let cdp: MiniCdp | null = null;
  try {
    let wsUrl = "";
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (resp.ok) {
          const list = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const pg = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (pg?.webSocketDebuggerUrl) {
            wsUrl = pg.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(wsUrl, "Headless Chrome CDP endpoint failed to start");

    cdp = await MiniCdp.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: pageUrl });
    const readyDeadline = Date.now() + 20_000;
    while (Date.now() < readyDeadline) {
      const ready = await cdp.evalJson<boolean>("Boolean(window.__TRACK5_READY)");
      if (ready) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(
      await cdp.evalJson<boolean>("Boolean(window.__TRACK5_READY)"),
      true,
      `Harness failed to boot (consoleErrors=${JSON.stringify(cdp.consoleErrors)}, pageErrors=${JSON.stringify(cdp.pageErrors)})`,
    );
    return await fn(cdp);
  } finally {
    cdp?.close();
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, CHROME_EXIT_WAIT_TIMEOUT_MS),
      ),
    ]);
    await exitPromise;
    viteServer.httpServer?.closeAllConnections?.();
    await viteServer.close();
    rmSync(userDataDir, {
      recursive: true,
      force: true,
      maxRetries: CLEANUP_RM_MAX_RETRIES,
      retryDelay: CLEANUP_RM_RETRY_DELAY_MS,
    });
    rmSync(viteCacheDir, {
      recursive: true,
      force: true,
      maxRetries: CLEANUP_RM_MAX_RETRIES,
      retryDelay: CLEANUP_RM_RETRY_DELAY_MS,
    });
  }
}

describe("Track 5 P0 Desktop: Geometry, Multi-Host Isolation, Local-Only Cookies, Tuck, Zero Ghost Flash & CompactTrace", () => {
  test("P0-1 Unit: trackBrowserStageGeometry flags 260x23 sliver & >1.6x distortion as anomalous, and measureUntransformedStageSize ignores CSS transform scale", () => {
    assert.equal(STAGE_ASPECT_DISTORTION_MAX_RATIO, 1.6);
    assert.equal(STAGE_SLIVER_MIN_HEIGHT_PX, 60);

    // Real-device 260x23 sliver MUST be flagged anomalous: true
    const sliver = trackBrowserStageGeometry({
      engine: "cdp",
      stageWidth: 260,
      stageHeight: 23,
      frameWidth: 1280,
      frameHeight: 820,
      viewportWidth: 1280,
      viewportHeight: 820,
      dpr: 2,
      zoom: 1,
    });
    assert.equal(sliver.anomalous, true, "260x23 sliver MUST report anomalous: true");

    // Extreme aspect ratio distortion (> 1.6x) even above 60px height MUST be flagged anomalous: true
    const stretched = trackBrowserStageGeometry({
      engine: "cdp",
      stageWidth: 500,
      stageHeight: 90,
      frameWidth: 1280,
      frameHeight: 820,
      viewportWidth: 1280,
      viewportHeight: 820,
      dpr: 1,
      zoom: 1,
    });
    assert.equal(stretched.anomalous, true);

    // Healthy 440x280 stage matching 1280x820 frame MUST report anomalous: false
    const healthy = trackBrowserStageGeometry({
      engine: "cdp",
      stageWidth: 440,
      stageHeight: 280,
      frameWidth: 1280,
      frameHeight: 820,
      viewportWidth: 1280,
      viewportHeight: 820,
      dpr: 2,
      zoom: 1,
    });
    assert.equal(healthy.anomalous, false);

    // Untransformed layout measurement ignores CSS transform: scaleY(0.08) shrinking getBoundingClientRect() to 260x23
    const fakeScaledEl = {
      clientWidth: 440,
      clientHeight: 280,
      offsetWidth: 440,
      offsetHeight: 280,
      getBoundingClientRect: () => ({ width: 260, height: 23 }) as DOMRect,
    };
    const measured = measureUntransformedStageSize(fakeScaledEl);
    assert.deepEqual(measured, { width: 440, height: 280 });
  });

  test("P0-1 + P0-2 + P0-3 + P1-4 Unit: Dual-host colliding `ai-2`/`ptl-aib-ai-2` has ZERO frame/heartbeat/openSeq/openedAt/ticket/dismissal cross-host leakage", () => {
    const localHost = "host-p02-local";
    const remoteHost = "host-p02-remote";
    const unopenedHost = "host-p02-unopened";
    const portalId = "ptl-aib-ai-2";
    try {
      const localPortal = {
        id: portalId,
        hostId: localHost,
        agentKey: "agent-dual-host",
        kind: "browser" as const,
        title: "Local Space AI-2",
        url: "https://local.example.com/app",
        aiBrowserSpaceId: "ai-2",
        aiBrowserOwnership: "agentWorking" as const,
        canInteract: true,
        width: 1280,
        height: 820,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const remotePortal = {
        id: portalId,
        hostId: remoteHost,
        agentKey: "agent-dual-host",
        kind: "browser" as const,
        title: "Remote Space AI-2",
        url: "https://remote.example.com/dashboard",
        aiBrowserSpaceId: "ai-2",
        aiBrowserOwnership: "agentHandoff" as const,
        canInteract: true,
        width: 1440,
        height: 900,
        createdAt: 1010,
        updatedAt: 1010,
      };

      // Host A opens twice (openSeq = 2) and receives frame, heartbeat, and file ticket BEFORE Host B receives any!
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: localPortal, at: 1000 }, localHost);
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: localPortal, at: 1005 }, localHost);
      ingestPortalStreamEvent(
        {
          kind: "portal_frame",
          portalId,
          seq: 1,
          mime: "image/jpeg",
          data: "TE9DQUw=",
          width: 1280,
          height: 820,
          at: 1006,
        },
        localHost,
      );
      ingestPortalStreamEvent(
        {
          kind: "portal_heartbeat",
          portalId,
          at: 1007,
          fps: 24,
        },
        localHost,
      );
      const localKey = makePortalKey(localHost, portalId);
      const localTicket = {
        ticketId: "tkt-local-only",
        hostId: localHost,
        portalId,
        kind: "html" as const,
        path: "/workspace/local.html",
        expiresAt: 9_999_999_999,
      };

      // Host B now opens same bare portalId WITHOUT any frame, heartbeat, or file ticket yet!
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: remotePortal, at: 2010 }, remoteHost);

      const beforeRemoteFrame = portalStore.get();
      const snapWithLocalTicket = {
        ...beforeRemoteFrame,
        ticketsByKey: {
          ...beforeRemoteFrame.ticketsByKey,
          [localKey]: localTicket,
        },
        ticketsById: {
          ...beforeRemoteFrame.ticketsById,
          [portalId]: localTicket,
        },
      };
      assert.equal(selectPortalFrame(beforeRemoteFrame, localHost, portalId)?.data, "TE9DQUw=");
      assert.equal(
        selectPortalFrame(beforeRemoteFrame, remoteHost, portalId),
        undefined,
        "Host B must NEVER receive Host A's live frame before Host B emits its own frame",
      );
      assert.equal(selectPortalHeartbeat(beforeRemoteFrame, localHost, portalId)?.at, 1007);
      assert.equal(
        selectPortalHeartbeat(beforeRemoteFrame, remoteHost, portalId),
        undefined,
        "Host B must NEVER leak Host A's heartbeat",
      );
      assert.equal(selectPortalTicket(snapWithLocalTicket, localHost, portalId)?.ticketId, "tkt-local-only");
      assert.equal(
        selectPortalTicket(snapWithLocalTicket, remoteHost, portalId),
        undefined,
        "Host B must NEVER leak Host A's PortalFileTicket",
      );
      assert.equal(selectPortalOpenSeq(beforeRemoteFrame, localHost, portalId), 2);
      assert.equal(selectPortalOpenSeq(beforeRemoteFrame, remoteHost, portalId), 1);
      assert.equal(selectPortalOpenSeq(beforeRemoteFrame, unopenedHost, portalId), 0);
      assert.equal(selectPortalOpenedAt(beforeRemoteFrame, localHost, portalId), 1005);
      assert.equal(selectPortalOpenedAt(beforeRemoteFrame, remoteHost, portalId), 2010);
      assert.equal(selectPortalOpenedAt(beforeRemoteFrame, unopenedHost, portalId), undefined);

      // P0-3: Dismissing Host A's portal MUST NOT hide Host B's same-ID portal!
      dismissPortalInUi(portalId, localHost);
      const afterLocalDismiss = portalStore.get();
      const visibleLocalAfterDismiss = filterVisiblePortalItems({
        itemsById: afterLocalDismiss.itemsByKey,
        dismissedIds: afterLocalDismiss.dismissedByKey,
        dismissedByKey: afterLocalDismiss.dismissedByKey,
        openedAtByKey: afterLocalDismiss.openedAtByKey,
        agent: { deviceId: localHost, key: "agent-dual-host" },
      });
      const visibleRemoteAfterDismiss = filterVisiblePortalItems({
        itemsById: afterLocalDismiss.itemsByKey,
        dismissedIds: afterLocalDismiss.dismissedByKey,
        dismissedByKey: afterLocalDismiss.dismissedByKey,
        openedAtByKey: afterLocalDismiss.openedAtByKey,
        agent: { deviceId: remoteHost, key: "agent-dual-host" },
      });
      assert.equal(visibleLocalAfterDismiss.length, 0);
      assert.equal(visibleRemoteAfterDismiss.length, 1);
      assert.equal(visibleRemoteAfterDismiss[0]!.hostId, remoteHost);

      // Re-open localHost & ingest Host B's own frame
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: localPortal, at: 2020 }, localHost);
      ingestPortalStreamEvent(
        {
          kind: "portal_frame",
          portalId,
          seq: 1,
          mime: "image/jpeg",
          data: "UkVNT1RF",
          width: 1440,
          height: 900,
          at: 2021,
        },
        remoteHost,
      );

      const snap = portalStore.get();
      assert.equal(selectPortalItem(snap, localHost, portalId)?.title, "Local Space AI-2");
      assert.equal(selectPortalItem(snap, remoteHost, portalId)?.title, "Remote Space AI-2");
      assert.equal(selectPortalFrame(snap, localHost, portalId)?.data, "TE9DQUw=");
      assert.equal(selectPortalFrame(snap, remoteHost, portalId)?.data, "UkVNT1RF");

      // P1-4: suppressedByScope carries non-enumerable `hostId` without altering enumerable keys
      const scopedSel = selectFloatingAiBrowserItems({
        portalItems: [localPortal as unknown as Record<string, unknown>],
        activeAgentKeys: ["other-agent"],
        strictScopeOnly: true,
      });
      assert.equal(scopedSel.suppressedByScope?.length, 1);
      assert.equal(scopedSel.suppressedByScope?.[0]?.hostId, localHost);
      assert.equal(Object.keys(scopedSel.suppressedByScope![0]!).includes("hostId"), false);

      // Closing localHost's ai-2 MUST NOT touch remoteHost's ai-2!
      markPortalClosed(localHost, portalId);
      const afterLocalClose = portalStore.get();
      assert.equal(selectPortalItem(afterLocalClose, localHost, portalId), undefined);
      assert.equal(selectPortalItem(afterLocalClose, remoteHost, portalId)?.title, "Remote Space AI-2");
      assert.equal(selectPortalFrame(afterLocalClose, remoteHost, portalId)?.data, "UkVNT1RF");

      // Re-open localHost and verify removeAiBrowserSpacePortals is strictly host-scoped too
      ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: localPortal }, localHost);
      removeAiBrowserSpacePortals(remoteHost, "ai-2");
      const afterRemoteRemove = portalStore.get();
      assert.equal(selectPortalItem(afterRemoteRemove, remoteHost, portalId), undefined);
      assert.equal(selectPortalItem(afterRemoteRemove, localHost, portalId)?.title, "Local Space AI-2");
      assert.equal(makePortalKey(localHost, portalId), `${localHost}:${portalId}`);
    } finally {
      markPortalClosed(localHost, portalId);
      markPortalClosed(remoteHost, portalId);
    }
  });

  test("P0-3 Unit: Auto Chrome Cookie sync strictly forbids cross-host (`localHostId !== targetHostId` -> remote_skipped, 0 backend calls)", async () => {
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        isLocalHost: true,
        localHostId: "host-local",
        targetHostId: "host-remote",
        trigger: "space-open",
      }),
      false,
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        isLocalHost: true,
        localHostId: "host-local",
        targetHostId: "host-local",
        trigger: "space-open",
      }),
      true,
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        isLocalHost: false,
        localHostId: "host-local",
        targetHostId: "host-remote",
        trigger: "manual",
      }),
      false,
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        isLocalHost: true,
        localHostId: "host-local",
        targetHostId: "host-remote",
        trigger: "manual",
      }),
      true,
    );

    // P2-2: Fail closed when targetHostId is omitted or empty for non-native (cdp/cef) targets in production mode
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        target: "cdp",
        trigger: "space-open",
        requireExplicitTargetHost: true,
      }),
      false,
      "cdp automatic sync without targetHostId must fail closed when requireExplicitTargetHost=true",
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        target: "cef",
        localHostId: "host-local",
        trigger: "space-open",
      }),
      false,
      "cef automatic sync without targetHostId must fail closed when localHostId context is present",
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        target: "cdp",
        targetHostId: "",
        trigger: "space-open",
      }),
      false,
      "explicit empty targetHostId must fail closed",
    );
    assert.equal(
      isStrictLocalHostCookieSyncAllowed({
        target: "native",
        trigger: "startup",
        requireExplicitTargetHost: true,
      }),
      true,
      "native local WebView sync remains allowed without targetHostId",
    );

    let backendCalls = 0;
    const ctrl = createAutoCookieSyncController({
      isSupported: () => true,
      getConfig: () => ({
        cookieImport: "ask",
        autoImportCookies: true,
        autoImportSource: "chrome",
      }),
      backend: {
        getSourceFingerprint: async () => ({
          sourceId: "chrome:Default",
          browser: "chrome",
          profile: "Default",
          label: "Chrome",
          fingerprint: "fp-local-1",
        }),
        runAutoSync: async () => {
          backendCalls += 1;
          return {
            status: "synced",
            sourceId: "chrome:Default",
            sourceLabel: "Chrome",
            fingerprint: "fp-local-1",
            imported: 1200,
            domains: 12,
            unchanged: 0,
            chunks: 6,
          };
        },
      },
      now: () => Date.now(),
    });

    // Cross-host automatic trigger MUST be blocked even if caller mistakenly set isLocalHost: true
    const remoteRes = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-2",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-remote",
      trigger: "space-open",
    });
    assert.equal(remoteRes.status, "remote_skipped");
    assert.equal(backendCalls, 0);

    // Missing localHostId with remote targetHostId MUST also refuse automatic sync
    const unknownLocalRes = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-2",
      isLocalHost: true,
      localHostId: null,
      targetHostId: "host-remote",
      trigger: "startup",
    });
    assert.equal(unknownLocalRes.status, "remote_skipped");
    assert.equal(backendCalls, 0);

    // Matching strict local host succeeds
    const localRes = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-2",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
    });
    assert.equal(localRes.status, "synced");
    assert.equal(backendCalls, 1);
  });

  test("P0-4 Desktop + P1-1 + P1-6 + P1-7 Unit: WebRTC fast-lane control RPC parity, per-agent toggleTuck/urgentHandoff clearing tuckedBySpace, and zero ghost flash gate", () => {
    // P0-4 Desktop side: WEBRTC_FAST_LANE_METHODS includes all canonical protocol control RPCs
    for (const method of [
      "host.info",
      "host.metrics",
      "host.quotas",
      "host.usage",
      "session.events",
      "portal.input",
      "terminal.input",
      "terminal.resize",
    ] as const) {
      assert.equal(
        WEBRTC_FAST_LANE_METHODS.has(method),
        true,
        `Desktop WEBRTC_FAST_LANE_METHODS missing ${method}`,
      );
    }

    const key = makeFloatingDockSpaceKey("host-local", "ai-2")!;
    assert.equal(key, "host-local:ai-2");
    expandAll();
    updateFloatingAiBrowserLayer("agent-p11", {
      count: 1,
      height: 280,
      expanded: true,
      urgentHandoff: false,
      spaceKeys: [key],
    });
    assert.equal(isSpaceFloatingTucked(floatingDockStore.get(), key), false);

    // P1-1: Tuck both agent & space, verify selectFloatingOverlaySummary reports tucked=true,
    // and verify 1-click toggleTuck(agentKey) untucks BOTH tuckedByAgent AND tuckedBySpace!
    setAgentFloatingTucked("agent-p11", true);
    setSpaceFloatingTucked(key, true, "agent-p11");
    assert.equal(isSpaceFloatingTucked(floatingDockStore.get(), key), true);
    assert.equal(selectFloatingOverlaySummary(floatingDockStore.get(), "agent-p11").tucked, true);

    // Even if only tuckedBySpace is set (e.g. restored from persistent storage while tuckedByAgent=false),
    // selectFloatingOverlaySummary MUST still report tucked=true and toggleTuck must untuck it!
    floatingDockStore.set({
      ...floatingDockStore.get(),
      tuckedByAgent: { ...floatingDockStore.get().tuckedByAgent, "agent-p11": false },
    });
    assert.equal(selectFloatingOverlaySummary(floatingDockStore.get(), "agent-p11").tucked, true);
    const nextTucked = toggleTuck("agent-p11");
    assert.equal(nextTucked, false, "toggleTuck must untuck space-tucked agent overlay");
    assert.equal(isSpaceFloatingTucked(floatingDockStore.get(), key), false);
    assert.equal(selectFloatingOverlaySummary(floatingDockStore.get(), "agent-p11").tucked, false);

    // P1-1: urgentHandoff transition false -> true MUST untuck tuckedBySpace too!
    setSpaceFloatingTucked(key, true, "agent-p11");
    assert.equal(isSpaceFloatingTucked(floatingDockStore.get(), key), true);
    updateFloatingAiBrowserLayer("agent-p11", {
      count: 1,
      height: 280,
      expanded: true,
      urgentHandoff: true,
      spaceKeys: [key],
    });
    assert.equal(
      isSpaceFloatingTucked(floatingDockStore.get(), key),
      false,
      "urgentHandoff transition must clear tuckedBySpace so user never misses handoff",
    );
    assert.equal(selectFloatingOverlaySummary(floatingDockStore.get(), "agent-p11").tucked, false);
    expandAll();
    assert.equal(isSpaceFloatingTucked(floatingDockStore.get(), key), false);

    assert.equal(
      shouldRenderFloatingPip({
        hasActiveItem: true,
        modalOpen: false,
        overlaysOpen: 0,
        modalStackCount: 0,
        drawerOpen: false,
        isTucked: false,
        suspendedByInline: false,
        occludedByNative: false,
      }),
      true,
    );
    assert.equal(
      shouldRenderFloatingPip({
        hasActiveItem: true,
        modalOpen: true,
        overlaysOpen: 0,
        modalStackCount: 0,
        drawerOpen: false,
        isTucked: false,
        suspendedByInline: false,
        occludedByNative: false,
      }),
      false,
    );
    assert.equal(
      shouldRenderFloatingPip({
        hasActiveItem: true,
        modalOpen: false,
        overlaysOpen: 0,
        modalStackCount: 1,
        drawerOpen: false,
        isTucked: false,
        suspendedByInline: false,
        occludedByNative: false,
      }),
      false,
    );
    assert.equal(
      shouldRenderFloatingPip({
        hasActiveItem: true,
        modalOpen: false,
        overlaysOpen: 0,
        modalStackCount: 0,
        drawerOpen: true,
        isTucked: false,
        suspendedByInline: false,
        occludedByNative: false,
      }),
      false,
    );
  });

  test("Real Headless Chrome: 20-round FLIP zero sliver, persistent tuck + action='tuck', 0ms ghost flash, and CompactTrace streaming clicks + 0 duplicate shimmer text", async () => {
    const harnessSource = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/ai-browser-pip.css";
      import "./src/styles/compact-trace.css";
      import { AiBrowserFloatingPiP } from "./src/components/AiBrowserFloatingPiP";
      import { CompactTraceViewport } from "./src/components/CompactTraceViewport";
      import { ToastProvider, modalStackStore, overlayStore } from "./src/components/PocketUI";
      import { extractAccessibleControlText } from "./src/lib/actionTelemetry";
      import { clearBrowserDiagEvents, getRecentBrowserDiagEvents } from "./src/lib/browserDiagTelemetry";
      import { expandAll, floatingDockStore, isSpaceFloatingTucked, makeFloatingDockSpaceKey } from "./src/lib/floatingDock";
      import { ingestPortalStreamEvent } from "./src/lib/portalClient";
      import { shellStore } from "./src/shell/shellStore";

      clearBrowserDiagEvents();

      // Seed active agent tab & live portal with a valid 1x1 PNG frame
      const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      shellStore.set({
        ...shellStore.get(),
        browserHubOpen: false,
        settings: null,
        palette: false,
        peek: null,
        recoveryOpen: false,
        active: "tab-agent-1",
        tabs: [
          {
            id: "tab-agent-1",
            kind: "agent",
            title: "Agent 1",
            hostId: "host-local",
            agentKey: "agent-t5",
          },
        ],
      });

      ingestPortalStreamEvent(
        {
          kind: "portal_event",
          action: "opened",
          item: {
            id: "ptl-aib-ai-2",
            hostId: "host-local",
            agentKey: "agent-t5",
            kind: "browser",
            title: "Track 5 Stage Target",
            url: "https://pocket.example.com/demo",
            aiBrowserSpaceId: "ai-2",
            aiBrowserOwnership: "agentWorking",
            aiBrowserStatusText: "正在检查页面",
            canInteract: true,
            width: 1280,
            height: 820,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
        "host-local",
      );
      ingestPortalStreamEvent(
        {
          kind: "portal_frame",
          portalId: "ptl-aib-ai-2",
          seq: 1,
          mime: "image/png",
          data: TINY_PNG_B64,
          width: 1280,
          height: 820,
          at: Date.now(),
        },
        "host-local",
      );

      function buildSingleThinkingRow(text) {
        return {
          id: "row-think-1",
          pos: 0,
          ts: Date.now() - 2000,
          endTs: Date.now(),
          headline: "思考中",
          thoughts: [text],
          tools: [],
          notes: [],
          entries: [
            {
              kind: "thinking",
              id: "th-1",
              text,
              streaming: true,
              ts: Date.now() - 1500,
            },
          ],
          activeStep: null,
          failedCount: 0,
          defaultOpen: false,
          hasFollowingAssistant: false,
        };
      }

      function buildMultiStepRow(stepCount) {
        const tools = Array.from({ length: stepCount }, (_, i) => ({
          id: "tool-" + i,
          name: i === stepCount - 1 ? "browser_act" : "read_file",
          input: JSON.stringify({ op: "batch", index: i, note: "step-" + i }),
          result: i === stepCount - 1 ? undefined : { output: "ok-" + i, isError: false },
          running: i === stepCount - 1,
          isError: false,
          ts: Date.now() - (stepCount - i) * 1000,
        }));
        const entries = [
          {
            kind: "thinking",
            id: "th-multi",
            text: "正在分析页面结构与网络状态",
            streaming: false,
            ts: Date.now() - 5000,
          },
          ...tools.map((step) => ({
            kind: "tool",
            id: step.id,
            step,
            ts: step.ts,
          })),
        ];
        return {
          id: "row-multi-1",
          pos: 1,
          ts: Date.now() - 5000,
          endTs: Date.now(),
          headline: "批量操作",
          thoughts: ["正在分析页面结构与网络状态"],
          tools,
          notes: [],
          entries,
          activeStep: tools[tools.length - 1],
          failedCount: 0,
          defaultOpen: true,
          hasFollowingAssistant: false,
        };
      }

      let setAppState = null;

      function HarnessApp() {
        const [state, setState] = useState({
          drawerOpen: false,
          showPipHost: true,
          thinkText: "第一段实时推理内容",
          multiSteps: 3,
        });
        setAppState = setState;
        return (
          <ToastProvider>
            <div
              className="v3-main"
              style={{
                position: "relative",
                width: "1200px",
                height: "760px",
                overflow: "hidden",
                padding: "16px",
              }}
            >
              {state.showPipHost ? <AiBrowserFloatingPiP drawerOpen={state.drawerOpen} /> : null}
              <div id="trace-single-box" style={{ width: "520px", marginBottom: "16px" }}>
                <CompactTraceViewport
                  mode="deepseek"
                  row={buildSingleThinkingRow(state.thinkText)}
                  groupActive={true}
                />
              </div>
              <div id="trace-multi-box" style={{ width: "520px" }}>
                <CompactTraceViewport
                  mode="deepseek"
                  row={buildMultiStepRow(state.multiSteps)}
                  groupActive={true}
                />
              </div>
            </div>
          </ToastProvider>
        );
      }

      const root = createRoot(document.getElementById("root"));
      root.render(<HarnessApp />);

      window.__TRACK5_API = {
        getPipEvents: () =>
          getRecentBrowserDiagEvents(200)
            .filter((e) => String(e.kind).startsWith("pip."))
            .map((e) => ({ kind: e.kind, data: e.data || {} })),
        clearPipEvents: () => {
          clearBrowserDiagEvents();
        },
        setModalOpen: (open) => {
          shellStore.set({ ...shellStore.get(), browserHubOpen: open });
        },
        setOverlayCount: (count) => {
          overlayStore.set({ open: count });
        },
        setModalStackCount: (count) => {
          modalStackStore.set({
            stack: Array.from({ length: count }, (_, i) => "m-" + i),
          });
        },
        setDrawerOpen: (drawerOpen) => {
          setAppState((s) => ({ ...s, drawerOpen }));
        },
        remountPipHost: async (show) => {
          setAppState((s) => ({ ...s, showPipHost: show }));
        },
        pushThinkingToken: (extra) => {
          setAppState((s) => ({ ...s, thinkText: s.thinkText + extra }));
        },
        pushMultiStep: () => {
          setAppState((s) => ({ ...s, multiSteps: s.multiSteps + 1 }));
        },
        expandAllDock: () => expandAll(),
        isSpaceTucked: (hostId, spaceId) =>
          isSpaceFloatingTucked(floatingDockStore.get(), makeFloatingDockSpaceKey(hostId, spaceId)),
        extractAccessibleText: (selector) => {
          const el = document.querySelector(selector);
          return el ? extractAccessibleControlText(el) : "";
        },
      };

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          window.__TRACK5_READY = true;
        });
      });
    `;

    await withRealChromePage(harnessSource, async (cdp) => {
      // ── 1. P0-1: 20 consecutive FLIP collapse-expand rounds with 0 sliver lock ──
      const flipResult = await cdp.evalJson<{
        rounds: number;
        minW: number;
        minH: number;
        badRounds: Array<{ round: number; w: number; h: number }>;
      }>(`
        (async () => {
          const waitFrames = (n = 3) => new Promise((resolve) => {
            let left = n;
            const tick = () => {
              left -= 1;
              if (left <= 0) resolve();
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          const badRounds = [];
          let minW = Infinity;
          let minH = Infinity;
          for (let r = 0; r < ${FLIP_STRESS_ROUNDS}; r += 1) {
            const collapseBtn = document.querySelector('button[aria-label="收起"]');
            if (!collapseBtn) throw new Error("Missing collapse button at round " + r);
            collapseBtn.click();
            await waitFrames(2);
            const expandBtn = document.querySelector('button[aria-label="展开浮窗"]');
            if (!expandBtn) throw new Error("Missing expand button at round " + r);
            expandBtn.click();
            await waitFrames(4);
            const stage = document.querySelector('.aib-pip .portal-stage');
            if (!stage) throw new Error("Missing .portal-stage after expand at round " + r);
            const w = stage.clientWidth;
            const h = stage.clientHeight;
            minW = Math.min(minW, w);
            minH = Math.min(minH, h);
            if (w < ${MIN_EXPANDED_STAGE_WIDTH_PX} || h < ${MIN_EXPANDED_STAGE_HEIGHT_PX}) {
              badRounds.push({ round: r, w, h });
            }
          }
          return { rounds: ${FLIP_STRESS_ROUNDS}, minW, minH, badRounds };
        })()
      `);
      assert.equal(flipResult.rounds, FLIP_STRESS_ROUNDS);
      assert.deepEqual(flipResult.badRounds, [], `Stage collapsed to sliver during FLIP rounds: ${JSON.stringify(flipResult.badRounds)}`);
      assert.ok(flipResult.minW >= MIN_EXPANDED_STAGE_WIDTH_PX, `minW=${flipResult.minW}`);
      assert.ok(flipResult.minH >= MIN_EXPANDED_STAGE_HEIGHT_PX, `minH=${flipResult.minH}`);

      // Verify in-place fold emitted action === "collapse" (NOT "tuck")
      const collapseActions = await cdp.evalJson<string[]>(`
        window.__TRACK5_API.getPipEvents()
          .filter((e) => e.kind === "pip.action")
          .map((e) => e.data.action)
      `);
      assert.ok(collapseActions.includes("collapse"), "Expected in-place fold to emit action='collapse'");

      // ── 2. P1-6: Tuck persists across modal open/close & emits action === "tuck" ──
      const tuckResult = await cdp.evalJson<{
        tuckActionEmitted: boolean;
        tuckedInStore: boolean;
        visibleAfterTuck: boolean;
        visibleAfterModalCycle: boolean;
        visibleAfterExpandAll: boolean;
      }>(`
        (async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          window.__TRACK5_API.clearPipEvents();
          const tuckBtn = document.querySelector('[data-testid="aib-pip-tuck-btn"]');
          if (!tuckBtn) throw new Error("Missing aib-pip-tuck-btn");
          tuckBtn.click();
          await sleep(260);
          const events = window.__TRACK5_API.getPipEvents();
          const tuckActionEmitted = events.some(
            (e) => e.kind === "pip.action" && e.data.action === "tuck",
          );
          const tuckedInStore = window.__TRACK5_API.isSpaceTucked("host-local", "ai-2");
          const visibleAfterTuck = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));

          // Open and close Browser Hub modal -> tucked PiP MUST stay hidden!
          window.__TRACK5_API.setModalOpen(true);
          await sleep(60);
          window.__TRACK5_API.setModalOpen(false);
          await sleep(60);
          const visibleAfterModalCycle = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));

          // 1-click expandAll restores cleanly
          window.__TRACK5_API.expandAllDock();
          await sleep(80);
          const visibleAfterExpandAll = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));
          return {
            tuckActionEmitted,
            tuckedInStore,
            visibleAfterTuck,
            visibleAfterModalCycle,
            visibleAfterExpandAll,
          };
        })()
      `);
      assert.equal(tuckResult.tuckActionEmitted, true, "Tuck button MUST emit telemetry action === 'tuck'");
      assert.equal(tuckResult.tuckedInStore, true, "Tuck MUST persist under hostId:spaceId");
      assert.equal(tuckResult.visibleAfterTuck, false);
      assert.equal(tuckResult.visibleAfterModalCycle, false, "Closing Browser Hub modal MUST NOT pop tucked PiP back");
      assert.equal(tuckResult.visibleAfterExpandAll, true, "expandAll() MUST restore tucked PiP");

      // ── 3. P1-7: Zero 21ms ghost flash when modalOpen / modalStack / overlaysOpen / drawerOpen ──
      const ghostResult = await cdp.evalJson<{
        modalMounted: boolean;
        modalShowEvents: number;
        drawerMounted: boolean;
        drawerShowEvents: number;
        stackMounted: boolean;
        stackShowEvents: number;
      }>(`
        (async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          // Unmount PiP host, activate modalOpen, clear events, remount PiP host -> 0 pip.show & 0 DOM mount!
          await window.__TRACK5_API.remountPipHost(false);
          await sleep(40);
          window.__TRACK5_API.setModalOpen(true);
          window.__TRACK5_API.clearPipEvents();
          await window.__TRACK5_API.remountPipHost(true);
          await sleep(80);
          const modalMounted = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));
          const modalShowEvents = window.__TRACK5_API.getPipEvents().filter((e) => e.kind === "pip.show").length;

          // Drawer gate check
          await window.__TRACK5_API.remountPipHost(false);
          window.__TRACK5_API.setModalOpen(false);
          window.__TRACK5_API.setDrawerOpen(true);
          await sleep(40);
          window.__TRACK5_API.clearPipEvents();
          await window.__TRACK5_API.remountPipHost(true);
          await sleep(80);
          const drawerMounted = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));
          const drawerShowEvents = window.__TRACK5_API.getPipEvents().filter((e) => e.kind === "pip.show").length;

          // PocketModal stack gate check
          await window.__TRACK5_API.remountPipHost(false);
          window.__TRACK5_API.setDrawerOpen(false);
          window.__TRACK5_API.setModalStackCount(1);
          await sleep(40);
          window.__TRACK5_API.clearPipEvents();
          await window.__TRACK5_API.remountPipHost(true);
          await sleep(80);
          const stackMounted = Boolean(document.querySelector('[data-testid="ai-browser-floating-pip"]'));
          const stackShowEvents = window.__TRACK5_API.getPipEvents().filter((e) => e.kind === "pip.show").length;

          window.__TRACK5_API.setModalStackCount(0);
          return {
            modalMounted,
            modalShowEvents,
            drawerMounted,
            drawerShowEvents,
            stackMounted,
            stackShowEvents,
          };
        })()
      `);
      assert.equal(ghostResult.modalMounted, false);
      assert.equal(ghostResult.modalShowEvents, 0, "modalOpen must emit 0 pip.show ghost events");
      assert.equal(ghostResult.drawerMounted, false);
      assert.equal(ghostResult.drawerShowEvents, 0, "drawerOpen must emit 0 pip.show ghost events");
      assert.equal(ghostResult.stackMounted, false);
      assert.equal(ghostResult.stackShowEvents, 0, "modalStackCount > 0 must emit 0 pip.show ghost events");

      // ── 4. P1-8: CompactTraceViewport streaming click responsiveness + userToggledRef + 0 duplicate shimmer text ──
      const traceResult = await cdp.evalJson<{
        singleExpandedAfterClick: boolean;
        singleStaysExpandedAfterStream: boolean;
        singleCollapsedAfterSecondClick: boolean;
        multiRowExpandedAfterClick: boolean;
        multiAutoFollowPausedOnExpand: string | null;
        multiRowStaysExpandedAfterNewStep: boolean;
        singleHeaderText: string;
        multiHeaderText: string;
        singleAccessibleText: string;
        allShimmerDecorAriaHidden: boolean;
        allShimmerHiAriaHidden: boolean;
      }>(`
        (async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

          // Single pure-thinking streaming click & protection
          const singleHead = document.querySelector('#trace-single-box [data-testid="compact-trace-deepseek-header"]');
          if (!singleHead) throw new Error("Missing single thinking header");
          singleHead.click();
          await sleep(40);
          const singleExpandedAfterClick =
            singleHead.getAttribute("aria-expanded") === "true" &&
            Boolean(document.querySelector('#trace-single-box [data-testid="compact-trace-expanded-detail"]'));

          for (let i = 0; i < 5; i += 1) {
            window.__TRACK5_API.pushThinkingToken(" · 追加token-" + i);
            await sleep(20);
          }
          const singleStaysExpandedAfterStream =
            singleHead.getAttribute("aria-expanded") === "true" &&
            Boolean(document.querySelector('#trace-single-box [data-testid="compact-trace-expanded-detail"]'));

          singleHead.click();
          await sleep(40);
          window.__TRACK5_API.pushThinkingToken(" · 收起后继续流式");
          await sleep(30);
          const singleCollapsedAfterSecondClick =
            singleHead.getAttribute("aria-expanded") === "false" &&
            !document.querySelector('#trace-single-box [data-testid="compact-trace-expanded-detail"]');

          // Multi-step streaming row click & auto-follow pause protection
          const multiRows = document.querySelectorAll('#trace-multi-box [data-testid="compact-trace-row"] button.ctv-ds-row');
          if (multiRows.length < 2) throw new Error("Missing multi-step trace rows");
          multiRows[1].click();
          await sleep(40);
          const multiRowExpandedAfterClick =
            multiRows[1].getAttribute("aria-expanded") === "true" &&
            Boolean(document.querySelector('#trace-multi-box [data-testid="compact-trace-expanded-detail"]'));
          const vp = document.querySelector('#trace-multi-box [data-testid="compact-trace-deepseek-viewport"]');
          const multiAutoFollowPausedOnExpand = vp ? vp.getAttribute("data-autofollow-paused") : null;

          window.__TRACK5_API.pushMultiStep();
          await sleep(40);
          const multiRowsAfter = document.querySelectorAll('#trace-multi-box [data-testid="compact-trace-row"] button.ctv-ds-row');
          const multiRowStaysExpandedAfterNewStep = multiRowsAfter[1]?.getAttribute("aria-expanded") === "true";

          // Duplicate shimmer text & aria-hidden audit
          const multiHead = document.querySelector('#trace-multi-box [data-testid="compact-trace-deepseek-header"]');
          const singleHeaderText = (singleHead.textContent || "").trim();
          const multiHeaderText = (multiHead?.textContent || "").trim();
          const singleAccessibleText = window.__TRACK5_API.extractAccessibleText('#trace-single-box [data-testid="compact-trace-deepseek-header"]');

          const decorEls = Array.from(document.querySelectorAll(".ctv-shimmer-decor"));
          const hiEls = Array.from(document.querySelectorAll(".ctv-shimmer-hi"));
          const allShimmerDecorAriaHidden = decorEls.length > 0 && decorEls.every((el) => el.getAttribute("aria-hidden") === "true");
          const allShimmerHiAriaHidden = hiEls.length > 0 && hiEls.every((el) => el.getAttribute("aria-hidden") === "true" && (el.textContent || "") === "");

          return {
            singleExpandedAfterClick,
            singleStaysExpandedAfterStream,
            singleCollapsedAfterSecondClick,
            multiRowExpandedAfterClick,
            multiAutoFollowPausedOnExpand,
            multiRowStaysExpandedAfterNewStep,
            singleHeaderText,
            multiHeaderText,
            singleAccessibleText,
            allShimmerDecorAriaHidden,
            allShimmerHiAriaHidden,
          };
        })()
      `);

      assert.equal(traceResult.singleExpandedAfterClick, true, "Single streaming thinking header MUST expand immediately on click");
      assert.equal(traceResult.singleStaysExpandedAfterStream, true, "Expanded thinking row MUST stay open across streaming updates");
      assert.equal(traceResult.singleCollapsedAfterSecondClick, true, "Collapsed thinking row MUST stay collapsed across streaming updates");
      assert.equal(traceResult.multiRowExpandedAfterClick, true, "Multi-step streaming row MUST expand immediately on click");
      assert.equal(traceResult.multiRowStaysExpandedAfterNewStep, true, "Expanded multi-step row MUST stay open when new steps stream in");
      assert.equal(traceResult.allShimmerDecorAriaHidden, true);
      assert.equal(traceResult.allShimmerHiAriaHidden, true, ".ctv-shimmer-hi must render via CSS ::before with 0 duplicate DOM text");

      // ZERO duplicated shimmer strings!
      assert.ok(!traceResult.singleHeaderText.includes("思考中…思考中…"), `Duplicate shimmer text found: ${traceResult.singleHeaderText}`);
      assert.ok(!traceResult.singleAccessibleText.includes("思考中…思考中…"), `Duplicate accessible text found: ${traceResult.singleAccessibleText}`);
      assert.ok(!traceResult.multiHeaderText.includes("批量操作批量操作"), `Duplicate shimmer text found: ${traceResult.multiHeaderText}`);

      assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
      assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
    });
  });
});
