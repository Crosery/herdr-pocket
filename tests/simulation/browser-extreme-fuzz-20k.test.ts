/**
 * Deterministic 20,000-Scenario Extreme / Adversarial Fuzz Suite for Browser
 * Pure Libraries, Coordinate/Diagnostic Telemetry, UX/Spaces Persistence,
 * Markup/Annotations Caps, and Multi-Component Engine/PiP/Tab-Badge Chaos.
 *
 * Companion specification & contract ledger: `docs/browser-extreme-fuzz-20k.md`.
 *
 * Run directly from repository root (zero external loader or flags required):
 *   node --test tests/simulation/browser-extreme-fuzz-20k.test.ts
 *
 * Override deterministic seed for targeted reproduction:
 *   SIM_SEED=20261202 node --test tests/simulation/browser-extreme-fuzz-20k.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Self-Contained Module Loader Hooks (works in main checkout & clean worktrees)
// ---------------------------------------------------------------------------

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const PROTO_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const UPDATE_URL = new URL("../../packages/update/src/index.ts", import.meta.url).href;

let tsCompiler: typeof import("typescript") | null = null;
try {
  const desktopRequire = createRequire(resolve(REPO_ROOT, "apps/desktop/package.json"));
  tsCompiler = desktopRequire("typescript") as typeof import("typescript");
} catch {
  tsCompiler = null;
}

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

const simGlobal = globalThis as unknown as {
  localStorage?: Storage;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-extreme-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event" || specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-extreme-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "react" || specifier === "lucide-react" || specifier.endsWith(".css")) {
      return { url: `herdr-extreme-stub:ui:${specifier}`, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ERR_MODULE_NOT_FOUND" && specifier === "ws") {
        if (fallbackHostdPkgUrl) {
          try {
            return nextResolve(specifier, { ...context, parentURL: fallbackHostdPkgUrl });
          } catch {
            // fall through to lightweight stub
          }
        }
        return { url: "herdr-extreme-stub:ws", shortCircuit: true };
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
    if (url === "herdr-extreme-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function invoke() { return null; }`,
      };
    }
    if (url === "herdr-extreme-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function listen() { return () => {}; } export default {};`,
      };
    }
    if (url === "herdr-extreme-stub:ws") {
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
    if (url.startsWith("herdr-extreme-stub:ui:")) {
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
        !pathname.endsWith("browser-extreme-fuzz-20k.test.ts") &&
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
// Production Module Imports
// ---------------------------------------------------------------------------

const coordsMod = await import("../../apps/desktop/src/lib/portalStageCoords.ts");
const diagMod = await import("../../apps/desktop/src/lib/browserDiagTelemetry.ts");
const uxMod = await import("../../apps/desktop/src/lib/browserUx.ts");
const markupMod = await import("../../apps/desktop/src/lib/browserMarkup.ts");
const annotMod = await import("../../apps/desktop/src/lib/browserAnnotations.ts");
const { CdpSession } = await import("../../apps/hostd/src/portal/cdpBrowser.ts");
const { AiBrowserEngine } = await import("../../apps/hostd/src/aiBrowserEngine.ts");

import type { CdpBrowserPool } from "../../apps/hostd/src/portal/cdpBrowser.ts";
import type { PortalItem } from "../../packages/protocol/src/index.ts";
import type {
  MarkupDragShape,
  MarkupShape,
  TextShape,
} from "../../apps/desktop/src/lib/browserMarkup.ts";
import type { ElementGrabPayload } from "../../apps/desktop/src/lib/browserAnnotations.ts";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32) & Reproducible Failure Formatting
// ---------------------------------------------------------------------------

const SCENARIOS_PER_HARNESS = 5_000;

const BASE_SEED = (() => {
  const raw = process.env.SIM_SEED;
  if (raw === undefined || raw.trim() === "") return 20261202;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : 20261202;
})();

/** Deterministic Mulberry32 PRNG — zero unseeded randomness. */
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
  const mixed = (BASE_SEED ^ Math.imul(harnessSalt, 0x9e3779b1) ^ Math.imul(iter + 1, 0x85ebca6b)) >>> 0;
  return createRng(mixed);
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function chance(rng: () => number, p: number): boolean {
  return rng() < p;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, (_k, v) => {
      if (typeof v === "number" && !Number.isFinite(v)) return String(v);
      return v;
    });
  } catch {
    return String(value);
  }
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
    if (io.input !== undefined) parts.push(`input=${safeJson(io.input)}`);
    if (io.expected !== undefined) parts.push(`expected=${safeJson(io.expected)}`);
    if (io.actual !== undefined) parts.push(`actual=${safeJson(io.actual)}`);
  }
  return parts.join(" | ");
}

const ADVERSARIAL_NUMS: readonly number[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  0,
  -1,
  -9999,
  1e-9,
  0.5,
  1,
  320,
  820,
  1280,
  1953,
  2560,
  1e12,
];

const NON_FINITE_OR_ZERO_DIMS: readonly number[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  0,
  -1,
  -480,
];

function createMemoryStorage(opts?: {
  throwOnSet?: () => boolean;
  throwOnGet?: () => boolean;
}): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      if (opts?.throwOnGet?.()) {
        const err = new Error("SecurityError: storage blocked");
        err.name = "SecurityError";
        throw err;
      }
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      if (opts?.throwOnSet?.()) {
        const err = new Error("QuotaExceededError: storage quota exceeded");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(key, String(value));
    },
  };
}

function buildGrabPayload(url: string): ElementGrabPayload {
  return {
    page: {
      sanitizedUrl: url,
      title: "Adversarial Annotation Page",
      viewportWidth: 1440,
      viewportHeight: 900,
      scrollX: 0,
      scrollY: 0,
      capturedAt: "2026-12-02T00:00:00.000Z",
    },
    target: {
      tagName: "button",
      selector: "#submit-btn",
      elementPath: "main > form > button#submit-btn",
      fullPath: "html > body > main > form > button#submit-btn",
      cssClasses: "btn primary",
      textSnippet: "Submit",
      selectedText: "",
      htmlSnippet: "<button id=\"submit-btn\">Submit</button>",
      sourceFile: "src/Form.tsx:42",
      reactComponents: "Form > SubmitButton",
      nearbyElements: [],
      isFixed: false,
      attributes: { id: "submit-btn" },
      accessibility: { role: "button", accessibleName: "Submit" },
      rectViewport: { x: 120, y: 240, width: 100, height: 36 },
      rectPage: { x: 120, y: 240, width: 100, height: 36 },
      computedStyles: { color: "rgb(17, 24, 39)" },
    },
    nearbyText: ["Save changes"],
    ancestorPath: ["html", "body", "main", "form"],
    screenshot: null,
  };
}

// ===========================================================================
// HARNESS 1: EXTREME-COORDS-DIAG-5K (5,000 Scenarios)
// ===========================================================================

