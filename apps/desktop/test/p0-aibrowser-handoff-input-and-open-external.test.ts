/**
 * Permanent P0 Regression & Real Headless Chrome Suite (Desktop — Track 2 TICK-B17-AIBROWSER-HUMAN-INPUT-RELIABLE):
 *   1. `autoCookieSync` strictly skips background cookie sync during `ownership === "agentHandoff"` or
 *      `handoffOriginated === true` (0 backend calls), and resumes cleanly once control returns to AI
 *      or on normal spaces.
 *   2. Bounded client `createDesktopPortalInputDispatcher` (`DESKTOP_PORTAL_INPUT_TIMEOUT_MS = 3_500`,
 *      `DESKTOP_PORTAL_INPUT_MAX_QUEUE = 6`) recovers immediately after a slow/hung `portal.input` RPC
 *      without wedging subsequent clicks, surfaces lightweight recovery feedback, and NEVER drops paired `pointer.up`.
 *   3. `resolveSafeExternalHttpUrl` strictly allows only `http:` / `https:` URLs and rejects
 *      `javascript:` / `file:` / `data:` / `about:blank` / malformed URLs.
 *   4. Real Vite + Headless Chrome UI acceptance across BOTH Light & Dark themes and wide (1280x720) +
 *      narrow (420x720) viewports:
 *      - Renders real `<AiBrowserTabPane />` & `<AiBrowserHandoffBar />` in `agentHandoff`, `user` takeover,
 *        and timeout-feedback states.
 *      - Verifies zero clipping, zero occlusion (`document.elementFromPoint`), valid `https://` triggers
 *        external browser opener, invalid `javascript:` disables/blocks opener, zero console/page errors.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PortalInputAction } from "@herdr-pocket/protocol";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const DESKTOP_PKG_PATH = path.join(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");
const { createServer: createViteServer } = desktopRequire("vite") as typeof import("vite");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-t2-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-t2-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-t2-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) return { url: "herdr-t2-stub:asset", shortCircuit: true };
    const parentIsRepo = typeof context.parentURL === "string" && context.parentURL.startsWith("file://") && !context.parentURL.includes("/node_modules/");
    if (parentIsRepo && (specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)) {
      const baseFs = fileURLToPath(new URL(specifier, context.parentURL));
      for (const candidate of [`${baseFs}.ts`, `${baseFs}.tsx`, path.join(baseFs, "index.ts"), path.join(baseFs, "index.tsx")]) {
        if (fs.existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    if (parentIsRepo && !specifier.startsWith("node:") && !specifier.startsWith("./") && !specifier.startsWith("../") && !specifier.startsWith("/") && !specifier.startsWith("file:") && !specifier.startsWith("herdr-t2-stub:")) {
      try { return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL }); } catch { /* fall through */ }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-t2-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-t2-stub:tauri-core") return { format: "module", shortCircuit: true, source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }' };
    if (url === "herdr-t2-stub:tauri-event") return { format: "module", shortCircuit: true, source: "export async function listen() { return () => {}; }" };
    if (url === "herdr-t2-stub:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && /\.tsx?$/.test(url) && !url.includes("/node_modules/")) {
      const fsPath = fileURLToPath(url);
      const out = ts.transpileModule(fs.readFileSync(fsPath, "utf8"), {
        fileName: fsPath,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true, sourceMap: false },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  collectLocalAiPortalCookieSyncCandidates,
  createAutoCookieSyncController,
  isHandoffOriginatedSpace,
  resetHandoffOriginatedSpacesForTest,
  shouldSuppressAutoCookieSyncForHandoff,
} = await import("../src/lib/autoCookieSync.ts");
const {
  createDesktopPortalInputDispatcher,
  DESKTOP_PORTAL_INPUT_MAX_QUEUE,
  DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE,
  DESKTOP_PORTAL_INPUT_TIMEOUT_MS,
  resolveSafeExternalHttpUrl,
} = await import("../src/components/AiBrowserHandoffBar.tsx");

const CLEANUP_MAX_RETRIES = 10;
const CLEANUP_RETRY_DELAY_MS = 100;

describe("Track 2 P0 Desktop: Handoff Cookie Isolation, Bounded Input Queue & System Browser Handoff", () => {
  test("autoCookieSync strictly skips during agentHandoff / handoffOriginated takeover and resumes afterward", async () => {
    assert.equal(shouldSuppressAutoCookieSyncForHandoff({ ownership: "agentHandoff", trigger: "space-open" }), true);
    assert.equal(shouldSuppressAutoCookieSyncForHandoff({ ownership: "user", handoffOriginated: true, trigger: "space-open" }), true);
    assert.equal(shouldSuppressAutoCookieSyncForHandoff({ ownership: "agentWorking", handoffOriginated: false, trigger: "space-open" }), false);
    assert.equal(shouldSuppressAutoCookieSyncForHandoff({ ownership: "user", handoffOriginated: false, trigger: "space-open" }), false);
    assert.equal(shouldSuppressAutoCookieSyncForHandoff({ ownership: "agentHandoff", trigger: "manual", interactive: true }), false);

    let fpCalls = 0;
    let runCalls = 0;
    const ctrl = createAutoCookieSyncController({
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      backend: {
        async getSourceFingerprint() {
          fpCalls += 1;
          return { sourceId: "chrome:Default", label: "Chrome", fingerprint: "fp-v1", updatedAtMs: 1_000 };
        },
        async runAutoSync() {
          runCalls += 1;
          return { status: "synced", sourceId: "chrome:Default", sourceLabel: "Chrome", fingerprint: "fp-v1", imported: 42, domains: 9 };
        },
      },
      requireExplicitTargetHost: true,
    });

    // 1. Opening a handed-off tab (`agentHandoff`) -> strictly 0 backend calls
    const duringHandoff = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-4",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
      ownership: "agentHandoff",
      handoffOriginated: true,
    });
    assert.equal(duringHandoff.status, "throttled");
    assert.equal(fpCalls, 0);
    assert.equal(runCalls, 0);

    // 2. User actively interacting during handoff-originated takeover (`ownership: "user", handoffOriginated: true`) -> still 0 calls
    const duringTakeover = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-4",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
      ownership: "user",
      handoffOriginated: true,
    });
    assert.equal(duringTakeover.status, "throttled");
    assert.equal(fpCalls, 0);
    assert.equal(runCalls, 0);

    // 3. Control returns to AI (`ownership: "agentWorking", handoffOriginated: false`) -> resumes normally
    const afterResume = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-4",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
      ownership: "agentWorking",
      handoffOriginated: false,
    });
    assert.equal(afterResume.status, "synced");
    assert.equal(fpCalls, 1);
    assert.equal(runCalls, 1);

    // 4. Normal non-handoff user space -> syncs normally
    const normalSpace = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "user-1",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
      ownership: "user",
      handoffOriginated: false,
    });
    assert.equal(normalSpace.status, "synced");
    assert.equal(runCalls, 2);

    // 5. Product P0-1 + QA P1-4: shared module-level handoffOriginated registry & App.tsx syncLocalAiBrowserPortals
    resetHandoffOriginatedSpacesForTest();
    const syncedLocalCdpSpaces = new Set<string>();

    // (a) Portal arrives in agentHandoff -> skipped, NOT added to syncedLocalCdpSpaces, registered in module Set
    const whileHandoff = collectLocalAiPortalCookieSyncCandidates(
      [{ hostId: "host-local", aiBrowserSpaceId: "ai-5", aiBrowserOwnership: "agentHandoff" }],
      "host-local",
      syncedLocalCdpSpaces,
    );
    assert.deepEqual(whileHandoff, []);
    assert.equal(syncedLocalCdpSpaces.has("host-local:ai-5"), false, "skipped handoff space must NOT be marked synced");
    assert.equal(isHandoffOriginatedSpace("host-local", "ai-5"), true);

    // (b) User takes over (ownership -> user) & tab unmounts/remounts -> still suppressed even if caller omits handoffOriginated
    const whileUserTakeover = collectLocalAiPortalCookieSyncCandidates(
      [{ hostId: "host-local", aiBrowserSpaceId: "ai-5", aiBrowserOwnership: "user" }],
      "host-local",
      syncedLocalCdpSpaces,
    );
    assert.deepEqual(whileUserTakeover, []);
    assert.equal(syncedLocalCdpSpaces.has("host-local:ai-5"), false);
    const remountSync = await ctrl.syncTarget({
      target: "cdp",
      spaceId: "ai-5",
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: "host-local",
      trigger: "space-open",
      ownership: "user",
    });
    assert.equal(remountSync.status, "throttled", "module-level registry must preserve suppression across unmount/remount");
    assert.equal(runCalls, 2);

    // (c) Control returns to AI (ownership -> agentWorking) -> cleared & resumed cleanly!
    const afterHandBack = collectLocalAiPortalCookieSyncCandidates(
      [{ hostId: "host-local", aiBrowserSpaceId: "ai-5", aiBrowserOwnership: "agentWorking" }],
      "host-local",
      syncedLocalCdpSpaces,
    );
    assert.equal(afterHandBack.length, 1);
    assert.equal(afterHandBack[0]?.spaceId, "ai-5");
    assert.equal(syncedLocalCdpSpaces.has("host-local:ai-5"), true);
    assert.equal(isHandoffOriginatedSpace("host-local", "ai-5"), false);
    const resumedRun = await ctrl.syncTarget({
      target: "cdp",
      spaceId: afterHandBack[0]!.spaceId,
      isLocalHost: true,
      localHostId: "host-local",
      targetHostId: afterHandBack[0]!.hostId,
      trigger: "startup",
      ownership: afterHandBack[0]!.ownership,
      handoffOriginated: afterHandBack[0]!.handoffOriginated,
    });
    assert.equal(resumedRun.status, "synced");
    assert.equal(runCalls, 3);

    // (d) Space closes -> both syncedLocalCdpSpaces and handoffOriginatedSpaces prune cleanly
    collectLocalAiPortalCookieSyncCandidates([], "host-local", syncedLocalCdpSpaces);
    assert.equal(syncedLocalCdpSpaces.size, 0);
  });

  test("client portal input dispatcher recovers immediately after slow/hung RPC, surfaces feedback, and never drops pointer.up", async () => {
    assert.equal(DESKTOP_PORTAL_INPUT_TIMEOUT_MS, 3_500);
    assert.equal(DESKTOP_PORTAL_INPUT_MAX_QUEUE, 6);

    const feedbackEvents: Array<string | null> = [];
    const sent: Array<{ action: string; timeoutMs: number }> = [];
    let hangFirst = true;

    const dispatcher = createDesktopPortalInputDispatcher({
      timeoutMs: 120,
      maxQueue: DESKTOP_PORTAL_INPUT_MAX_QUEUE,
      onTimeoutFeedback: (msg) => feedbackEvents.push(msg),
      send: (input: PortalInputAction, timeoutMs: number) => {
        const label = input.type === "pointer" ? `pointer:${input.action}` : input.type;
        sent.push({ action: label, timeoutMs });
        if (hangFirst && input.type === "pointer" && input.action === "down") {
          hangFirst = false;
          // Never resolves -> must time out in bounded time without wedging subsequent clicks
          return new Promise(() => {});
        }
        return Promise.resolve({ ok: true });
      },
    });

    const firstStart = performance.now();
    const firstDone = dispatcher.dispatch({ type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    let afterFirstAt = 0;
    const trackedFirst = firstDone.then(() => { afterFirstAt = performance.now(); });

    // Queue overflow burst of 10 clicks plus a trailing paired `pointer.up` while head is hung
    const queued: Array<Promise<void>> = [];
    for (let i = 0; i < 10; i += 1) {
      queued.push(dispatcher.dispatch({ type: "pointer", action: "click", nx: 0.2 + i * 0.05, ny: 0.4, button: "left" }));
    }
    const pairedUp = dispatcher.dispatch({ type: "pointer", action: "up", nx: 0.5, ny: 0.5, button: "left" });

    assert.ok(dispatcher.getPendingCount() <= DESKTOP_PORTAL_INPUT_MAX_QUEUE + 1, "queue must stay bounded under burst");
    await Promise.all([trackedFirst, ...queued, pairedUp]);
    const totalMs = performance.now() - firstStart;
    const recoveryMs = performance.now() - afterFirstAt;

    assert.ok(totalMs < 1_000, `hung head must recover swiftly instead of multi-second wedge (got ${Math.round(totalMs)}ms)`);
    assert.ok(recoveryMs < 100, `queued clicks + paired up after timeout must drain quickly (got ${recoveryMs.toFixed(1)}ms)`);
    assert.equal(feedbackEvents[0], DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE);
    assert.equal(feedbackEvents[feedbackEvents.length - 1], null, "subsequent ok click must clear transient timeout feedback");
    assert.ok(sent.some((s) => s.action === "pointer:up"), "paired pointer.up MUST NEVER be dropped under queue overflow");
    assert.ok(sent.filter((s) => s.action === "pointer:click").length <= DESKTOP_PORTAL_INPUT_MAX_QUEUE, "excess clicks evicted cleanly");
    dispatcher.dispose();

    // QA P2-1: dispose() actively clears all in-flight runBounded timers and resolves pending dispatch immediately
    const hungDispatcher = createDesktopPortalInputDispatcher({
      timeoutMs: 30_000,
      send: () => new Promise(() => {}),
    });
    const inFlight = hungDispatcher.dispatch({ type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hungDispatcher.getActiveTimerCount(), 1, "in-flight bounded RPC must track active timer");
    hungDispatcher.dispose();
    assert.equal(hungDispatcher.getActiveTimerCount(), 0, "dispose() must actively clear all in-flight timers");
    await inFlight;
  });

  test("resolveSafeExternalHttpUrl permits only http:/https: and strictly blocks unsafe schemes", () => {
    assert.equal(resolveSafeExternalHttpUrl("https://pocket.example.com/challenge?step=1"), "https://pocket.example.com/challenge?step=1");
    assert.equal(resolveSafeExternalHttpUrl("http://pocket.example.com/login"), "http://pocket.example.com/login");
    for (const unsafe of [
      "",
      "   ",
      "about:blank",
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "chrome://settings",
      "not-a-valid-url",
      "ht\ttps://pocket.example.com/login",
      "https://pocket.example.com/login\r\n",
      "https://pocket.example.com/\u0000",
      "\u001fhttps://pocket.example.com",
      "https://pocket.example.com/\u007f",
      "https://pocket.example.com/\npath",
    ]) {
      assert.equal(resolveSafeExternalHttpUrl(unsafe), null, `unsafe URL "${unsafe}" MUST be rejected`);
    }
  });

  test("Real Headless Chrome (Light + Dark, wide + narrow): handoff & takeover bars render 「系统浏览器打开」 with 0 clipping, 0 occlusion, valid https opens external, javascript: blocked, 0 console/page errors", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-b17-track2-vite-"));
    let vite: Awaited<ReturnType<typeof createViteServer>> | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      const proc = browser?.proc;
      try {
        proc?.stderr?.removeAllListeners();
        proc?.stderr?.destroy();
        proc?.stdout?.removeAllListeners();
        proc?.stdout?.destroy();
      } catch {
        // ignore
      }
      await browser?.close();
      try {
        proc?.unref?.();
      } catch {
        // ignore
      }
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    });

    const virtualUrl = "/__b17_track2_handoff_harness__.tsx";
    const virtualFile = path.join(DESKTOP_ROOT, "__b17_track2_handoff_harness__.tsx");
    const harnessCode = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/ai-browser.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AiBrowserTabPane } from "./src/components/AiBrowserTabPane";
      import { AiBrowserHandoffBar, DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE } from "./src/components/AiBrowserHandoffBar";
      import { ingestPortalStreamEvent } from "./src/lib/portalClient";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { DEMO_URL, mockApi } from "./src/lib/mock";

      settingsStore.set({ server: DEMO_URL, deviceId: "track2-qa-viewer", deviceName: "Track2 QA" });
      const openedUrls: string[] = [];
      (window as any).__openedExternalUrls = openedUrls;
      window.open = ((url?: string | URL) => {
        openedUrls.push(String(url ?? ""));
        return null;
      }) as typeof window.open;

      liveStore.set((prev) => ({
        ...prev,
        hasSnapshot: true,
        devices: {
          ...prev.devices,
          "dev-mac": { id: "dev-mac", name: "Demo Mac", kind: "host", online: true, lastSeen: Date.now() },
        },
      }));

      let currentOwnership: "agentHandoff" | "user" = "agentHandoff";
      let currentUrl = "https://pocket.example.com/verify-step";
      let portalSeedSeq = 1;

      const seedPortal = () => {
        ingestPortalStreamEvent(
          {
            kind: "portal_event",
            action: portalSeedSeq === 1 ? "opened" : "updated",
            at: Date.now() + portalSeedSeq++,
            item: {
              id: "ptl-aib-ai-4",
              hostId: "dev-mac",
              kind: "browser",
              title: "验证页面",
              url: currentUrl,
              canInteract: true,
              width: 698,
              height: 902,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              aiBrowserSpaceId: "ai-4",
              aiBrowserPageLabel: "p1",
              aiBrowserOwnership: currentOwnership,
              aiBrowserStatusText: currentOwnership === "agentHandoff" ? "需要你完成真人验证" : "你已接管",
            },
          },
          "dev-mac",
        );
      };
      seedPortal();

      const origCall = mockApi.call.bind(mockApi);
      mockApi.call = async (to: string, method: string, params?: Record<string, unknown>) => {
        if (method === "browser.status") {
          return {
            enabled: true,
            backend: "cdp",
            activeSpaceId: "ai-4",
            spaces: [
              {
                id: "ai-4",
                name: "AI 浏览空间",
                kind: "ai",
                ownership: currentOwnership,
                statusText: currentOwnership === "agentHandoff" ? "等待你完成页面验证" : "你已接管",
                handoffReason: currentOwnership === "agentHandoff" ? "检测到页面验证，请手动操作" : undefined,
                activePage: "p1",
                portalId: "ptl-aib-ai-4",
                ownerAgentId: "dev-mac/hc:a1",
                profileId: "default",
                profileLabel: "Pocket 持久",
                authState: currentOwnership === "agentHandoff" ? "needs_human" : "ready",
                revision: 2,
                pages: [{ label: "p1", url: currentUrl, title: "验证页面", active: true }],
              },
            ],
          };
        }
        if (method === "browser.act") {
          if (params?.op === "takeover") {
            currentOwnership = "user";
            seedPortal();
            return { ok: true, spaceId: "ai-4", page: "p1", ownership: "user", revision: 3 };
          }
          if (params?.op === "resume") {
            currentOwnership = "agentHandoff";
            seedPortal();
            return { ok: true, spaceId: "ai-4", page: "p1", ownership: "agentHandoff", revision: 4 };
          }
        }
        return origCall(to, method, params);
      };

      function Harness() {
        const [theme, setTheme] = useState<"light" | "dark">("light");
        const [shellWidth, setShellWidth] = useState<number>(1120);
        const [mountPane, setMountPane] = useState<boolean>(true);
        const [probeUrl, setProbeUrl] = useState<string>("https://pocket.example.com/verify-step");
        const [probeOwnership, setProbeOwnership] = useState<"agentHandoff" | "user">("agentHandoff");
        const [showFeedback, setShowFeedback] = useState<boolean>(false);

        useEffect(() => {
          document.documentElement.setAttribute("data-theme", theme);
        }, [theme]);

        useEffect(() => {
          (window as any).__track2Harness = {
            setTheme: (next: "light" | "dark") => setTheme(next),
            setShellWidth: (w: number) => setShellWidth(w),
            setMountPane: (mounted: boolean) => setMountPane(mounted),
            setScenario: (next: { ownership: "agentHandoff" | "user"; url: string; feedback?: boolean }) => {
              currentOwnership = next.ownership;
              currentUrl = next.url;
              seedPortal();
              setProbeOwnership(next.ownership);
              setProbeUrl(next.url);
              setShowFeedback(Boolean(next.feedback));
            },
            clearOpenedUrls: () => { openedUrls.length = 0; },
            getOpenedUrls: () => [...openedUrls],
          };
        }, []);

        return (
          <ToastProvider>
            <div style={{ width: "100vw", height: "100vh", padding: 12, boxSizing: "border-box", background: "var(--page)", display: "flex", flexDirection: "column", gap: 10 }}>
              <div data-testid="track2-aib-shell" style={{ width: shellWidth + "px", maxWidth: "100%", height: "420px", display: "flex", flexDirection: "column", overflow: "hidden", border: "1px solid var(--divider)", borderRadius: 10 }}>
                {mountPane ? <AiBrowserTabPane hostId="dev-mac" spaceId="ai-4" portalId="ptl-aib-ai-4" title="AI 浏览器" active /> : null}
              </div>
              <div data-testid="track2-bar-probe" style={{ width: shellWidth + "px", maxWidth: "100%", border: "1px solid var(--divider)", borderRadius: 8, overflow: "hidden" }}>
                <AiBrowserHandoffBar
                  ownership={probeOwnership}
                  hasLiveSession
                  isAiAssociated
                  handoffOriginated
                  handoffReason="检测到页面验证，请手动操作"
                  statusText="等待你的操作"
                  currentUrl={probeUrl}
                  busyOp={null}
                  inputFeedback={showFeedback ? DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE : null}
                  onTakeover={() => setProbeOwnership("user")}
                  onResume={() => setProbeOwnership("agentHandoff")}
                />
              </div>
            </div>
          </ToastProvider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Harness />);
    `;

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port: vitePort, strictPort: true, fs: { allow: [DESKTOP_ROOT, REPO_ROOT] } },
      logLevel: "silent",
      plugins: [
        {
          name: "b17-track2-harness",
          enforce: "pre",
          resolveId(id) {
            if (id === virtualUrl || id === virtualFile) return virtualFile;
            return null;
          },
          load(id) {
            if (id === virtualFile) return harnessCode;
            return null;
          },
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if ((req.url || "").split("?")[0] === "/track2-harness.html") {
                const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8" /></head><body style="margin:0;overflow:hidden;"><div id="root"></div><script type="module" src="${virtualUrl}"></script></body></html>`;
                const html = await server.transformIndexHtml("/track2-harness.html", rawHtml);
                res.statusCode = 200;
                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.end(html);
                return;
              }
              next();
            });
          },
        },
      ],
    });
    await vite.listen();

    browser = await HeadlessCdpSession.launch(chromeBin);
    await browser.setViewport(1280, 720);
    await browser.goto(`http://127.0.0.1:${vitePort}/track2-harness.html`);
    await browser.waitFor(`Boolean(document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-handoff-banner"]'))`);

    const checkGeometry = async (containerSelector: string, expectedBtnTestId: string) =>
      browser!.evalJson(`(() => {
        const vw = window.innerWidth, vh = window.innerHeight;
        const root = document.querySelector(${JSON.stringify(containerSelector)});
        const btn = root?.querySelector(${JSON.stringify(`[data-testid="${expectedBtnTestId}"]`)});
        if (!(btn instanceof HTMLButtonElement)) return { ok: false, reason: "missing button " + ${JSON.stringify(expectedBtnTestId)} };
        const r = btn.getBoundingClientRect();
        const clipped = r.width < 10 || r.height < 10 || r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const occluded = !hit || (hit !== btn && !btn.contains(hit));
        return { ok: !clipped && !occluded, clipped, occluded, disabled: btn.disabled, text: (btn.textContent || "").trim(), rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) } };
      })()`);

    for (const theme of ["light", "dark"] as const) {
      await browser.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }],
      });
      await browser.evalJson(`window.__track2Harness.setTheme(${JSON.stringify(theme)})`);

      for (const [vpW, shellW] of [[1280, 1120], [560, 536], [440, 412]] as const) {
        await browser.setViewport(vpW, 720);
        await browser.evalJson(`window.__track2Harness.setShellWidth(${shellW})`);

        // 1) agentHandoff with valid https:// URL
        await browser.evalJson(`window.__track2Harness.setScenario({ ownership: "agentHandoff", url: "https://pocket.example.com/verify-step", feedback: true }); window.__track2Harness.clearOpenedUrls();`);
        await browser.waitFor(`Boolean(document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-handoff-banner"]'))`);
        await browser.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const handoffOpenGeo = await checkGeometry('[data-testid="track2-aib-shell"]', "ai-browser-open-external-btn");
        assert.equal(handoffOpenGeo.ok, true, `[${theme} ${vpW}px] handoff open-external btn geometry failed: ${JSON.stringify(handoffOpenGeo)}`);
        assert.equal(handoffOpenGeo.disabled, false);
        assert.equal(handoffOpenGeo.text, "系统浏览器打开");

        const handoffTakeoverGeo = await checkGeometry('[data-testid="track2-aib-shell"]', "ai-browser-takeover-btn");
        assert.equal(handoffTakeoverGeo.ok, true, `[${theme} ${vpW}px] handoff takeover btn geometry failed: ${JSON.stringify(handoffTakeoverGeo)}`);

        // Click valid https:// external button -> triggers window.open with exact URL
        await browser.evalJson(`document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-open-external-btn"]').click()`);
        const openedAfterHandoff = await browser.evalJson(`window.__track2Harness.getOpenedUrls()`);
        assert.deepEqual(openedAfterHandoff, ["https://pocket.example.com/verify-step"]);

        // Feedback strip visible & unclipped
        const fbOk = await browser.evalJson(`(() => {
          const el = document.querySelector('[data-testid="track2-bar-probe"] [data-testid="ai-browser-input-feedback"]');
          if (!(el instanceof HTMLElement)) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.right <= window.innerWidth && el.textContent?.includes(${JSON.stringify(DESKTOP_PORTAL_INPUT_TIMEOUT_MESSAGE)});
        })()`);
        assert.equal(fbOk, true, `[${theme} ${vpW}px] input timeout feedback banner must render cleanly`);

        // 2) User takeover bar with valid https:// URL + unmount/remount persistence + zero duplicate 交还 AI + zero text truncation
        await browser.evalJson(`window.__track2Harness.setScenario({ ownership: "user", url: "https://pocket.example.com/verify-step", feedback: false }); window.__track2Harness.clearOpenedUrls();`);
        await browser.evalJson(`window.__track2Harness.setMountPane(false);`);
        await browser.waitFor(`!document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-takeover-bar"]')`);
        await browser.evalJson(`window.__track2Harness.setMountPane(true);`);
        await browser.waitFor(`Boolean(document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-takeover-bar"]'))`);
        await browser.evalJson(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const takeoverAudit = await browser.evalJson(`(() => {
          const shell = document.querySelector('[data-testid="track2-aib-shell"]');
          const resumeButtons = [...(shell?.querySelectorAll('button') ?? [])].filter((b) => (b.textContent || '').trim() === '交还 AI');
          const bar = shell?.querySelector('[data-testid="ai-browser-takeover-bar"]');
          const textEl = bar?.querySelector('.aib-handoff-text');
          return {
            resumeBtnCount: resumeButtons.length,
            text: textEl ? (textEl.textContent || '').trim() : '',
            truncated: textEl instanceof HTMLElement ? textEl.scrollWidth > textEl.clientWidth + 1 : true,
            borderStyleAttr: bar instanceof HTMLElement ? bar.style.borderBottomColor : '',
          };
        })()`);
        assert.equal(takeoverAudit.resumeBtnCount, 1, `[${theme} ${vpW}px] must render strictly 1 「交还 AI」 button (zero duplicate in toolbar), got ${takeoverAudit.resumeBtnCount}`);
        assert.equal(takeoverAudit.text, "协助中：可直接操作或用系统浏览器打开", `[${theme} ${vpW}px] handoffOriginated copy must survive unmount/remount`);
        assert.equal(takeoverAudit.truncated, false, `[${theme} ${vpW}px] narrow takeover banner copy must not truncate`);
        assert.equal(takeoverAudit.borderStyleAttr, "var(--divider)", `[${theme} ${vpW}px] mint takeover bar must use var(--divider) bottom border`);

        const takeoverOpenGeo = await checkGeometry('[data-testid="track2-aib-shell"]', "ai-browser-open-external-btn");
        assert.equal(takeoverOpenGeo.ok, true, `[${theme} ${vpW}px] takeover open-external btn geometry failed: ${JSON.stringify(takeoverOpenGeo)}`);
        assert.equal(takeoverOpenGeo.disabled, false);

        const takeoverResumeGeo = await checkGeometry('[data-testid="track2-aib-shell"]', "ai-browser-resume-btn");
        assert.equal(takeoverResumeGeo.ok, true, `[${theme} ${vpW}px] takeover resume btn geometry failed: ${JSON.stringify(takeoverResumeGeo)}`);

        await browser.evalJson(`document.querySelector('[data-testid="track2-aib-shell"] [data-testid="ai-browser-open-external-btn"]').click()`);
        const openedAfterTakeover = await browser.evalJson(`window.__track2Harness.getOpenedUrls()`);
        assert.deepEqual(openedAfterTakeover, ["https://pocket.example.com/verify-step"]);

        // 3) Invalid javascript: URL -> button disabled & strictly blocks external opener (0 calls)
        await browser.evalJson(`window.__track2Harness.setScenario({ ownership: "agentHandoff", url: "javascript:alert(1)", feedback: false }); window.__track2Harness.clearOpenedUrls();`);
        await browser.waitFor(`document.querySelector('[data-testid="track2-bar-probe"] [data-testid="ai-browser-open-external-btn"]')?.disabled === true`);
        await browser.evalJson(`document.querySelector('[data-testid="track2-bar-probe"] [data-testid="ai-browser-open-external-btn"]').click()`);
        const openedAfterUnsafe = await browser.evalJson(`window.__track2Harness.getOpenedUrls()`);
        assert.deepEqual(openedAfterUnsafe, [], `[${theme} ${vpW}px] javascript: URL must NEVER invoke external opener`);
      }
    }

    assert.deepEqual(browser.pageErrors, [], `Expected 0 uncaught page errors, got: ${JSON.stringify(browser.pageErrors)}`);
    assert.deepEqual(browser.consoleErrors, [], `Expected 0 console errors, got: ${JSON.stringify(browser.consoleErrors)}`);
  });
});
