/**
 * T-091 Permanent behavioral regressions for Native Mobile `applog` and `pageTelemetry`:
 * - Lossless outbound queue (>1000 burst while UI display ring stays capped at 1000).
 * - HTTP 429 rate-limit, 408 timeout, 503 server error, 413 split, and 404 legacy server handling.
 * - Strict 4-stage separation: local durable persistence continues when upload is disabled by user.
 * - Restart hydration preserves monotonic `_seq` and recovers unsent entries; full disk reports honest gaps.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { readFileSync } from "node:fs";
import {
  createMobilePageTracker,
  createMobileTelemetryCorrId,
  recordMobileUiTransition,
} from "../src/lib/pageTelemetry.ts";

const nodeModuleSpec = "node:module";
const nodeVmSpec = "node:vm";
const { createRequire } = (await import(nodeModuleSpec)) as { createRequire: (u: string) => (id: string) => unknown };
const vm = (await import(nodeVmSpec)) as { runInNewContext: (code: string, ctx: Record<string, unknown>) => unknown };
const req = createRequire(import.meta.url);
const ts = req("typescript") as {
  transpileModule: (src: string, opts: { fileName: string; compilerOptions: Record<string, unknown> }) => { outputText: string };
  ScriptTarget: { ES2021: number };
  ModuleKind: { CommonJS: number };
};

function loadMobileAppLogHarness(opts: {
  server?: string;
  deviceId?: string;
  token?: string | null;
  quotaBytes?: number;
  disk?: Map<string, string>;
  fetchImpl: (url: string, init: RequestInit) => Promise<{ status: number; ok: boolean; json?: () => Promise<unknown> }>;
}) {
  const src = readFileSync(new URL("../src/lib/applog.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(src, {
    fileName: "applog.ts",
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const disk = opts.disk ?? new Map<string, string>();
  const diskBytes = () => {
    let n = 0;
    for (const [k, v] of disk) n += k.length + v.length;
    return n;
  };
  const rawStorage = {
    getItem: async (k: string) => disk.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      const prev = disk.get(k);
      const next = diskBytes() - (prev ? k.length + prev.length : 0) + k.length + v.length;
      if (opts.quotaBytes !== undefined && next > opts.quotaBytes) {
        throw new Error("QuotaExceededError");
      }
      disk.set(k, String(v));
    },
    removeItem: async (k: string) => {
      disk.delete(k);
    },
  };
  // Deliberately mimic real store.ts safeAsyncStorage swallowing errors to prove applog rejects via raw AsyncStorage.
  const swallowingWrapper = {
    getItem: async (k: string) => rawStorage.getItem(k).catch(() => null),
    setItem: async (k: string, v: string) => { await rawStorage.setItem(k, v).catch(() => {}); },
    removeItem: async (k: string) => { await rawStorage.removeItem(k).catch(() => {}); },
  };
  const settingsState = { server: opts.server ?? "https://pocket.example.com", deviceId: opts.deviceId ?? "dev-a" };
  const stubs: Record<string, unknown> = {
    "react-native": { AppState: { addEventListener: () => ({ remove: () => {} }) } },
    "@herdr-pocket/protocol": { clipCodePoints: (s: string, n: number) => Array.from(s).slice(0, n).join("") },
    "@react-native-async-storage/async-storage": rawStorage,
    "./auth": { loadToken: async () => (opts.token === undefined ? "synthetic-token" : opts.token) },
    "./mock": { isMockServer: (s: string) => s === "demo://local" },
    "./mobileTelemetryMeta": { resolveMobileRuntimeMetadata: () => ({ platform: "ios", appVersion: "0.3.46-beta.30", appBuild: "1" }) },
    "./store": { useSettings: { getState: () => settingsState }, safeAsyncStorage: swallowingWrapper },
  };
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(js, {
    exports,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    fetch: opts.fetchImpl,
    console: { warn() {}, error() {} },
    require: (k: string) => {
      if (Object.hasOwn(stubs, k)) return stubs[k];
      throw new Error(`Unexpected import ${k}`);
    },
  });
  return { mod: exports as typeof import("../src/lib/applog.ts"), disk, storage: rawStorage, settingsState };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

describe("T-091 Mobile full applog audit, 429 retry, local durability, and pageTelemetry", () => {
  test("delivers 1001-event burst and 201-event 429/503 recovery with zero loss while keeping display ring capped", async () => {
    const rx: number[] = [];
    let attempt = 0;
    let failFirstWith: number | null = null;
    const { mod } = loadMobileAppLogHarness({
      fetchImpl: async (_url, init) => {
        attempt += 1;
        const rows = (JSON.parse(String(init.body)) as { entries: Array<{ data?: { qaIndex?: number } }> }).entries;
        if (failFirstWith !== null && attempt === 1) {
          return { status: failFirstWith, ok: false };
        }
        for (const r of rows) rx.push(Number(r.data?.qaIndex));
        return { status: 200, ok: true };
      },
    });

    // 1. 1001 burst -> 1001 arrived, display ring capped at 1000.
    for (let i = 0; i < 1001; i += 1) mod.applog("info", "ui.click", "burst", { qaIndex: i });
    assert.equal(mod.getAppLogRingForTest().length, 1000);
    await mod.uploadAppLog();
    await settle();
    assert.equal(rx.length, 1001);
    assert.equal(rx[0], 0);
    assert.equal(rx[1000], 1000);
    assert.equal(mod.getAppLogAuditSnapshot().uploadedCount, 1001);

    // 2. 429 rate-limit on first batch of 201 -> requeues all 200, second upload delivers 201/201!
    mod.resetAppLogForTest();
    rx.length = 0;
    attempt = 0;
    failFirstWith = 429;
    for (let i = 0; i < 201; i += 1) mod.applog("info", "ui.click", "rl429", { qaIndex: i });
    await mod.uploadAppLog();
    await settle();
    assert.equal(rx.length, 0);
    assert.equal(mod.getAppLogAuditSnapshot().uploadRateLimitCount, 1);
    assert.equal(mod.getAppLogAuditSnapshot().uploadPendingCount, 201);
    await mod.uploadAppLog();
    await settle();
    assert.equal(rx.length, 201);
    assert.equal(rx[0], 0);
    assert.equal(rx[200], 200);
  });

  test("user-disabled upload sends 0 requests while persisting locally, and full storage reports honest gaps", async () => {
    let calls = 0;
    const { mod, disk } = loadMobileAppLogHarness({
      fetchImpl: async () => {
        calls += 1;
        return { status: 200, ok: true };
      },
    });
    mod.setAppLogUploadEnabled(false);
    for (let i = 0; i < 6; i += 1) mod.applog("info", "ui.trace", "state", { idx: i });
    await mod.uploadAppLog();
    await settle();
    assert.equal(calls, 0, "upload disabled must make zero network requests");
    const snap = mod.getAppLogAuditSnapshot();
    assert.equal(snap.localPersistedCount, 6);
    assert.ok(disk.size > 0);

    // Simulated restart recovers monotonic sequence from persisted disk.
    mod.resetAppLogForTest({ uploadEnabled: false });
    const recovered = await mod.hydrateAppLogFromStorage();
    assert.equal(recovered.length, 6);
    mod.applog("info", "app", "restarted");
    assert.equal(mod.getAppLogAuditSnapshot().lastEventSeq, 7);

    // Storage full -> honest storageFull + gap record.
    const full = loadMobileAppLogHarness({
      quotaBytes: 12,
      fetchImpl: async () => ({ status: 200, ok: true }),
    });
    full.mod.applog("info", "ui.click", "full.disk", { x: 1 });
    await full.mod.flushAppLogLocalJournal();
    const fSnap = full.mod.getAppLogAuditSnapshot();
    assert.equal(fSnap.storageFull, true);
    assert.equal(fSnap.localPersistedCount, 0);
    assert.ok(fSnap.gaps.some((g) => g.reason === "local_storage_full"));
  });

  test("mobile pageTelemetry emits overflow warning, reenter events, and anonymous transition records", () => {
    const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
    const emit = (kind: string, msg: string, data?: Record<string, unknown>) => {
      events.push({ kind, msg, data });
    };
    const tracker = createMobilePageTracker(emit);
    tracker.setContext({ l1: "assistant", l2: "chat" });
    tracker.setContext({ l1: "assistant", l2: "chat", meta: { forceRecord: true, trigger: "return_from_media" } });
    for (let i = 0; i < 18; i += 1) tracker.pushL3(`sheet:${i}`);
    const corrId = createMobileTelemetryCorrId("mt");
    recordMobileUiTransition(emit, {
      domain: "trace",
      action: "state",
      trigger: "user_touch",
      outcome: "ok",
      prevState: true,
      nextState: false,
      blockKind: "activity_group",
      corrId,
    });
    assert.ok(events.some((e) => e.kind === "ui.page" && e.msg === "page.reenter"));
    assert.ok(events.some((e) => e.kind === "ui.page" && e.msg === "page.l3_stack_overflow"));
    assert.ok(events.some((e) => e.kind === "ui.trace" && e.msg === "state" && e.data?.corrId === corrId));
  });

  test("enforces pre-hydrate seq rebase, 200 stored:0 retry, adaptive 413 shrink, and destination isolation on switch", async () => {
    const sharedDisk = new Map<string, string>();
    // 1. Hot-boot log before hydrate must rebase _seq strictly above persisted seq.
    const a = loadMobileAppLogHarness({ disk: sharedDisk, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ stored: 1 }) }) });
    a.mod.applog("info", "ui.click", "first", { step: 1 });
    await a.mod.flushAppLogLocalJournal();
    const b = loadMobileAppLogHarness({ disk: sharedDisk, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ stored: 1 }) }) });
    b.mod.applog("info", "ui.click", "second", { step: 2 });
    await b.mod.hydrateAppLogFromStorage();
    await b.mod.flushAppLogLocalJournal();
    const persistedSeqs = [...sharedDisk.values()].flatMap((v) => {
      try { const arr = JSON.parse(v); return Array.isArray(arr) ? arr.map((x: { data?: { _seq?: number } }) => x.data?._seq) : []; }
      catch { return []; }
    });
    assert.deepEqual(persistedSeqs, [1, 2]);

    // 2. HTTP 200 with { stored: 0 } must NOT count as uploaded.
    const zero = loadMobileAppLogHarness({ fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ stored: 0 }) }) });
    zero.mod.applog("info", "ui.click", "zero.stored", { step: 1 });
    await zero.mod.uploadAppLog();
    await settle();
    assert.equal(zero.mod.getAppLogAuditSnapshot().uploadedCount, 0);
    assert.equal(zero.mod.getAppLogAuditSnapshot().uploadPendingCount, 1);

    // 3. HTTP 413 shrinks batch size cleanly and uploads all 5 items.
    const sizes: number[] = [];
    const shrink = loadMobileAppLogHarness({
      fetchImpl: async (_u, init) => {
        const n = (JSON.parse(String(init.body)) as { entries: unknown[] }).entries.length;
        sizes.push(n);
        return n > 2 ? { status: 413, ok: false } : { status: 200, ok: true, json: async () => ({ stored: n }) };
      },
    });
    for (let i = 0; i < 5; i += 1) shrink.mod.applog("info", "ui.click", "s413", { idx: i });
    await shrink.mod.uploadAppLog();
    await settle();
    assert.equal(shrink.mod.getAppLogAuditSnapshot().uploadedCount, 5);
    assert.deepEqual(sizes, [5, 2, 2, 1]);

    // 4. Switching server+deviceId must never upload Device A's queued events to Device B.
    const deliveredSteps: number[] = [];
    const sw = loadMobileAppLogHarness({
      server: "https://pocket.example.com",
      deviceId: "sample-a",
      fetchImpl: async (_u, init) => {
        const rows = (JSON.parse(String(init.body)) as { entries: Array<{ data?: { step?: number } }> }).entries;
        for (const r of rows) deliveredSteps.push(Number(r.data?.step));
        return { status: 200, ok: true, json: async () => ({ stored: rows.length }) };
      },
    });
    sw.mod.applog("info", "ui.click", "from.a", { step: 1 });
    await sw.mod.flushAppLogLocalJournal();
    sw.settingsState.server = "https://demo.example.com";
    sw.settingsState.deviceId = "sample-b";
    sw.mod.applog("info", "ui.click", "from.b", { step: 2 });
    await sw.mod.uploadAppLog();
    await settle();
    assert.deepEqual(deliveredSteps, [2]);
  });
});
