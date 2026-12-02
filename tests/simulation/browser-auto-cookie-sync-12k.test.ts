/**
 * Deterministic 12,000-Scenario Stateful Desktop-Lifecycle Simulation Suite
 * for Default Automatic Full Chrome Cookie Sync.
 *
 * Companion specification & invariant ledger: `docs/browser-auto-cookie-sync-12k.md`.
 *
 * Run directly from repository root (zero external loader or flags required):
 *   node --test tests/simulation/browser-auto-cookie-sync-12k.test.ts
 *
 * Override deterministic seed for targeted reproduction:
 *   SIM_SEED=20261202 node --test tests/simulation/browser-auto-cookie-sync-12k.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (works with or without node_modules)
// ---------------------------------------------------------------------------

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const PROTO_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const UPDATE_URL = new URL("../../packages/update/src/index.ts", import.meta.url).href;
const AUTO_COOKIE_SYNC_URL = new URL("../../apps/desktop/src/lib/autoCookieSync.ts", import.meta.url).href;

let tsCompiler: typeof import("typescript") | null = null;
try {
  const desktopRequire = createRequire(resolve(REPO_ROOT, "apps/desktop/package.json"));
  tsCompiler = desktopRequire("typescript") as typeof import("typescript");
} catch {
  // Fresh worktree without installed node_modules: fall back cleanly to Node's stripTypeScriptTypes.
  tsCompiler = null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTO_URL, context);
    }
    if (specifier === "@herdr-pocket/update") {
      return nextResolve(UPDATE_URL, context);
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-sim-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event" || specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-sim-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "react" || specifier === "lucide-react" || specifier.endsWith(".css")) {
      return { url: `herdr-sim-stub:ui:${specifier}`, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "ws") {
        return { url: "herdr-sim-stub:ws", shortCircuit: true };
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
  load(url, context, nextLoad) {
    if (url === "herdr-sim-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() {
            throw new Error("Unexpected direct Tauri invoke in pure autoCookieSync simulation");
          }
        `,
      };
    }
    if (url === "herdr-sim-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function listen() { return () => {}; } export default {};`,
      };
    }
    if (url === "herdr-sim-stub:ws") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class WebSocket {
            static OPEN = 1;
            readyState = 3;
            on() {}
            send() {}
            close() {}
          }
          export default WebSocket;
        `,
      };
    }
    if (url.startsWith("herdr-sim-stub:ui:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const noop = () => null;
          export const useEffect = noop;
          export const useLayoutEffect = noop;
          export const useMemo = (fn) => fn();
          export const useCallback = (fn) => fn;
          export const useRef = (v) => ({ current: v });
          export const useState = (v) => [typeof v === "function" ? v() : v, noop];
          export const useSyncExternalStore = (_sub, getSnap) => getSnap();
          export const useContext = () => undefined;
          export const createContext = () => ({ Provider: noop, Consumer: noop });
          export const Fragment = Symbol("Fragment");
          export const createElement = noop;
          export default {};
        `,
      };
    }
    if (url.startsWith("file://")) {
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      if (
        (pathname.endsWith(".ts") || pathname.endsWith(".tsx")) &&
        !pathname.includes("/node_modules/") &&
        !pathname.endsWith("browser-auto-cookie-sync-12k.test.ts") &&
        (parsed.search.length > 0 || pathname.endsWith(".tsx"))
      ) {
        const src = readFileSync(fileURLToPath(parsed), "utf8");
        if (pathname.endsWith(".tsx") && tsCompiler) {
          const out = tsCompiler.transpileModule(src, {
            fileName: fileURLToPath(parsed),
            compilerOptions: {
              module: tsCompiler.ModuleKind.ESNext,
              target: tsCompiler.ScriptTarget.ES2022,
              jsx: tsCompiler.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
        return {
          format: "module",
          shortCircuit: true,
          source: stripTypeScriptTypes(src),
        };
      }
    }
    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// Pinned Phase 2 Contract (`apps/desktop/src/lib/autoCookieSync.ts`)
// ---------------------------------------------------------------------------

type AutoCookieTarget = "native" | "cef" | "cdp";
type AutoCookieSyncStatus =
  | "synced"
  | "unchanged"
  | "disabled"
  | "remote_skipped"
  | "no_source"
  | "needs_panel"
  | "permission_denied"
  | "source_locked"
  | "throttled"
  | "error";
type AutoCookieSyncTrigger = "startup" | "first-panel" | "space-open" | "focus" | "manual";

interface AutoCookieSourceFingerprint {
  sourceId: string;
  browser: string;
  profile: string;
  label: string;
  fingerprint: string;
  latestMtimeMs: number;
}

interface AutoCookieBackendSyncReq {
  target: AutoCookieTarget;
  spaceId?: string;
  preferredSource: string;
  lastFingerprint?: string | null;
  interactive: boolean;
  reloadPanels: boolean;
}

interface AutoCookieBackendSyncRes {
  status: Exclude<AutoCookieSyncStatus, "disabled" | "remote_skipped" | "throttled">;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  reason?: string;
}

interface AutoCookieSyncBackend {
  getSourceFingerprint(preferredSource: string): Promise<AutoCookieSourceFingerprint | null>;
  runAutoSync(req: AutoCookieBackendSyncReq): Promise<AutoCookieBackendSyncRes>;
}

interface AutoCookieSyncConfig {
  cookieImport: "ask" | "off";
  autoImportCookies: boolean;
  autoImportSource: string;
}

interface AutoCookieSyncStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem?(k: string): void;
}

interface AutoCookieSyncRecord {
  sourceId: string;
  sourceLabel?: string;
  fingerprint: string;
  syncedAt: number;
  imported: number;
  domains: number;
}

interface AutoCookieSyncOutcome {
  status: AutoCookieSyncStatus;
  target: AutoCookieTarget;
  targetKey: string;
  sourceId?: string;
  sourceLabel?: string;
  fingerprint?: string;
  imported?: number;
  domains?: number;
  skipped?: number;
  reason?: string;
  syncedAt?: number;
}

interface AutoCookieSyncState {
  records: Record<string, AutoCookieSyncRecord>;
  permissionDenied: boolean;
  permissionDeniedSource?: string;
  permissionDeniedReason?: string;
  lastOutcome: unknown;
  inFlightTargets: string[];
}

interface AutoCookieSyncController {
  syncTarget(req: {
    target: AutoCookieTarget;
    spaceId?: string;
    isLocalHost?: boolean;
    trigger: AutoCookieSyncTrigger;
    interactive?: boolean;
    reloadPanels?: boolean;
    force?: boolean;
  }): Promise<AutoCookieSyncOutcome>;
  getState(): AutoCookieSyncState;
  clearPermissionDenied(): void;
  subscribe(cb: () => void): () => void;
}

interface AutoCookieSyncModule {
  AUTO_COOKIE_SYNC_STORAGE_KEY: string;
  makeAutoCookieTargetKey(target: AutoCookieTarget, spaceId?: string): string;
  createAutoCookieSyncController(opts: {
    backend: AutoCookieSyncBackend;
    getConfig: () => AutoCookieSyncConfig;
    storage?: AutoCookieSyncStorage | null;
    now?: () => number;
    throttleMs?: number;
    backoffScheduleMs?: readonly number[];
  }): AutoCookieSyncController;
}

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32) & Reproducible Diagnostics
// ---------------------------------------------------------------------------

const SCENARIOS_PER_HARNESS = 3_000;
const EXPECTED_STORAGE_KEY = "hp-auto-cookie-sync-v1";
const DEFAULT_BACKOFF_SCHEDULE_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

const BASE_SEED = (() => {
  const raw = process.env.SIM_SEED;
  if (raw === undefined || raw.trim() === "") return 20261202;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 20261202;
})();

/** Deterministic Mulberry32 PRNG (seeded, zero unseeded randomness). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deriveIterRng(harnessSalt: number, iter: number): () => number {
  const mixed =
    (BASE_SEED ^ Math.imul(harnessSalt, 0x9e3779b1) ^ Math.imul(iter + 1, 0x85ebca6b)) >>> 0;
  return createRng(mixed);
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function chance(rng: () => number, p: number): boolean {
  return rng() < p;
}

function failMsg(
  harness: string,
  iter: number,
  step: number | string,
  detail: string,
  io?: { input?: unknown; expected?: unknown; actual?: unknown },
): string {
  const parts = [`seed=${BASE_SEED} harness=${harness} iter=${iter} step=${step}: ${detail}`];
  if (io) {
    if (io.input !== undefined) parts.push(`input=${JSON.stringify(io.input)}`);
    if (io.expected !== undefined) parts.push(`expected=${JSON.stringify(io.expected)}`);
    if (io.actual !== undefined) parts.push(`actual=${JSON.stringify(io.actual)}`);
  }
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------
// Module Contract Loader (fails RED cleanly on 5247aa2 before Phase 2 exists)
// ---------------------------------------------------------------------------

let cachedModule: AutoCookieSyncModule | null = null;
let cachedLoadError: string | null = null;

async function requireAutoCookieSyncModule(harness: string): Promise<AutoCookieSyncModule> {
  if (!cachedModule && cachedLoadError === null) {
    try {
      cachedModule = (await import(AUTO_COOKIE_SYNC_URL)) as AutoCookieSyncModule;
    } catch (err: unknown) {
      cachedLoadError = err instanceof Error ? err.message : String(err);
    }
  }
  assert.ok(
    cachedModule !== null,
    failMsg(
      harness,
      0,
      "module-import",
      "missing Phase 2 module apps/desktop/src/lib/autoCookieSync.ts",
      {
        input: "apps/desktop/src/lib/autoCookieSync.ts",
        expected:
          "module exporting AUTO_COOKIE_SYNC_STORAGE_KEY, makeAutoCookieTargetKey, createAutoCookieSyncController",
        actual: cachedLoadError ?? "module not found",
      },
    ),
  );
  assert.equal(
    cachedModule.AUTO_COOKIE_SYNC_STORAGE_KEY,
    EXPECTED_STORAGE_KEY,
    failMsg(harness, 0, "contract-storage-key", "AUTO_COOKIE_SYNC_STORAGE_KEY mismatch", {
      expected: EXPECTED_STORAGE_KEY,
      actual: cachedModule.AUTO_COOKIE_SYNC_STORAGE_KEY,
    }),
  );
  assert.equal(
    typeof cachedModule.makeAutoCookieTargetKey,
    "function",
    failMsg(harness, 0, "contract-target-key", "missing export makeAutoCookieTargetKey", {
      expected: "function",
      actual: typeof cachedModule.makeAutoCookieTargetKey,
    }),
  );
  assert.equal(
    typeof cachedModule.createAutoCookieSyncController,
    "function",
    failMsg(harness, 0, "contract-controller", "missing export createAutoCookieSyncController", {
      expected: "function",
      actual: typeof cachedModule.createAutoCookieSyncController,
    }),
  );
  return cachedModule;
}

// ---------------------------------------------------------------------------
// Deterministic Simulation Fixtures (Memory Storage, 3-File Disk Model, Checks)
// ---------------------------------------------------------------------------

interface MemoryStorage extends AutoCookieSyncStorage {
  snapshot(): Record<string, string>;
  raw(key: string): string | null;
}

function createMemoryStorage(): MemoryStorage {
  const map = new Map<string, string>();
  return {
    getItem(k: string): string | null {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string): void {
      map.set(k, String(v));
    },
    removeItem(k: string): void {
      map.delete(k);
    },
    snapshot(): Record<string, string> {
      return Object.fromEntries(map.entries());
    },
    raw(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
  };
}

interface DiskFileStamp {
  len: number;
  mtimeMs: number;
}

class ChromeCookieDiskProfile {
  readonly sourceId: string;
  readonly browser: string;
  readonly profile: string;
  readonly label: string;
  cookiesDb: DiskFileStamp;
  cookiesWal: DiskFileStamp;
  cookiesJournal: DiskFileStamp;
  cookieCount: number;
  domainCount: number;

  constructor(
    sourceId: string,
    browser: string,
    profile: string,
    label: string,
    startMs: number,
    rng: () => number,
  ) {
    this.sourceId = sourceId;
    this.browser = browser;
    this.profile = profile;
    this.label = label;
    this.cookiesDb = { len: randInt(rng, 24_576, 524_288), mtimeMs: startMs - randInt(rng, 10_000, 600_000) };
    this.cookiesWal = { len: randInt(rng, 0, 65_536), mtimeMs: startMs - randInt(rng, 1_000, 9_999) };
    this.cookiesJournal = { len: 0, mtimeMs: 0 };
    this.cookieCount = randInt(rng, 12, 420);
    this.domainCount = randInt(rng, 4, 75);
  }

  fingerprint(): string {
    return (
      `${this.cookiesDb.len}:${this.cookiesDb.mtimeMs}|` +
      `${this.cookiesWal.len}:${this.cookiesWal.mtimeMs}|` +
      `${this.cookiesJournal.len}:${this.cookiesJournal.mtimeMs}`
    );
  }

  latestMtimeMs(): number {
    return Math.max(this.cookiesDb.mtimeMs, this.cookiesWal.mtimeMs, this.cookiesJournal.mtimeMs);
  }

  toSourceFingerprint(): AutoCookieSourceFingerprint {
    return {
      sourceId: this.sourceId,
      browser: this.browser,
      profile: this.profile,
      label: this.label,
      fingerprint: this.fingerprint(),
      latestMtimeMs: this.latestMtimeMs(),
    };
  }

  mutate(kind: "cookies" | "wal" | "journal", nowMs: number, rng: () => number): string {
    const delta = randInt(rng, 128, 8_192);
    if (kind === "cookies") {
      this.cookiesDb.len += delta;
      this.cookiesDb.mtimeMs = Math.max(this.cookiesDb.mtimeMs + 1, nowMs);
    } else if (kind === "wal") {
      this.cookiesWal.len += delta;
      this.cookiesWal.mtimeMs = Math.max(this.cookiesWal.mtimeMs + 1, nowMs);
    } else {
      this.cookiesJournal.len = this.cookiesJournal.len === 0 ? delta : this.cookiesJournal.len + delta;
      this.cookiesJournal.mtimeMs = Math.max(this.cookiesJournal.mtimeMs + 1, nowMs);
    }
    this.cookieCount += randInt(rng, 1, 6);
    if (chance(rng, 0.35)) this.domainCount += 1;
    return this.fingerprint();
  }
}

const ALLOWED_RECORD_KEYS = new Set([
  "sourceId",
  "sourceLabel",
  "fingerprint",
  "syncedAt",
  "imported",
  "domains",
]);

const FORBIDDEN_STORAGE_KEYS = new Set([
  "cookies",
  "cookie",
  "value",
  "values",
  "rawCookies",
  "cookieHeader",
  "setCookie",
  "secret",
  "token",
  "password",
  "encrypted_value",
  "reason",
  "error",
  "permissionDenied",
  "permissionDeniedReason",
]);

function assertStorageMetadataOnly(
  storage: MemoryStorage,
  storageKey: string,
  sentinels: readonly string[],
  harness: string,
  iter: number,
  step: number | string,
): void {
  const allEntries = storage.snapshot();
  for (const [k, rawVal] of Object.entries(allEntries)) {
    for (const s of sentinels) {
      assert.equal(
        rawVal.includes(s),
        false,
        failMsg(harness, iter, step, "secret cookie sentinel leaked into storage", {
          input: { storageKey: k, sentinel: s },
          expected: false,
          actual: rawVal,
        }),
      );
    }
  }

  const raw = storage.raw(storageKey);
  if (raw === null) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    assert.fail(
      failMsg(harness, iter, step, "persisted autoCookieSync storage is not valid JSON", {
        actual: String(err),
      }),
    );
  }

  assert.ok(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    failMsg(harness, iter, step, "persisted storage root must be a JSON object", {
      actual: parsed,
    }),
  );

  const root = parsed as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    assert.equal(
      FORBIDDEN_STORAGE_KEYS.has(key),
      false,
      failMsg(harness, iter, step, `forbidden key "${key}" found in persisted localStorage`, {
        expected: "metadata records only",
        actual: Object.keys(root),
      }),
    );
  }

  // Support either `{ version?, records: { ... } }` or a direct targetKey->record map.
  const recordBag =
    root.records && typeof root.records === "object" && !Array.isArray(root.records)
      ? (root.records as Record<string, unknown>)
      : root;

  for (const [targetKey, rec] of Object.entries(recordBag)) {
    if (targetKey === "version" && typeof rec === "number") continue;
    assert.ok(
      rec !== null && typeof rec === "object" && !Array.isArray(rec),
      failMsg(harness, iter, step, `persisted entry "${targetKey}" must be a metadata record object`, {
        actual: rec,
      }),
    );
    const obj = rec as Record<string, unknown>;
    for (const field of Object.keys(obj)) {
      assert.ok(
        ALLOWED_RECORD_KEYS.has(field),
        failMsg(
          harness,
          iter,
          step,
          `unexpected non-metadata field "${field}" persisted in localStorage record "${targetKey}"`,
          {
            expected: [...ALLOWED_RECORD_KEYS],
            actual: Object.keys(obj),
          },
        ),
      );
    }
    assert.equal(
      typeof obj.sourceId,
      "string",
      failMsg(harness, iter, step, `record "${targetKey}" missing string sourceId`, { actual: obj }),
    );
    assert.equal(
      typeof obj.fingerprint,
      "string",
      failMsg(harness, iter, step, `record "${targetKey}" missing string fingerprint`, { actual: obj }),
    );
    assert.ok(
      typeof obj.syncedAt === "number" && Number.isFinite(obj.syncedAt),
      failMsg(harness, iter, step, `record "${targetKey}" missing numeric syncedAt`, { actual: obj }),
    );
  }
}

// ===========================================================================
// 12,000-Scenario Deterministic Stateful Desktop-Lifecycle Simulation Suite
// ===========================================================================

describe("browser-auto-cookie-sync-12k: deterministic stateful desktop-lifecycle simulation", () => {
  // -------------------------------------------------------------------------
  // HARNESS 1: SIM-AC-01 (3,000 Scenarios)
  // Startup, WAL Mutation, Focus-Throttle & Restart Persistence
  // -------------------------------------------------------------------------
  test("SIM-AC-01: 3,000 startup, WAL mutation, focus-throttle & restart persistence scenarios", async () => {
    const HARNESS = "SIM-AC-01";
    const mod = await requireAutoCookieSyncModule(HARNESS);
    const { AUTO_COOKIE_SYNC_STORAGE_KEY, makeAutoCookieTargetKey, createAutoCookieSyncController } = mod;

    const THROTTLE_OPTIONS = [60_000, 60_000, 60_000, 45_000, 30_000, 90_000] as const;
    const MUTATION_KINDS = ["wal", "wal", "wal", "journal", "cookies"] as const;
    const SOURCES = [
      { id: "chrome:Default", browser: "chrome", profile: "Default", label: "Google Chrome (Default)" },
      { id: "chrome:Profile 1", browser: "chrome", profile: "Profile 1", label: "Google Chrome (Work)" },
      { id: "edge:Default", browser: "edge", profile: "Default", label: "Microsoft Edge (Default)" },
    ] as const;

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(101, iter);
      let nowMs = 1_760_000_000_000 + randInt(rng, 0, 10_000_000);
      const throttleMs = pick(rng, THROTTLE_OPTIONS);
      const proactiveMacOs14 = chance(rng, 0.5);
      const srcMeta = pick(rng, SOURCES);
      const disk = new ChromeCookieDiskProfile(
        srcMeta.id,
        srcMeta.browser,
        srcMeta.profile,
        srcMeta.label,
        nowMs,
        rng,
      );
      const secretSentinel = `SECRET_COOKIE_VAL_AC01_${iter}`;
      const storage = createMemoryStorage();
      const nativeKey = makeAutoCookieTargetKey("native");

      let panelOpen = proactiveMacOs14;
      let sourceInstalled = iter % 10 !== 0;
      let fpCalls = 0;
      let syncCalls = 0;
      let reloadPanelsTrueCount = 0;
      let lastSyncReq: AutoCookieBackendSyncReq | null = null;
      let subscribeCount = 0;

      const backend: AutoCookieSyncBackend = {
        async getSourceFingerprint(_preferredSource: string) {
          fpCalls += 1;
          return sourceInstalled ? disk.toSourceFingerprint() : null;
        },
        async runAutoSync(req: AutoCookieBackendSyncReq) {
          syncCalls += 1;
          lastSyncReq = { ...req };
          if (req.reloadPanels) reloadPanelsTrueCount += 1;
          if (!panelOpen && req.target === "native") {
            return {
              status: "needs_panel",
              sourceId: disk.sourceId,
              sourceLabel: disk.label,
              reason: "open built-in browser panel first",
            };
          }
          const fp = disk.fingerprint();
          if (req.lastFingerprint && req.lastFingerprint === fp) {
            return {
              status: "unchanged",
              sourceId: disk.sourceId,
              sourceLabel: disk.label,
              fingerprint: fp,
            };
          }
          return {
            status: "synced",
            sourceId: disk.sourceId,
            sourceLabel: disk.label,
            fingerprint: fp,
            imported: disk.cookieCount,
            domains: disk.domainCount,
            skipped: 0,
          };
        },
      };

      const getConfig = (): AutoCookieSyncConfig => ({
        cookieImport: "ask",
        autoImportCookies: true,
        autoImportSource: "auto",
      });

      const controller = createAutoCookieSyncController({
        backend,
        getConfig,
        storage,
        now: () => nowMs,
        throttleMs,
      });
      const unsub = controller.subscribe(() => {
        subscribeCount += 1;
      });

      // Optional pre-step (10% of scenarios): verify clean `no_source` when no browser profile exists yet
      if (!sourceInstalled) {
        totalSteps += 1;
        const noSrc = await controller.syncTarget({
          target: "native",
          trigger: "startup",
          isLocalHost: true,
        });
        assert.equal(
          noSrc.status,
          "no_source",
          failMsg(HARNESS, iter, "no-source", "missing browser profile must return no_source", {
            expected: "no_source",
            actual: noSrc,
          }),
        );
        assert.equal(
          syncCalls,
          0,
          failMsg(HARNESS, iter, "no-source-zero-sync", "no_source must trigger 0 backend syncs"),
        );
        sourceInstalled = true;
        nowMs += throttleMs + randInt(rng, 100, 5_000);
      }

      // Step 1: Proactive startup sync (macOS 14+ succeeds; Win/Linux returns needs_panel)
      totalSteps += 1;
      const startRes = await controller.syncTarget({
        target: "native",
        trigger: "startup",
        isLocalHost: true,
      });

      if (proactiveMacOs14) {
        assert.equal(
          startRes.status,
          "synced",
          failMsg(HARNESS, iter, "startup-proactive", "macOS 14+ proactive startup did not sync", {
            input: { proactiveMacOs14, fp: disk.fingerprint() },
            expected: "synced",
            actual: startRes,
          }),
        );
        assert.equal(
          startRes.targetKey,
          nativeKey,
          failMsg(HARNESS, iter, "startup-target-key", "targetKey mismatch"),
        );
        assert.equal(
          syncCalls,
          1,
          failMsg(HARNESS, iter, "startup-calls", "expected exactly 1 backend sync on startup", {
            expected: 1,
            actual: syncCalls,
          }),
        );
      } else {
        assert.equal(
          startRes.status,
          "needs_panel",
          failMsg(HARNESS, iter, "startup-needs-panel", "Win/Linux startup without panel must return needs_panel", {
            expected: "needs_panel",
            actual: startRes,
          }),
        );
        assert.equal(
          controller.getState().records[nativeKey],
          undefined,
          failMsg(HARNESS, iter, "needs-panel-no-record", "needs_panel must not persist a synced record", {
            expected: undefined,
            actual: controller.getState().records[nativeKey],
          }),
        );

        // Step 2: Immediate first-panel recovery well inside throttleMs
        totalSteps += 1;
        panelOpen = true;
        nowMs += randInt(rng, 25, Math.min(4_000, throttleMs - 50));
        const fpRes = await controller.syncTarget({
          target: "native",
          trigger: "first-panel",
          isLocalHost: true,
        });
        assert.equal(
          fpRes.status,
          "synced",
          failMsg(
            HARNESS,
            iter,
            "first-panel-recover",
            "first-panel recovery after needs_panel must succeed without waiting for throttleMs",
            {
              input: { elapsedSinceStartupMs: throttleMs },
              expected: "synced",
              actual: fpRes,
            },
          ),
        );
        assert.equal(
          syncCalls,
          2,
          failMsg(HARNESS, iter, "first-panel-calls", "expected backend sync on first-panel recovery", {
            expected: 2,
            actual: syncCalls,
          }),
        );
      }

      const initialFp = disk.fingerprint();
      assert.equal(
        controller.getState().records[nativeKey]?.fingerprint,
        initialFp,
        failMsg(HARNESS, iter, "record-after-init", "controller state missing initial fingerprint", {
          expected: initialFp,
          actual: controller.getState().records[nativeKey],
        }),
      );
      assert.ok(
        subscribeCount >= 1,
        failMsg(HARNESS, iter, "subscribe-fired", "subscribe listener was not notified on sync", {
          expected: ">= 1",
          actual: subscribeCount,
        }),
      );
      assertStorageMetadataOnly(storage, AUTO_COOKIE_SYNC_STORAGE_KEY, [secretSentinel], HARNESS, iter, "storage-init");

      // Steps 3-5: Rapid focus bursts strictly WITHIN throttle window -> 0 backend calls
      const burstCount = randInt(rng, 2, 4);
      const lastActiveAt = nowMs;
      const stepDelta = Math.max(1, Math.floor((throttleMs - 500) / (burstCount + 1)));
      for (let b = 0; b < burstCount; b += 1) {
        totalSteps += 1;
        nowMs += randInt(rng, 1, stepDelta);
        assert.ok(
          nowMs - lastActiveAt < throttleMs,
          failMsg(HARNESS, iter, `focus-burst-window-${b}`, "burst clock exceeded throttleMs", {
            input: { elapsedMs: nowMs - lastActiveAt, throttleMs },
            expected: `< ${throttleMs}`,
            actual: nowMs - lastActiveAt,
          }),
        );
        const fpBefore = fpCalls;
        const syncBefore = syncCalls;
        const burstRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          burstRes.status,
          "throttled",
          failMsg(HARNESS, iter, `focus-burst-${b}`, "focus burst inside throttleMs was not throttled", {
            input: { elapsedMs: nowMs - lastActiveAt, throttleMs },
            expected: "throttled",
            actual: burstRes,
          }),
        );
        assert.equal(
          fpCalls - fpBefore,
          0,
          failMsg(HARNESS, iter, `focus-burst-fp-${b}`, "throttled focus must make 0 fingerprint calls"),
        );
        assert.equal(
          syncCalls - syncBefore,
          0,
          failMsg(HARNESS, iter, `focus-burst-sync-${b}`, "throttled focus must make 0 backend sync calls"),
        );
      }

      // Step 6: Advance BEYOND throttleMs with UNCHANGED disk -> status: "unchanged", 0 syncCalls!
      totalSteps += 1;
      nowMs = lastActiveAt + throttleMs + randInt(rng, 1, 10_000);
      {
        const fpBefore = fpCalls;
        const syncBefore = syncCalls;
        const unchRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          unchRes.status,
          "unchanged",
          failMsg(HARNESS, iter, "focus-unchanged", "unchanged disk beyond throttleMs must return unchanged", {
            input: { fingerprint: initialFp },
            expected: "unchanged",
            actual: unchRes,
          }),
        );
        assert.equal(
          fpCalls - fpBefore,
          1,
          failMsg(HARNESS, iter, "focus-unchanged-fp", "expected 1 cheap fingerprint stat check"),
        );
        assert.equal(
          syncCalls - syncBefore,
          0,
          failMsg(HARNESS, iter, "focus-unchanged-sync", "unchanged fingerprint must trigger 0 backend syncs", {
            expected: 0,
            actual: syncCalls - syncBefore,
          }),
        );
      }

      // Step 7: Mutate Chrome WAL / journal / Cookies DURING throttle window -> still throttled (0 syncs)!
      totalSteps += 1;
      const afterUnchangedAt = nowMs;
      const mutKind1 = pick(rng, MUTATION_KINDS);
      nowMs += randInt(rng, 50, Math.floor(throttleMs / 2));
      const mutatedFp1 = disk.mutate(mutKind1, nowMs, rng);
      {
        const fpBefore = fpCalls;
        const syncBefore = syncCalls;
        const earlyRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          earlyRes.status,
          "throttled",
          failMsg(HARNESS, iter, "mut-during-throttle", "focus after WAL write inside throttleMs must stay throttled", {
            input: { mutKind: mutKind1, elapsedMs: nowMs - afterUnchangedAt, throttleMs },
            expected: "throttled",
            actual: earlyRes,
          }),
        );
        assert.equal(fpCalls - fpBefore, 0, failMsg(HARNESS, iter, "mut-throttle-fp", "expected 0 fp calls"));
        assert.equal(syncCalls - syncBefore, 0, failMsg(HARNESS, iter, "mut-throttle-sync", "expected 0 sync calls"));
      }

      // Step 8: Advance BEYOND throttleMs -> WAL/journal/db mutation triggers silent background sync!
      totalSteps += 1;
      nowMs = afterUnchangedAt + throttleMs + randInt(rng, 1, 5_000);
      {
        const syncBefore = syncCalls;
        const mutRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          mutRes.status,
          "synced",
          failMsg(HARNESS, iter, "wal-sync", `disk mutation (${mutKind1}) beyond throttleMs did not sync`, {
            input: { mutKind: mutKind1, oldFp: initialFp, newFp: mutatedFp1 },
            expected: "synced",
            actual: mutRes,
          }),
        );
        assert.equal(
          syncCalls - syncBefore,
          1,
          failMsg(HARNESS, iter, "wal-sync-calls", "expected 1 sync after WAL mutation"),
        );
        assert.equal(
          lastSyncReq?.reloadPanels,
          false,
          failMsg(HARNESS, iter, "wal-no-reload", "background focus sync must pass reloadPanels: false", {
            expected: false,
            actual: lastSyncReq?.reloadPanels,
          }),
        );
        assert.equal(
          lastSyncReq?.interactive,
          false,
          failMsg(HARNESS, iter, "wal-non-interactive", "background focus sync must pass interactive: false"),
        );
        assert.equal(
          controller.getState().records[nativeKey]?.fingerprint,
          mutatedFp1,
          failMsg(HARNESS, iter, "wal-record-update", "record fingerprint did not advance after WAL sync"),
        );
      }
      assertStorageMetadataOnly(storage, AUTO_COOKIE_SYNC_STORAGE_KEY, [secretSentinel], HARNESS, iter, "storage-wal");
      unsub();

      // Step 9: Simulate full desktop app restart rehydrating from localStorage
      totalSteps += 1;
      nowMs += randInt(rng, 2_000, 120_000);
      const restarted = createAutoCookieSyncController({
        backend,
        getConfig,
        storage,
        now: () => nowMs,
        throttleMs,
      });
      assert.equal(
        restarted.getState().records[nativeKey]?.fingerprint,
        mutatedFp1,
        failMsg(HARNESS, iter, "restart-rehydrate", "restarted controller failed to rehydrate fingerprint from storage", {
          expected: mutatedFp1,
          actual: restarted.getState().records[nativeKey],
        }),
      );
      assert.equal(
        restarted.getState().permissionDenied,
        false,
        failMsg(HARNESS, iter, "restart-clean-denial", "restarted session must start with permissionDenied: false"),
      );

      // Step 10: Restart startup with unchanged Chrome disk -> 0 backend syncs!
      totalSteps += 1;
      {
        const syncBefore = syncCalls;
        const restartStart = await restarted.syncTarget({
          target: "native",
          trigger: "startup",
          isLocalHost: true,
        });
        assert.equal(
          restartStart.status,
          "unchanged",
          failMsg(HARNESS, iter, "restart-unchanged", "restarted startup with unchanged Chrome DB must skip sync", {
            expected: "unchanged",
            actual: restartStart,
          }),
        );
        assert.equal(
          syncCalls - syncBefore,
          0,
          failMsg(HARNESS, iter, "restart-unchanged-calls", "restarted startup with unchanged DB must do 0 syncs"),
        );
      }

      // Step 11: Chrome WAL mutated after restart -> focus beyond throttle re-syncs cleanly
      totalSteps += 1;
      const mutKind2 = pick(rng, MUTATION_KINDS);
      nowMs += throttleMs + randInt(rng, 10, 10_000);
      const mutatedFp2 = disk.mutate(mutKind2, nowMs, rng);
      {
        const syncBefore = syncCalls;
        const postRestartRes = await restarted.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          postRestartRes.status,
          "synced",
          failMsg(HARNESS, iter, "restart-wal-resync", "post-restart WAL mutation did not re-sync", {
            input: { mutKind: mutKind2, oldFp: mutatedFp1, newFp: mutatedFp2 },
            expected: "synced",
            actual: postRestartRes,
          }),
        );
        assert.equal(
          syncCalls - syncBefore,
          1,
          failMsg(HARNESS, iter, "restart-wal-calls", "expected exactly 1 sync after post-restart WAL mutation"),
        );
        assert.equal(
          restarted.getState().records[nativeKey]?.fingerprint,
          mutatedFp2,
          failMsg(HARNESS, iter, "restart-wal-record", "restarted controller did not persist updated fingerprint"),
        );
      }

      // Global scenario invariants: zero background reloads & metadata-only storage
      assert.equal(
        reloadPanelsTrueCount,
        0,
        failMsg(HARNESS, iter, "zero-bg-reloads", "background auto-sync requested reloadPanels: true", {
          expected: 0,
          actual: reloadPanelsTrueCount,
        }),
      );
      assertStorageMetadataOnly(
        storage,
        AUTO_COOKIE_SYNC_STORAGE_KEY,
        [secretSentinel],
        HARNESS,
        iter,
        "storage-final",
      );
    }

    assert.ok(totalSteps >= 30_000, `expected >= 30,000 SIM-AC-01 steps, ran ${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 2: SIM-AC-02 (3,000 Scenarios)
  // Keychain Cache, Denial Anti-Spam Latch, Win32 Lock Backoff & Manual Recovery
  // -------------------------------------------------------------------------
  test("SIM-AC-02: 3,000 Keychain cache, denial anti-spam latch, Win32 lock backoff & manual recovery scenarios", async () => {
    const HARNESS = "SIM-AC-02";
    const mod = await requireAutoCookieSyncModule(HARNESS);
    const { AUTO_COOKIE_SYNC_STORAGE_KEY, createAutoCookieSyncController } = mod;

    const DENIAL_CODES = [-128, -25293, -25308] as const;
    const NON_INTERACTIVE_TRIGGERS: readonly AutoCookieSyncTrigger[] = [
      "focus",
      "space-open",
      "startup",
      "first-panel",
    ];
    const TARGETS: readonly AutoCookieTarget[] = ["native", "cef", "cdp"];

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(202, iter);
      let nowMs = 1_761_000_000_000 + randInt(rng, 0, 10_000_000);
      const throttleMs = 60_000;
      const disk = new ChromeCookieDiskProfile(
        "chrome:Default",
        "chrome",
        "Default",
        "Google Chrome (Default)",
        nowMs,
        rng,
      );
      const storage = createMemoryStorage();
      const mode = iter % 3;

      let keychainPolicy: "allow" | "denied" = mode === 1 ? "denied" : "allow";
      let denialCode: number = pick(rng, DENIAL_CODES);
      let cachedDerivedKey = false;
      let keychainReads = 0;
      let win32Locked = mode === 2;
      let fpCalls = 0;
      let syncCalls = 0;
      let lastInteractive: boolean | null = null;

      const backend: AutoCookieSyncBackend = {
        async getSourceFingerprint(_preferredSource: string) {
          fpCalls += 1;
          return disk.toSourceFingerprint();
        },
        async runAutoSync(req: AutoCookieBackendSyncReq) {
          syncCalls += 1;
          lastInteractive = req.interactive;

          if (win32Locked) {
            return {
              status: "source_locked",
              sourceId: disk.sourceId,
              sourceLabel: disk.label,
              reason: "Windows file sharing violation (OS error 32)",
            };
          }

          if (req.interactive) {
            cachedDerivedKey = false;
          }

          if (!cachedDerivedKey) {
            keychainReads += 1;
            if (keychainPolicy === "denied") {
              return {
                status: "permission_denied",
                sourceId: disk.sourceId,
                sourceLabel: disk.label,
                reason: `OS keychain authorization denied (code ${denialCode})`,
              };
            }
            cachedDerivedKey = true;
          }

          return {
            status: "synced",
            sourceId: disk.sourceId,
            sourceLabel: disk.label,
            fingerprint: disk.fingerprint(),
            imported: disk.cookieCount,
            domains: disk.domainCount,
            skipped: 0,
          };
        },
      };

      const controller = createAutoCookieSyncController({
        backend,
        getConfig: () => ({
          cookieImport: "ask",
          autoImportCookies: true,
          autoImportSource: "chrome",
        }),
        storage,
        now: () => nowMs,
        throttleMs,
        backoffScheduleMs: DEFAULT_BACKOFF_SCHEDULE_MS,
      });

      if (mode === 0) {
        // -------------------------------------------------------------------
        // Mode 0 (1,000 scenarios): Keychain Cache Hit -> Mid-Session Denial -> Anti-Spam -> Manual Recovery
        // -------------------------------------------------------------------
        totalSteps += 1;
        const initRes = await controller.syncTarget({
          target: "native",
          trigger: "startup",
          isLocalHost: true,
        });
        assert.equal(initRes.status, "synced", failMsg(HARNESS, iter, "m0-init", "initial sync must succeed"));
        assert.equal(keychainReads, 1, failMsg(HARNESS, iter, "m0-kc-once", "expected 1 Keychain read"));

        // 3 WAL refreshes reuse cached key -> still <= 1 Keychain read
        for (let r = 0; r < 3; r += 1) {
          totalSteps += 1;
          nowMs += throttleMs + randInt(rng, 100, 15_000);
          disk.mutate("wal", nowMs, rng);
          const res = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.equal(res.status, "synced", failMsg(HARNESS, iter, `m0-cache-hit-${r}`, "cached refresh failed"));
          assert.equal(
            keychainReads,
            1,
            failMsg(HARNESS, iter, `m0-kc-cache-${r}`, "Keychain was re-read despite cached key", {
              expected: 1,
              actual: keychainReads,
            }),
          );
        }

        // Simulate mid-session Keychain lock / revocation
        totalSteps += 1;
        keychainPolicy = "denied";
        denialCode = pick(rng, DENIAL_CODES);
        cachedDerivedKey = false;
        nowMs += throttleMs + randInt(rng, 500, 10_000);
        disk.mutate("wal", nowMs, rng);

        const denyRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          denyRes.status,
          "permission_denied",
          failMsg(HARNESS, iter, "m0-deny", "expected permission_denied when Keychain rejects", {
            input: { denialCode },
            expected: "permission_denied",
            actual: denyRes,
          }),
        );
        assert.equal(
          controller.getState().permissionDenied,
          true,
          failMsg(HARNESS, iter, "m0-latch-set", "permissionDenied latch must be true"),
        );

        // Post-denial non-interactive storm -> STRICTLY 0 backend calls!
        const spamCount = randInt(rng, 3, 5);
        for (let s = 0; s < spamCount; s += 1) {
          totalSteps += 1;
          nowMs += throttleMs + randInt(rng, 1_000, 300_000);
          disk.mutate("wal", nowMs, rng);
          const fpBefore = fpCalls;
          const syncBefore = syncCalls;
          const trig = pick(rng, NON_INTERACTIVE_TRIGGERS);
          const tgt = pick(rng, TARGETS);
          const res = await controller.syncTarget({
            target: tgt,
            spaceId: tgt === "native" ? undefined : `space-m0-${s}`,
            trigger: trig,
            interactive: false,
            isLocalHost: true,
          });
          assert.equal(
            res.status,
            "permission_denied",
            failMsg(HARNESS, iter, `m0-spam-status-${s}`, "post-denial non-interactive call must stay permission_denied", {
              input: { trig, tgt },
              expected: "permission_denied",
              actual: res,
            }),
          );
          assert.equal(
            fpCalls - fpBefore,
            0,
            failMsg(HARNESS, iter, `m0-spam-fp-${s}`, "post-denial non-interactive call must make 0 fingerprint calls"),
          );
          assert.equal(
            syncCalls - syncBefore,
            0,
            failMsg(HARNESS, iter, `m0-spam-sync-${s}`, "post-denial non-interactive call must make 0 backend sync calls"),
          );
        }

        // Manual interactive recovery clears latch and succeeds!
        totalSteps += 1;
        keychainPolicy = "allow";
        const manualRes = await controller.syncTarget({
          target: "native",
          trigger: "manual",
          interactive: true,
          isLocalHost: true,
        });
        assert.equal(
          manualRes.status,
          "synced",
          failMsg(HARNESS, iter, "m0-manual-recover", "manual interactive retry must clear denial latch and sync", {
            expected: "synced",
            actual: manualRes,
          }),
        );
        assert.equal(
          lastInteractive,
          true,
          failMsg(HARNESS, iter, "m0-manual-flag", "manual retry must pass interactive: true to backend"),
        );
        assert.equal(
          controller.getState().permissionDenied,
          false,
          failMsg(HARNESS, iter, "m0-latch-cleared", "permissionDenied must reset to false after manual recovery"),
        );

        // Background focus resumes normally after recovery
        totalSteps += 1;
        nowMs += throttleMs + randInt(rng, 100, 10_000);
        disk.mutate("wal", nowMs, rng);
        const resumedRes = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          resumedRes.status,
          "synced",
          failMsg(HARNESS, iter, "m0-resume", "background focus did not resume after manual recovery"),
        );
      } else if (mode === 1) {
        // -------------------------------------------------------------------
        // Mode 1 (1,000 scenarios): Cold-Start Denial (-128/-25293/-25308) + Storm + Still-Denied Retry + Recovery
        // -------------------------------------------------------------------
        totalSteps += 1;
        const coldDeny = await controller.syncTarget({
          target: "native",
          trigger: "startup",
          isLocalHost: true,
        });
        assert.equal(
          coldDeny.status,
          "permission_denied",
          failMsg(HARNESS, iter, "m1-cold-deny", "cold startup denial must return permission_denied", {
            input: { denialCode },
            expected: "permission_denied",
            actual: coldDeny,
          }),
        );
        assert.equal(
          controller.getState().permissionDenied,
          true,
          failMsg(HARNESS, iter, "m1-cold-latch", "permissionDenied must be true after cold startup denial", {
            expected: true,
            actual: controller.getState().permissionDenied,
          }),
        );
        assert.ok(
          typeof controller.getState().permissionDeniedReason === "string" &&
            controller.getState().permissionDeniedReason!.length > 0,
          failMsg(HARNESS, iter, "m1-deny-reason", "permissionDeniedReason should be populated"),
        );

        // 4..6 background calls across all triggers & engines -> STRICTLY 0 backend calls!
        const stormN = randInt(rng, 4, 6);
        for (let s = 0; s < stormN; s += 1) {
          totalSteps += 1;
          nowMs += randInt(rng, 100, 600_000);
          disk.mutate("wal", nowMs, rng);
          const fpBefore = fpCalls;
          const syncBefore = syncCalls;
          const trig = pick(rng, NON_INTERACTIVE_TRIGGERS);
          const tgt = pick(rng, TARGETS);
          const res = await controller.syncTarget({
            target: tgt,
            spaceId: tgt === "native" ? undefined : `space-m1-${s}`,
            trigger: trig,
            isLocalHost: true,
          });
          assert.equal(res.status, "permission_denied", failMsg(HARNESS, iter, `m1-storm-${s}`, "expected latched denial"));
          assert.equal(
            fpCalls - fpBefore,
            0,
            failMsg(HARNESS, iter, `m1-storm-fp-${s}`, "post-denial non-interactive call leaked fingerprint call"),
          );
          assert.equal(
            syncCalls - syncBefore,
            0,
            failMsg(HARNESS, iter, `m1-storm-sync-${s}`, "post-denial non-interactive call leaked sync call"),
          );
        }

        // Half the iterations try manual retry while STILL denied -> prompts once, re-latches!
        if (chance(rng, 0.5)) {
          totalSteps += 1;
          const syncBefore = syncCalls;
          const stillDenied = await controller.syncTarget({
            target: "native",
            trigger: "manual",
            interactive: true,
            isLocalHost: true,
          });
          assert.equal(
            stillDenied.status,
            "permission_denied",
            failMsg(HARNESS, iter, "m1-still-denied-status", "still-denied manual retry must return permission_denied", {
              expected: "permission_denied",
              actual: stillDenied,
            }),
          );
          assert.equal(syncCalls - syncBefore, 1, failMsg(HARNESS, iter, "m1-still-denied-retry", "manual retry must attempt once"));
          assert.equal(
            lastInteractive,
            true,
            failMsg(HARNESS, iter, "m1-still-denied-flag", "manual retry must pass interactive: true", {
              expected: true,
              actual: lastInteractive,
            }),
          );
          assert.equal(
            controller.getState().permissionDenied,
            true,
            failMsg(HARNESS, iter, "m1-still-denied-latch", "permissionDenied must remain true when manual retry is denied", {
              expected: true,
              actual: controller.getState().permissionDenied,
            }),
          );

          // Follow-up background call MUST still make 0 backend calls!
          totalSteps += 1;
          nowMs += throttleMs + 5_000;
          const fpBefore2 = fpCalls;
          const syncBefore2 = syncCalls;
          const stillLatched = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.equal(
            stillLatched.status,
            "permission_denied",
            failMsg(HARNESS, iter, "m1-relatch-status", "background call after denied retry must remain permission_denied", {
              expected: "permission_denied",
              actual: stillLatched,
            }),
          );
          assert.equal(
            fpCalls - fpBefore2,
            0,
            failMsg(HARNESS, iter, "m1-relatch-fp", "background call after denied retry leaked fingerprint call", {
              expected: 0,
              actual: fpCalls - fpBefore2,
            }),
          );
          assert.equal(
            syncCalls - syncBefore2,
            0,
            failMsg(HARNESS, iter, "m1-relatch-sync", "background call after denied retry leaked backend sync", {
              expected: 0,
              actual: syncCalls - syncBefore2,
            }),
          );
        }

        // Recovery: 50% via manual interactive: true, 50% via clearPermissionDenied()
        keychainPolicy = "allow";
        if (chance(rng, 0.5)) {
          totalSteps += 1;
          const recRes = await controller.syncTarget({
            target: "native",
            trigger: "manual",
            interactive: true,
            isLocalHost: true,
          });
          assert.equal(
            recRes.status,
            "synced",
            failMsg(HARNESS, iter, "m1-manual-ok", "manual interactive recovery failed"),
          );
          assert.equal(
            controller.getState().permissionDenied,
            false,
            failMsg(HARNESS, iter, "m1-manual-clear", "permissionDenied must be false after manual recovery", {
              expected: false,
              actual: controller.getState().permissionDenied,
            }),
          );
        } else {
          totalSteps += 1;
          let notified = 0;
          const unsub = controller.subscribe(() => {
            notified += 1;
          });
          controller.clearPermissionDenied();
          unsub();
          assert.equal(
            controller.getState().permissionDenied,
            false,
            failMsg(HARNESS, iter, "m1-clear-latch", "clearPermissionDenied() did not clear permissionDenied"),
          );
          assert.ok(notified >= 1, failMsg(HARNESS, iter, "m1-clear-notify", "clearPermissionDenied() did not notify subscribers"));

          totalSteps += 1;
          nowMs += throttleMs + 1_000;
          const recRes = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.equal(
            recRes.status,
            "synced",
            failMsg(HARNESS, iter, "m1-after-clear-sync", "sync after clearPermissionDenied() failed"),
          );
        }
      } else {
        // -------------------------------------------------------------------
        // Mode 2 (1,000 scenarios): Win32 source_locked Backoff (5m -> 15m -> 30m) + Reset Proof
        // -------------------------------------------------------------------
        const [b0, b1, b2] = DEFAULT_BACKOFF_SCHEDULE_MS;

        // Lock #1 at t0
        totalSteps += 1;
        const t0 = nowMs;
        const lock1 = await controller.syncTarget({
          target: "native",
          trigger: "startup",
          isLocalHost: true,
        });
        assert.equal(
          lock1.status,
          "source_locked",
          failMsg(HARNESS, iter, "m2-lock1", "expected source_locked on Win32 sharing violation", {
            expected: "source_locked",
            actual: lock1,
          }),
        );
        assert.equal(
          syncCalls,
          1,
          failMsg(HARNESS, iter, "m2-lock1-calls", "expected 1 sync call on lock1", { expected: 1, actual: syncCalls }),
        );

        // Probes inside 5m backoff (both beyond 60s focus throttle!) -> 0 backend syncs!
        for (const offset of [throttleMs + randInt(rng, 100, 30_000), b0 - 1]) {
          totalSteps += 1;
          nowMs = t0 + offset;
          const syncBefore = syncCalls;
          const probe = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.ok(
            probe.status === "throttled" || probe.status === "source_locked",
            failMsg(HARNESS, iter, `m2-b0-probe-${offset}`, "unexpected status inside 5m lock backoff", {
              input: { offsetMs: offset, backoffMs: b0 },
              expected: "throttled | source_locked",
              actual: probe,
            }),
          );
          assert.equal(
            syncCalls - syncBefore,
            0,
            failMsg(HARNESS, iter, `m2-b0-zero-${offset}`, "backend was called inside 5m lock backoff", {
              input: { offsetMs: offset, backoffMs: b0 },
              expected: 0,
              actual: syncCalls - syncBefore,
            }),
          );
        }

        // Lock #2 at t1 >= t0 + 5m -> escalates to 15m
        totalSteps += 1;
        nowMs = t0 + b0 + randInt(rng, 1, 5_000);
        const t1 = nowMs;
        const lock2 = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(lock2.status, "source_locked", failMsg(HARNESS, iter, "m2-lock2", "expected 2nd source_locked at >= 5m"));
        assert.equal(syncCalls, 2, failMsg(HARNESS, iter, "m2-lock2-calls", "expected retry after 5m backoff expired"));

        // Probes inside 15m backoff (including > 5m!) -> 0 backend syncs!
        for (const offset of [b0 + randInt(rng, 1_000, 60_000), b1 - 1]) {
          totalSteps += 1;
          nowMs = t1 + offset;
          const syncBefore = syncCalls;
          const probe = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.ok(
            probe.status === "throttled" || probe.status === "source_locked",
            failMsg(HARNESS, iter, `m2-b1-probe-${offset}`, "unexpected status inside 15m lock backoff"),
          );
          assert.equal(
            syncCalls - syncBefore,
            0,
            failMsg(HARNESS, iter, `m2-b1-zero-${offset}`, "backend was called inside 15m lock backoff", {
              input: { offsetMs: offset, backoffMs: b1 },
              expected: 0,
              actual: syncCalls - syncBefore,
            }),
          );
        }

        // Lock #3 at t2 >= t1 + 15m -> escalates to 30m
        totalSteps += 1;
        nowMs = t1 + b1 + randInt(rng, 1, 5_000);
        const t2 = nowMs;
        const lock3 = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(lock3.status, "source_locked", failMsg(HARNESS, iter, "m2-lock3", "expected 3rd source_locked at >= 15m"));
        assert.equal(syncCalls, 3, failMsg(HARNESS, iter, "m2-lock3-calls", "expected retry after 15m backoff expired"));

        // Probes inside 30m backoff (including > 15m!) -> 0 backend syncs!
        for (const offset of [b1 + randInt(rng, 1_000, 60_000), b2 - 1]) {
          totalSteps += 1;
          nowMs = t2 + offset;
          const syncBefore = syncCalls;
          const probe = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.ok(
            probe.status === "throttled" || probe.status === "source_locked",
            failMsg(HARNESS, iter, `m2-b2-probe-${offset}`, "unexpected status inside 30m lock backoff"),
          );
          assert.equal(
            syncCalls - syncBefore,
            0,
            failMsg(HARNESS, iter, `m2-b2-zero-${offset}`, "backend was called inside 30m lock backoff", {
              input: { offsetMs: offset, backoffMs: b2 },
              expected: 0,
              actual: syncCalls - syncBefore,
            }),
          );
        }

        // Recover either after >= 30m OR via immediate manual bypass inside 30m!
        totalSteps += 1;
        win32Locked = false;
        const manualBypass = chance(rng, 0.5);
        if (manualBypass) {
          nowMs = t2 + randInt(rng, 10_000, b1);
          const rec = await controller.syncTarget({
            target: "native",
            trigger: "manual",
            interactive: true,
            isLocalHost: true,
          });
          assert.equal(
            rec.status,
            "synced",
            failMsg(HARNESS, iter, "m2-manual-bypass", "manual retry must bypass 30m lock backoff and recover"),
          );
        } else {
          nowMs = t2 + b2 + randInt(rng, 1, 5_000);
          const rec = await controller.syncTarget({
            target: "native",
            trigger: "focus",
            isLocalHost: true,
          });
          assert.equal(
            rec.status,
            "synced",
            failMsg(HARNESS, iter, "m2-bg-recover", "background retry after 30m backoff did not recover"),
          );
        }
        assert.equal(
          syncCalls,
          4,
          failMsg(HARNESS, iter, "m2-recover-calls", "expected 4th sync call on recovery", { expected: 4, actual: syncCalls }),
        );

        // Proof that backoff resets to 5m (not stuck at 30m) after successful recovery!
        totalSteps += 1;
        nowMs += throttleMs + 5_000;
        disk.mutate("wal", nowMs, rng);
        win32Locked = true;
        const tReset = nowMs;
        const relock = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          relock.status,
          "source_locked",
          failMsg(HARNESS, iter, "m2-relock-status", "expected source_locked on relock", {
            expected: "source_locked",
            actual: relock,
          }),
        );
        assert.equal(
          syncCalls,
          5,
          failMsg(HARNESS, iter, "m2-relock-calls", "expected 5th sync call on relock", { expected: 5, actual: syncCalls }),
        );

        // Still blocked just before 5m
        totalSteps += 1;
        nowMs = tReset + b0 - 1;
        {
          const syncBefore = syncCalls;
          await controller.syncTarget({ target: "native", trigger: "focus", isLocalHost: true });
          assert.equal(syncCalls - syncBefore, 0, failMsg(HARNESS, iter, "m2-reset-b0-block", "must still block < 5m"));
        }

        // Unblocked right after 5m (would fail if ladder stayed stuck at 30m!)
        totalSteps += 1;
        win32Locked = false;
        nowMs = tReset + b0 + 1;
        const postReset = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          postReset.status,
          "synced",
          failMsg(HARNESS, iter, "m2-reset-b0-recover", "backoff did not reset to 5m after prior recovery", {
            expected: "synced",
            actual: postReset,
          }),
        );
        assert.equal(
          syncCalls,
          6,
          failMsg(HARNESS, iter, "m2-reset-calls", "expected 6th sync call after reset recovery", { expected: 6, actual: syncCalls }),
        );
      }

      assertStorageMetadataOnly(storage, AUTO_COOKIE_SYNC_STORAGE_KEY, [], HARNESS, iter, "storage-ac02");
    }

    assert.ok(totalSteps >= 30_000, `expected >= 30,000 SIM-AC-02 steps, ran ${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 3: SIM-AC-03 (3,000 Scenarios)
  // Concurrent Single-Flight, Multi-Engine & Ephemeral Space Isolation
  // -------------------------------------------------------------------------
  test("SIM-AC-03: 3,000 concurrent single-flight, multi-engine & ephemeral space isolation scenarios", async () => {
    const HARNESS = "SIM-AC-03";
    const mod = await requireAutoCookieSyncModule(HARNESS);
    const { AUTO_COOKIE_SYNC_STORAGE_KEY, makeAutoCookieTargetKey, createAutoCookieSyncController } = mod;

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(303, iter);
      let nowMs = 1_762_000_000_000 + randInt(rng, 0, 10_000_000);
      const throttleMs = 60_000;
      const disk = new ChromeCookieDiskProfile(
        "chrome:Default",
        "chrome",
        "Default",
        "Google Chrome (Default)",
        nowMs,
        rng,
      );
      const storage = createMemoryStorage();

      // Deterministic deferred microtask queue (zero wall-clock timers)
      const pendingResolvers: Array<() => void> = [];
      const enqueueDeferred = <T>(produce: () => T): Promise<T> =>
        new Promise<T>((resolvePromise) => {
          pendingResolvers.push(() => resolvePromise(produce()));
        });

      const drainUntilSettled = async <T>(
        promises: readonly Promise<T>[],
        stepLabel: string,
      ): Promise<T[]> => {
        let settled = false;
        const all = Promise.all(promises).finally(() => {
          settled = true;
        });
        let ticks = 0;
        while (!settled) {
          ticks += 1;
          assert.ok(
            ticks < 10_000,
            failMsg(HARNESS, iter, `drain-guard-${stepLabel}`, "concurrent syncTarget promises did not settle"),
          );
          if (pendingResolvers.length > 0) {
            const idx = Math.floor(rng() * pendingResolvers.length);
            const [fn] = pendingResolvers.splice(idx, 1);
            fn!();
          }
          await Promise.resolve();
        }
        return all;
      };

      const spaceA = `eph-cef-a-${iter}`;
      const spaceB = `eph-cef-b-${iter}`;
      const spaceC = `cdp-local-${iter}`;
      const spaceD = `eph-cef-iso-${iter}`;

      const nativeKey = makeAutoCookieTargetKey("native");
      const cefPersistKey = makeAutoCookieTargetKey("cef");
      const cefEphAKey = makeAutoCookieTargetKey("cef", spaceA);
      const cefEphBKey = makeAutoCookieTargetKey("cef", spaceB);
      const cdpLocalKey = makeAutoCookieTargetKey("cdp", spaceC);
      const cefEphDKey = makeAutoCookieTargetKey("cef", spaceD);

      // Step 1: Target key algebraic isolation check
      totalSteps += 1;
      const distinctKeys = new Set([nativeKey, cefPersistKey, cefEphAKey, cefEphBKey, cdpLocalKey, cefEphDKey]);
      assert.equal(
        distinctKeys.size,
        6,
        failMsg(HARNESS, iter, "key-algebra", "target keys collided across engines or ephemeral spaces", {
          expected: 6,
          actual: [...distinctKeys],
        }),
      );
      assert.ok(
        cefEphAKey.includes(spaceA) && cefEphBKey.includes(spaceB) && cdpLocalKey.includes(spaceC),
        failMsg(HARNESS, iter, "key-spaceid", "space-scoped target key must include spaceId", {
          actual: { cefEphAKey, cefEphBKey, cdpLocalKey },
        }),
      );
      assert.equal(
        makeAutoCookieTargetKey("cef", ""),
        cefPersistKey,
        failMsg(HARNESS, iter, "key-empty-space", "empty spaceId must normalize to persistent cef key"),
      );

      // Simulated engine stores & concurrency trackers
      const inFlightByKey = new Map<string, number>();
      const maxConcurrentByKey = new Map<string, number>();
      const syncCallsByKey = new Map<string, number>();
      let fpCalls = 0;
      let reloadTrueViolations = 0;
      let missingSpaceIdViolations = 0;
      let unexpectedSpaceIdViolations = 0;

      const persistentStores: Record<"native" | "cef", { count: number; lastFp: string }> = {
        native: { count: 0, lastFp: "" },
        cef: { count: 0, lastFp: "" },
      };
      const cefEphemeralStores = new Map<string, { count: number; lastFp: string }>();
      const cdpLocalStores = new Map<string, { count: number; lastFp: string }>();

      const backend: AutoCookieSyncBackend = {
        async getSourceFingerprint(_preferredSource: string) {
          fpCalls += 1;
          return enqueueDeferred(() => disk.toSourceFingerprint());
        },
        async runAutoSync(req: AutoCookieBackendSyncReq) {
          const key = makeAutoCookieTargetKey(req.target, req.spaceId);
          const cur = (inFlightByKey.get(key) ?? 0) + 1;
          inFlightByKey.set(key, cur);
          maxConcurrentByKey.set(key, Math.max(maxConcurrentByKey.get(key) ?? 0, cur));
          syncCallsByKey.set(key, (syncCallsByKey.get(key) ?? 0) + 1);
          if (req.reloadPanels) reloadTrueViolations += 1;

          if (req.target === "native" && req.spaceId) {
            unexpectedSpaceIdViolations += 1;
          }
          if (req.target === "cdp" && !req.spaceId) {
            missingSpaceIdViolations += 1;
          }

          return enqueueDeferred(() => {
            inFlightByKey.set(key, (inFlightByKey.get(key) ?? 1) - 1);
            const fp = disk.fingerprint();
            if (req.target === "native") {
              persistentStores.native.count += 1;
              persistentStores.native.lastFp = fp;
            } else if (req.target === "cef") {
              if (req.spaceId) {
                const prev = cefEphemeralStores.get(req.spaceId) ?? { count: 0, lastFp: "" };
                cefEphemeralStores.set(req.spaceId, { count: prev.count + 1, lastFp: fp });
              } else {
                persistentStores.cef.count += 1;
                persistentStores.cef.lastFp = fp;
              }
            } else if (req.target === "cdp" && req.spaceId) {
              const prev = cdpLocalStores.get(req.spaceId) ?? { count: 0, lastFp: "" };
              cdpLocalStores.set(req.spaceId, { count: prev.count + 1, lastFp: fp });
            }
            return {
              status: "synced",
              sourceId: disk.sourceId,
              sourceLabel: disk.label,
              fingerprint: fp,
              imported: disk.cookieCount,
              domains: disk.domainCount,
              skipped: 0,
            };
          });
        },
      };

      const controller = createAutoCookieSyncController({
        backend,
        getConfig: () => ({
          cookieImport: "ask",
          autoImportCookies: true,
          autoImportSource: "auto",
        }),
        storage,
        now: () => nowMs,
        throttleMs,
      });

      // Step 2: Same-target overlapping concurrent burst (2..6 simultaneous callers -> strictly 1 backend sync!)
      totalSteps += 1;
      const burstTargetPick = pick(rng, [
        { target: "native" as const, spaceId: undefined, key: nativeKey },
        { target: "cef" as const, spaceId: undefined, key: cefPersistKey },
        { target: "cef" as const, spaceId: spaceA, key: cefEphAKey },
        { target: "cdp" as const, spaceId: spaceC, key: cdpLocalKey },
      ]);
      const burstSize = randInt(rng, 2, 6);
      const burstTriggers: readonly AutoCookieSyncTrigger[] = ["startup", "first-panel", "space-open", "focus"];

      const sameTargetPromises: Array<Promise<AutoCookieSyncOutcome>> = [];
      for (let k = 0; k < burstSize; k += 1) {
        sameTargetPromises.push(
          controller.syncTarget({
            target: burstTargetPick.target,
            spaceId: burstTargetPick.spaceId,
            trigger: k === 0 ? "space-open" : pick(rng, burstTriggers),
            isLocalHost: true,
          }),
        );
      }

      // While in-flight, targetKey MUST appear in getState().inFlightTargets
      totalSteps += 1;
      assert.ok(
        controller.getState().inFlightTargets.includes(burstTargetPick.key),
        failMsg(HARNESS, iter, "single-flight-visible", "inFlightTargets missing active targetKey", {
          input: burstTargetPick,
          expected: burstTargetPick.key,
          actual: controller.getState().inFlightTargets,
        }),
      );

      const burstResults = await drainUntilSettled(sameTargetPromises, "same-target-burst");

      totalSteps += burstSize;
      assert.equal(
        syncCallsByKey.get(burstTargetPick.key) ?? 0,
        1,
        failMsg(HARNESS, iter, "single-flight-count", "overlapping burst executed backend sync more than once", {
          input: { targetKey: burstTargetPick.key, burstSize },
          expected: 1,
          actual: syncCallsByKey.get(burstTargetPick.key) ?? 0,
        }),
      );
      assert.equal(
        maxConcurrentByKey.get(burstTargetPick.key) ?? 0,
        1,
        failMsg(HARNESS, iter, "single-flight-maxconc", "maxConcurrentPerTarget exceeded 1"),
      );
      for (let k = 0; k < burstResults.length; k += 1) {
        assert.equal(
          burstResults[k]!.status,
          "synced",
          failMsg(HARNESS, iter, `single-flight-res-${k}`, "coalesced caller did not receive synced outcome", {
            actual: burstResults[k],
          }),
        );
        assert.equal(burstResults[k]!.targetKey, burstTargetPick.key);
      }
      assert.equal(
        controller.getState().inFlightTargets.length,
        0,
        failMsg(HARNESS, iter, "single-flight-cleanup", "inFlightTargets not empty after burst settled"),
      );

      // Step 3: Multi-engine + multi-ephemeral + remote concurrent storm!
      // Advance beyond throttle & mutate WAL so EVERY local target needs a fresh sync.
      nowMs += throttleMs + randInt(rng, 1_000, 10_000);
      const stormFp = disk.mutate("wal", nowMs, rng);

      // Sync counts snapshot before storm
      const beforeStormNative = syncCallsByKey.get(nativeKey) ?? 0;
      const beforeStormCefPersist = syncCallsByKey.get(cefPersistKey) ?? 0;
      const beforeStormCefA = syncCallsByKey.get(cefEphAKey) ?? 0;
      const beforeStormCefB = syncCallsByKey.get(cefEphBKey) ?? 0;
      const beforeStormCdpC = syncCallsByKey.get(cdpLocalKey) ?? 0;

      totalSteps += 1;
      const fpBeforeRemoteStorm = fpCalls;
      const pendingBeforeRemoteStorm = pendingResolvers.length;
      const remoteP1 = controller.syncTarget({
        target: "cef",
        spaceId: `remote-space-${iter}`,
        trigger: "space-open",
        isLocalHost: false,
      });
      const remoteP2 = controller.syncTarget({
        target: "cdp",
        spaceId: `remote-cdp-${iter}`,
        trigger: "manual",
        interactive: true,
        force: true,
        isLocalHost: false,
      });
      const remoteP3 = controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: false,
      });
      assert.equal(
        fpCalls - fpBeforeRemoteStorm,
        0,
        failMsg(HARNESS, iter, "remote-storm-zero-fp", "remote host calls must execute 0 getSourceFingerprint calls", {
          expected: 0,
          actual: fpCalls - fpBeforeRemoteStorm,
        }),
      );
      assert.equal(
        pendingResolvers.length - pendingBeforeRemoteStorm,
        0,
        failMsg(HARNESS, iter, "remote-storm-zero-backend", "remote host calls must execute 0 backend calls", {
          expected: 0,
          actual: pendingResolvers.length - pendingBeforeRemoteStorm,
        }),
      );

      const localStorm: Array<Promise<AutoCookieSyncOutcome>> = [
        controller.syncTarget({ target: "native", trigger: "focus", isLocalHost: true }),
        controller.syncTarget({ target: "native", trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cef", trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cef", trigger: "focus", isLocalHost: true }),
        controller.syncTarget({ target: "cef", spaceId: spaceA, trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cef", spaceId: spaceA, trigger: "focus", isLocalHost: true }),
        controller.syncTarget({ target: "cef", spaceId: spaceB, trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cef", spaceId: spaceB, trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cdp", spaceId: spaceC, trigger: "space-open", isLocalHost: true }),
        controller.syncTarget({ target: "cdp", spaceId: spaceC, trigger: "focus", isLocalHost: true }),
      ];

      // Multiple distinct targets should be in-flight simultaneously (per-target lock, not global mutex!)
      totalSteps += 1;
      const activeDuringStorm = controller.getState().inFlightTargets;
      assert.ok(
        activeDuringStorm.length >= 2,
        failMsg(HARNESS, iter, "multi-target-parallel", "distinct targets should run concurrently without global lock", {
          expected: ">= 2 distinct inFlightTargets",
          actual: activeDuringStorm,
        }),
      );

      // Remote calls resolve immediately to remote_skipped with 0 backend calls
      totalSteps += 3;
      const [rem1, rem2, rem3] = await Promise.all([remoteP1, remoteP2, remoteP3]);
      for (const [idx, r] of [rem1, rem2, rem3].entries()) {
        assert.equal(
          r.status,
          "remote_skipped",
          failMsg(HARNESS, iter, `remote-skip-${idx}`, "remote host sync was not skipped", {
            expected: "remote_skipped",
            actual: r,
          }),
        );
      }
      assert.equal(
        syncCallsByKey.get(makeAutoCookieTargetKey("cef", `remote-space-${iter}`)) ?? 0,
        0,
        failMsg(HARNESS, iter, "remote-cef-zero", "remote CEF host triggered backend sync"),
      );
      assert.equal(
        syncCallsByKey.get(makeAutoCookieTargetKey("cdp", `remote-cdp-${iter}`)) ?? 0,
        0,
        failMsg(HARNESS, iter, "remote-cdp-zero", "remote CDP host triggered backend sync"),
      );

      const stormOutcomes = await drainUntilSettled(localStorm, "multi-engine-storm");

      // Verify single-flight deduplication for EVERY target in the storm
      totalSteps += localStorm.length;
      const stormDeltaChecks: ReadonlyArray<[string, string, number]> = [
        ["storm-dedup-native", nativeKey, beforeStormNative],
        ["storm-dedup-cef-persist", cefPersistKey, beforeStormCefPersist],
        ["storm-dedup-cef-ephA", cefEphAKey, beforeStormCefA],
        ["storm-dedup-cef-ephB", cefEphBKey, beforeStormCefB],
        ["storm-dedup-cdp-local", cdpLocalKey, beforeStormCdpC],
      ];
      for (const [stepName, key, beforeVal] of stormDeltaChecks) {
        const delta = (syncCallsByKey.get(key) ?? 0) - beforeVal;
        assert.equal(
          delta,
          1,
          failMsg(HARNESS, iter, stepName, `target "${key}" did not execute exactly 1 deduplicated sync during storm`, {
            input: { key },
            expected: 1,
            actual: delta,
          }),
        );
      }

      for (const [k, maxC] of maxConcurrentByKey.entries()) {
        assert.ok(
          maxC <= 1,
          failMsg(HARNESS, iter, "max-concurrent-invariant", `maxConcurrentPerTarget > 1 for ${k}`, {
            input: k,
            expected: "<= 1",
            actual: maxC,
          }),
        );
      }

      for (let i = 0; i < stormOutcomes.length; i += 1) {
        assert.equal(
          stormOutcomes[i]!.status,
          "synced",
          failMsg(HARNESS, iter, `storm-outcome-${i}`, "local storm target failed to sync", {
            actual: stormOutcomes[i],
          }),
        );
        assert.equal(
          stormOutcomes[i]!.fingerprint,
          stormFp,
          failMsg(HARNESS, iter, `storm-fp-${i}`, "local storm outcome fingerprint mismatch", {
            expected: stormFp,
            actual: stormOutcomes[i]!.fingerprint,
          }),
        );
      }

      // Verify each ephemeral/CDP store was hydrated with its exact spaceId
      totalSteps += 1;
      assert.equal(
        cefEphemeralStores.get(spaceA)?.lastFp,
        stormFp,
        failMsg(HARNESS, iter, "storm-store-ephA", "ephemeral spaceA store was not hydrated", {
          expected: stormFp,
          actual: cefEphemeralStores.get(spaceA),
        }),
      );
      assert.equal(
        cefEphemeralStores.get(spaceB)?.lastFp,
        stormFp,
        failMsg(HARNESS, iter, "storm-store-ephB", "ephemeral spaceB store was not hydrated", {
          expected: stormFp,
          actual: cefEphemeralStores.get(spaceB),
        }),
      );
      assert.equal(
        cdpLocalStores.get(spaceC)?.lastFp,
        stormFp,
        failMsg(HARNESS, iter, "storm-store-cdpC", "local CDP spaceC store was not hydrated", {
          expected: stormFp,
          actual: cdpLocalStores.get(spaceC),
        }),
      );
      assert.equal(
        persistentStores.cef.lastFp,
        stormFp,
        failMsg(HARNESS, iter, "storm-store-cef-persist", "persistent CEF store was not hydrated", {
          expected: stormFp,
          actual: persistentStores.cef,
        }),
      );
      assert.equal(
        persistentStores.native.lastFp,
        stormFp,
        failMsg(HARNESS, iter, "storm-store-native", "native store was not hydrated", {
          expected: stormFp,
          actual: persistentStores.native,
        }),
      );
      assert.equal(
        controller.getState().inFlightTargets.length,
        0,
        failMsg(HARNESS, iter, "storm-inflight-empty", "inFlightTargets must be empty after storm settles", {
          expected: 0,
          actual: controller.getState().inFlightTargets,
        }),
      );

      // Step 4: Ephemeral space isolation proof — syncing brand-new ephemeral spaceD NEVER writes to persistent keys!
      totalSteps += 1;
      const persistCefRecBefore = { ...controller.getState().records[cefPersistKey]! };
      const nativeRecBefore = { ...controller.getState().records[nativeKey]! };
      const persistCefCountBefore = persistentStores.cef.count;
      const persistNativeCountBefore = persistentStores.native.count;

      nowMs += 5_000;
      const isoFp = disk.mutate("wal", nowMs, rng);
      const ephPromise = controller.syncTarget({
        target: "cef",
        spaceId: spaceD,
        trigger: "space-open",
        isLocalHost: true,
      });
      const [ephOutcome] = await drainUntilSettled([ephPromise], "eph-isolation");

      totalSteps += 1;
      assert.equal(ephOutcome.status, "synced", failMsg(HARNESS, iter, "eph-iso-sync", "ephemeral spaceD sync failed"));
      assert.equal(
        ephOutcome.targetKey,
        cefEphDKey,
        failMsg(HARNESS, iter, "eph-iso-target-key", "ephemeral spaceD targetKey mismatch", {
          expected: cefEphDKey,
          actual: ephOutcome.targetKey,
        }),
      );
      assert.equal(
        ephOutcome.fingerprint,
        isoFp,
        failMsg(HARNESS, iter, "eph-iso-fp", "ephemeral spaceD fingerprint mismatch", {
          expected: isoFp,
          actual: ephOutcome.fingerprint,
        }),
      );
      assert.equal(
        cefEphemeralStores.get(spaceD)?.lastFp,
        isoFp,
        failMsg(HARNESS, iter, "eph-iso-store", "ephemeral spaceD did not receive spaceId-scoped sync"),
      );
      assert.equal(
        persistentStores.cef.count,
        persistCefCountBefore,
        failMsg(HARNESS, iter, "eph-no-persist-write", "ephemeral CEF sync wrote into persistent CEF store"),
      );
      assert.equal(
        persistentStores.native.count,
        persistNativeCountBefore,
        failMsg(HARNESS, iter, "eph-no-native-write", "ephemeral CEF sync wrote into native store"),
      );
      assert.deepEqual(
        controller.getState().records[cefPersistKey],
        persistCefRecBefore,
        failMsg(HARNESS, iter, "eph-no-persist-rec", "ephemeral sync mutated persistent cef record in controller state", {
          expected: persistCefRecBefore,
          actual: controller.getState().records[cefPersistKey],
        }),
      );
      assert.deepEqual(
        controller.getState().records[nativeKey],
        nativeRecBefore,
        failMsg(HARNESS, iter, "eph-no-native-rec", "ephemeral sync mutated native record in controller state"),
      );

      // Step 5: Remote call on completely fresh state does 0 fingerprint & 0 sync calls
      totalSteps += 1;
      const fpBeforeRem = fpCalls;
      const remDirectPromise = controller.syncTarget({
        target: "cef",
        spaceId: `remote-direct-${iter}`,
        trigger: "space-open",
        isLocalHost: false,
      });
      const [remDirect] = await drainUntilSettled([remDirectPromise], "remote-direct");
      assert.equal(
        remDirect!.status,
        "remote_skipped",
        failMsg(HARNESS, iter, "remote-direct-status", "direct remote host sync must return remote_skipped", {
          expected: "remote_skipped",
          actual: remDirect,
        }),
      );
      assert.equal(
        fpCalls - fpBeforeRem,
        0,
        failMsg(HARNESS, iter, "remote-zero-fp", "remote host call must execute 0 getSourceFingerprint calls"),
      );

      assert.equal(reloadTrueViolations, 0, failMsg(HARNESS, iter, "ac03-no-reload", "background sync requested reloadPanels"));
      assert.equal(missingSpaceIdViolations, 0, failMsg(HARNESS, iter, "ac03-cdp-spaceid", "cdp sync omitted spaceId"));
      assert.equal(unexpectedSpaceIdViolations, 0, failMsg(HARNESS, iter, "ac03-native-spaceid", "native sync passed spaceId"));
      assertStorageMetadataOnly(storage, AUTO_COOKIE_SYNC_STORAGE_KEY, [], HARNESS, iter, "storage-ac03");
    }

    assert.ok(totalSteps >= 30_000, `expected >= 30,000 SIM-AC-03 steps, ran ${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 4: SIM-AC-04 (3,000 Scenarios)
  // Privacy Kill-Switch, Toggle Flip, Profile Switching & Error-Scrubbing
  // -------------------------------------------------------------------------
  test("SIM-AC-04: 3,000 privacy kill-switch, toggle flip, profile switching & error-scrubbing scenarios", async () => {
    const HARNESS = "SIM-AC-04";
    const mod = await requireAutoCookieSyncModule(HARNESS);
    const { AUTO_COOKIE_SYNC_STORAGE_KEY, makeAutoCookieTargetKey, createAutoCookieSyncController } = mod;

    const AUTO_TRIGGERS: readonly AutoCookieSyncTrigger[] = ["startup", "first-panel", "space-open", "focus"];
    const ALT_SOURCES = ["chrome:Profile 1", "edge:Default"] as const;

    function buildPoisonedError(rng: () => number, sentinel: string): string {
      const templates = [
        `Cookie: sid=${sentinel}; Path=/; Secure`,
        `Set-Cookie: session_token=${sentinel}; HttpOnly`,
        `Storage.setCookies rejected {"name":"sid","value":"${sentinel}","domain":".example.com"}`,
        `cookie write failed: value=${sentinel} host=app.example.com`,
        `sqlite decrypt failed: encrypted_value=${sentinel}`,
        `header rejected: Bearer ${sentinel}`,
        `sync failed: cookie=${sentinel} token=${sentinel}`,
        `keychain error: secret=${sentinel}`,
      ] as const;
      return pick(rng, templates);
    }

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(404, iter);
      let nowMs = 1_763_000_000_000 + randInt(rng, 0, 10_000_000);
      const throttleMs = 60_000;
      const storage = createMemoryStorage();
      const nativeKey = makeAutoCookieTargetKey("native");

      const profiles: Record<string, ChromeCookieDiskProfile> = {
        "chrome:Default": new ChromeCookieDiskProfile(
          "chrome:Default",
          "chrome",
          "Default",
          "Google Chrome (Default)",
          nowMs,
          rng,
        ),
        "chrome:Profile 1": new ChromeCookieDiskProfile(
          "chrome:Profile 1",
          "chrome",
          "Profile 1",
          "Google Chrome (Profile 1)",
          nowMs,
          rng,
        ),
        "edge:Default": new ChromeCookieDiskProfile(
          "edge:Default",
          "edge",
          "Default",
          "Microsoft Edge (Default)",
          nowMs,
          rng,
        ),
      };

      const resolveProfile = (preferred: string): ChromeCookieDiskProfile => {
        if (preferred === "auto" || preferred === "chrome") return profiles["chrome:Default"]!;
        return profiles[preferred] ?? profiles["chrome:Default"]!;
      };

      const config: AutoCookieSyncConfig = {
        cookieImport: "off",
        autoImportCookies: true,
        autoImportSource: "auto",
      };

      const sErrReturn = `SECRET_COOKIE_VAL_RET_${iter}`;
      const sErrThrow = `SECRET_COOKIE_VAL_THR_${iter}`;
      const sFpThrow = `SECRET_COOKIE_VAL_FP_${iter}`;
      const sPermDeny = `SECRET_COOKIE_VAL_DENY_${iter}`;
      const allSentinels = [sErrReturn, sErrThrow, sFpThrow, sPermDeny];

      type FaultMode = "none" | "return_error" | "throw_sync" | "throw_fp" | "return_denied";
      let faultMode: FaultMode = "none";
      let faultMessage = "";
      let fpCalls = 0;
      let syncCalls = 0;
      let lastSyncReq: AutoCookieBackendSyncReq | null = null;

      const backend: AutoCookieSyncBackend = {
        async getSourceFingerprint(preferredSource: string) {
          fpCalls += 1;
          if (faultMode === "throw_fp") {
            throw new Error(faultMessage);
          }
          return resolveProfile(preferredSource).toSourceFingerprint();
        },
        async runAutoSync(req: AutoCookieBackendSyncReq) {
          syncCalls += 1;
          lastSyncReq = { ...req };
          const prof = resolveProfile(req.preferredSource);

          if (faultMode === "throw_sync") {
            throw new Error(faultMessage);
          }
          if (faultMode === "return_error") {
            return {
              status: "error",
              sourceId: prof.sourceId,
              sourceLabel: prof.label,
              reason: faultMessage,
            };
          }
          if (faultMode === "return_denied") {
            return {
              status: "permission_denied",
              sourceId: prof.sourceId,
              sourceLabel: prof.label,
              reason: faultMessage,
            };
          }

          return {
            status: "synced",
            sourceId: prof.sourceId,
            sourceLabel: prof.label,
            fingerprint: prof.fingerprint(),
            imported: prof.cookieCount,
            domains: prof.domainCount,
            skipped: 0,
          };
        },
      };

      const controller = createAutoCookieSyncController({
        backend,
        getConfig: () => ({ ...config }),
        storage,
        now: () => nowMs,
        throttleMs,
        backoffScheduleMs: DEFAULT_BACKOFF_SCHEDULE_MS,
      });

      const assertNoLeaks = (step: string, outcome: AutoCookieSyncOutcome): void => {
        const stateJson = JSON.stringify(controller.getState());
        const outcomeJson = JSON.stringify(outcome);
        for (const sentinel of allSentinels) {
          assert.equal(
            stateJson.includes(sentinel),
            false,
            failMsg(HARNESS, iter, `${step}-state-leak`, "secret cookie sentinel leaked into getState()", {
              input: { sentinel },
              expected: "redacted",
              actual: stateJson,
            }),
          );
          assert.equal(
            outcomeJson.includes(sentinel),
            false,
            failMsg(HARNESS, iter, `${step}-outcome-leak`, "secret cookie sentinel leaked into syncTarget outcome", {
              input: { sentinel },
              expected: "redacted",
              actual: outcomeJson,
            }),
          );
        }
        assertStorageMetadataOnly(storage, AUTO_COOKIE_SYNC_STORAGE_KEY, allSentinels, HARNESS, iter, `${step}-storage`);
      };

      // Step 1: Master privacy kill-switch (`cookieImport === "off"`) blocks EVERY trigger including manual!
      for (const trig of ["startup", "focus", "space-open", "manual"] as const) {
        totalSteps += 1;
        const res = await controller.syncTarget({
          target: "native",
          trigger: trig,
          interactive: trig === "manual",
          force: trig === "manual",
          isLocalHost: true,
        });
        assert.equal(
          res.status,
          "disabled",
          failMsg(HARNESS, iter, `kill-off-${trig}`, "cookieImport: off must disable all triggers", {
            input: { config, trig },
            expected: "disabled",
            actual: res,
          }),
        );
      }
      assert.equal(fpCalls, 0, failMsg(HARNESS, iter, "kill-off-fp", "cookieImport: off must make 0 fingerprint reads"));
      assert.equal(syncCalls, 0, failMsg(HARNESS, iter, "kill-off-sync", "cookieImport: off must make 0 sync calls"));

      // Step 2: `cookieImport === "ask"` + `autoImportCookies === false` blocks all auto triggers (0 reads!)
      config.cookieImport = "ask";
      config.autoImportCookies = false;
      for (const trig of AUTO_TRIGGERS) {
        totalSteps += 1;
        const res = await controller.syncTarget({
          target: "native",
          trigger: trig,
          isLocalHost: true,
        });
        assert.equal(
          res.status,
          "disabled",
          failMsg(HARNESS, iter, `auto-off-${trig}`, "autoImportCookies: false must return disabled", {
            input: { config, trig },
            expected: "disabled",
            actual: res,
          }),
        );
      }
      assert.equal(fpCalls, 0, failMsg(HARNESS, iter, "auto-off-fp", "autoImportCookies: false must make 0 fp reads"));
      assert.equal(syncCalls, 0, failMsg(HARNESS, iter, "auto-off-sync", "autoImportCookies: false must make 0 syncs"));

      // Step 3: Toggle ON -> initial sync succeeds against primary profile (`chrome:Default`)
      totalSteps += 1;
      config.autoImportCookies = true;
      config.autoImportSource = pick(rng, ["auto", "chrome"]);
      const initSync = await controller.syncTarget({
        target: "native",
        trigger: "startup",
        isLocalHost: true,
      });
      assert.equal(initSync.status, "synced", failMsg(HARNESS, iter, "toggle-on-sync", "sync failed after toggling on"));
      assert.equal(
        controller.getState().records[nativeKey]?.sourceId,
        "chrome:Default",
        failMsg(HARNESS, iter, "toggle-on-source", "initial synced sourceId mismatch", {
          expected: "chrome:Default",
          actual: controller.getState().records[nativeKey],
        }),
      );
      assert.equal(
        syncCalls,
        1,
        failMsg(HARNESS, iter, "toggle-on-calls", "expected 1 sync after toggling on", { expected: 1, actual: syncCalls }),
      );

      // Step 4: Switch `autoImportSource` -> invalidates stale source fingerprint & re-syncs cleanly!
      // On 50% of iterations, force the new profile to have the EXACT SAME fingerprint string to prove sourceId mismatch triggers re-sync!
      totalSteps += 1;
      const oldFp = profiles["chrome:Default"]!.fingerprint();
      const nextSource = pick(rng, ALT_SOURCES);
      const nextProf = profiles[nextSource]!;
      if (chance(rng, 0.5)) {
        nextProf.cookiesDb = { ...profiles["chrome:Default"]!.cookiesDb };
        nextProf.cookiesWal = { ...profiles["chrome:Default"]!.cookiesWal };
        nextProf.cookiesJournal = { ...profiles["chrome:Default"]!.cookiesJournal };
      }
      config.autoImportSource = nextSource;
      nowMs += throttleMs + randInt(rng, 100, 10_000);

      const switchRes = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(
        switchRes.status,
        "synced",
        failMsg(
          HARNESS,
          iter,
          "profile-switch-sync",
          "switching autoImportSource must invalidate stale source fingerprint and re-sync",
          {
            input: { nextSource, oldFp, newFp: nextProf.fingerprint() },
            expected: "synced",
            actual: switchRes,
          },
        ),
      );
      assert.equal(
        syncCalls,
        2,
        failMsg(HARNESS, iter, "profile-switch-calls", "expected 2nd sync after switching profile", {
          expected: 2,
          actual: syncCalls,
        }),
      );
      assert.equal(
        lastSyncReq?.preferredSource,
        nextSource,
        failMsg(HARNESS, iter, "profile-switch-pref", "preferredSource was not forwarded to backend"),
      );
      assert.ok(
        lastSyncReq?.lastFingerprint == null,
        failMsg(
          HARNESS,
          iter,
          "profile-switch-clear-fp",
          "switching to a different sourceId must not reuse previous source's lastFingerprint",
          {
            expected: null,
            actual: lastSyncReq?.lastFingerprint,
          },
        ),
      );
      assert.equal(
        controller.getState().records[nativeKey]?.sourceId,
        nextSource,
        failMsg(HARNESS, iter, "profile-switch-record", "state record did not update to new sourceId"),
      );

      // Step 5: Flip toggle OFF mid-session, mutate WAL, verify 0 reads, then flip back ON -> re-syncs!
      totalSteps += 1;
      if (chance(rng, 0.5)) {
        config.cookieImport = "off";
      } else {
        config.autoImportCookies = false;
      }
      nowMs += throttleMs + randInt(rng, 1_000, 60_000);
      nextProf.mutate("wal", nowMs, rng);
      {
        const fpBefore = fpCalls;
        const syncBefore = syncCalls;
        const midOff = await controller.syncTarget({
          target: "native",
          trigger: "focus",
          isLocalHost: true,
        });
        assert.equal(
          midOff.status,
          "disabled",
          failMsg(HARNESS, iter, "mid-off-status", "mid-session toggle off must return disabled", {
            input: config,
            expected: "disabled",
            actual: midOff,
          }),
        );
        assert.equal(fpCalls - fpBefore, 0, failMsg(HARNESS, iter, "mid-off-fp", "disabled mid-session read fp"));
        assert.equal(syncCalls - syncBefore, 0, failMsg(HARNESS, iter, "mid-off-sync", "disabled mid-session synced"));
      }

      totalSteps += 1;
      config.cookieImport = "ask";
      config.autoImportCookies = true;
      const midOn = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(midOn.status, "synced", failMsg(HARNESS, iter, "mid-on-resync", "re-enabling failed to sync pending WAL mutation"));

      // Step 6: Error Channel A — backend returns `{ status: "error", reason: <poisoned> }`
      totalSteps += 1;
      nowMs += 31 * 60_000;
      nextProf.mutate("wal", nowMs, rng);
      faultMode = "return_error";
      faultMessage = buildPoisonedError(rng, sErrReturn);
      const errRetOutcome = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(errRetOutcome.status, "error", failMsg(HARNESS, iter, "err-ret-status", "expected error outcome"));
      assertNoLeaks("err-return", errRetOutcome);

      // Step 7: Error Channel B — backend `runAutoSync` throws `Error(<poisoned>)`
      totalSteps += 1;
      nowMs += 31 * 60_000;
      nextProf.mutate("wal", nowMs, rng);
      faultMode = "throw_sync";
      faultMessage = buildPoisonedError(rng, sErrThrow);
      const errThrowOutcome = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(
        errThrowOutcome.status,
        "error",
        failMsg(HARNESS, iter, "err-throw-status", "thrown backend error must resolve cleanly to status: error"),
      );
      assert.equal(
        controller.getState().inFlightTargets.length,
        0,
        failMsg(HARNESS, iter, "err-throw-inflight", "thrown backend error left target wedged in inFlightTargets"),
      );
      assertNoLeaks("err-throw", errThrowOutcome);

      // Step 8: Error Channel C — `getSourceFingerprint` throws `Error(<poisoned>)`
      totalSteps += 1;
      nowMs += 31 * 60_000;
      faultMode = "throw_fp";
      faultMessage = buildPoisonedError(rng, sFpThrow);
      const fpThrowOutcome = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(
        fpThrowOutcome.status,
        "error",
        failMsg(HARNESS, iter, "fp-throw-status", "thrown fingerprint error must resolve cleanly to status: error"),
      );
      assert.equal(
        controller.getState().inFlightTargets.length,
        0,
        failMsg(HARNESS, iter, "fp-throw-inflight", "thrown fingerprint error left target wedged in inFlightTargets", {
          expected: 0,
          actual: controller.getState().inFlightTargets,
        }),
      );
      assertNoLeaks("fp-throw", fpThrowOutcome);

      // Step 9: Error Channel D — `permission_denied` carries poisoned reason -> scrubbed in getState().permissionDeniedReason!
      totalSteps += 1;
      nowMs += 31 * 60_000;
      faultMode = "return_denied";
      faultMessage = buildPoisonedError(rng, sPermDeny);
      const denyPoisonOutcome = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(
        denyPoisonOutcome.status,
        "permission_denied",
        failMsg(HARNESS, iter, "perm-deny-status", "expected permission_denied outcome", {
          expected: "permission_denied",
          actual: denyPoisonOutcome,
        }),
      );
      assert.equal(
        controller.getState().permissionDenied,
        true,
        failMsg(HARNESS, iter, "perm-deny-latch", "expected permissionDenied: true", {
          expected: true,
          actual: controller.getState().permissionDenied,
        }),
      );
      assertNoLeaks("perm-deny-poison", denyPoisonOutcome);

      // Step 10: Clear fault & denial latch -> controller recovers cleanly with zero residual secret leaks!
      totalSteps += 1;
      faultMode = "none";
      faultMessage = "";
      controller.clearPermissionDenied();
      nowMs += 31 * 60_000;
      const recovered = await controller.syncTarget({
        target: "native",
        trigger: "focus",
        isLocalHost: true,
      });
      assert.equal(
        recovered.status,
        "synced",
        failMsg(HARNESS, iter, "post-fault-recover", "controller failed to recover after errors cleared"),
      );
      assertNoLeaks("post-fault-recover", recovered);
    }

    assert.ok(totalSteps >= 30_000, `expected >= 30,000 SIM-AC-04 steps, ran ${totalSteps}`);
  });
});