describe("Extreme Adversarial Browser Fuzz Suite (20,000 Scenarios)", () => {
  test("EXTREME-COORDS-DIAG-5K: portalStageCoords & browserDiagTelemetry reject NaN/Infinity/0 propagation across 5,000 adversarial scenarios", () => {
    const HARNESS = "EXTREME-COORDS-DIAG-5K";
    const HUGE_ENGINE = `cdp-${"x".repeat(4096)}`;
    const SECRET_SENTINELS = [
      "dummy_access_tok_918273",
      "placeholder_api_key_445566",
      "fake_user_passwd_778899",
      "test_sig_sentinel_332211",
      "dummy_bearer_secret_990011",
    ] as const;

    diagMod.clearBrowserDiagEvents();

    let steps = 0;
    try {
      for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
        const rng = deriveIterRng(101, iter);

        // 1. Fuzz computePortalFrameRect
        steps += 1;
        const metrics = {
          stageWidth: pick(rng, ADVERSARIAL_NUMS),
          stageHeight: pick(rng, ADVERSARIAL_NUMS),
          contentWidth: pick(rng, ADVERSARIAL_NUMS),
          contentHeight: pick(rng, ADVERSARIAL_NUMS),
          zoom: pick(rng, ADVERSARIAL_NUMS),
          panX: pick(rng, ADVERSARIAL_NUMS),
          panY: pick(rng, ADVERSARIAL_NUMS),
        };
        const frame = coordsMod.computePortalFrameRect(metrics);
        for (const [k, v] of Object.entries(frame)) {
          assert.ok(
            typeof v === "number" && Number.isFinite(v),
            failMsg(HARNESS, iter, "frame-finite", `computePortalFrameRect returned non-finite ${k}`, {
              input: metrics,
              actual: frame,
            }),
          );
        }
        assert.ok(
          frame.width > 0 && frame.height > 0 && frame.scaleX > 0 && frame.scaleY > 0,
          failMsg(HARNESS, iter, "frame-pos", "computePortalFrameRect must return strictly positive size and scales", {
            input: metrics,
            actual: frame,
          }),
        );

        // 2. Fuzz stagePointToGuestPoint (guarantees NaN on iter 0 too)
        steps += 1;
        const sx = iter === 0 ? Number.NaN : pick(rng, ADVERSARIAL_NUMS);
        const sy = iter === 0 ? Number.POSITIVE_INFINITY : pick(rng, ADVERSARIAL_NUMS);
        const guestPt = coordsMod.stagePointToGuestPoint(sx, sy, metrics);
        assert.ok(
          Number.isFinite(guestPt.x) && Number.isFinite(guestPt.y),
          failMsg(HARNESS, iter, "stage-to-guest", "stagePointToGuestPoint returned non-finite coordinates", {
            input: { sx, sy, metrics },
            expected: "finite { x, y }",
            actual: guestPt,
          }),
        );
        assert.equal(
          typeof guestPt.inside,
          "boolean",
          failMsg(HARNESS, iter, "stage-to-guest-inside", "inside flag must be boolean"),
        );

        // 3. Fuzz guestPointToStagePoint
        steps += 1;
        const gx = iter === 0 ? Number.NaN : pick(rng, ADVERSARIAL_NUMS);
        const gy = iter === 0 ? Number.NEGATIVE_INFINITY : pick(rng, ADVERSARIAL_NUMS);
        const stagePt = coordsMod.guestPointToStagePoint(gx, gy, metrics);
        assert.ok(
          Number.isFinite(stagePt.x) && Number.isFinite(stagePt.y),
          failMsg(HARNESS, iter, "guest-to-stage", "guestPointToStagePoint returned non-finite coordinates", {
            input: { gx, gy, metrics },
            expected: "finite { x, y }",
            actual: stagePt,
          }),
        );

        // 4. Fuzz guestRectToStageRect
        steps += 1;
        const rawRect = {
          x: iter === 0 ? Number.NaN : pick(rng, ADVERSARIAL_NUMS),
          y: iter === 0 ? Number.NEGATIVE_INFINITY : pick(rng, ADVERSARIAL_NUMS),
          width: iter === 0 ? Number.POSITIVE_INFINITY : pick(rng, ADVERSARIAL_NUMS),
          height: iter === 0 ? -50 : pick(rng, ADVERSARIAL_NUMS),
        };
        const stageRect = coordsMod.guestRectToStageRect(rawRect, metrics);
        assert.ok(
          Number.isFinite(stageRect.x) &&
            Number.isFinite(stageRect.y) &&
            Number.isFinite(stageRect.width) &&
            Number.isFinite(stageRect.height),
          failMsg(HARNESS, iter, "guest-rect-to-stage", "guestRectToStageRect returned non-finite fields", {
            input: { rawRect, metrics },
            expected: "finite { x, y, width, height }",
            actual: stageRect,
          }),
        );
        assert.ok(
          stageRect.width >= 0 && stageRect.height >= 0,
          failMsg(HARNESS, iter, "guest-rect-nonneg", "guestRectToStageRect width/height must be >= 0", {
            input: { rawRect, metrics },
            actual: stageRect,
          }),
        );

        // 5. Fuzz trackBrowserStageGeometry (NaN / 0 / Infinity dimensions MUST yield finite fillRatio & anomalous: true)
        steps += 1;
        const isHealthyCase = iter > 0 && iter % 10 === 0;
        const geomSample = isHealthyCase
          ? {
              engine: "cdp",
              stageWidth: 1600,
              stageHeight: 1000,
              frameWidth: 1600,
              frameHeight: 1000,
              viewportWidth: 1600,
              viewportHeight: 1000,
              dpr: 1,
              zoom: 1,
            }
          : {
              engine: iter % 50 === 0 ? HUGE_ENGINE : "cdp",
              stageWidth: iter === 0 ? 0 : pick(rng, ADVERSARIAL_NUMS),
              stageHeight: pick(rng, ADVERSARIAL_NUMS),
              frameWidth: iter === 0 ? Number.NaN : pick(rng, ADVERSARIAL_NUMS),
              frameHeight: pick(rng, ADVERSARIAL_NUMS),
              viewportWidth: pick(rng, ADVERSARIAL_NUMS),
              viewportHeight: pick(rng, ADVERSARIAL_NUMS),
              dpr: pick(rng, ADVERSARIAL_NUMS),
              zoom: pick(rng, ADVERSARIAL_NUMS),
            };
        const geomRes = diagMod.trackBrowserStageGeometry(geomSample);
        assert.ok(
          Number.isFinite(geomRes.fillRatio) && geomRes.fillRatio >= 0 && geomRes.fillRatio <= 1,
          failMsg(HARNESS, iter, "diag-geom-fill", "trackBrowserStageGeometry returned non-finite or out-of-range fillRatio", {
            input: geomSample,
            expected: "finite fillRatio in [0, 1]",
            actual: geomRes,
          }),
        );
        const hasInvalidDim = [
          geomSample.stageWidth,
          geomSample.stageHeight,
          geomSample.frameWidth,
          geomSample.frameHeight,
          geomSample.viewportWidth,
          geomSample.viewportHeight,
        ].some((d) => !Number.isFinite(d) || d <= 0);

        if (hasInvalidDim) {
          assert.equal(
            geomRes.anomalous,
            true,
            failMsg(HARNESS, iter, "diag-geom-anomalous", "trackBrowserStageGeometry must flag NaN/Infinity/<=0 dimensions as anomalous: true", {
              input: geomSample,
              expected: true,
              actual: geomRes,
            }),
          );
        } else if (isHealthyCase) {
          assert.equal(
            geomRes.anomalous,
            false,
            failMsg(HARNESS, iter, "diag-geom-healthy", "healthy full-bleed stage geometry must not be flagged anomalous", {
              input: geomSample,
              actual: geomRes,
            }),
          );
        }

        // 6. Fuzz trackBrowserCursorState
        steps += 1;
        const owner = pick(rng, ["agent", "user", "none"] as const);
        const overlayCount = pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1, 2, 4] as const);
        const cursorRes = diagMod.trackBrowserCursorState({
          engine: iter % 40 === 0 ? HUGE_ENGINE : "cdp",
          owner,
          overlayCount,
          hovering: chance(rng, 0.5),
          cursorKind: `Bearer ${SECRET_SENTINELS[4]}`,
          x: pick(rng, ADVERSARIAL_NUMS),
          y: pick(rng, ADVERSARIAL_NUMS),
        });
        assert.equal(
          typeof cursorRes.anomalous,
          "boolean",
          failMsg(HARNESS, iter, "diag-cursor", "trackBrowserCursorState anomalous flag must be boolean"),
        );

        // 7. Fuzz formatScenarioReproReport with secret-bearing URLs & huge strings (200x)
        if (iter % 25 === 0) {
          steps += 1;
          const secretUrl =
            `https://pocket.example.com/callback` +
            `?access_token=${SECRET_SENTINELS[0]}` +
            `&api_key=${SECRET_SENTINELS[1]}` +
            `&password=${SECRET_SENTINELS[2]}` +
            `#sig=${SECRET_SENTINELS[3]}`;
          const report = diagMod.formatScenarioReproReport({
            engine: iter === 0 ? HUGE_ENGINE : "cdp",
            url: secretUrl,
            stageRect: { width: pick(rng, NON_FINITE_OR_ZERO_DIMS), height: pick(rng, ADVERSARIAL_NUMS) },
            viewport: { width: pick(rng, ADVERSARIAL_NUMS), height: pick(rng, ADVERSARIAL_NUMS) },
            cursorOwner: owner,
            annotationCount: pick(rng, [Number.NaN, -1, 0, 5] as const),
            activeTool: "annotate",
          });
          assert.ok(typeof report === "string" && report.length > 0, failMsg(HARNESS, iter, "repro-nonempty", "empty repro report"));
          for (const sentinel of SECRET_SENTINELS) {
            assert.equal(
              report.includes(sentinel),
              false,
              failMsg(HARNESS, iter, "repro-redact", "formatScenarioReproReport leaked secret sentinel", {
                expected: "redacted",
                actual: sentinel,
              }),
            );
          }
          const recentCount = diagMod.getRecentBrowserDiagEvents().length;
          assert.ok(
            recentCount <= 80,
            failMsg(HARNESS, iter, "diag-ring-cap", "diagnostic ring buffer exceeded 80 entries", {
              expected: "<= 80",
              actual: recentCount,
            }),
          );
        }
      }

      assert.ok(steps >= 30_000, `expected >= 30,000 steps in ${HARNESS}, ran ${steps}`);
    } finally {
      // Emit one warn event so log.ts cancels its 400ms flush timer immediately on test exit.
      diagMod.trackBrowserCursorState({ engine: "cdp", owner: "none", overlayCount: 2, hovering: false });
      diagMod.clearBrowserDiagEvents();
    }
  });

  // =========================================================================
  // HARNESS 2: EXTREME-UX-SPACES-5K (5,000 Scenarios)
  // =========================================================================

  test("EXTREME-UX-SPACES-5K: browserUx & browserSpaces survive NaN/Infinity, corrupt snapshots, orphan activeTabId, IDN/10KB URLs, and QuotaExceededError across 5,000 scenarios", async () => {
    const HARNESS = "EXTREME-UX-SPACES-5K";
    const prevStorage = simGlobal.localStorage;

    let steps = 0;
    try {
      // Phase A: 25 fresh browserSpaces `loadInitial` adversarial hydrations
      const HYDRATE_CASES = 25;
      for (let h = 0; h < HYDRATE_CASES; h += 1) {
        const rng = deriveIterRng(201, h);
        const mode = h % 5;
        const memStorage = createMemoryStorage({
          throwOnGet: () => mode === 4,
          throwOnSet: () => true,
        });
        simGlobal.localStorage = memStorage;

        const unicodeUrl = `https://例子.测试/路径/${h}?q=${encodeURIComponent("中文测试")}`;
        const punyUrl = `https://xn--fsqu00a.xn--0zwm56d/item/${h}`;
        const longUrl = `https://pocket.example.com/long/${"a".repeat(10_000)}`;

        if (mode === 0) {
          // Null / undefined / primitive entries inside s.tabs alongside valid tab
          const payload = {
            spaces: [
              {
                id: "sp-null-tabs",
                name: "Surviving Space",
                kind: "user",
                ownership: "user",
                activeTabId: "tab-good",
                tabs: [
                  null,
                  42,
                  "corrupt-entry",
                  { id: "tab-good", label: "p1", title: "Valid Page", url: unicodeUrl, openedBy: "user" },
                  undefined,
                ],
              },
            ],
            activeSpaceId: "sp-null-tabs",
            bookmarks: [null, { url: punyUrl, title: "Puny Bookmark" }],
          };
          const seeded = createMemoryStorage();
          seeded.setItem("hp-browser-spaces-v1", JSON.stringify(payload));
          simGlobal.localStorage = seeded;
        } else if (mode === 1) {
          // Orphan activeTabId pointing to a nonexistent tab
          const seeded = createMemoryStorage();
          seeded.setItem(
            "hp-browser-spaces-v1",
            JSON.stringify({
              spaces: [
                {
                  id: "sp-orphan",
                  name: "Orphan Active",
                  kind: "user",
                  ownership: "user",
                  activeTabId: "tab-does-not-exist",
                  tabs: [
                    { id: "tab-real-1", label: "p1", title: "Real 1", url: punyUrl, openedBy: "user" },
                    { id: "tab-real-2", label: "p2", title: "Real 2", url: longUrl, openedBy: "user" },
                  ],
                },
              ],
              activeSpaceId: "sp-orphan",
              bookmarks: [],
            }),
          );
          simGlobal.localStorage = seeded;
        } else if (mode === 2) {
          // Missing tabs array / spaces null / bookmarks null
          const seeded = createMemoryStorage();
          seeded.setItem(
            "hp-browser-spaces-v1",
            JSON.stringify({
              spaces: [
                null,
                { id: "sp-no-tabs", name: "Broken", kind: "user", ownership: "user", activeTabId: "x" },
                {
                  id: "sp-ok",
                  name: "Healthy",
                  kind: "user",
                  ownership: "user",
                  activeTabId: "ghost-id",
                  tabs: [{ id: "tab-ok", label: "p1", title: "OK", url: unicodeUrl, openedBy: "user" }],
                },
              ],
              activeSpaceId: "missing-space",
              bookmarks: null,
            }),
          );
          simGlobal.localStorage = seeded;
        } else if (mode === 3) {
          // Corrupt truncated JSON
          const seeded = createMemoryStorage();
          seeded.setItem("hp-browser-spaces-v1", `{"spaces":[{"id":"bad","tabs":[${pick(rng, ["", "{", "null"])}`);
          simGlobal.localStorage = seeded;
        }

        steps += 1;
        const freshSpaces = (await import(
          `../../apps/desktop/src/lib/browserSpaces.ts?extreme_hydrate=${BASE_SEED}_${h}`
        )) as typeof import("../../apps/desktop/src/lib/browserSpaces.ts");
        const st = freshSpaces.browserSpacesStore.get();

        assert.ok(Array.isArray(st.spaces), failMsg(HARNESS, h, "hydrate-spaces", "hydrated spaces must be array"));
        assert.ok(Array.isArray(st.bookmarks), failMsg(HARNESS, h, "hydrate-bookmarks", "hydrated bookmarks must be array"));

        if (mode === 0) {
          const sp = st.spaces.find((s) => s.id === "sp-null-tabs");
          assert.ok(
            sp !== undefined,
            failMsg(HARNESS, h, "hydrate-null-tabs-survive", "loadInitial crashed on null entries in s.tabs and wiped valid saved space", {
              expected: "space sp-null-tabs preserved with valid tab",
              actual: st.spaces.map((s) => s.id),
            }),
          );
          assert.equal(
            sp.tabs.some((t) => !t || typeof t !== "object" || typeof t.id !== "string"),
            false,
            failMsg(HARNESS, h, "hydrate-null-tabs-clean", "hydrated space still contains null/corrupt tabs", {
              actual: sp.tabs,
            }),
          );
        }

        if (mode === 1 || mode === 2) {
          for (const sp of st.spaces) {
            assert.ok(
              sp.tabs.length > 0,
              failMsg(HARNESS, h, "hydrate-tabs-nonempty", "hydrated space has zero tabs", { actual: sp }),
            );
            assert.ok(
              sp.tabs.some((t) => t.id === sp.activeTabId),
              failMsg(HARNESS, h, "hydrate-activeTabId", "loadInitial left orphan activeTabId not present in space.tabs", {
                input: sp.id,
                expected: sp.tabs.map((t) => t.id),
                actual: sp.activeTabId,
              }),
            );
          }
        }
      }

      // Phase B: 5,000 adversarial browserUx + QuotaExceededError browserSpaces scenarios
      let quotaEnabled = true;
      simGlobal.localStorage = createMemoryStorage({
        throwOnSet: () => quotaEnabled,
      });
      const spacesMod = (await import(
        `../../apps/desktop/src/lib/browserSpaces.ts?extreme_runtime=${BASE_SEED}`
      )) as typeof import("../../apps/desktop/src/lib/browserSpaces.ts");

      const SEARCH_ENGINES = ["bing", "google", "baidu", "duckduckgo"] as const;
      const ADVERSARIAL_URLS = [
        "https://例子.测试/路径/页签?q=中文",
        "https://xn--fsqu00a.xn--0zwm56d/search?k=1",
        `https://pocket.example.com/huge/${"u".repeat(10_240)}`,
        "javascript:alert(1)",
        "data:text/html,<h1>x</h1>",
        "blob:https://pocket.example.com/1234",
        "vbscript:msgbox(1)",
        "about:blank",
        "about:srcdoc",
        "http://[::1]:3000/status",
        "localhost:8080/health",
        "   ",
        "pocket.example.com/path?a=1",
        "how to fuzz browser edge cases",
      ] as const;

      const BASE_NOW_MS = 1_760_000_000_000;
      const DAY_MS = 86_400_000;

      for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
        const rng = deriveIterRng(202, iter);

        // 1. applyFindInPageResult with NaN / Infinity / negative matches
        steps += 1;
        let findState = uxMod.openFindInPage(uxMod.createFindInPageState(1));
        findState = uxMod.setFindQuery(findState, "pocket");
        findState = uxMod.commitDebouncedFindQuery(findState, 7);
        const rawTotal = iter === 0 ? Number.NaN : pick(rng, ADVERSARIAL_NUMS);
        const rawActive = iter === 0 ? Number.POSITIVE_INFINITY : pick(rng, ADVERSARIAL_NUMS);
        const nextFind = uxMod.applyFindInPageResult(findState, {
          requestId: 7,
          activeMatch: rawActive,
          totalMatches: rawTotal,
          guestGeneration: 1,
        });
        assert.ok(
          Number.isFinite(nextFind.totalMatches) &&
            Number.isInteger(nextFind.totalMatches) &&
            nextFind.totalMatches >= 0,
          failMsg(HARNESS, iter, "find-total", "applyFindInPageResult propagated non-finite/invalid totalMatches", {
            input: { rawActive, rawTotal },
            expected: "non-negative finite integer",
            actual: nextFind.totalMatches,
          }),
        );
        assert.ok(
          Number.isFinite(nextFind.activeMatch) &&
            Number.isInteger(nextFind.activeMatch) &&
            nextFind.activeMatch >= 0 &&
            nextFind.activeMatch <= nextFind.totalMatches,
          failMsg(HARNESS, iter, "find-active", "applyFindInPageResult propagated non-finite/out-of-range activeMatch", {
            input: { rawActive, rawTotal },
            expected: `integer in [0, ${nextFind.totalMatches}]`,
            actual: nextFind.activeMatch,
          }),
        );

        // 2. recordHistoryVisit with adversarial maxEntries & visitedAt
        steps += 1;
        const badMaxEntries = iter === 0 ? Number.NaN : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -10, 0, 1, 5, 500] as const);
        const badVisitedAt = iter === 0 ? Number.NaN : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, BASE_NOW_MS - 1000, BASE_NOW_MS] as const);
        const baseHistory = uxMod.createBrowserHistoryState([
          {
            url: "https://pocket.example.com/old-entry",
            title: "Old Entry",
            visitedAt: BASE_NOW_MS - 10 * DAY_MS,
            visitCount: 2,
          },
        ]);
        const recorded = uxMod.recordHistoryVisit(
          baseHistory,
          {
            url: `https://pocket.example.com/item/${iter}`,
            title: `Item ${iter}`,
            visitedAt: badVisitedAt,
          },
          badMaxEntries,
        );
        assert.ok(
          recorded.entries.length >= 1,
          failMsg(HARNESS, iter, "history-record-nonempty", "recordHistoryVisit returned empty entries on adversarial maxEntries", {
            input: { badMaxEntries, badVisitedAt },
            expected: ">= 1 entry",
            actual: recorded.entries.length,
          }),
        );
        for (const e of recorded.entries) {
          assert.ok(
            Number.isFinite(e.visitedAt) && Number.isFinite(e.visitCount) && e.visitCount >= 1,
            failMsg(HARNESS, iter, "history-entry-finite", "history entry has non-finite visitedAt or visitCount", {
              actual: e,
            }),
          );
        }

        // 3. groupHistoryEntriesByDay & clearHistoryRange (exercises startOfDayEpochMs with NaN / Infinity)
        steps += 1;
        const badTz = iter === 0 ? Number.NaN : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -720, 0, 480, 840] as const);
        const histPair = uxMod.createBrowserHistoryState([
          {
            url: "https://pocket.example.com/recent",
            title: "Recent",
            visitedAt: BASE_NOW_MS - 1_000,
            visitCount: 1,
          },
          {
            url: "https://pocket.example.com/ten-days-ago",
            title: "Ten Days Ago",
            visitedAt: BASE_NOW_MS - 10 * DAY_MS,
            visitCount: 3,
          },
        ]);
        const grouped = uxMod.groupHistoryEntriesByDay(histPair.entries, BASE_NOW_MS, badTz);
        const groupedTotal = grouped.reduce((acc, g) => acc + g.entries.length, 0);
        assert.equal(
          groupedTotal,
          histPair.entries.length,
          failMsg(HARNESS, iter, "history-group-count", "groupHistoryEntriesByDay lost entries under adversarial tzOffset"),
        );
        if (!Number.isFinite(badTz)) {
          const todayGroup = grouped.find((g) => g.group === "today");
          assert.ok(
            todayGroup?.entries.some((e) => e.url === "https://pocket.example.com/recent"),
            failMsg(HARNESS, iter, "history-group-nan-tz", "groupHistoryEntriesByDay misclassified recent visit as older when tzOffsetMinutes is non-finite", {
              input: { nowMs: BASE_NOW_MS, tzOffsetMinutes: badTz },
              actual: grouped,
            }),
          );
        }
        const clearedToday = uxMod.clearHistoryRange(histPair, "today", BASE_NOW_MS, badTz);
        assert.ok(
          clearedToday.entries.some((e) => e.url === "https://pocket.example.com/ten-days-ago"),
          failMsg(HARNESS, iter, "history-clear-today", "clearHistoryRange('today') wiped 10-day-old history when tzOffsetMinutes was adversarial", {
            input: { nowMs: BASE_NOW_MS, tzOffsetMinutes: badTz },
            expected: "ten-days-ago entry preserved",
            actual: clearedToday.entries,
          }),
        );

        // 4. rankOmniboxSuggestions with NaN limit & NaN visitCount
        steps += 1;
        const badLimit = iter === 0 ? Number.NaN : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 1, 8] as const);
        const ranked = uxMod.rankOmniboxSuggestions({
          query: "pocket",
          openTabs: [{ tabId: "t1", url: "https://pocket.example.com/tab", title: "Pocket Tab" }],
          history: [
            {
              url: "https://pocket.example.com/hist",
              title: "Pocket Hist",
              visitedAt: BASE_NOW_MS,
              visitCount: iter === 0 ? Number.NaN : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, -5, 0, 10] as const),
            },
          ],
          searchEngine: pick(rng, SEARCH_ENGINES),
          limit: badLimit,
        });
        assert.ok(
          ranked.length >= 1,
          failMsg(HARNESS, iter, "omnibox-nonempty", "rankOmniboxSuggestions returned empty array on adversarial limit", {
            input: { limit: badLimit },
            expected: ">= 1 suggestion",
            actual: ranked,
          }),
        );
        for (const sug of ranked) {
          assert.ok(
            Number.isFinite(sug.score),
            failMsg(HARNESS, iter, "omnibox-score-finite", "rankOmniboxSuggestions produced non-finite score", {
              actual: sug,
            }),
          );
        }

        // 5. normalizeBrowserAddress with IDN / Unicode / 10KB / unsafe schemes
        steps += 1;
        const rawAddr = pick(rng, ADVERSARIAL_URLS);
        const norm = uxMod.normalizeBrowserAddress(rawAddr, pick(rng, SEARCH_ENGINES));
        if (rawAddr.trim() === "") {
          assert.equal(norm, null, failMsg(HARNESS, iter, "addr-blank", "blank input must return null"));
        } else {
          assert.ok(norm !== null && typeof norm.url === "string" && norm.url.length > 0, failMsg(HARNESS, iter, "addr-valid", "expected normalized address"));
          if (/^(?:javascript|data|blob|vbscript):/i.test(rawAddr.trim())) {
            assert.equal(
              norm.kind,
              "search",
              failMsg(HARNESS, iter, "addr-unsafe-scheme", "unsafe scheme must never resolve to navigate", {
                input: rawAddr,
                actual: norm,
              }),
            );
          }
        }

        // 6. stepZoomFactor with NaN / Infinity / negatives
        steps += 1;
        const zoomIn = pick(rng, ADVERSARIAL_NUMS);
        const dir = pick(rng, ["in", "out", "reset"] as const);
        const nextZoom = uxMod.stepZoomFactor(zoomIn, dir);
        assert.ok(
          Number.isFinite(nextZoom) && nextZoom >= 0.25 && nextZoom <= 5,
          failMsg(HARNESS, iter, "zoom-bounds", "stepZoomFactor returned non-finite or out-of-bounds value", {
            input: { zoomIn, dir },
            actual: nextZoom,
          }),
        );

        // 7. browserSpaces runtime survival under QuotaExceededError + Unicode/IDN/10KB URLs
        if (iter % 10 === 0) {
          steps += 1;
          quotaEnabled = true;
          const sp = spacesMod.createUserBrowserSpace(`空间-${iter}`, "https://例子.测试/入口");
          const t2 = spacesMod.openBrowserTab(sp.id, `https://xn--fsqu00a.xn--0zwm56d/p/${iter}`, "Puny");
          spacesMod.updateBrowserTab(t2, {
            url: `https://pocket.example.com/big/${"z".repeat(10_240)}`,
            title: "Huge URL Tab",
          });
          const snap = spacesMod.browserSpacesStore.get();
          for (const s of snap.spaces) {
            assert.ok(
              s.tabs.some((t) => t.id === s.activeTabId),
              failMsg(HARNESS, iter, "spaces-runtime-active", "activeTabId not in space.tabs after QuotaExceededError", {
                actual: { spaceId: s.id, activeTabId: s.activeTabId, tabs: s.tabs.map((t) => t.id) },
              }),
            );
          }
          spacesMod.deleteBrowserSpace(sp.id);
        }
      }

      assert.ok(steps >= 30_000, `expected >= 30,000 steps in ${HARNESS}, ran ${steps}`);
    } finally {
      simGlobal.localStorage = prevStorage;
    }
  });

  // =========================================================================
  // HARNESS 3: EXTREME-MARKUP-ANNOT-5K (5,000 Scenarios)
  // =========================================================================

  test("EXTREME-MARKUP-ANNOT-5K: browserMarkup & browserAnnotations enforce finite geometry, bounded <=200 undo stack, IME Escape safety, and capped imagePaths across 5,000 scenarios", () => {
    const HARNESS = "EXTREME-MARKUP-ANNOT-5K";
    const MAX_UNDO_HISTORY = 200;
    const MAX_IMAGE_PATHS_CAP = 20;
    const MAX_IMAGE_PATH_LEN = 2048;

    let steps = 0;

    // 0. Explicit 500-consecutive commitShapes burst verifying bounded doc.past <= 200 (O(N^2) memory guard)
    let burstDoc = markupMod.createMarkupDocument();
    for (let c = 0; c < 500; c += 1) {
      steps += 1;
      const shape: MarkupShape = {
        id: `burst-${c}`,
        kind: "rect",
        color: "#ef4444",
        width: 4,
        from: { x: c % 200, y: 10 },
        to: { x: (c % 200) + 40, y: 50 },
      };
      burstDoc = markupMod.commitShapes(burstDoc, [shape]);
    }
    assert.ok(
      burstDoc.past.length <= MAX_UNDO_HISTORY,
      failMsg(HARNESS, 0, "undo-cap-500", "commitShapes allowed unbounded doc.past undo history (> 200)", {
        input: { consecutiveCommits: 500 },
        expected: `<= ${MAX_UNDO_HISTORY}`,
        actual: burstDoc.past.length,
      }),
    );
    assert.ok(
      burstDoc.past.length >= 1,
      failMsg(HARNESS, 0, "undo-nonempty", "doc.past must still retain undo history after capping"),
    );

    const samplePayload = buildGrabPayload("https://pocket.example.com/annot-fuzz");
    const oversizedPath = `/tmp/${"img-".repeat(1200)}.png`; // 4809 chars
    const hundredOversizedPaths = Array.from({ length: 100 }, (_, idx) => `${oversizedPath}#${idx}`);

    let cumulativeDoc = markupMod.createMarkupDocument();

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(301, iter);

      // 1. startDrawGesture with NaN / Infinity points across all 5 drag shape kinds
      steps += 1;
      const badX = pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const);
      const badY = pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 20] as const);
      const dragKind = pick(rng, ["pen", "highlight", "arrow", "rect", "ellipse"] as const);
      const poisonedShape: MarkupDragShape =
        dragKind === "pen" || dragKind === "highlight"
          ? {
              id: `bad-${iter}`,
              kind: dragKind,
              color: "#ef4444",
              width: 4,
              points: [{ x: badX, y: badY }],
            }
          : {
              id: `bad-${iter}`,
              kind: dragKind,
              color: "#ef4444",
              width: 4,
              from: { x: badX, y: 10 },
              to: { x: 40, y: badY },
            };
      const session0 = markupMod.createMarkupSession();
      const afterBadDraw = markupMod.startDrawGesture(session0, 1, poisonedShape);
      assert.equal(
        afterBadDraw.gesture,
        null,
        failMsg(HARNESS, iter, "start-draw-nonfinite", "startDrawGesture accepted non-finite NaN/Infinity points", {
          input: poisonedShape,
          expected: null,
          actual: afterBadDraw.gesture,
        }),
      );

      // 2. scaleShape with adversarial NaN / 0 / -5 / Infinity / -Infinity across all 6 shape kinds
      steps += 1;
      const validShapes: readonly MarkupShape[] = [
        { id: `p-${iter}`, kind: "pen", color: "#ef4444", width: 4, points: [{ x: 10, y: 20 }, { x: 50, y: 80 }] },
        { id: `h-${iter}`, kind: "highlight", color: "#eab308", width: 4, points: [{ x: 12, y: 24 }, { x: 60, y: 24 }] },
        { id: `a-${iter}`, kind: "arrow", color: "#3b82f6", width: 4, from: { x: 5, y: 5 }, to: { x: 90, y: 60 } },
        { id: `r-${iter}`, kind: "rect", color: "#22c55e", width: 2, from: { x: 10, y: 10 }, to: { x: 100, y: 70 } },
        { id: `e-${iter}`, kind: "ellipse", color: "#f97316", width: 8, from: { x: 15, y: 15 }, to: { x: 120, y: 95 } },
        { id: `t-${iter}`, kind: "text", color: "#111827", fontSize: 18, at: { x: 30, y: 40 }, text: "Note" } satisfies TextShape,
      ];
      const baseShape = pick(rng, validShapes);
      const factor = iter === 0
        ? Number.NaN
        : pick(rng, [Number.NaN, 0, -0, -5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5, 1, 2] as const);
      const scaled = markupMod.scaleShape(baseShape, factor);
      if (scaled.kind === "text") {
        assert.ok(
          Number.isFinite(scaled.fontSize) && scaled.fontSize > 0 && Number.isFinite(scaled.at.x) && Number.isFinite(scaled.at.y),
          failMsg(HARNESS, iter, "scale-text", "scaleShape produced non-finite or non-positive text geometry", {
            input: { kind: baseShape.kind, factor },
            actual: scaled,
          }),
        );
      } else if (scaled.kind === "pen" || scaled.kind === "highlight") {
        assert.ok(
          Number.isFinite(scaled.width) &&
            scaled.width > 0 &&
            scaled.points.every((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y)),
          failMsg(HARNESS, iter, "scale-poly", "scaleShape produced non-finite or non-positive freehand geometry", {
            input: { kind: baseShape.kind, factor },
            actual: scaled,
          }),
        );
      } else {
        assert.ok(
          Number.isFinite(scaled.width) &&
            scaled.width > 0 &&
            Number.isFinite(scaled.from.x) &&
            Number.isFinite(scaled.from.y) &&
            Number.isFinite(scaled.to.x) &&
            Number.isFinite(scaled.to.y),
          failMsg(HARNESS, iter, "scale-box", "scaleShape produced non-finite or non-positive box/arrow geometry", {
            input: { kind: baseShape.kind, factor },
            actual: scaled,
          }),
        );
      }

      // 3. Cumulative commitShapes undo cap across all 5,000 iterations
      steps += 1;
      cumulativeDoc = markupMod.commitShapes(cumulativeDoc, [baseShape]);
      assert.ok(
        cumulativeDoc.past.length <= MAX_UNDO_HISTORY,
        failMsg(HARNESS, iter, "undo-cap-cum", "cumulative doc.past exceeded undo cap", {
          expected: `<= ${MAX_UNDO_HISTORY}`,
          actual: cumulativeDoc.past.length,
        }),
      );

      // 4. IME composition Escape guard (zero-conflict contract #230: preserves browser-markup-bugs.test.ts:879)
      steps += 1;
      const isMac = chance(rng, 0.5);
      const textSession = markupMod.beginTextEdit(markupMod.createMarkupSession(), { x: 40, y: 50 }, "pinyin");
      const globalEscComposing = markupMod.handleMarkupGlobalKeyDown(
        chance(rng, 0.5) ? textSession : markupMod.createMarkupSession(),
        {
          key: "Escape",
          isMac,
          isEditableTarget: false,
          isComposing: true,
        } as Parameters<typeof markupMod.handleMarkupGlobalKeyDown>[1] & { isComposing: boolean },
      );
      assert.equal(
        globalEscComposing.action,
        "ignore",
        failMsg(HARNESS, iter, "ime-global-esc", "handleMarkupGlobalKeyDown must ignore Escape while IME isComposing is true", {
          input: { key: "Escape", isMac, isComposing: true },
          expected: "ignore",
          actual: globalEscComposing.action,
        }),
      );
      assert.equal(
        markupMod.handleTextInputKeyDown({ key: "Enter", isComposing: true }),
        "ignore",
        failMsg(HARNESS, iter, "ime-input-enter", "handleTextInputKeyDown must ignore Enter during IME composition"),
      );

      // 5. browserAnnotations addPageAnnotation / updatePageAnnotation strict imagePaths cap
      steps += 1;
      const st0 = annotMod.createAnnotationStoreState();
      const added = annotMod.addPageAnnotation(st0, {
        id: `ann-${iter}`,
        browserPageId: "page-1",
        comment: `Check layout alignment #${iter}`,
        intent: chance(rng, 0.5) ? "change" : "question",
        createdAt: "2026-12-02T00:00:00.000Z",
        payload: samplePayload,
        imagePaths: hundredOversizedPaths,
      });
      assert.equal(added.ok, true, failMsg(HARNESS, iter, "annot-add-ok", "addPageAnnotation should succeed"));
      assert.ok(added.annotation, failMsg(HARNESS, iter, "annot-add-obj", "missing added annotation"));
      assert.ok(
        added.annotation.imagePaths.length <= MAX_IMAGE_PATHS_CAP,
        failMsg(HARNESS, iter, "annot-add-img-count", "addPageAnnotation failed to cap oversized imagePaths array length", {
          input: { count: hundredOversizedPaths.length },
          expected: `<= ${MAX_IMAGE_PATHS_CAP}`,
          actual: added.annotation.imagePaths.length,
        }),
      );
      assert.ok(
        added.annotation.imagePaths.every((p) => typeof p === "string" && p.length <= MAX_IMAGE_PATH_LEN),
        failMsg(HARNESS, iter, "annot-add-img-len", "addPageAnnotation failed to cap individual imagePath string length", {
          expected: `<= ${MAX_IMAGE_PATH_LEN} chars`,
          actual: Math.max(0, ...added.annotation.imagePaths.map((p) => p.length)),
        }),
      );

      const updatedState = annotMod.updatePageAnnotation(added.state, "page-1", `ann-${iter}`, {
        imagePaths: hundredOversizedPaths,
      });
      const updatedAnn = annotMod.getPageAnnotations(updatedState, "page-1")[0]!;
      assert.ok(
        updatedAnn.imagePaths.length <= MAX_IMAGE_PATHS_CAP,
        failMsg(HARNESS, iter, "annot-upd-img-count", "updatePageAnnotation failed to cap oversized imagePaths array length", {
          input: { count: hundredOversizedPaths.length },
          expected: `<= ${MAX_IMAGE_PATHS_CAP}`,
          actual: updatedAnn.imagePaths.length,
        }),
      );
      assert.ok(
        updatedAnn.imagePaths.every((p) => typeof p === "string" && p.length <= MAX_IMAGE_PATH_LEN),
        failMsg(HARNESS, iter, "annot-upd-img-len", "updatePageAnnotation failed to cap individual imagePath string length", {
          expected: `<= ${MAX_IMAGE_PATH_LEN} chars`,
          actual: Math.max(0, ...updatedAnn.imagePaths.map((p) => p.length)),
        }),
      );
    }

    assert.ok(steps >= 25_000, `expected >= 25,000 steps in ${HARNESS}, ran ${steps}`);
  });

  // =========================================================================
  // HARNESS 4: EXTREME-ENGINE-CHAOS-5K (5,000 State-Machine Chaos Scenarios)
  // =========================================================================

  test("EXTREME-ENGINE-CHAOS-5K: CdpSession, AiBrowserEngine, browserTabBadges & aiBrowserPip invariants survive 5,000 chaos sequences", async () => {
    const HARNESS = "EXTREME-ENGINE-CHAOS-5K";

    // Helper: create a real CdpSession backed by a zero-TCP synchronous mock transport
    interface RecordedCdpCall {
      method: string;
      params: Record<string, unknown>;
    }
    function createFastRealCdpSession(portalId: string, targetId: string, url: string) {
      const sess = new CdpSession(portalId, targetId, url);
      const calls: RecordedCdpCall[] = [];
      (sess as unknown as { ws: { readyState: number; send: () => void; close: () => void } }).ws = {
        readyState: 1,
        send() {},
        close() {},
      };
      (
        sess as unknown as {
          cdp: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
        }
      ).cdp = async (method, params) => {
        calls.push({ method, params });
        if (method === "Page.getNavigationHistory") {
          return { currentIndex: 0, entries: [{ id: 1, url: sess.url, title: sess.title || "Chaos Page" }] };
        }
        if (method === "Page.captureScreenshot") {
          return {};
        }
        return {};
      };
      return { sess, calls };
    }

    // 1. Verify CdpSession B-HOSTD-01 guard immediately on iter 0 before full 5,000-scenario chaos loop
    {
      const { sess, calls } = createFastRealCdpSession("ptl-chaos-0", "tgt-chaos-0", "https://pocket.example.com/");
      try {
        await sess.setViewport(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN);
        assert.ok(
          Number.isFinite(sess.viewportW) && sess.viewportW >= 320 && Number.isFinite(sess.viewportH) && sess.viewportH >= 240,
          failMsg(HARNESS, 0, "cdp-viewport-nan", "CdpSession.setViewport poisoned viewportW/viewportH with NaN/Infinity (B-HOSTD-01)", {
            input: { width: Number.NaN, height: Number.POSITIVE_INFINITY, dpr: Number.NaN },
            expected: "finite viewportW >= 320 and viewportH >= 240",
            actual: { viewportW: sess.viewportW, viewportH: sess.viewportH },
          }),
        );
        await sess.updateScreencastConfig({ maxWidth: Number.NaN, quality: Number.POSITIVE_INFINITY });
        const scState = sess as unknown as { screencastMaxW: number; screencastQuality: number };
        assert.ok(
          Number.isFinite(scState.screencastMaxW) && Number.isFinite(scState.screencastQuality),
          failMsg(HARNESS, 0, "cdp-screencast-nan", "CdpSession.updateScreencastConfig poisoned screencast config with NaN/Infinity (B-HOSTD-01)", {
            actual: { screencastMaxW: scState.screencastMaxW, screencastQuality: scState.screencastQuality },
          }),
        );
        await sess.dispatchInput({
          type: "wheel",
          nx: Number.NaN,
          ny: Number.POSITIVE_INFINITY,
          deltaX: Number.NaN,
          deltaY: Number.POSITIVE_INFINITY,
        });
        await Promise.resolve();
        const wheelCall = calls.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel");
        if (wheelCall) {
          assert.ok(
            Number.isFinite(wheelCall.params.x) &&
              Number.isFinite(wheelCall.params.y) &&
              Number.isFinite(wheelCall.params.deltaX) &&
              Number.isFinite(wheelCall.params.deltaY),
            failMsg(HARNESS, 0, "cdp-wheel-nan", "CdpSession wheel dispatch emitted NaN/Infinity coordinates or deltas (B-HOSTD-01)", {
              actual: wheelCall.params,
            }),
          );
        }
      } finally {
        sess.close();
      }
    }

    // 2. Dynamically load Phase 2 browserTabBadges & aiBrowserPip modules (clean ERR_ASSERTION if missing)
    const tabBadgesPath = resolve(REPO_ROOT, "apps/desktop/src/lib/browserTabBadges.ts");
    const pipPath = resolve(REPO_ROOT, "apps/desktop/src/lib/aiBrowserPip.ts");
    assert.ok(
      existsSync(tabBadgesPath),
      failMsg(HARNESS, 0, "contract-tab-badges", "missing Phase 2 module apps/desktop/src/lib/browserTabBadges.ts"),
    );
    assert.ok(
      existsSync(pipPath),
      failMsg(HARNESS, 0, "contract-pip", "missing Phase 2 module apps/desktop/src/lib/aiBrowserPip.ts"),
    );

    const tabBadgesMod = (await import(pathToFileURL(tabBadgesPath).href)) as {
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

    assert.equal(
      typeof tabBadgesMod.buildBrowserTabBadgeItems,
      "function",
      failMsg(HARNESS, 0, "contract-tab-badges-fn", "browserTabBadges.ts must export buildBrowserTabBadgeItems"),
    );
    assert.equal(
      typeof pipMod.selectFloatingAiBrowserItems,
      "function",
      failMsg(HARNESS, 0, "contract-pip-fn", "aiBrowserPip.ts must export selectFloatingAiBrowserItems"),
    );

    const buildBadges = tabBadgesMod.buildBrowserTabBadgeItems!;
    const selectPip = pipMod.selectFloatingAiBrowserItems!;

    // 3. In-memory ChaosPool wrapping real CdpSession instances for real AiBrowserEngine chaos
    class ChaosCdpPool {
      sessions = new Map<string, InstanceType<typeof CdpSession>>();
      private targetDestroyedCbs = new Set<(targetId: string) => void>();
      private seq = 1;

      onPopupCreated(): () => void {
        return () => {};
      }
      onTargetDestroyed(cb: (targetId: string) => void): () => void {
        this.targetDestroyedCbs.add(cb);
        return () => this.targetDestroyedCbs.delete(cb);
      }
      emitTargetDestroyed(targetId: string): void {
        for (const cb of [...this.targetDestroyedCbs]) cb(targetId);
      }
      async resolveBinaryInfo() {
        return { bin: "/fake/chromium-chaos", isHeadlessShell: true, profileDir: "/fake/profile" };
      }
      get(portalKey: string) {
        const s = this.sessions.get(portalKey);
        return s && !s.closed ? s : undefined;
      }
      async open(portalKey: string, url: string) {
        const existing = this.get(portalKey);
        if (existing) {
          return { url: existing.url, title: existing.title, targetId: existing.targetId };
        }
        const targetId = `chaos-tgt-${this.seq++}`;
        const { sess } = createFastRealCdpSession(portalKey, targetId, url);
        sess.title = `Chaos:${targetId}`;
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

    const workDir = mkdtempSync(join(tmpdir(), "hp-chaos-5k-"));
    const pool = new ChaosCdpPool();
    const closedSpaceIds: string[] = [];
    const engine = new AiBrowserEngine({
      pool: pool as unknown as CdpBrowserPool,
      profileRoot: join(workDir, "profile"),
      hooks: {
        onSpaceClosed: (spaceId) => {
          closedSpaceIds.push(spaceId);
        },
      },
    });

    let steps = 0;
    try {
      for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
        const rng = deriveIterRng(401, iter);

        // Step A: Fuzz real CdpSession resize (NaN/Infinity + 1953x1314) & wheel invariants every iteration
        steps += 1;
        const { sess: directSess, calls: directCalls } = createFastRealCdpSession(
          `ptl-d-${iter}`,
          `tgt-d-${iter}`,
          "https://pocket.example.com/direct",
        );
        try {
          await directSess.setViewport(pick(rng, ADVERSARIAL_NUMS), pick(rng, ADVERSARIAL_NUMS), pick(rng, ADVERSARIAL_NUMS));
          assert.ok(
            Number.isFinite(directSess.viewportW) &&
              directSess.viewportW >= 320 &&
              Number.isFinite(directSess.viewportH) &&
              directSess.viewportH >= 240,
            failMsg(HARNESS, iter, "direct-vp-nan", "viewport poisoned after adversarial setViewport", {
              actual: { w: directSess.viewportW, h: directSess.viewportH },
            }),
          );
          await directSess.setViewport(1953, 1314, 1);
          assert.equal(
            directSess.viewportW,
            1953,
            failMsg(HARNESS, iter, "direct-vp-1953", "valid setViewport(1953, 1314) must recover after adversarial resize"),
          );
          assert.equal(
            directSess.viewportH,
            1314,
            failMsg(HARNESS, iter, "direct-vp-1314", "valid setViewport(1953, 1314) must set height 1314"),
          );
          await directSess.dispatchInput({
            type: "wheel",
            nx: pick(rng, ADVERSARIAL_NUMS),
            ny: pick(rng, ADVERSARIAL_NUMS),
            deltaX: pick(rng, ADVERSARIAL_NUMS),
            deltaY: pick(rng, ADVERSARIAL_NUMS),
          });
          for (const c of directCalls) {
            if (c.method === "Input.dispatchMouseEvent") {
              assert.ok(
                Number.isFinite(c.params.x) && Number.isFinite(c.params.y),
                failMsg(HARNESS, iter, "direct-mouse-finite", "non-finite mouse event dispatched to CDP", { actual: c }),
              );
              if (c.params.type === "mouseWheel") {
                assert.ok(
                  Number.isFinite(c.params.deltaX) && Number.isFinite(c.params.deltaY),
                  failMsg(HARNESS, iter, "direct-wheel-finite", "non-finite wheel delta dispatched to CDP", { actual: c }),
                );
              }
            }
          }
        } finally {
          directSess.close();
        }

        // Step B: Full AiBrowserEngine lifecycle chaos (run every 10 iterations = 500 full multi-op engine sequences,
        // while keeping total 5,000-scenario runtime well under 5s)
        if (iter % 10 === 0) {
          steps += 1;
          const spaceId = `ai-chaos-${iter}`;
          const agentKey = chance(rng, 0.5) ? undefined : `agent-${iter % 3}`;
          const openRes = await engine.act({
            op: "open",
            actor: "agent",
            spaceId,
            ...(agentKey ? { agentKey } : {}),
            url: `https://pocket.example.com/s/${iter}/1`,
          });
          assert.equal(openRes.ok, true, failMsg(HARNESS, iter, "eng-open", "open failed"));

          const extraTabs = randInt(rng, 0, 3);
          for (let t = 0; t < extraTabs; t += 1) {
            const tabRes = await engine.act({
              op: "tabs",
              tabAction: "open",
              actor: "agent",
              spaceId,
              ...(agentKey ? { agentKey } : {}),
              url: `https://pocket.example.com/s/${iter}/${t + 2}`,
            });
            assert.equal(tabRes.ok, true, failMsg(HARNESS, iter, `eng-tab-${t}`, "tab open failed"));
          }

          // Zero-conflict contract #230: viewport resize during agentWorking queues pendingViewport
          // (does NOT mutate active AI layout immediately), then flushes on handoff / takeover!
          const activeBefore = engine.getActiveSession(spaceId);
          assert.ok(activeBefore, failMsg(HARNESS, iter, "eng-sess", "missing active session"));
          await engine.dispatchPortalInput(spaceId, { type: "viewport", width: 1953, height: 1314, dpr: 1 });
          assert.equal(
            activeBefore.viewportW,
            1280,
            failMsg(HARNESS, iter, "eng-vp-protected", "agentWorking viewport must remain protected until handoff/takeover (#230)"),
          );

          const transitionOp = chance(rng, 0.5) ? "handoff" : "takeover";
          const transRes = await engine.act({
            op: transitionOp,
            actor: transitionOp === "takeover" ? "user" : "agent",
            spaceId,
            ...(transitionOp === "handoff" && agentKey ? { agentKey } : {}),
            reason: "需要人工确认",
          });
          assert.equal(transRes.ok, true, failMsg(HARNESS, iter, "eng-trans", `${transitionOp} failed`));
          // Yield two microtasks so either awaited or fire-and-forget pendingViewport flush completes deterministically.
          await Promise.resolve();
          await Promise.resolve();
          assert.equal(
            activeBefore.viewportW,
            1953,
            failMsg(HARNESS, iter, "eng-vp-flushed-w", `queued 1953x1314 viewport did not flush on ${transitionOp}`, {
              expected: 1953,
              actual: activeBefore.viewportW,
            }),
          );
          assert.equal(
            activeBefore.viewportH,
            1314,
            failMsg(HARNESS, iter, "eng-vp-flushed-h", `queued 1953x1314 viewport did not flush height on ${transitionOp}`, {
              expected: 1314,
              actual: activeBefore.viewportH,
            }),
          );

          // Target-destroy chaos (B-HOSTD-03): destroying all targets must tear down zombie 0-page space
          const stBeforeDestroy = await engine.getStatus();
          const spSummary = stBeforeDestroy.spaces.find((s) => s.id === spaceId);
          assert.ok(spSummary, failMsg(HARNESS, iter, "eng-summary", "space missing from getStatus"));
          if (chance(rng, 0.5)) {
            const closedBefore = closedSpaceIds.length;
            for (const pg of spSummary.pages) {
              if (pg.targetId) pool.emitTargetDestroyed(pg.targetId);
            }
            const stAfterDestroy = await engine.getStatus();
            assert.equal(
              stAfterDestroy.spaces.some((s) => s.id === spaceId),
              false,
              failMsg(HARNESS, iter, "eng-no-zombie", "handleTargetDestroyed left zombie 0-page space behind (B-HOSTD-03)"),
            );
            assert.ok(
              closedSpaceIds.length > closedBefore && closedSpaceIds.includes(spaceId),
              failMsg(HARNESS, iter, "eng-closed-hook", "handleTargetDestroyed did not emit onSpaceClosed when last page closed (B-HOSTD-03)"),
            );
          } else {
            await engine.act({ op: "finish", actor: "user", spaceId });
          }
        }

        // Step C: Fuzz browserTabBadges + aiBrowserPip invariants on EVERY one of the 5,000 scenarios
        steps += 1;
        const pageCount = randInt(rng, 0, 11);
        const activeIdx0 = pageCount > 0 ? randInt(rng, 0, pageCount - 1) : -1;
        const pages = Array.from({ length: pageCount }, (_, idx) => ({
          label: `p${idx + 1}`,
          title: `Tab ${idx + 1}`,
          url: `https://pocket.example.com/t/${iter}/${idx + 1}`,
          active: idx === activeIdx0,
        }));
        const maxVisible = pick(rng, [6, 6, 6, 4, 8] as const);
        const badgeModel = buildBadges(pages, maxVisible);
        assert.equal(
          badgeModel.total,
          pageCount,
          failMsg(HARNESS, iter, "badge-total", "badge total mismatch", { expected: pageCount, actual: badgeModel.total }),
        );
        assert.equal(
          badgeModel.visible.length,
          Math.min(pageCount, maxVisible),
          failMsg(HARNESS, iter, "badge-vis-len", "badge visible length mismatch"),
        );
        assert.equal(
          badgeModel.overflowCount,
          Math.max(0, pageCount - maxVisible),
          failMsg(HARNESS, iter, "badge-overflow", "badge overflowCount mismatch"),
        );
        for (let b = 0; b < badgeModel.visible.length; b += 1) {
          assert.equal(
            badgeModel.visible[b]!.index,
            b + 1,
            failMsg(HARNESS, iter, "badge-1based", "badge index must be contiguous 1..N"),
          );
        }
        if (pageCount > 0) {
          assert.equal(
            badgeModel.activeIndex,
            activeIdx0 + 1,
            failMsg(HARNESS, iter, "badge-active", "badge activeIndex must be 1-based index of active page"),
          );
        }

        // PiP selection + dismiss + re-handoff + occlusion invariants
        steps += 1;
        const baseTs = 1_760_000_000_000 + iter * 100;
        const portalId = `ptl-aib-ai-${iter}`;
        const workingItem: PortalItem = {
          id: portalId,
          hostId: "host-local",
          ...(chance(rng, 0.5) ? {} : { agentKey: `other-agent-${iter % 4}` }),
          kind: "browser",
          title: `AI Space ${iter}`,
          url: "https://pocket.example.com/work",
          canInteract: true,
          createdAt: baseTs,
          updatedAt: baseTs,
          aiBrowserSpaceId: `ai-${iter}`,
          aiBrowserPageLabel: "p1",
          aiBrowserOwnership: "agentWorking",
        };

        // 1. Unattributed/cross-agent space surfaces in PiP when not open in active leaf
        const visibleRes = selectPip({
          portalItems: [workingItem],
          activeTab: { kind: "agent", id: "tab-agent-1" },
          visibleLeaves: [],
          dismissedById: {},
          pinnedIds: new Set(),
          overlaysOpen: 0,
          modalOpen: false,
          nativeSurfaceOccluded: false,
        });
        assert.equal(
          visibleRes.items.length,
          1,
          failMsg(HARNESS, iter, "pip-surface", "unattributed/cross-agent agentWorking space must surface in floating PiP"),
        );
        assert.equal(visibleRes.occludedByNative, false, failMsg(HARNESS, iter, "pip-unoccluded", "occludedByNative should be false"));

        // 2. Native WKWebView / CEF NSView occlusion yields PiP cleanly
        const occludedRes = selectPip({
          portalItems: [workingItem],
          activeTab: { kind: "web", id: "tab-web" },
          visibleLeaves: [],
          dismissedById: {},
          pinnedIds: new Set(),
          overlaysOpen: 0,
          modalOpen: false,
          nativeSurfaceOccluded: true,
        });
        assert.equal(occludedRes.occludedByNative, true, failMsg(HARNESS, iter, "pip-occluded-flag", "must set occludedByNative: true"));
        assert.equal(occludedRes.items.length, 0, failMsg(HARNESS, iter, "pip-occluded-empty", "must yield PiP items when native surface occludes"));

        // 3. Dismissed while agentWorking stays hidden, then re-surfaces automatically on agentHandoff
        const dismissedById = { [portalId]: baseTs + 1 };
        const afterDismiss = selectPip({
          portalItems: [workingItem],
          activeTab: { kind: "agent", id: "tab-agent-1" },
          visibleLeaves: [],
          dismissedById,
          pinnedIds: new Set(),
          overlaysOpen: 0,
          modalOpen: false,
          nativeSurfaceOccluded: false,
        });
        assert.equal(
          afterDismiss.items.length,
          0,
          failMsg(HARNESS, iter, "pip-dismiss-hide", "dismissed agentWorking space must stay hidden until handoff"),
        );

        const handoffItem: PortalItem = {
          ...workingItem,
          aiBrowserOwnership: "agentHandoff",
          updatedAt: baseTs + 50,
        };
        const afterHandoff = selectPip({
          portalItems: [handoffItem],
          activeTab: { kind: "agent", id: "tab-agent-1" },
          visibleLeaves: [],
          dismissedById,
          pinnedIds: new Set(),
          overlaysOpen: 0,
          modalOpen: false,
          nativeSurfaceOccluded: false,
        });
        assert.equal(
          afterHandoff.items.length,
          1,
          failMsg(HARNESS, iter, "pip-rehandoff-resurface", "dismissed space must re-surface automatically on agentHandoff"),
        );
      }

      assert.ok(steps >= 15_500, `expected >= 15,500 steps in ${HARNESS}, ran ${steps}`);
    } finally {
      engine.shutdown();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
