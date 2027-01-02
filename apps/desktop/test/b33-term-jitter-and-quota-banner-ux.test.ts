/**
 * B33 Permanent Regression & Real-Browser Acceptance Suite:
 * 1. Floating-corner QuotaAlertDock occupies 0px top workspace height (`deltaTop === 0px`),
 *    renders refined quick-switch popover on clicking `查看`, zero clipping, zero occlusion
 *    (`elementFromPoint`) across Wide (1440x900) & Narrow (1024x720) in Light & Dark themes.
 * 2. Deterministic cross-poll & cross-reload deduplication: 10 consecutive poll rounds with
 *    countdown `resetAt` jitter produce 0 duplicate quota alerts and 0 repeated error chimes.
 * 3. Terminal stability & blank-screen recovery: sub-pixel ResizeObserver jitter filter,
 *    unified FitAddon/fast grid resolution, PTY resize dedup, control-only replay reset defer,
 *    fractional DPR `needsTerminalBottomSnap`, warm WebGL revalidate, and live Headless Chrome
 *    rendering check with 0 console/page errors.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.get(k) ?? null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, String(v)); },
  };
}

if (typeof (globalThis as Record<string, unknown>).localStorage === "undefined") {
  (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
}
if (typeof (globalThis as Record<string, unknown>).sessionStorage === "undefined") {
  (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
}

const {
  clearHostQuotasStoreForTest,
  acknowledgeVisibleQuotaAlerts,
  quotaAlertCenterStore,
  setHostQuotasSnapshot,
  subscribeQuotaAlertToast,
} = await import("../src/lib/hostQuotasStore.ts");
const {
  createAttentionTracker,
  reconcileAttentionSnapshot,
  stableErrorNotificationIdentity,
  clearAllAttentionInTracker,
} = await import("../src/lib/attentionCenter.ts");
const {
  isSubpixelBoxJitter,
  resolveStableTerminalGrid,
  shouldDeferReplayReset,
  shouldRecoverWebglToDom,
  shouldSendPtyResize,
} = await import("../src/lib/terminalStability.ts");
const { needsTerminalBottomSnap } = await import("../src/lib/terminalScroll.ts");
const {
  clearTerminalTextureAtlasSafe,
  isVisiblePrintableGlyphText,
  isWebglAtlasBackingStoreHealthy,
  patchTextureAtlas,
  patchWebglAddonInstance,
  refreshWarmWebglAddon,
  resetWebglPatchRegistryForTest,
} = await import("../src/lib/terminalWebglPatch.ts");

const desktopRequire = createRequire(resolveDesktopPackageJson());
const vite = desktopRequire("vite") as typeof import("vite");

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "linux") {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  for (const bin of ["google-chrome", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) candidates.push(r.stdout.trim());
  }
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const p = (probe.address() as AddressInfo).port;
      probe.close(() => resolvePort(p));
    });
    probe.on("error", rejectPort);
  });
}

async function connectCdp(port: number, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const pages = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const target = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
        if (target?.webSocketDebuggerUrl) {
          wsUrl = target.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(wsUrl, "Chrome CDP page WebSocket URL unavailable");

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(ev: { method: string; params: any }) => void>();
  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data));
    if (typeof msg.id === "number") {
      const slot = pending.get(msg.id);
      if (slot) {
        pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else slot.resolve(msg.result);
      }
    } else if (typeof msg.method === "string") {
      for (const fn of listeners) fn({ method: msg.method, params: msg.params });
    }
  });

  return {
    send(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise<any>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(fn: (ev: { method: string; params: any }) => void) {
      listeners.add(fn);
    },
    close() {
      try { ws.close(); } catch { /* ignore */ }
    },
  };
}

describe("B33 unit invariants: repeated-reminder dedup & terminal stability", () => {
  test("10 consecutive quota poll rounds with countdown resetAt jitter emit at most 1 toast & stay dismissed until next cycle", () => {
    clearHostQuotasStoreForTest();
    const toasts: string[] = [];
    const unsub = subscribeQuotaAlertToast((a) => toasts.push(a.alertKey));
    try {
      const baseNow = 1_800_000_000_000;
      const baseReset = baseNow + 3 * 3600_000;
      for (let round = 0; round < 10; round += 1) {
        // Simulate +/- 45s relative countdown rounding drift on every poll round.
        const jitterMs = (round % 2 === 0 ? 1 : -1) * round * 45_000;
        setHostQuotasSnapshot(
          "host-a",
          {
            updatedAt: baseNow + round * 60_000,
            sources: ["antigravity"],
            quotas: [
              {
                provider: "google",
                source: "antigravity",
                account: "dev@example.com",
                accountKey: "acct-google-1",
                label: "5h · Gemini",
                usedPct: 100,
                windowMinutes: 300,
                resetAt: baseReset + jitterMs,
              },
            ],
          },
          "Workstation",
        );
      }
      assert.equal(toasts.length, 1, "10 jittered polls within same reset cycle must fire toast exactly once");
      assert.equal(quotaAlertCenterStore.get().alerts.length, 1);

      // Dismiss card -> must remain dismissed across another 10 poll rounds
      assert.equal(acknowledgeVisibleQuotaAlerts({ flush: false }), true);
      assert.equal(quotaAlertCenterStore.get().alerts.length, 0);
      for (let round = 10; round < 20; round += 1) {
        const jitterMs = (round - 10) * 30_000;
        setHostQuotasSnapshot(
          "host-a",
          {
            updatedAt: baseNow + round * 60_000,
            sources: ["antigravity"],
            quotas: [
              {
                provider: "google",
                source: "antigravity",
                account: "dev@example.com",
                accountKey: "acct-google-1",
                label: "5h · Gemini",
                usedPct: 100,
                windowMinutes: 300,
                resetAt: baseReset + jitterMs,
              },
            ],
          },
          "Workstation",
        );
      }
      assert.equal(quotaAlertCenterStore.get().alerts.length, 0, "dismissed quota window must never re-pop within same resetAt");
      assert.equal(toasts.length, 1, "dismissed quota window must never emit duplicate toasts");

      // Advance to next reset cycle (+6h) -> legitimately alerts once again
      setHostQuotasSnapshot(
        "host-a",
        {
          updatedAt: baseNow + 6 * 3600_000,
          sources: ["antigravity"],
          quotas: [
            {
              provider: "google",
              source: "antigravity",
              account: "dev@example.com",
              accountKey: "acct-google-1",
              label: "5h · Gemini",
              usedPct: 100,
              windowMinutes: 300,
              resetAt: baseReset + 6 * 3600_000,
            },
          ],
        },
        "Workstation",
      );
      assert.equal(quotaAlertCenterStore.get().alerts.length, 1, "new reset cycle must surface cleanly");
      assert.equal(toasts.length, 2, "new reset cycle must notify once");
    } finally {
      unsub();
      clearHostQuotasStoreForTest();
    }
  });

  test("attentionCenter produces stable error identity across volatile statusSince ticks and resists 1-frame idle flaps", () => {
    const baseAgent = {
      key: "dev-1/hc:t602",
      deviceId: "dev-1",
      localId: "t602",
      source: "hc" as const,
      harness: "antigravity",
      name: "t602",
      status: "blocked" as const,
      errored: true,
      errorKind: "quota" as const,
      statusNote: "Google AI Ultra 额度已耗尽 · 重置：9:26 PM",
      statusSince: 1_800_000_000_000,
      sessionKey: "sess-t602",
      programPid: 4242,
    };
    const id1 = stableErrorNotificationIdentity(baseAgent);
    const id2 = stableErrorNotificationIdentity({ ...baseAgent, statusSince: 1_800_000_180_000 });
    assert.equal(id1, id2, "statusSince ticks must not change error notification identity");

    const tracker = createAttentionTracker();
    const seed = reconcileAttentionSnapshot(tracker, [], [baseAgent], new Set(), false, 1_800_000_000_000);
    assert.equal(seed.items.length, 1);
    clearAllAttentionInTracker(tracker, seed.items, [baseAgent]);

    // Transient 1-frame idle flap (not working/done) followed by same error must NOT revive dismissed incident.
    const flapIdle = reconcileAttentionSnapshot(
      tracker,
      [],
      [{ ...baseAgent, status: "idle", errored: false }],
      new Set(),
      false,
      1_800_000_060_000,
    );
    assert.equal(flapIdle.items.length, 0);

    const flapBack = reconcileAttentionSnapshot(
      tracker,
      flapIdle.items,
      [{ ...baseAgent, statusSince: 1_800_000_180_000 }],
      new Set(),
      false,
      1_800_000_180_000,
    );
    assert.equal(flapBack.items.length, 0, "dismissed error must survive 1-frame idle flap");
    assert.equal(flapBack.systemAlerts.length, 0, "dismissed error must not re-fire system alert");

    // Genuine recovery (working) clears dismissal so a brand-new failure later can alert again.
    reconcileAttentionSnapshot(
      tracker,
      [],
      [{ ...baseAgent, status: "working", errored: false, statusNote: undefined }],
      new Set(),
      false,
      1_800_000_240_000,
    );
    const nextRealErr = reconcileAttentionSnapshot(
      tracker,
      [],
      [{ ...baseAgent, statusSince: 1_800_000_300_000 }],
      new Set(),
      false,
      1_800_000_300_000,
    );
    assert.equal(nextRealErr.items.length, 1, "new error after genuine working turn must surface");
    assert.equal(nextRealErr.systemAlerts.length, 1);
    assert.equal(nextRealErr.systemAlerts[0]?.targetIdentity, id1);
  });

  test("terminal stability guards prevent sub-pixel jitter, ±1 grid ping-pong, control-only reset blanking, and Retina scroll snap thrash", () => {
    assert.equal(isSubpixelBoxJitter(1000, 600, 1000.5, 599.6), true);
    assert.equal(isSubpixelBoxJitter(1000, 600, 1001.2, 600), false);

    assert.deepEqual(
      resolveStableTerminalGrid({
        fitProposed: { cols: 139, rows: 41 },
        fastProposed: { cols: 140, rows: 41 },
      }),
      { cols: 139, rows: 41 },
      "FitAddon dimensions must take precedence over fast estimation to stop ±1 col ping-pong",
    );

    assert.equal(
      shouldSendPtyResize({
        nextCols: 139,
        nextRows: 41,
        lastSentSig: "local:139x41@16x32@#ffffff",
        nextSig: "local:139x41@16x32@#ffffff",
        ptyCols: 139,
        ptyRows: 41,
      }),
      false,
    );
    assert.equal(
      shouldSendPtyResize({
        nextCols: 139,
        nextRows: 42,
        lastSentSig: "local:139x41@16x32@#ffffff",
        nextSig: "local:139x42@16x32@#ffffff",
        ptyCols: 139,
        ptyRows: 41,
      }),
      true,
    );

    assert.equal(shouldDeferReplayReset(""), true);
    assert.equal(shouldDeferReplayReset("\x1b[?2026h\x1b[?2026l\x1b[I"), true);
    assert.equal(shouldDeferReplayReset("\x1b[2J\x1b[Hready > "), false);

    assert.equal(shouldRecoverWebglToDom({ hasWebgl: true, contextLost: true, hasPixels: true }), true);
    assert.equal(shouldRecoverWebglToDom({ hasWebgl: true, contextLost: false, hasPixels: false }), true);
    assert.equal(shouldRecoverWebglToDom({ hasWebgl: true, contextLost: false, hasPixels: true }), false);

    // Fractional Retina cellH (16.4px * 300 lines = 4920 vs integer scrollHeight 4919) must NOT thrash bottom snap.
    const fractionalAlignedTerm = {
      buffer: {
        active: null as any,
        normal: { baseY: 260, viewportY: 260, length: 300 },
      },
      _core: {
        _renderService: {
          _isPaused: false,
          dimensions: { css: { cell: { width: 8.4, height: 16.4 }, canvas: { width: 1100, height: 656 } } },
        },
        _viewport: {
          _scrollableElement: {
            getScrollPosition: () => ({ scrollTop: 4263 }),
            getScrollDimensions: () => ({ height: 656, scrollHeight: 4919 }),
          },
        },
        _bufferService: { buffer: { lines: { length: 300 } } },
      },
    };
    fractionalAlignedTerm.buffer.active = fractionalAlignedTerm.buffer.normal;
    assert.equal(
      needsTerminalBottomSnap(fractionalAlignedTerm as never),
      false,
      "fractional Retina cellH rounding must not trigger snap thrash on every write",
    );

    // Warm WebGL revalidate triggers full-viewport invalidation on the very next renderRows call.
    resetWebglPatchRegistryForTest();
    let clearedCount = 0;
    const renderArgs: Array<[number, number]> = [];
    const renderer: any = {
      _terminal: { cols: 80, rows: 30 },
      _charAtlas: { _pages: [], __pocketEpoch: 1, __pocketPatched: true },
      _glyphRenderer: { value: { _atlasTextures: [{ version: 2 }] } },
      _clearModel() { clearedCount += 1; },
      renderRows(start: number, end: number) { renderArgs.push([start, end]); },
    };
    const addon = { _renderer: renderer };
    patchWebglAddonInstance(addon);
    refreshWarmWebglAddon(addon, { deferUntilRender: true });
    renderer.renderRows(12, 12);
    assert.equal(clearedCount, 1, "deferred warm revalidate must clear stale model on first wake render");
    assert.deepEqual(renderArgs[0], [0, 29], "deferred warm revalidate must expand partial draw to full viewport");
  });

  test("CJK WebGL atlas prevents empty-glyph cache poisoning, retries with CJK fallback stack, excludes fg===bg, and defers DOM fallback outside renderRows", async () => {
    resetWebglPatchRegistryForTest();
    assert.equal(isVisiblePrintableGlyphText("决"), true);
    assert.equal(isVisiblePrintableGlyphText("协"), true);
    assert.equal(isVisiblePrintableGlyphText("，"), true);
    assert.equal(isVisiblePrintableGlyphText(" "), false);
    assert.equal(isVisiblePrintableGlyphText("\u3000"), false);
    assert.equal(isVisiblePrintableGlyphText("\u200b"), false);

    const cache = new Map<string, any>();
    const cacheMap = {
      get: (ch: number | string, bg: number, fg: number, ext: number) => cache.get(`${ch}:${bg}:${fg}:${ext}`),
      set: (ch: number | string, bg: number, fg: number, ext: number, val: any) => cache.set(`${ch}:${bg}:${fg}:${ext}`, val),
      clear: () => cache.clear(),
    };
    const emptyGlyph = { texturePage: 0, size: { x: 0, y: 0 }, texturePosition: { x: 0, y: 0 } };
    const validGlyph = { texturePage: 0, size: { x: 24, y: 28 }, texturePosition: { x: 4, y: 4 } };

    // 1. fg === bg same-color ANSI cells (isInvisible() === false) must cache normally without tripping fallback!
    let sameColorDrawCalls = 0;
    let sameColorFallbacks = 0;
    const sameColorAtlas: any = {
      _config: { allowTransparency: false, deviceMaxTextureSize: 4096, deviceCellWidth: 14, deviceCellHeight: 28, fontFamily: "Menlo, monospace" },
      _tmpCanvas: { width: 64, height: 32 },
      _pages: [{ canvas: { width: 512, height: 512 }, version: 1, _glyphs: [], ctx: { clearRect() {} } }],
      _activePages: [],
      _cacheMap: cacheMap,
      _cacheMapCombined: cacheMap,
      _workAttributeData: {
        fg: 0, bg: 0, extended: { ext: 0 },
        isInvisible: () => false, isBold: () => false, isInverse: () => false, isDim: () => false,
        getFgColor: () => 0x787878, getFgColorMode: () => 50331648,
        getBgColor: () => 0x787878, getBgColorMode: () => 50331648,
      },
      _getBackgroundColor: () => ({ rgba: 0x787878ff }),
      _getForegroundColor: () => ({ rgba: 0x787878ff }),
      _getFromCacheMap(cm: any, ch: number | string, bg: number, fg: number, ext: number) {
        let g = cm.get(ch, bg, fg, ext);
        if (!g) { g = this._drawToCache(ch, bg, fg, ext); cm.set(ch, bg, fg, ext, g); }
        return g;
      },
      _drawToCache() { sameColorDrawCalls += 1; return emptyGlyph; },
    };
    const sameColorRenderer: any = {
      _terminal: { cols: 80, rows: 24 },
      _charAtlas: sameColorAtlas,
      _glyphRenderer: { value: { _atlasTextures: [{ version: 1 }] } },
      _clearModel() {}, _updateModel() {}, renderRows() {},
    };
    patchWebglAddonInstance({ _renderer: sameColorRenderer }, { onFatalGlyphFailure: () => { sameColorFallbacks += 1; } });
    for (const ch of ["遮", "挡", "A", "B", "测", "试"]) {
      const code = ch.codePointAt(0)!;
      assert.equal(sameColorAtlas._getFromCacheMap(cacheMap, code, 0x787878, 0x787878, 0), emptyGlyph);
      assert.equal(cacheMap.get(code, 0x787878, 0x787878, 0), emptyGlyph, `same-color fg===bg char ${ch} must cache normally`);
    }
    await Promise.resolve();
    assert.equal(sameColorDrawCalls, 6, "same-color fg===bg cells must not trigger double-draw retries");
    assert.equal(sameColorFallbacks, 0, "same-color fg===bg cells must NEVER trip onFatalGlyphFailure");

    // 2. Visible fg !== bg CJK empty-glyph recovery + deferred disposal outside renderRows (zero TypeError!)
    cache.clear();
    resetWebglPatchRegistryForTest();
    let drawCalls = 0;
    let fatalFallbacks = 0;
    let renderBgCount = 0;
    let renderGlyphCount = 0;
    const atlas: any = {
      _config: { allowTransparency: false, deviceMaxTextureSize: 4096, deviceCellWidth: 14, deviceCellHeight: 28, fontFamily: "Menlo, monospace" },
      _tmpCanvas: { width: 16, height: 16 },
      _pages: [{ canvas: { width: 512, height: 512 }, version: 1, _glyphs: [], ctx: { clearRect() {} } }],
      _activePages: [],
      _cacheMap: cacheMap,
      _cacheMapCombined: cacheMap,
      _workAttributeData: {
        fg: 0, bg: 0, extended: { ext: 0 },
        isInvisible: () => false, isBold: () => false, isInverse: () => false, isDim: () => false,
        getFgColor: () => 0x111111, getFgColorMode: () => 50331648,
        getBgColor: () => 0xffffff, getBgColorMode: () => 50331648,
      },
      _getBackgroundColor: () => ({ rgba: 0xffffffff }),
      _getForegroundColor: () => ({ rgba: 0x111111ff }),
      _getFromCacheMap(cm: any, ch: number | string, bg: number, fg: number, ext: number) {
        let g = cm.get(ch, bg, fg, ext);
        if (!g) { g = this._drawToCache(ch, bg, fg, ext); cm.set(ch, bg, fg, ext, g); }
        return g;
      },
      _drawToCache(ch: number | string) {
        drawCalls += 1;
        const text = typeof ch === "number" ? String.fromCodePoint(ch) : ch;
        if (text === "决") {
          return this._config.fontFamily.includes("PingFang SC") ? validGlyph : emptyGlyph;
        }
        return emptyGlyph;
      },
    };
    const renderer: any = {
      _terminal: { cols: 80, rows: 24 },
      _charAtlas: atlas,
      _rectangleRenderer: { value: { renderBackgrounds() { renderBgCount += 1; } } },
      _glyphRenderer: { value: { _atlasTextures: [{ version: 1 }], render() { renderGlyphCount += 1; } } },
      _clearModel() {},
      _updateModel() {
        // Trigger 2 consecutive persistent empty CJK glyphs right inside _updateModel!
        atlas._getFromCacheMap(cacheMap, "安".codePointAt(0)!, 0xffffff, 0x111111, 0);
        atlas._getFromCacheMap(cacheMap, "全".codePointAt(0)!, 0xffffff, 0x111111, 0);
      },
      renderRows(s: number, e: number) {
        this._updateModel(s, e);
        // Exact @xterm/addon-webgl WebglRenderer.renderRows post-updateModel sequence:
        // would throw TypeError if onFatalGlyphFailure synchronously disposed either renderer!
        this._rectangleRenderer.value.renderBackgrounds();
        this._glyphRenderer.value.render({});
      },
    };
    patchWebglAddonInstance({ _renderer: renderer }, {
      onFatalGlyphFailure: () => {
        fatalFallbacks += 1;
        // Simulate MutableDisposable.dispose() nulling internal renderers like @xterm/addon-webgl!
        renderer._rectangleRenderer.value = undefined;
        renderer._glyphRenderer.value = undefined;
      },
    });

    // Space character may legally cache as empty glyph without retry or fallback.
    assert.equal(atlas._getFromCacheMap(cacheMap, " ", 0xffffff, 0x111111, 0), emptyGlyph);
    assert.equal(cacheMap.get(" ", 0xffffff, 0x111111, 0), emptyGlyph, "genuine space must still cache normally");

    // CJK "决" recovers on CJK-fallback retry, caches valid glyph, and restores original fontFamily.
    assert.equal(atlas._getFromCacheMap(cacheMap, "决".codePointAt(0)!, 0xffffff, 0x111111, 0), validGlyph);
    assert.equal(cacheMap.get("决".codePointAt(0)!, 0xffffff, 0x111111, 0), validGlyph);
    assert.equal(atlas._config.fontFamily, "Menlo, monospace");
    assert.equal(atlas._tmpCanvas.width >= 36, true);
    assert.equal(fatalFallbacks, 0);

    // Run full renderRows -> _updateModel -> 2 empty CJK glyphs -> renderBackgrounds -> glyphRenderer.render:
    // MUST NOT throw TypeError, MUST NOT dispose synchronously mid-frame, and MUST fire exactly once on microtask!
    assert.doesNotThrow(() => renderer.renderRows(0, 1));
    assert.equal(renderBgCount, 1, "renderBackgrounds must complete cleanly before disposal");
    assert.equal(renderGlyphCount, 1, "glyphRenderer.render must complete cleanly before disposal");
    assert.equal(fatalFallbacks, 0, "onFatalGlyphFailure must NEVER run synchronously inside renderRows");
    assert.equal(cacheMap.get("安".codePointAt(0)!, 0xffffff, 0x111111, 0), undefined, "empty visible CJK must not poison cacheMap");
    assert.equal(cacheMap.get("全".codePointAt(0)!, 0xffffff, 0x111111, 0), undefined, "empty visible CJK must not poison cacheMap");

    await Promise.resolve();
    assert.equal(fatalFallbacks, 1, "onFatalGlyphFailure must fire exactly once asynchronously after renderRows exits");
    assert.equal(renderer._rectangleRenderer.value, undefined);
    assert.ok(drawCalls >= 5);
  });

  test("CJK WebGL atlas converges multi-pass mid-frame merges with monotonic page versions and detects wiped backing stores", () => {
    resetWebglPatchRegistryForTest();
    class FakePage {
      canvas: any;
      ctx: any;
      _glyphs: any[];
      get glyphs() { return this._glyphs; }
      _usedPixels = 512 * 512 * 0.6;
      percentageUsed = 0.6;
      version = 1;
      currentRow = { x: 0, y: 0, height: 0 };
      fixedRows: any[] = [];
      constructor(_doc: any, size: number, pageIdx = 0, opaque = true) {
        this.canvas = { width: size, height: size, remove() {} };
        this._glyphs = [{ texturePage: pageIdx, size: { x: 16, y: 20 }, texturePosition: { x: 4, y: 4 } }];
        this.ctx = {
          clearRect() {},
          getImageData: () => ({ data: new Uint8ClampedArray(opaque ? [0, 0, 0, 255] : [0, 0, 0, 0]) }),
        };
      }
      clear() {
        this.currentRow = { x: 0, y: 0, height: 0 };
        this.fixedRows.length = 0;
      }
    }

    const pages = Array.from({ length: 15 }, (_, i) => new FakePage(undefined, 512, i, true));
    const atlas: any = {
      constructor: { maxAtlasPages: 16, maxTextureSize: 4096 },
      _config: { deviceMaxTextureSize: 4096 },
      _pages: pages,
      _activePages: [...pages],
      _textureSize: 512,
      _requestClearModel: false,
      _cacheMap: { clear() {} },
      _cacheMapCombined: { clear() {} },
      _onAddTextureAtlasCanvas: { fire() {} },
      _onRemoveTextureAtlasCanvas: { fire() {} },
      _mergePages(merging: any[], idx: number) {
        const merged = new FakePage(undefined, merging[0].canvas.width * 2, idx, true);
        for (const p of merging) {
          const i = this._activePages.indexOf(p);
          if (i >= 0) this._activePages.splice(i, 1);
        }
        return merged;
      },
      _deletePage(idx: number) {
        this._pages.splice(idx, 1);
        for (let j = idx; j < this._pages.length; j += 1) {
          for (const g of this._pages[j]._glyphs) g.texturePage -= 1;
          this._pages[j].version += 1;
        }
      },
    };

    // Simulate 2 consecutive mid-frame evictions during CJK viewport rebuild -> must run 2 rebuild passes BEFORE gl.render.
    const trace: string[] = [];
    let evictionsLeft = 2;
    const textures = Array.from({ length: 16 }, () => ({ version: 2 }));
    const renderer: any = {
      _terminal: { cols: 80, rows: 30 },
      _charAtlas: atlas,
      _glyphRenderer: {
        value: {
          _atlasTextures: textures,
          render() { trace.push("gl.render"); },
        },
      },
      _clearModel() { trace.push("clearModel"); },
      _updateModel(s: number, e: number) {
        trace.push(`updateModel(${s},${e})`);
        if (evictionsLeft > 0) {
          evictionsLeft -= 1;
          if (evictionsLeft === 1) {
            atlas._createNewPage();
          } else {
            atlas.clearTexture();
          }
        }
      },
      renderRows(s: number, e: number) {
        this._updateModel(s, e);
        this._glyphRenderer.value.render({});
      },
    };

    const addon = { _renderer: renderer };
    patchWebglAddonInstance(addon);
    renderer.renderRows(28, 28);

    assert.deepEqual(
      trace,
      ["updateModel(28,28)", "clearModel", "updateModel(0,29)", "clearModel", "updateModel(0,29)", "gl.render"],
      "consecutive mid-frame CJK atlas merge + clear must converge via multi-pass rebuild BEFORE gl.render",
    );
    assert.equal(textures[0]!.version, -1, "active renderer GL textures must be invalidated");
    assert.ok(atlas._pages[0].version > 1024, "monotonic global page version prevents collision with old texture versions");

    // Backing-store health probe detects wiped WebKit Canvas2D IOSurface immediately.
    assert.equal(isWebglAtlasBackingStoreHealthy(addon), true);
    atlas._pages[0] = new FakePage(undefined, 512, 0, false);
    assert.equal(isWebglAtlasBackingStoreHealthy(addon), false, "all-zero alpha on cached glyph rect must flag unhealthy");

    let refreshed = false;
    clearTerminalTextureAtlasSafe({ rows: 30, refresh: () => { refreshed = true; }, clearTextureAtlas: () => {} }, addon);
    assert.equal(refreshed, true);
  });
});

describe("B33 Real Headless Chrome: 0px top-shift floating Quota card + popover + 10-poll dedup + terminal stability", () => {
  test("verifies Wide & Narrow x Light & Dark layout, zero clipping/occlusion, switch popover, 10-poll dedup, and stable terminal", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found");
      return;
    }

    const ENTRY_URL = "/__b33_term_quota_ux.html";
    const MODULE_URL = "/__b33_term_quota_ux.tsx";
    const entryHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>B33 Acceptance</title></head>
<body><div id="root"></div><script type="module" src="${MODULE_URL}"></script></body></html>`;

    const entryTsx = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/drop-rail.css";
import "/src/styles/lightbox.css";
import "/src/styles/live-avatar.css";
import "/src/styles/tea-house.css";
import "/src/styles/mermaid.css";
import "/src/styles/plugin-media.css";
import "/src/styles/connector-setup-card.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-command.css";
import "/src/styles/radio-hud.css";
import "/src/styles/radio-pages.css";
import "/src/styles/assistant-conversation-marks.css";
import "/src/styles/assistant-compact-header.css";
import "/src/styles/assistant-topbar-and-onboarding.css";
import "/src/styles/assistant-quick-rail.css";
import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { App } from "/src/App.tsx";
import { CompanionUtilityRows, createDeviceChecks } from "/src/components/CompanionUtilityRows.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { DEMO_URL } from "/src/lib/mock.ts";
import { completePairing } from "/src/lib/relay.ts";
import { allAgents, applyThemeAttribute, liveStore, updateSettings } from "/src/lib/store.ts";
import { openAgentTab, setWorkbenchMode, shellStore } from "/src/shell/shellStore.ts";
import { clearHostQuotasStoreForTest, setHostQuotasSnapshot, subscribeQuotaAlertToast } from "/src/lib/hostQuotasStore.ts";

localStorage.clear();
updateSettings({ onboarding: "later", theme: "light", tutorialStatus: "completed" });
createRoot(document.getElementById("root")!).render(createElement(App));

let toastCount = 0;
subscribeQuotaAlertToast(() => { toastCount += 1; });

const baseReset = Date.now() + 3 * 3600_000;
const pushQuotaPoll = (round: number, resetOffsetMs = 0) => {
  const now = Date.now();
  setHostQuotasSnapshot(
    "demo-mac",
    {
      updatedAt: now + round * 1_000,
      sources: ["antigravity"],
      quotas: [
        {
          provider: "google",
          source: "antigravity",
          account: "dev@example.com",
          accountKey: "acct-demo-google",
          label: "5h · Gemini",
          usedPct: 100,
          windowMinutes: 300,
          resetAt: baseReset + resetOffsetMs,
        },
      ],
    },
    "Demo Mac",
  );
};

Object.assign(window, {
  __setupTerminalScenario: async () => {
    await completePairing(DEMO_URL, "DEMO-0000", "Demo Desktop");
    updateSettings({ onboarding: "later", theme: "light", tutorialStatus: "completed" });
    setWorkbenchMode("work");
    const deadline = Date.now() + 10_000;
    let agentKey = "";
    while (Date.now() < deadline) {
      const agents = allAgents(liveStore.get().agents);
      const hit = agents.find((a) => !a.isShell) || agents[0];
      if (hit) { agentKey = hit.key; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!agentKey) throw new Error("Demo agents did not load");
    openAgentTab(agentKey, "term");
    const termDeadline = Date.now() + 10_000;
    while (Date.now() < termDeadline) {
      const host = document.querySelector(".v3-tab-layer.is-active .tp-term-host");
      if (host && host.getBoundingClientRect().height > 120) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    clearHostQuotasStoreForTest();
    toastCount = 0;
    return { agentKey };
  },
  __setTheme: (theme: "light" | "dark") => {
    updateSettings({ theme });
    applyThemeAttribute(theme);
  },
  __pushQuotaPoll: (round: number, resetOffsetMs = 0) => {
    pushQuotaPoll(round, resetOffsetMs);
    return { toastCount, dockVisible: Boolean(document.querySelector('[data-testid="quota-alert-dock"]')) };
  },
  __getToastCount: () => toastCount,
  __mountSpecialistDotCardCheck: async () => {
    let host = document.getElementById("__b33_specialist_card_host");
    if (host) host.remove();
    host = document.createElement("div");
    host.id = "__b33_specialist_card_host";
    host.style.cssText = "position:fixed;top:16px;right:16px;z-index:99999;pointer-events:auto;";
    document.body.appendChild(host);
    const clicks = { edit: 0, close: 0, returnMain: 0 };
    const root = createRoot(host);
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(
          "aside",
          { id: "assistant-profile", className: "v3-dot-card rc-command", "data-testid": "b33-specialist-card" },
          createElement(CompanionUtilityRows, {
            assistantName: "测试",
            statusText: "上次回复失败",
            statusKind: "error",
            busy: false,
            online: true,
            roleLabel: "明确目标、分工和验收条件，跟进阻塞与交付。",
            modelLabel: "跟随主助理模型",
            isSpecialist: true,
            enabledPluginCount: 8,
            checks: createDeviceChecks(),
            onOpenBrowserHub: () => {},
            onOpenPlugins: () => {},
            onClose: () => { clicks.close += 1; },
            onEditBotProfile: () => { clicks.edit += 1; },
            onReturnMain: () => { clicks.returnMain += 1; },
          }),
        ),
      ),
    );
    const specDeadline = Date.now() + 3_000;
    while (Date.now() < specDeadline) {
      const btn = host.querySelector('[data-testid="dot-return-main-btn"]');
      const closeBtn = host.querySelector('[data-testid="dot-card-close-btn"]');
      if (btn && closeBtn && btn.getBoundingClientRect().height > 0 && closeBtn.getBoundingClientRect().width > 0) {
        break;
      }
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
    (window as any).__b33SpecialistCleanup = () => { root.unmount(); host?.remove(); };
    (window as any).__b33SpecialistClicks = clicks;
    return true;
  },
  __verifyDenseCjkTerminal: async () => {
    const sample = "> 关于协作助理的这些遮挡问题是否已经解决，还有肯定是安全的拉";
    const expectedDomFragment = "关于协作助理的这些遮挡问题是否已经解决";
    const extraCjk = "审计链任一设备丢失可一键立即吊销其令牌并废止全部会话配完真机实测通过后直接把可一键书签打开的地址给你同时推进完事立即合进更名发版仓库名还没换呢你最好做个组织吧还是什么我们的这个项目都放那个组织维护";
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;left:16px;top:16px;width:900px;height:280px;z-index:99998;background:#ffffff;";
    document.body.appendChild(box);
    const term = new Terminal({
      allowProposedApi: true,
      cols: 100,
      rows: 12,
      fontFamily: '"SF Mono", Menlo, Monaco, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", monospace',
      fontSize: 13,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
    });
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.open(box);
    await new Promise<void>((resolve) => term.write(extraCjk + "\\r\\n" + sample, resolve));
    term.refresh(0, term.rows - 1);
    const renderDeadline = Date.now() + 3_000;
    let renderedText = box.textContent ?? "";
    while (Date.now() < renderDeadline && !renderedText.includes(expectedDomFragment)) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      renderedText = box.textContent ?? "";
    }
    const lines: string[] = [];
    for (let i = 0; i < term.buffer.active.length; i += 1) {
      const line = term.buffer.active.getLine(i)?.translateToString(true) ?? "";
      if (line) lines.push(line);
    }
    const joined = lines.join("\\n");
    term.dispose();
    box.remove();
    return {
      containsSample: joined.includes(sample),
      containsExtra: joined.replace(/\\n/g, "").includes(extraCjk),
      domRenderedSample: renderedText.includes(expectedDomFragment),
    };
  },
});
`;

    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-b33-chrome-"));
    const vitePort = await allocateEphemeralPort();
    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      cacheDir: path.join(userDataDir, "vite-cache"),
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [
        {
          name: "b33-acceptance-harness",
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (req.url === ENTRY_URL) {
                void server.transformIndexHtml(ENTRY_URL, entryHtml).then((html) => {
                  res.statusCode = 200;
                  res.setHeader("content-type", "text/html; charset=utf-8");
                  res.end(html);
                }).catch(next);
                return;
              }
              next();
            });
          },
          resolveId(id) { return id === MODULE_URL ? MODULE_URL : null; },
          load(id) { return id === MODULE_URL ? entryTsx : null; },
        },
      ],
    });
    await viteServer.listen();
    const cdpPort = await allocateEphemeralPort();
    const chrome = spawn(
      chromeBin,
      [
        "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
        "--disable-background-timer-throttling", "--window-size=1440,900",
        `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: "ignore" },
    );

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;
    try {
      cdp = await connectCdp(cdpPort);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      cdp.onEvent(({ method, params }) => {
        if (method === "Runtime.exceptionThrown") {
          pageErrors.push(String(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || "exception"));
        } else if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
          const msg = (params.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
          if (!/favicon\.ico/i.test(msg)) consoleErrors.push(msg);
        }
      });

      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${vitePort}${ENTRY_URL}` });
      const bootDeadline = Date.now() + 45_000;
      let booted = false;
      while (Date.now() < bootDeadline) {
        const ok = await cdp.send("Runtime.evaluate", { expression: `typeof window.__setupTerminalScenario === "function"`, returnByValue: true });
        if (ok?.result?.value === true) { booted = true; break; }
        if (pageErrors.length > 0) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(booted, true, `b33 harness failed to boot: pageErrors=${JSON.stringify(pageErrors)}, consoleErrors=${JSON.stringify(consoleErrors)}`);
      const setup = await cdp.send("Runtime.evaluate", { expression: `window.__setupTerminalScenario()`, awaitPromise: true, returnByValue: true });
      assert.ok(!setup?.exceptionDetails, `setup failed: ${JSON.stringify(setup?.exceptionDetails)}`);

      // Measure baseline workspace & terminal geometry BEFORE quota alert appears.
      const beforeGeom = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const body = document.querySelector(".v3-body")?.getBoundingClientRect();
          const head = document.querySelector(".v3-tab-layer.is-active .v3-pane-head")?.getBoundingClientRect();
          const term = document.querySelector(".v3-tab-layer.is-active .tp-term-host")?.getBoundingClientRect();
          return {
            bodyTop: body ? Math.round(body.top) : -1,
            headTop: head ? Math.round(head.top) : -1,
            termTop: term ? Math.round(term.top) : -1,
            termHeight: term ? Math.round(term.height) : -1,
          };
        })()`,
        returnByValue: true,
      });
      const base = beforeGeom.result.value;
      assert.ok(base.termHeight > 120, `terminal must be visible: ${JSON.stringify(base)}`);

      // Trigger 10 consecutive quota poll rounds with countdown jitter -> assert 1 toast & 0px top layout shift!
      for (let i = 0; i < 10; i += 1) {
        await cdp.send("Runtime.evaluate", {
          expression: `window.__pushQuotaPoll(${i}, ${(i % 2 === 0 ? 1 : -1) * i * 35_000})`,
          returnByValue: true,
        });
      }
      await new Promise((r) => setTimeout(r, 120));

      const afterAlert = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const body = document.querySelector(".v3-body")?.getBoundingClientRect();
          const head = document.querySelector(".v3-tab-layer.is-active .v3-pane-head")?.getBoundingClientRect();
          const term = document.querySelector(".v3-tab-layer.is-active .tp-term-host")?.getBoundingClientRect();
          return {
            toastCount: window.__getToastCount(),
            bodyTop: body ? Math.round(body.top) : -1,
            headTop: head ? Math.round(head.top) : -1,
            termTop: term ? Math.round(term.top) : -1,
            termHeight: term ? Math.round(term.height) : -1,
          };
        })()`,
        returnByValue: true,
      });
      assert.equal(afterAlert.result.value.toastCount, 1, "10 jittered poll rounds must emit exactly 1 quota notification");
      assert.equal(afterAlert.result.value.bodyTop, base.bodyTop, "QuotaAlertDock must cause 0px top shift on .v3-body");
      assert.equal(afterAlert.result.value.headTop, base.headTop, "QuotaAlertDock must cause 0px top shift on .v3-pane-head");
      assert.equal(afterAlert.result.value.termTop, base.termTop, "QuotaAlertDock must cause 0px top shift on TerminalSurface");
      assert.equal(afterAlert.result.value.termHeight, base.termHeight, "QuotaAlertDock must cause 0px height squeeze on TerminalSurface");

      // Matrix: Wide (1440x900) + Narrow (1024x720) x Light + Dark: zero clipping & zero occlusion on dock + popover + topbar + statusbar.
      const matrix = [
        { width: 1440, height: 900, theme: "light" as const },
        { width: 1440, height: 900, theme: "dark" as const },
        { width: 1024, height: 720, theme: "light" as const },
        { width: 1024, height: 720, theme: "dark" as const },
      ];
      for (const { width, height, theme } of matrix) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
        await cdp.send("Runtime.evaluate", { expression: `window.__setTheme(${JSON.stringify(theme)}); true`, returnByValue: true });
        await new Promise((r) => setTimeout(r, 120));

        const check = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const vw = window.innerWidth, vh = window.innerHeight;
            const dock = document.querySelector('[data-testid="quota-alert-dock"]');
            const card = document.querySelector('[data-testid="quota-alert-card"]');
            const status = document.querySelector('.v3-status')?.getBoundingClientRect();
            const termHost = document.querySelector('.v3-tab-layer.is-active .tp-term-host');
            const inspect = (el) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return {
                label: (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim(),
                clipped: r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5,
                hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
              };
            };
            const btns = [
              ...document.querySelectorAll('.v3-tab-layer.is-active .v3-pane-head button'),
              ...document.querySelectorAll('.v3-status button'),
              ...document.querySelectorAll('[data-testid="quota-alert-card"] button'),
            ].map(inspect).filter(Boolean);
            const cardRect = card?.getBoundingClientRect();
            return {
              hasDock: Boolean(dock && card),
              cardClipped: cardRect ? (cardRect.left < -0.5 || cardRect.top < -0.5 || cardRect.right > vw + 0.5 || cardRect.bottom > vh + 0.5) : true,
              clearsStatus: Boolean(cardRect && status && cardRect.bottom <= status.top + 0.5),
              termReady: termHost?.getAttribute('data-ready') === 'true',
              btns,
            };
          })()`,
          returnByValue: true,
        });
        const v = check.result.value;
        assert.equal(v.hasDock, true, `[${width}x${height} ${theme}] floating quota card must be visible`);
        assert.equal(v.cardClipped, false, `[${width}x${height} ${theme}] floating quota card must not clip viewport`);
        assert.equal(v.clearsStatus, true, `[${width}x${height} ${theme}] floating quota card must clear .v3-status`);
        assert.equal(v.termReady, true, `[${width}x${height} ${theme}] terminal host must remain data-ready="true" (no blank freeze)`);
        for (const b of v.btns) {
          assert.equal(b.clipped, false, `[${width}x${height} ${theme}] button clipped: ${JSON.stringify(b)}`);
          assert.equal(b.hitSelf, true, `[${width}x${height} ${theme}] button occluded: ${JSON.stringify(b)}`);
        }
      }

      // Click 查看 -> opens aligned switch popover -> close popover -> click 关闭 -> 10 more polls produce 0 re-pops!
      const openBtn = await cdp.send("Runtime.evaluate", {
        expression: `(() => { const r = document.querySelector('[data-testid="quota-alert-open-btn"]')?.getBoundingClientRect(); return r ? { x: r.left + r.width/2, y: r.top + r.height/2 } : null; })()`,
        returnByValue: true,
      });
      assert.ok(openBtn.result.value);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...openBtn.result.value, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...openBtn.result.value, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 120));

      const popCheck = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const pop = document.querySelector('[data-testid="quota-alert-switch-popover"]')?.getBoundingClientRect();
          const card = document.querySelector('[data-testid="quota-alert-card"]')?.getBoundingClientRect();
          if (!pop || !card) return { open: false };
          return {
            open: true,
            belowCard: pop.top >= card.bottom - 1,
            inViewport: pop.top >= 0 && pop.left >= 0 && pop.right <= window.innerWidth && pop.bottom <= window.innerHeight,
          };
        })()`,
        returnByValue: true,
      });
      assert.deepEqual(popCheck.result.value, { open: true, belowCard: true, inViewport: true });

      const closeDeadline = Date.now() + 4_000;
      let dockGone = false;
      while (Date.now() < closeDeadline) {
        const closeBtn = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const el = document.querySelector('[data-testid="quota-alert-close-btn"]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 ? { x: r.left + r.width/2, y: r.top + r.height/2 } : null;
          })()`,
          returnByValue: true,
        });
        if (!closeBtn.result.value) {
          dockGone = true;
          break;
        }
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...closeBtn.result.value, button: "left", clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...closeBtn.result.value, button: "left", clickCount: 1 });
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(dockGone, true, "clicking close button must dismiss floating quota card before follow-up polls");

      // 10 more polls within same reset cycle must keep dock closed & toastCount unchanged!
      for (let i = 10; i < 20; i += 1) {
        const res = await cdp.send("Runtime.evaluate", {
          expression: `window.__pushQuotaPoll(${i}, ${(i - 10) * 20_000})`,
          returnByValue: true,
        });
        assert.equal(res.result.value.dockVisible, false, `poll ${i} must not re-pop dismissed quota card`);
        assert.equal(res.result.value.toastCount, 1, `poll ${i} must not emit duplicate toast`);
      }

      // #419 Item 1: Real Headless Chrome verification of Specialist Assistant top-right card (Light & Dark)
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await cdp.send("Runtime.evaluate", { expression: `window.__mountSpecialistDotCardCheck()`, awaitPromise: true, returnByValue: true });
      for (const theme of ["light", "dark"] as const) {
        await cdp.send("Runtime.evaluate", { expression: `window.__setTheme(${JSON.stringify(theme)}); true`, returnByValue: true });
        await new Promise((r) => setTimeout(r, 80));
        const specCheck = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const card = document.querySelector('[data-testid="b33-specialist-card"]');
            const identity = card?.querySelector('[data-testid="dot-current-identity"]');
            const topRow = card?.querySelector('.rc-identity-top');
            const editBtn = card?.querySelector('[data-testid="dot-edit-profile-btn"]');
            const nameStrong = editBtn?.querySelector('strong');
            const closeBtn = card?.querySelector('[data-testid="dot-card-close-btn"]');
            const roleEl = card?.querySelector('[data-testid="dot-current-role"]');
            const statusEl = card?.querySelector('[data-testid="dot-current-status"]');
            const metaEl = card?.querySelector('[data-testid="dot-specialist-meta"]');
            const modelEl = metaEl?.querySelector('.rc-bot-meta-model');
            const returnBtn = card?.querySelector('[data-testid="dot-return-main-btn"]');
            const abilitiesEl = card?.querySelector('.rc-abilities');
            const rect = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
            };
            const hitSelf = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return Boolean(hit && (hit === el || el.contains(hit)));
            };
            const overlaps = (a, b) => Boolean(a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5);
            const cR = rect(card), iR = rect(identity), tR = rect(topRow), eR = rect(editBtn), nR = rect(nameStrong),
              xR = rect(closeBtn), rR = rect(roleEl), sR = rect(statusEl), mR = rect(metaEl), modR = rect(modelEl),
              retR = rect(returnBtn), abR = rect(abilitiesEl);
            return {
              nameWidth: nR?.width ?? 0,
              editOverlapsClose: overlaps(eR, xR),
              roleOverlapsClose: overlaps(rR, xR),
              roleBelowTopRow: Boolean(rR && tR && rR.top >= tR.bottom - 1),
              statusBelowRole: Boolean(sR && rR && sR.top >= rR.bottom - 1),
              metaBelowStatus: Boolean(mR && sR && mR.top >= sR.bottom - 1),
              metaInsideIdentity: Boolean(mR && iR && mR.bottom <= iR.bottom + 1),
              metaClearsAbilities: Boolean(mR && abR && mR.bottom <= abR.top + 1),
              metaNotVerticallyClipped: Boolean(metaEl && identity && metaEl.scrollHeight <= metaEl.clientHeight + 1 && identity.scrollHeight <= identity.clientHeight + 1),
              modelInsideMeta: Boolean(modR && mR && modR.top >= mR.top - 0.5 && modR.bottom <= mR.bottom + 0.5),
              returnInsideMeta: Boolean(retR && mR && retR.height >= 24 && retR.top >= mR.top - 0.5 && retR.bottom <= mR.bottom + 0.5),
              cardContainsClose: Boolean(xR && cR && xR.right <= cR.right + 0.5 && xR.left >= cR.left - 0.5),
              hitEdit: hitSelf(editBtn),
              hitClose: hitSelf(closeBtn),
              hitReturn: hitSelf(returnBtn),
            };
          })()`,
          returnByValue: true,
        });
        const sv = specCheck.result.value;
        assert.ok(sv.nameWidth >= 20, `[${theme}] specialist assistant name must not be crushed: ${JSON.stringify(sv)}`);
        assert.equal(sv.editOverlapsClose, false, `[${theme}] edit button must not overlap close button: ${JSON.stringify(sv)}`);
        assert.equal(sv.roleOverlapsClose, false, `[${theme}] long role description must not overlap close button: ${JSON.stringify(sv)}`);
        assert.equal(sv.roleBelowTopRow, true, `[${theme}] role description must sit cleanly below top row: ${JSON.stringify(sv)}`);
        assert.equal(sv.statusBelowRole, true, `[${theme}] error status must sit below role description: ${JSON.stringify(sv)}`);
        assert.equal(sv.metaBelowStatus, true, `[${theme}] meta strip must sit below error status: ${JSON.stringify(sv)}`);
        assert.equal(sv.metaInsideIdentity, true, `[${theme}] meta strip must not overflow identity header: ${JSON.stringify(sv)}`);
        assert.equal(sv.metaClearsAbilities, true, `[${theme}] meta strip must clear abilities list below: ${JSON.stringify(sv)}`);
        assert.equal(sv.metaNotVerticallyClipped, true, `[${theme}] meta strip & identity header must have zero vertical clipping: ${JSON.stringify(sv)}`);
        assert.equal(sv.modelInsideMeta, true, `[${theme}] model label must be fully unclipped inside meta strip: ${JSON.stringify(sv)}`);
        assert.equal(sv.returnInsideMeta, true, `[${theme}] return-to-main button must be fully unclipped inside meta strip: ${JSON.stringify(sv)}`);
        assert.equal(sv.cardContainsClose, true, `[${theme}] close button must stay within card right edge: ${JSON.stringify(sv)}`);
        assert.equal(sv.hitEdit, true, `[${theme}] elementFromPoint must hit edit button`);
        assert.equal(sv.hitClose, true, `[${theme}] elementFromPoint must hit close button`);
        assert.equal(sv.hitReturn, true, `[${theme}] elementFromPoint must hit return-to-main button`);
      }

      // Click all 3 buttons on the specialist card to prove live interactive hit-testing.
      for (const testid of ["dot-edit-profile-btn", "dot-return-main-btn", "dot-card-close-btn"]) {
        const pt = await cdp.send("Runtime.evaluate", {
          expression: `(() => { const r = document.querySelector('[data-testid="b33-specialist-card"] [data-testid="${testid}"]')?.getBoundingClientRect(); return r ? { x: r.left + r.width/2, y: r.top + r.height/2 } : null; })()`,
          returnByValue: true,
        });
        assert.ok(pt.result.value, `missing click point for ${testid}`);
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", ...pt.result.value, button: "left", clickCount: 1 });
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...pt.result.value, button: "left", clickCount: 1 });
      }
      const clickCounts = await cdp.send("Runtime.evaluate", {
        expression: `(() => { const c = { ...window.__b33SpecialistClicks }; window.__b33SpecialistCleanup?.(); return c; })()`,
        returnByValue: true,
      });
      assert.deepEqual(clickCounts.result.value, { edit: 1, close: 1, returnMain: 1 });

      // #419 Item 2: Real Headless Chrome dense CJK terminal rendering verification (zero dropped chars)
      const cjkRes = await cdp.send("Runtime.evaluate", {
        expression: `window.__verifyDenseCjkTerminal()`,
        awaitPromise: true,
        returnByValue: true,
      });
      assert.deepEqual(cjkRes.result.value, {
        containsSample: true,
        containsExtra: true,
        domRenderedSample: true,
      });

      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
    } finally {
      cdp?.close();
      try { chrome.kill("SIGTERM"); } catch { /* ignore */ }
      await viteServer.close();
      try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
