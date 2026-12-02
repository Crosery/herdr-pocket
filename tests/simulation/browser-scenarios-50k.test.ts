/**
 * Deterministic 50,000-Scenario Input->Output Simulation Suite for Browser Parity,
 * Screenshot Markup, DOM Annotations, Full Cookie Import, Browser UX, and Legacy-UA
 * Downgrade Recovery / Bookmark Anti-Poisoning.
 *
 * Companion specification & contract ledger: `docs/browser-scenarios-50k.md`.
 *
 * Run directly from repository root (zero external loader or flags required):
 *   node --test tests/simulation/browser-scenarios-50k.test.ts
 *
 * Override deterministic seed for targeted reproduction:
 *   SIM_SEED=20261202 node --test tests/simulation/browser-scenarios-50k.test.ts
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

let tsCompiler: typeof import("typescript") | null = null;
try {
  const desktopRequire = createRequire(resolve(REPO_ROOT, "apps/desktop/package.json"));
  tsCompiler = desktopRequire("typescript") as typeof import("typescript");
} catch {
  // Fresh worktree without installed node_modules: fall back cleanly to Node's stripTypeScriptTypes.
  tsCompiler = null;
}

type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const simGlobal = globalThis as unknown as {
  __hpSimTauriInvoke?: TauriInvokeFn;
  window?: Record<string, unknown>;
  localStorage?: Storage;
};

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
    if (
      specifier === "react" ||
      specifier === "lucide-react" ||
      specifier.endsWith(".css")
    ) {
      return { url: `herdr-sim-stub:ui:${specifier}`, shortCircuit: true };
    }
    if (specifier === "./PocketUI" || specifier === "./PocketUI.tsx") {
      return { url: "herdr-sim-stub:ui:PocketUI", shortCircuit: true };
    }
    if (
      (specifier === "../lib/config" || specifier === "../lib/relay" || specifier === "../lib/native") &&
      context.parentURL?.includes("/CookieImport.tsx")
    ) {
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
          export async function invoke(cmd, args) {
            const fn = globalThis.__hpSimTauriInvoke;
            if (!fn) throw new Error("No simulation Tauri invoke handler registered");
            return fn(cmd, args);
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
          export const ChevronLeft = noop;
          export const Cookie = noop;
          export const Search = noop;
          export const ShieldCheck = noop;
          export const PocketButton = noop;
          export const PocketCheckbox = noop;
          export const PocketInput = noop;
          export const PocketModal = noop;
          export const useToast = () => noop;
          export const useClientConfig = () => ({ browser: { cookieImport: "ask" } });
          export const rpcCall = async () => ({});
          export const native = {};
          export default {};
        `,
      };
    }
    if (url.startsWith("file://")) {
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      if (pathname.endsWith("/apps/desktop/src/components/CookieImport.tsx")) {
        const src = readFileSync(fileURLToPath(parsed), "utf8");
        if (tsCompiler) {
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
        const cut = src.indexOf("export function CookieImportDialog(");
        if (cut <= 0) {
          throw new Error("Unexpected CookieImport.tsx structure: CookieImportDialog export not found");
        }
        return {
          format: "module",
          shortCircuit: true,
          source: stripTypeScriptTypes(src.slice(0, cut)),
        };
      }
      if (
        (pathname.endsWith(".ts") || pathname.endsWith(".tsx")) &&
        !pathname.includes("/node_modules/") &&
        !pathname.endsWith("browser-scenarios-50k.test.ts") &&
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
// Real Production Module Imports
// ---------------------------------------------------------------------------

const markupMod = await import("../../apps/desktop/src/lib/browserMarkup.ts");
const annotMod = await import("../../apps/desktop/src/lib/browserAnnotations.ts");
const uxMod = await import("../../apps/desktop/src/lib/browserUx.ts");
const bridgeMod = await import("../../apps/desktop/src/lib/bridge.ts");
const cookieUiMod = await import("../../apps/desktop/src/components/CookieImport.tsx");
const { CdpSession } = await import("../../apps/hostd/src/portal/cdpBrowser.ts");
const { scrubCookieValuesFromText } = await import("../../apps/hostd/src/aiBrowserEngine.ts");

import type {
  MarkupCanvas2DContext,
  MarkupDragShape,
  MarkupPoint,
  MarkupSessionState,
  MarkupShape,
  TextInkBoxMeasurer,
} from "../../apps/desktop/src/lib/browserMarkup.ts";
import type {
  AnnotationIntent,
  AnnotationRect,
  ElementGrabPayload,
  OverlayViewportState,
} from "../../apps/desktop/src/lib/browserAnnotations.ts";
import type {
  BrowserSearchEngine,
  SiteColorScheme,
} from "../../apps/desktop/src/lib/browserUx.ts";
import type { CookieImportResult } from "../../apps/desktop/src/lib/bridge.ts";
import type { RpcMethods } from "../../packages/protocol/src/index.ts";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (Mulberry32) & Reproducible Failure Formatting
// ---------------------------------------------------------------------------

const SCENARIOS_PER_HARNESS = 10_000;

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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

// ===========================================================================
// HARNESS 1: SCEN-MARKUP-10K — 10,000 7-Tool Screenshot Markup User Sessions
// ===========================================================================

function createCountingCanvas2D(): {
  ctx: MarkupCanvas2DContext;
  saves: number;
  restores: number;
  draws: number;
} {
  const tracker = {
    saves: 0,
    restores: 0,
    draws: 0,
    ctx: null as unknown as MarkupCanvas2DContext,
  };
  tracker.ctx = {
    lineCap: "butt",
    lineJoin: "miter",
    strokeStyle: "#000000",
    fillStyle: "#000000",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textBaseline: "alphabetic",
    save() {
      tracker.saves += 1;
    },
    restore() {
      tracker.restores += 1;
    },
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    ellipse() {},
    stroke() {
      tracker.draws += 1;
    },
    fill() {
      tracker.draws += 1;
    },
    strokeRect() {
      tracker.draws += 1;
    },
    strokeText() {
      tracker.draws += 1;
    },
    fillText() {
      tracker.draws += 1;
    },
    measureText(text: string) {
      return {
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: Math.max(8, text.length * 10),
        actualBoundingBoxAscent: 0,
        actualBoundingBoxDescent: 18,
      };
    },
  };
  return tracker;
}

const deterministicTextMeasurer: TextInkBoxMeasurer = (shape) =>
  markupMod.computeTextInkBox(shape, {
    actualBoundingBoxLeft: 0,
    actualBoundingBoxRight: Math.max(12, shape.text.length * shape.fontSize * 0.6),
    actualBoundingBoxAscent: 0,
    actualBoundingBoxDescent: shape.fontSize * 1.15,
  });

function guaranteedHitPoint(shape: MarkupShape): MarkupPoint {
  switch (shape.kind) {
    case "pen":
    case "highlight":
      return shape.points[Math.floor(shape.points.length / 2)]!;
    case "arrow":
      return {
        x: (shape.from.x + shape.to.x) / 2,
        y: (shape.from.y + shape.to.y) / 2,
      };
    case "rect": {
      const r = markupMod.normalizeRect(shape.from, shape.to);
      return { x: r.x + r.width / 2, y: r.y };
    }
    case "ellipse": {
      const r = markupMod.normalizeRect(shape.from, shape.to);
      return { x: r.x + r.width / 2, y: r.y };
    }
    case "text":
      return { x: shape.at.x + 6, y: shape.at.y + shape.fontSize * 0.5 };
  }
}

function assertMarkupModelSync(
  harness: string,
  iter: number,
  step: number,
  state: MarkupSessionState,
  modelIds: string[],
  modelPast: string[][],
  modelFuture: string[][],
): void {
  const actualIds = state.doc.shapes.map((s) => s.id);
  assert.deepEqual(
    actualIds,
    modelIds,
    failMsg(harness, iter, step, "shape ID sequence drifted from reference model", {
      expected: modelIds,
      actual: actualIds,
    }),
  );
  assert.equal(
    state.doc.past.length,
    modelPast.length,
    failMsg(harness, iter, step, "undo stack depth drifted", {
      expected: modelPast.length,
      actual: state.doc.past.length,
    }),
  );
  assert.equal(
    state.doc.future.length,
    modelFuture.length,
    failMsg(harness, iter, step, "redo stack depth drifted", {
      expected: modelFuture.length,
      actual: state.doc.future.length,
    }),
  );
  assert.equal(
    markupMod.canUndoSession(state),
    markupMod.hasMeaningfulGesture(state.gesture) || modelPast.length > 0,
    failMsg(harness, iter, step, "canUndoSession mismatch"),
  );
  assert.equal(
    markupMod.canRedoSession(state),
    modelFuture.length > 0,
    failMsg(harness, iter, step, "canRedoSession mismatch"),
  );
}

// ===========================================================================
// HARNESS 3: Chromium-Accurate Stateful CDP Cookie Jar Backend
// ===========================================================================

type ProtoCookieInput = NonNullable<RpcMethods["browser.act"]["params"]["cookies"]>[number];

interface SimStoredCookie {
  name: string;
  value: string;
  domain?: string;
  url?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean };
}

class SimChromiumCookieBackend {
  readonly jarByContext = new Map<string, Map<string, SimStoredCookie>>();
  storageCalls = 0;
  networkFallbackCalls = 0;
  readonly nowSec: number;

  constructor(nowSec: number) {
    this.nowSec = nowSec;
  }

  private getJar(ctx: string): Map<string, SimStoredCookie> {
    let jar = this.jarByContext.get(ctx);
    if (!jar) {
      jar = new Map();
      this.jarByContext.set(ctx, jar);
    }
    return jar;
  }

  validate(c: SimStoredCookie): { ok: true; key: string } | { ok: false; reason: string } {
    if (!c || typeof c.name !== "string" || !c.name.trim()) {
      return { ok: false, reason: "missing cookie name" };
    }
    if (typeof c.value !== "string" || /[\x00-\x1f\x7f]/.test(c.value)) {
      return { ok: false, reason: `invalid control char in cookie value=${String(c.value)}` };
    }
    const hasDomain = typeof c.domain === "string" && c.domain.trim().length > 0;
    const hasUrl = typeof c.url === "string" && c.url.trim().length > 0;
    if (!hasDomain && !hasUrl) {
      return { ok: false, reason: "missing domain and url" };
    }
    let host = "";
    let hostOnly = false;
    if (hasDomain) {
      host = c.domain!.trim().toLowerCase();
      hostOnly = !host.startsWith(".");
    } else {
      try {
        host = new URL(c.url!).hostname.toLowerCase();
        hostOnly = true;
      } catch {
        return { ok: false, reason: "invalid url" };
      }
    }
    if (!host) return { ok: false, reason: "empty host" };
    const path = typeof c.path === "string" && c.path.length > 0 ? c.path : "/";
    const secure = Boolean(c.secure);
    if (c.name.startsWith("__Host-") && (!secure || path !== "/" || hasDomain)) {
      return { ok: false, reason: "__Host- invariant violated" };
    }
    if (c.name.startsWith("__Secure-") && !secure) {
      return { ok: false, reason: "__Secure- invariant violated" };
    }
    if (c.sameSite === "None" && !secure) {
      return { ok: false, reason: "SameSite=None without Secure" };
    }
    const pk = c.partitionKey
      ? `${c.partitionKey.topLevelSite}|${c.partitionKey.hasCrossSiteAncestor ? "1" : "0"}`
      : "";
    return { ok: true, key: `${c.name}\0${host}\0${hostOnly ? "H" : "D"}\0${path}\0${pk}` };
  }

  async handleCdp(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method === "Storage.setCookies") {
      this.storageCalls += 1;
      const ctx = typeof params.browserContextId === "string" ? params.browserContextId : "default";
      const list = Array.isArray(params.cookies) ? (params.cookies as SimStoredCookie[]) : [];
      const validated: Array<{ key: string; cookie: SimStoredCookie }> = [];
      for (const item of list) {
        const res = this.validate(item);
        if (!res.ok) {
          throw new Error(`Storage.setCookies rejected: ${res.reason}`);
        }
        validated.push({ key: res.key, cookie: item });
      }
      const jar = this.getJar(ctx);
      for (const { key, cookie } of validated) {
        if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires <= this.nowSec) {
          jar.delete(key);
        } else {
          jar.set(key, cookie);
        }
      }
      return {};
    }
    if (method === "Network.setCookies" || method === "Network.setCookie") {
      this.networkFallbackCalls += 1;
      return { success: false };
    }
    return {};
  }
}

// ===========================================================================
// Test Suite: 5 Harnesses x 10,000 Scenarios = 50,000 Real Stateful Scenarios
// ===========================================================================

describe("50,000-scenario deterministic browser parity simulation suite", () => {
  // -------------------------------------------------------------------------
  // HARNESS 1 — SCEN-MARKUP-10K
  // -------------------------------------------------------------------------
  test("SCEN-MARKUP-10K: 10,000 7-tool screenshot markup user sessions", async (t) => {
    const HARNESS = "SCEN-MARKUP-10K";
    const DPR_CHOICES = [0, -1, Number.NaN, 0.5, 1, 1.5, 2, 3, 4, 5.5] as const;
    const DRAW_TOOLS = ["pen", "highlight", "arrow", "rect", "ellipse"] as const;
    const LABELS = [
      "Fix header padding",
      "Check alignment",
      "Contrast issue",
      "Button spacing 12px",
      "Mobile overflow",
      "Icon stroke",
    ] as const;

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(1, iter);
      const cssWidth = randInt(rng, 320, 2560);
      const cssHeight = randInt(rng, 240, 1600);
      const rawDpr = pick(rng, DPR_CHOICES);
      const clampedDpr = markupMod.clampDpr(rawDpr);
      assert.ok(
        clampedDpr >= markupMod.MARKUP_DPR_MIN && clampedDpr <= markupMod.MARKUP_DPR_MAX,
        failMsg(HARNESS, iter, "init", "clampDpr out of bounds", {
          input: rawDpr,
          expected: [markupMod.MARKUP_DPR_MIN, markupMod.MARKUP_DPR_MAX],
          actual: clampedDpr,
        }),
      );

      let state = markupMod.createMarkupSession();
      let modelIds: string[] = [];
      let modelPast: string[][] = [];
      let modelFuture: string[][] = [];
      let shapeSeq = 0;
      const isMac = chance(rng, 0.5);
      const actionCount = randInt(rng, 8, 14);

      const pushCommit = (nextIds: string[]) => {
        modelPast = [...modelPast, [...modelIds]];
        modelIds = nextIds;
        modelFuture = [];
      };

      for (let step = 0; step < actionCount; step += 1) {
        totalSteps += 1;
        const roll = rng();

        if (roll < 0.36) {
          // Draw across pen / highlight / arrow / rect / ellipse (including occasional degenerate drag or cancel)
          const tool = pick(rng, DRAW_TOOLS);
          const color = pick(rng, markupMod.MARKUP_COLORS);
          const width = pick(rng, markupMod.MARKUP_STROKE_WIDTHS);
          const id = `s-${iter}-${++shapeSeq}`;
          const pointerId = randInt(rng, 1, 5);
          const x0 = randInt(rng, 10, cssWidth - 10);
          const y0 = randInt(rng, 10, cssHeight - 10);
          const degenerate = chance(rng, 0.16);
          const cancelMidway = !degenerate && chance(rng, 0.14);

          let initial: MarkupDragShape;
          if (tool === "pen" || tool === "highlight") {
            initial = {
              id,
              kind: tool,
              color,
              width,
              points: degenerate ? [] : [{ x: x0, y: y0 }],
            };
          } else {
            initial = {
              id,
              kind: tool,
              color,
              width,
              from: { x: x0, y: y0 },
              to: { x: x0, y: y0 },
            };
          }

          state = markupMod.startDrawGesture(state, pointerId, initial);
          assert.ok(
            markupMod.getActiveDrawShape(state)?.id === id,
            failMsg(HARNESS, iter, step, "active draw shape missing after startDrawGesture", {
              input: { tool, id },
            }),
          );

          // Wrong pointer ID and non-finite move MUST be ignored.
          const beforeWrong = state;
          state = markupMod.moveGesture(state, pointerId + 1, { x: x0 + 50, y: y0 + 50 });
          assert.equal(state, beforeWrong, failMsg(HARNESS, iter, step, "wrong pointerId mutated gesture"));
          state = markupMod.moveGesture(state, pointerId, { x: Number.NaN, y: y0 + 10 });
          assert.equal(state, beforeWrong, failMsg(HARNESS, iter, step, "NaN point mutated gesture"));

          if (!degenerate) {
            const dx = (chance(rng, 0.5) ? 1 : -1) * randInt(rng, 16, 140);
            const dy = (chance(rng, 0.5) ? 1 : -1) * randInt(rng, 16, 120);
            const x1 = Math.max(4, Math.min(cssWidth - 4, x0 + dx));
            const y1 = Math.max(4, Math.min(cssHeight - 4, y0 + dy));
            const movedX = x1 === x0 ? Math.min(cssWidth - 2, x0 + 20) : x1;
            const movedY = y1 === y0 ? Math.min(cssHeight - 2, y0 + 20) : y1;
            state = markupMod.moveGesture(state, pointerId, { x: movedX, y: movedY });
            if (tool === "pen" || tool === "highlight") {
              state = markupMod.moveGesture(state, pointerId, {
                x: Math.max(2, movedX + randInt(rng, -15, 15)),
                y: Math.max(2, movedY + randInt(rng, -15, 15)),
              });
            }
          }

          if (cancelMidway) {
            if (chance(rng, 0.5)) {
              state = markupMod.cancelGesture(state, pointerId);
            } else {
              // Undo mid-meaningful-gesture cancels gesture ONLY, preserving doc history.
              state = markupMod.undoSession(state);
            }
            assert.equal(
              state.gesture,
              null,
              failMsg(HARNESS, iter, step, "cancel/undo mid-gesture did not clear gesture"),
            );
          } else {
            const meaningful = !markupMod.isZeroSizeShape(markupMod.getActiveDrawShape(state)!);
            state = markupMod.endGesture(state, pointerId);
            assert.equal(state.gesture, null, failMsg(HARNESS, iter, step, "gesture remained active after endGesture"));
            if (meaningful) {
              pushCommit([...modelIds, id]);
            }
          }
        } else if (roll < 0.50) {
          // Text tool: begin -> keydown check -> commit (valid or blank) or cancel
          const at = { x: randInt(rng, 10, cssWidth - 20), y: randInt(rng, 10, cssHeight - 20) };
          state = markupMod.beginTextEdit(state, at, "");
          assert.ok(state.pendingText !== null, failMsg(HARNESS, iter, step, "pendingText not opened"));

          assert.equal(
            markupMod.handleTextInputKeyDown({ key: "Enter", isComposing: true }),
            "ignore",
            failMsg(HARNESS, iter, step, "IME composing Enter must be ignored"),
          );

          const textMode = rng();
          if (textMode < 0.25) {
            assert.equal(
              markupMod.handleTextInputKeyDown({ key: "Escape" }),
              "cancel",
              failMsg(HARNESS, iter, step, "Escape in text input must cancel"),
            );
            const escRes = markupMod.handleMarkupGlobalKeyDown(state, { key: "Escape", isMac });
            assert.equal(escRes.action, "cancel-text", failMsg(HARNESS, iter, step, "global Escape should cancel text"));
            state = escRes.nextState;
            assert.equal(state.pendingText, null, failMsg(HARNESS, iter, step, "pendingText not cleared on Escape"));
          } else if (textMode < 0.45) {
            state = markupMod.commitTextEdit(state, "   \t  ", {
              id: `t-${iter}-${++shapeSeq}`,
              color: pick(rng, markupMod.MARKUP_COLORS),
              fontSize: pick(rng, markupMod.MARKUP_FONT_SIZES),
            });
            assert.equal(state.pendingText, null, failMsg(HARNESS, iter, step, "whitespace text did not close pendingText"));
          } else {
            assert.equal(
              markupMod.handleTextInputKeyDown({ key: "Enter", isComposing: false }),
              "commit",
              failMsg(HARNESS, iter, step, "Enter in text input must commit"),
            );
            const id = `t-${iter}-${++shapeSeq}`;
            state = markupMod.commitTextEdit(state, pick(rng, LABELS), {
              id,
              color: pick(rng, markupMod.MARKUP_COLORS),
              fontSize: pick(rng, markupMod.MARKUP_FONT_SIZES),
            });
            assert.equal(state.pendingText, null, failMsg(HARNESS, iter, step, "pendingText remained after commit"));
            pushCommit([...modelIds, id]);
          }
        } else if (roll < 0.68) {
          // Eraser tool: click known shape, drag across shapes, or click empty space
          const pointerId = randInt(rng, 10, 15);
          if (state.doc.shapes.length > 0 && chance(rng, 0.72)) {
            const targetIdx = randInt(rng, 0, state.doc.shapes.length - 1);
            const target = state.doc.shapes[targetIdx]!;
            const hitPt = guaranteedHitPoint(target);

            // Direct hit-test sanity on target shape itself.
            assert.equal(
              markupMod.hitTestShape(target, hitPt, hitPt, deterministicTextMeasurer),
              true,
              failMsg(HARNESS, iter, step, "guaranteed point failed hitTestShape", {
                input: { kind: target.kind, hitPt },
                expected: true,
                actual: false,
              }),
            );

            state = markupMod.startEraseGesture(state, pointerId, hitPt, deterministicTextMeasurer);
            assert.ok(state.gesture?.kind === "erase", failMsg(HARNESS, iter, step, "erase gesture did not start"));

            const visibleDuringErase = markupMod.getVisibleShapes(state);
            assert.equal(
              visibleDuringErase.length,
              state.doc.shapes.length - state.gesture.erasedIds.size,
              failMsg(HARNESS, iter, step, "getVisibleShapes count mismatch during erase"),
            );
            assert.ok(
              state.gesture.erasedIds.size >= 1,
              failMsg(HARNESS, iter, step, "eraser click on known shape hit zero shapes", {
                input: { targetKind: target.kind, hitPt },
              }),
            );

            // Optionally drag past MARKUP_ERASER_DRAG_THRESHOLD toward another shape.
            if (state.doc.shapes.length > 1 && chance(rng, 0.45)) {
              const other = state.doc.shapes[(targetIdx + 1) % state.doc.shapes.length]!;
              const otherPt = guaranteedHitPoint(other);
              const dragPt =
                Math.hypot(otherPt.x - hitPt.x, otherPt.y - hitPt.y) >= markupMod.MARKUP_ERASER_DRAG_THRESHOLD
                  ? otherPt
                  : { x: hitPt.x + 12, y: hitPt.y + 12 };
              state = markupMod.moveGesture(state, pointerId, dragPt, deterministicTextMeasurer);
            }

            if (chance(rng, 0.22)) {
              state = markupMod.cancelGesture(state, pointerId);
              assert.equal(
                markupMod.getVisibleShapes(state).length,
                modelIds.length,
                failMsg(HARNESS, iter, step, "canceling erase did not restore visible shapes"),
              );
            } else {
              const erasedIds = new Set(state.gesture.erasedIds);
              state = markupMod.endGesture(state, pointerId);
              const remainingIds = modelIds.filter((id) => !erasedIds.has(id));
              if (remainingIds.length !== modelIds.length) {
                pushCommit(remainingIds);
              }
            }
          } else {
            // Erase empty space far outside canvas -> zero shapes erased, history untouched.
            state = markupMod.startEraseGesture(
              state,
              pointerId,
              { x: -9000, y: -9000 },
              deterministicTextMeasurer,
            );
            state = markupMod.moveGesture(
              state,
              pointerId,
              { x: -8900, y: -8900 },
              deterministicTextMeasurer,
            );
            state = markupMod.endGesture(state, pointerId);
          }
        } else if (roll < 0.82) {
          // Undo via keyboard shortcut or direct API
          const editableCheck = markupMod.handleMarkupGlobalKeyDown(state, {
            key: "z",
            metaKey: isMac,
            ctrlKey: !isMac,
            isMac,
            isEditableTarget: true,
          });
          assert.equal(
            editableCheck.action,
            "ignore",
            failMsg(HARNESS, iter, step, "undo shortcut must be ignored in editable field"),
          );

          const res = markupMod.handleMarkupGlobalKeyDown(state, {
            key: "z",
            metaKey: isMac,
            ctrlKey: !isMac,
            isMac,
          });
          assert.equal(res.action, "undo", failMsg(HARNESS, iter, step, "Mod+Z did not resolve to undo"));
          state = res.nextState;
          if (modelPast.length > 0) {
            const prev = modelPast[modelPast.length - 1]!;
            modelPast = modelPast.slice(0, -1);
            modelFuture = [...modelFuture, [...modelIds]];
            modelIds = [...prev];
          }
        } else if (roll < 0.93) {
          // Redo via keyboard shortcut (Cmd+Shift+Z on macOS, Ctrl+Y or Ctrl+Shift+Z on Win/Linux)
          const useCtrlY = !isMac && chance(rng, 0.5);
          const res = markupMod.handleMarkupGlobalKeyDown(state, {
            key: useCtrlY ? "y" : "z",
            metaKey: isMac,
            ctrlKey: !isMac,
            shiftKey: !useCtrlY,
            isMac,
          });
          assert.equal(res.action, "redo", failMsg(HARNESS, iter, step, "redo shortcut did not resolve to redo"));
          state = res.nextState;
          if (modelFuture.length > 0) {
            const next = modelFuture[modelFuture.length - 1]!;
            modelFuture = modelFuture.slice(0, -1);
            modelPast = [...modelPast, [...modelIds]];
            modelIds = [...next];
          }
        } else {
          // Clear session
          const hadShapes = modelIds.length > 0;
          state = markupMod.clearSession(state);
          if (hadShapes) {
            pushCommit([]);
          }
        }

        assertMarkupModelSync(HARNESS, iter, step, state, modelIds, modelPast, modelFuture);
      }

      // Post-session invariants: arrow geometry, topmost hit-test stacking, DPR pixel budget, shape scaling, rendering balance, downscaled export.
      const degArrow = markupMod.computeArrowHead({ x: 50, y: 50 }, { x: 50, y: 50 }, 4);
      assert.equal(degArrow, null, failMsg(HARNESS, iter, "geom", "zero-length arrow must have null head"));
      const validArrow = markupMod.computeArrowHead({ x: 10, y: 20 }, { x: 110, y: 80 }, 4);
      assert.ok(validArrow !== null, failMsg(HARNESS, iter, "geom", "valid arrow missing head"));
      const expectedWing = markupMod.arrowHeadLength(4);
      const leftDist = Math.hypot(validArrow.left.x - validArrow.tip.x, validArrow.left.y - validArrow.tip.y);
      const rightDist = Math.hypot(validArrow.right.x - validArrow.tip.x, validArrow.right.y - validArrow.tip.y);
      assert.ok(
        Math.abs(leftDist - expectedWing) < 1e-6 && Math.abs(rightDist - expectedWing) < 1e-6,
        failMsg(HARNESS, iter, "geom", "arrow head wings distance mismatch", {
          expected: expectedWing,
          actual: { leftDist, rightDist },
        }),
      );

      if (iter % 25 === 0) {
        // Overlapping stack: findTopmostHitShape must always select the topmost (last) shape.
        const stackA: MarkupShape = { id: "bot", kind: "rect", color: "#ef4444", width: 4, from: { x: 40, y: 40 }, to: { x: 140, y: 140 } };
        const stackB: MarkupShape = { id: "top", kind: "rect", color: "#3b82f6", width: 4, from: { x: 40, y: 40 }, to: { x: 140, y: 140 } };
        const hitTop = markupMod.findTopmostHitShape([stackA, stackB], { x: 90, y: 40 }, deterministicTextMeasurer);
        assert.equal(hitTop?.id, "top", failMsg(HARNESS, iter, "stack", "findTopmostHitShape did not pick topmost overlapping shape"));
      }

      const maxPixels = randInt(rng, 250_000, 4_000_000);
      const dims = markupMod.computeCanvasDimensions(cssWidth, cssHeight, rawDpr, maxPixels);
      assert.ok(
        dims.width >= 1 && dims.height >= 1 && dims.width * dims.height <= maxPixels,
        failMsg(HARNESS, iter, "dims", "canvas dimensions violated pixel budget", {
          input: { cssWidth, cssHeight, rawDpr, maxPixels },
          expected: `width*height <= ${maxPixels}`,
          actual: dims,
        }),
      );

      for (const sh of state.doc.shapes) {
        const scaled = markupMod.scaleShape(sh, dims.scale);
        assert.equal(
          markupMod.isZeroSizeShape(scaled),
          markupMod.isZeroSizeShape(sh),
          failMsg(HARNESS, iter, "scale", "scaleShape altered zero-size invariant", {
            input: { kind: sh.kind, scale: dims.scale },
          }),
        );
      }

      if (iter % 10 === 0) {
        const canvas = createCountingCanvas2D();
        markupMod.renderShapes(canvas.ctx, state.doc.shapes);
        assert.equal(
          canvas.saves,
          canvas.restores,
          failMsg(HARNESS, iter, "render", "unbalanced Canvas2D save/restore", {
            expected: canvas.saves,
            actual: canvas.restores,
          }),
        );
        if (state.doc.shapes.length > 0) {
          assert.ok(
            canvas.draws >= state.doc.shapes.length,
            failMsg(HARNESS, iter, "render", "renderShapes emitted fewer draw ops than shapes", {
              expected: `>= ${state.doc.shapes.length}`,
              actual: canvas.draws,
            }),
          );
        }
      }

      const maxBytes = randInt(rng, 240, 2400);
      const bytesPerKiloPixel = randInt(rng, 1, 6);
      let firstFittingStep: number | null = null;
      const exported = await markupMod.selectDownscaledExport({
        cssWidth,
        cssHeight,
        outputScale: rawDpr,
        maxPixels,
        maxBytes,
        encodeAtScale(w, h, stepFactor) {
          const syntheticBytes = Math.max(12, Math.min(4000, Math.round(((w * h) / 1000) * bytesPerKiloPixel)));
          if (firstFittingStep === null && syntheticBytes <= maxBytes) {
            firstFittingStep = stepFactor;
          }
          const fullGroups = Math.floor(syntheticBytes / 3);
          const rem = syntheticBytes % 3;
          const b64Body =
            rem === 0
              ? "A".repeat(fullGroups * 4)
              : rem === 1
                ? `${"A".repeat(fullGroups * 4 + 2)}==`
                : `${"A".repeat(fullGroups * 4 + 3)}=`;
          const dataUrl = `data:image/png;base64,${b64Body}`;
          assert.equal(
            markupMod.estimateBase64Bytes(dataUrl),
            syntheticBytes,
            failMsg(HARNESS, iter, "b64", "estimateBase64Bytes padding mismatch"),
          );
          return dataUrl;
        },
      });

      assert.ok(
        exported.byteLength > 0 && exported.width >= 1 && exported.height >= 1,
        failMsg(HARNESS, iter, "export", "invalid downscaled export metrics", { actual: exported }),
      );
      assert.ok(
        exported.width * exported.height <= maxPixels,
        failMsg(HARNESS, iter, "export", "exported pixel count exceeded maxPixels", {
          input: { cssWidth, cssHeight, rawDpr, maxPixels },
          expected: `<= ${maxPixels}`,
          actual: exported.width * exported.height,
        }),
      );
      if (firstFittingStep !== null) {
        assert.ok(
          exported.byteLength <= maxBytes,
          failMsg(HARNESS, iter, "export", "exported bytes exceeded maxBytes when a fitting step existed", {
            input: { maxBytes, firstFittingStep },
            expected: `<= ${maxBytes}`,
            actual: exported.byteLength,
          }),
        );
        assert.equal(
          exported.stepFactor,
          firstFittingStep,
          failMsg(HARNESS, iter, "export", "did not select first fitting downscale step", {
            expected: firstFittingStep,
            actual: exported.stepFactor,
          }),
        );
      } else {
        assert.equal(
          exported.stepFactor,
          markupMod.MARKUP_DOWNSCALE_STEPS[markupMod.MARKUP_DOWNSCALE_STEPS.length - 1],
          failMsg(HARNESS, iter, "export", "did not fall back to smallest downscale step"),
        );
      }
    }

    assert.ok(totalSteps >= 80_000, `expected >= 80,000 markup steps, ran ${totalSteps}`);
    t.diagnostic(`seed=${BASE_SEED} harness=${HARNESS} scenarios=${SCENARIOS_PER_HARNESS} steps=${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 2 — SCEN-ANNOT-10K
  // -------------------------------------------------------------------------
  test("SCEN-ANNOT-10K: 10,000 DOM element grab + numbered pin annotation journeys", (t) => {
    const HARNESS = "SCEN-ANNOT-10K";
    const TAGS = ["button", "a", "div", "section", "header", "input", "nav", "article"] as const;
    const COMPONENTS = ["CheckoutCard > SubmitBtn", "HeaderNav > SearchBar", "ModalSheet > Confirm", ""] as const;
    const PATHS = ["/dashboard", "/settings/profile", "/billing/invoices", "/workspace/review"] as const;
    const UNSAFE_URLS = [
      "javascript:alert(1)",
      "data:text/html,<b>bad</b>",
      "vbscript:msgbox(1)",
      "blob:https://example.com/123",
    ] as const;

    let totalSteps = 0;

    function makeRawPayload(
      rng: () => number,
      url: string,
      idx: number,
      viewportW: number,
      viewportH: number,
      scrollX: number,
      scrollY: number,
      isFixed: boolean,
    ): Record<string, unknown> {
      const vx = randInt(rng, -40, viewportW + 40);
      const vy = randInt(rng, -40, viewportH + 40);
      const w = randInt(rng, 24, 320);
      const h = randInt(rng, 18, 180);
      const tag = pick(rng, TAGS);
      const comp = pick(rng, COMPONENTS);
      return {
        page: {
          url,
          title: `Page ${idx}`,
          viewportWidth: viewportW,
          viewportHeight: viewportH,
          scrollX,
          scrollY,
          capturedAt: `2026-12-02T10:00:${String(idx % 60).padStart(2, "0")}Z`,
        },
        target: {
          tagName: tag.toUpperCase(),
          selector: idx % 11 === 0 ? `#node-${idx}[data-lbl=\`raw\`] > ${tag}.item-${idx % 7}` : `#node-${idx} > ${tag}.item-${idx % 7}`,
          elementPath: `main > section > ${tag}#node-${idx}`,
          fullPath: `html > body > main > section > ${tag}#node-${idx}`,
          cssClasses: `pocket-btn idx-${idx}`,
          textSnippet: `Action item ${idx}`,
          selectedText: chance(rng, 0.3) ? `Selected ${idx}` : "",
          htmlSnippet: `<${tag} id="node-${idx}">Action ${idx}</${tag}>`,
          sourceFile: `src/components/Panel${idx % 5}.tsx:${20 + idx}`,
          reactComponents: comp,
          nearbyElements: [`span.badge-${idx}`, `p.hint-${idx}`],
          isFixed,
          attributes: {
            id: `node-${idx}`,
            href: `https://app.example.com/go/${idx}?token=tok_attr_${idx}&safe=1#frag`,
            title: `access_token=secret_attr_${idx}`,
            "aria-label": `Element ${idx}`,
            onclick: "evil()",
            "data-private": "drop-me",
          },
          accessibility: {
            role: tag === "button" ? "button" : "region",
            accessibleName: `Label ${idx}`,
          },
          rectViewport: { x: vx, y: vy, width: w, height: h },
          rectPage: {
            x: isFixed ? vx : vx + scrollX,
            y: isFixed ? vy : vy + scrollY,
            width: w,
            height: h,
          },
          computedStyles: {
            display: chance(rng, 0.5) ? "flex" : "inline",
            position: isFixed ? "fixed" : "static",
            backgroundColor: chance(rng, 0.5) ? "rgba(0, 0, 0, 0)" : "rgb(255, 240, 246)",
            color: "rgb(24, 24, 27)",
          },
        },
        nearbyText: [`Heading ${idx}`, `Caption ${idx}`],
        ancestorPath: ["main", "section", `div.card-${idx % 3}`],
        screenshot: chance(rng, 0.5)
          ? { dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", width: w, height: h }
          : null,
      };
    }

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(2, iter);
      const pageA = `tab-a-${iter}`;
      const pageB = `tab-b-${iter}`;
      const pathA = pick(rng, PATHS);
      const pathB = PATHS[(PATHS.indexOf(pathA) + 1) % PATHS.length]!;
      const secretTok = `tok_sim_${iter}`;
      const secretCode = `code_sim_${iter}`;
      const urlA = `https://app.example.com${pathA}?token=${secretTok}&code=${secretCode}&safe=1#sec-${iter % 9}`;
      const urlAAlt = `https://app.example.com${pathA}?tab=detail&token=other_${iter}#top`;
      const urlB = `https://app.example.com${pathB}?api_key=key_sim_${iter}#b`;

      // Step 0: URL sanitization & unsafe scheme rejection
      totalSteps += 1;
      const sanitizedA = annotMod.sanitizeAnnotationUrl(urlA);
      assert.equal(
        sanitizedA,
        `https://app.example.com${pathA}`,
        failMsg(HARNESS, iter, 0, "sanitizeAnnotationUrl failed to strip query/hash", {
          input: urlA,
          expected: `https://app.example.com${pathA}`,
          actual: sanitizedA,
        }),
      );
      assert.equal(
        annotMod.sanitizeAnnotationUrl(sanitizedA),
        sanitizedA,
        failMsg(HARNESS, iter, 0, "sanitizeAnnotationUrl not idempotent"),
      );
      assert.equal(
        annotMod.sanitizeAnnotationUrl(pick(rng, UNSAFE_URLS)),
        "",
        failMsg(HARNESS, iter, 0, "unsafe URL scheme was not rejected"),
      );
      assert.equal(
        annotMod.urlsMatchIgnoringQueryAndHash(urlA, urlAAlt),
        true,
        failMsg(HARNESS, iter, 0, "same-path URLs with different query/hash must match"),
      );
      assert.equal(
        annotMod.urlsMatchIgnoringQueryAndHash(urlA, urlB),
        false,
        failMsg(HARNESS, iter, 0, "different paths must not match"),
      );

      // Step 1: Grab mode state machine journey
      totalSteps += 1;
      const vpW = randInt(rng, 375, 1920);
      const vpH = randInt(rng, 560, 1200);
      const initScrollX = randInt(rng, 0, 400);
      const initScrollY = randInt(rng, 0, 2400);
      const firstSanitized = annotMod.sanitizeElementGrabPayload(
        makeRawPayload(rng, urlA, 1, vpW, vpH, initScrollX, initScrollY, chance(rng, 0.3)),
      );
      assert.ok(firstSanitized !== null, failMsg(HARNESS, iter, 1, "valid payload returned null"));
      assert.equal(
        firstSanitized.page.sanitizedUrl,
        sanitizedA,
        failMsg(HARNESS, iter, 1, "payload page URL not sanitized"),
      );
      assert.equal(
        firstSanitized.target.attributes.title,
        "[redacted]",
        failMsg(HARNESS, iter, 1, "sensitive attribute value was not redacted"),
      );
      assert.equal(
        "onclick" in firstSanitized.target.attributes || "data-private" in firstSanitized.target.attributes,
        false,
        failMsg(HARNESS, iter, 1, "disallowed attributes leaked through sanitizer"),
      );
      assert.ok(
        !firstSanitized.target.attributes.href!.includes("tok_attr_"),
        failMsg(HARNESS, iter, 1, "secret query parameter leaked in href attribute"),
      );

      let grab = annotMod.createGrabModeState();
      grab = annotMod.transitionGrabMode(grab, { type: "toggle", intent: "copy" }).state;
      assert.equal(grab.status, "armed", failMsg(HARNESS, iter, 1, "toggle copy did not arm grab mode"));
      const ctxPick = annotMod.transitionGrabMode(grab, {
        type: "picked",
        payload: firstSanitized,
        viaContextMenu: true,
      });
      assert.equal(ctxPick.effect, "open-context-menu", failMsg(HARNESS, iter, 1, "context menu pick mismatch"));
      grab = ctxPick.state;
      const escCtx = annotMod.transitionGrabMode(grab, { type: "shortcut", key: "Escape" });
      assert.equal(escCtx.state.status, "armed", failMsg(HARNESS, iter, 1, "Escape from context menu should re-arm"));
      grab = escCtx.state;
      const keyC = annotMod.transitionGrabMode(grab, {
        type: "shortcut",
        key: "c",
        hoveredPayload: firstSanitized,
      });
      assert.equal(keyC.effect, "copy-context", failMsg(HARNESS, iter, 1, "C shortcut did not trigger copy-context"));
      const keyS = annotMod.transitionGrabMode(keyC.state, {
        type: "shortcut",
        key: "s",
        hoveredPayload: firstSanitized,
      });
      assert.equal(keyS.effect, "copy-screenshot", failMsg(HARNESS, iter, 1, "S shortcut did not trigger copy-screenshot"));

      // Switch to annotate intent: C/S shortcuts must be suppressed while annotating.
      grab = annotMod.transitionGrabMode(keyS.state, { type: "toggle", intent: "annotate" }).state;
      assert.equal(grab.intent, "annotate", failMsg(HARNESS, iter, 1, "failed switching to annotate intent"));
      const pickedAnn = annotMod.transitionGrabMode(grab, { type: "picked", payload: firstSanitized });
      assert.equal(
        pickedAnn.effect,
        "open-annotation-popover",
        failMsg(HARNESS, iter, 1, "annotate pick did not open popover"),
      );
      const suppressedC = annotMod.transitionGrabMode(pickedAnn.state, {
        type: "shortcut",
        key: "c",
        hoveredPayload: firstSanitized,
      });
      assert.equal(suppressedC.effect, "none", failMsg(HARNESS, iter, 1, "C shortcut leaked in annotate mode"));
      grab = annotMod.transitionGrabMode(pickedAnn.state, { type: "commit-annotation" }).state;
      assert.equal(grab.status, "armed", failMsg(HARNESS, iter, 1, "commit-annotation did not return to armed"));

      // Step 2: Populate pageB (isolation control) and pageA (up to & occasionally past limit)
      let store = annotMod.createAnnotationStoreState();
      const countB = randInt(rng, 1, 3);
      for (let b = 0; b < countB; b += 1) {
        totalSteps += 1;
        const pB = annotMod.sanitizeElementGrabPayload(
          makeRawPayload(rng, urlB, 100 + b, vpW, vpH, 0, b * 120, b === 0),
        )!;
        const resB = annotMod.addPageAnnotation(store, {
          id: `ann-b-${iter}-${b}`,
          browserPageId: pageB,
          comment: `Tab B note ${b}`,
          intent: b % 2 === 0 ? "change" : "question",
          createdAt: `2026-12-02T10:01:0${b}Z`,
          payload: pB,
        });
        assert.equal(resB.ok, true, failMsg(HARNESS, iter, 2, "failed adding pageB annotation"));
        store = resB.state;
      }
      const pageBSnapshot = JSON.stringify(annotMod.getPageAnnotations(store, pageB));

      // Empty comment must always fail cleanly without mutating state.
      totalSteps += 1;
      const emptyRes = annotMod.addPageAnnotation(store, {
        id: `ann-empty-${iter}`,
        browserPageId: pageA,
        comment: "   ",
        intent: "change",
        createdAt: "2026-12-02T10:02:00Z",
        payload: firstSanitized,
      });
      assert.equal(emptyRes.ok, false, failMsg(HARNESS, iter, 2, "empty comment must be rejected"));
      assert.equal(emptyRes.reason, "empty-comment", failMsg(HARNESS, iter, 2, "wrong reason for empty comment"));

      // Hit maxPerPage limit on 10% of iterations (1,000 full saturation tests), 3..7 on remaining 9,000.
      const hitLimit = iter % 10 === 0;
      const countA = hitLimit ? annotMod.ANNOTATION_LIMITS.annotationsMaxPerPage : randInt(rng, 3, 7);
      const payloadsA: ElementGrabPayload[] = [];
      for (let a = 0; a < countA; a += 1) {
        totalSteps += 1;
        const pA =
          a === 0
            ? firstSanitized
            : annotMod.sanitizeElementGrabPayload(
                makeRawPayload(rng, urlA, a + 1, vpW, vpH, initScrollX, initScrollY, a % 3 === 0),
              )!;
        payloadsA.push(pA);
        const intent: AnnotationIntent = a % 2 === 0 ? "change" : "question";
        const resA = annotMod.addPageAnnotation(store, {
          id: `ann-a-${iter}-${a}`,
          browserPageId: pageA,
          comment: `Adjust spacing item ${a} by ${a + 4}px`,
          intent,
          createdAt: `2026-12-02T10:03:${String(a).padStart(2, "0")}Z`,
          payload: pA,
          imagePaths: a % 3 === 0 ? [`/tmp/ref-${iter}-${a}.png`] : [],
        });
        assert.equal(resA.ok, true, failMsg(HARNESS, iter, `add-${a}`, "addPageAnnotation failed unexpectedly"));
        assert.equal(
          resA.annotation?.payload.screenshot,
          null,
          failMsg(HARNESS, iter, `add-${a}`, "stored annotation must drop raw screenshot dataUrl"),
        );
        store = resA.state;
      }

      if (hitLimit) {
        totalSteps += 1;
        assert.equal(
          annotMod.isPageAnnotationLimitReached(store, pageA),
          true,
          failMsg(HARNESS, iter, "limit", "limit flag false at annotationsMaxPerPage"),
        );
        const overflow = annotMod.addPageAnnotation(store, {
          id: `ann-overflow-${iter}`,
          browserPageId: pageA,
          comment: "Over capacity",
          intent: "question",
          createdAt: "2026-12-02T10:04:00Z",
          payload: firstSanitized,
        });
        assert.equal(overflow.ok, false, failMsg(HARNESS, iter, "limit", "allowed adding past annotationsMaxPerPage"));
        assert.equal(overflow.reason, "limit-reached", failMsg(HARNESS, iter, "limit", "wrong overflow reason"));
      }

      // Step 3: Edit an annotation & delete an arbitrary middle pin
      totalSteps += 1;
      const listBeforeEdit = annotMod.getPageAnnotations(store, pageA);
      const editTarget = listBeforeEdit[randInt(rng, 0, listBeforeEdit.length - 1)]!;
      const updatedComment = `Updated feedback iter-${iter}`;
      const updatedIntent: AnnotationIntent = editTarget.intent === "change" ? "question" : "change";
      store = annotMod.updatePageAnnotation(store, pageA, editTarget.id, {
        comment: updatedComment,
        intent: updatedIntent,
        imagePaths: [`/tmp/updated-${iter}.png`],
      });
      // Whitespace-only comment update must retain existing comment.
      store = annotMod.updatePageAnnotation(store, pageA, editTarget.id, { comment: "   " });
      const editedRec = annotMod.getPageAnnotations(store, pageA).find((x) => x.id === editTarget.id)!;
      assert.equal(editedRec.comment, updatedComment, failMsg(HARNESS, iter, "edit", "comment edit did not persist"));
      assert.equal(editedRec.intent, updatedIntent, failMsg(HARNESS, iter, "edit", "intent edit did not persist"));

      totalSteps += 1;
      const listBeforeDel = annotMod.getPageAnnotations(store, pageA);
      const delIdx = randInt(rng, 1, listBeforeDel.length - 1);
      const delId = listBeforeDel[delIdx]!.id;
      store = annotMod.deletePageAnnotation(store, pageA, delId);
      const afterDel = annotMod.getPageAnnotations(store, pageA);
      assert.equal(
        afterDel.length,
        listBeforeDel.length - 1,
        failMsg(HARNESS, iter, "delete", "middle pin delete count mismatch"),
      );
      assert.equal(
        afterDel.some((x) => x.id === delId),
        false,
        failMsg(HARNESS, iter, "delete", "deleted pin still present"),
      );

      // Multi-tab isolation check
      assert.equal(
        JSON.stringify(annotMod.getPageAnnotations(store, pageB)),
        pageBSnapshot,
        failMsg(HARNESS, iter, "isolation", "pageA edits mutated pageB annotations"),
      );

      // Step 4: Contiguous 1..N pin numbering & bridge payload
      totalSteps += 1;
      const pins = annotMod.buildAnnotationPinMarkers(afterDel, urlAAlt);
      assert.equal(
        pins.length,
        afterDel.length,
        failMsg(HARNESS, iter, "pins", "pin count did not match pageA annotations across query/hash navigation"),
      );
      for (let k = 0; k < pins.length; k += 1) {
        assert.equal(pins[k]!.index, k, failMsg(HARNESS, iter, "pins", "pin index gap"));
        assert.equal(pins[k]!.badge, k + 1, failMsg(HARNESS, iter, "pins", "pin badge not 1..N contiguous"));
      }
      const bridgeToken = `tok_bridge_${String(iter).padStart(8, "0")}`;
      assert.equal(
        annotMod.isValidViewportBridgeToken(bridgeToken),
        true,
        failMsg(HARNESS, iter, "bridge", "valid viewport token rejected"),
      );
      const inactiveBridge = annotMod.buildAnnotationMarkerBridgePayload({
        annotations: afterDel,
        currentDocumentUrl: urlAAlt,
        pendingPayload: null,
        surfaceActive: false,
        token: bridgeToken,
      });
      assert.equal(inactiveBridge.enabled, false, failMsg(HARNESS, iter, "bridge", "inactive surface enabled bridge"));
      assert.equal(inactiveBridge.markers.length, 0, failMsg(HARNESS, iter, "bridge", "inactive surface emitted pins"));

      // Step 5: Scroll/resize viewport state & anchor clamping
      totalSteps += 1;
      const nextScrollX = randInt(rng, 0, 800);
      const nextScrollY = randInt(rng, 0, 4000);
      const bridgeMsg = `${annotMod.ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${bridgeToken}:${JSON.stringify({
        scrollX: nextScrollX,
        scrollY: nextScrollY,
        viewportWidth: vpW,
      })}`;
      const parsedSnap = annotMod.parseAnnotationViewportMessage(bridgeMsg, bridgeToken);
      assert.ok(parsedSnap !== null, failMsg(HARNESS, iter, "viewport", "valid viewport bridge message failed parse"));
      assert.equal(
        annotMod.parseAnnotationViewportMessage(bridgeMsg, "wrong_token_0123456789"),
        null,
        failMsg(HARNESS, iter, "viewport", "wrong token accepted"),
      );

      let vpState: OverlayViewportState = { scrollX: initScrollX, scrollY: initScrollY, version: 0 };
      vpState = annotMod.mergeOverlayViewportState(vpState, parsedSnap);
      assert.equal(vpState.version, 1, failMsg(HARNESS, iter, "viewport", "first merge must set version=1"));
      const vpStateSame = annotMod.mergeOverlayViewportState(vpState, parsedSnap);
      assert.equal(vpStateSame, vpState, failMsg(HARNESS, iter, "viewport", "identical merge must be a no-op"));

      const containerRect: AnnotationRect = { x: 0, y: 0, width: randInt(rng, 320, 1920), height: randInt(rng, 300, 1200) };
      const webviewRect: AnnotationRect = {
        x: randInt(rng, 0, 40),
        y: randInt(rng, 0, 60),
        width: Math.max(200, containerRect.width - 40),
        height: Math.max(200, containerRect.height - 60),
      };
      const sampleAnn = afterDel[0]!;
      const resolvedTarget = annotMod.resolveTargetViewportRect(sampleAnn.payload, vpState);
      if (sampleAnn.payload.target.isFixed) {
        assert.deepEqual(
          resolvedTarget,
          sampleAnn.payload.target.rectViewport,
          failMsg(HARNESS, iter, "viewport", "fixed element shifted with scroll"),
        );
      } else {
        assert.equal(
          resolvedTarget.y,
          sampleAnn.payload.target.rectPage.y - nextScrollY,
          failMsg(HARNESS, iter, "viewport", "non-fixed element did not adjust by scrollY"),
        );
      }

      const anchor = annotMod.resolveAnnotationAnchor({
        payload: sampleAnn.payload,
        containerRect,
        webviewRect,
        viewport: vpState,
        popoverHeight: 240,
        popoverWidth: 352,
      });
      const maxX = Math.max(12, containerRect.width - 12);
      const maxY = Math.max(12, containerRect.height - 12);
      assert.ok(
        Number.isFinite(anchor.x) &&
          Number.isFinite(anchor.y) &&
          anchor.x >= 12 &&
          anchor.x <= maxX &&
          anchor.y >= 12 &&
          anchor.y <= maxY,
        failMsg(HARNESS, iter, "anchor", "annotation anchor escaped viewport bounds", {
          input: { containerRect, webviewRect, vpState },
          expected: { minX: 12, maxX, minY: 12, maxY },
          actual: anchor,
        }),
      );

      // Step 6: Markdown prompt generation, secret hygiene & delivery removal
      totalSteps += 1;
      const md = annotMod.formatAnnotationsMarkdown(afterDel, { includeDiagnostics: iter % 2 === 0 });
      assert.ok(!md.includes(secretTok) && !md.includes(secretCode), failMsg(HARNESS, iter, "markdown", "secret leaked in Markdown"));
      for (let k = 0; k < afterDel.length; k += 1) {
        const ann = afterDel[k]!;
        assert.ok(md.includes(`### ${k + 1}. `), failMsg(HARNESS, iter, "markdown", `missing heading ### ${k + 1}.`));
        assert.ok(md.includes(ann.comment), failMsg(HARNESS, iter, "markdown", "comment missing from Markdown"));
        assert.ok(md.includes(ann.payload.target.selector), failMsg(HARNESS, iter, "markdown", "selector missing from Markdown"));
        assert.ok(md.includes(`**Intent:** ${ann.intent}`), failMsg(HARNESS, iter, "markdown", "intent missing from Markdown"));
      }
      const grabCtx = annotMod.formatGrabContext(firstSanitized);
      assert.ok(
        grabCtx.includes(sanitizedA) && !grabCtx.includes(secretTok),
        failMsg(HARNESS, iter, "grabContext", "formatGrabContext leaked secret or omitted sanitized URL"),
      );

      // Multi-page Markdown formatting across pageA + pageB every 20th iteration
      if (iter % 20 === 0) {
        const combinedAnns = [...afterDel, ...annotMod.getPageAnnotations(store, pageB)];
        const multiMd = annotMod.formatAnnotationsMarkdown(combinedAnns, { includeDiagnostics: false });
        assert.ok(
          multiMd.includes("## Design Feedback across pages"),
          failMsg(HARNESS, iter, "multi-md", "missing multi-page header in formatAnnotationsMarkdown"),
        );
        assert.ok(
          multiMd.includes(`### ${combinedAnns.length}. `),
          failMsg(HARNESS, iter, "multi-md", "non-contiguous numbering across multi-page Markdown"),
        );
      }

      // Deliver a subset and verify exact removal & renumbering.
      totalSteps += 1;
      const deliverCount = randInt(rng, 1, afterDel.length);
      const deliveredIds = afterDel.slice(0, deliverCount).map((x) => x.id);
      store = annotMod.removeDeliveredAnnotations(store, pageA, deliveredIds);
      const remaining = annotMod.getPageAnnotations(store, pageA);
      assert.equal(
        remaining.length,
        afterDel.length - deliverCount,
        failMsg(HARNESS, iter, "deliver", "removeDeliveredAnnotations count mismatch"),
      );
      const remainingPins = annotMod.buildAnnotationPinMarkers(remaining, urlAAlt);
      for (let k = 0; k < remainingPins.length; k += 1) {
        assert.equal(remainingPins[k]!.badge, k + 1, failMsg(HARNESS, iter, "deliver", "post-delivery pins not contiguous 1..M"));
      }
      assert.equal(
        JSON.stringify(annotMod.getPageAnnotations(store, pageB)),
        pageBSnapshot,
        failMsg(HARNESS, iter, "deliver", "delivery on pageA mutated pageB"),
      );

      // Clear pageA completely and confirm pageB still survives untouched.
      store = annotMod.clearPageAnnotations(store, pageA);
      assert.equal(
        annotMod.getPageAnnotations(store, pageA).length,
        0,
        failMsg(HARNESS, iter, "clear", "clearPageAnnotations did not empty pageA"),
      );
      assert.equal(
        JSON.stringify(annotMod.getPageAnnotations(store, pageB)),
        pageBSnapshot,
        failMsg(HARNESS, iter, "clear", "clearPageAnnotations on pageA mutated pageB"),
      );
    }

    assert.ok(totalSteps >= 100_000, `expected >= 100,000 annotation steps, ran ${totalSteps}`);
    t.diagnostic(`seed=${BASE_SEED} harness=${HARNESS} scenarios=${SCENARIOS_PER_HARNESS} steps=${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 3 — SCEN-COOKIE-10K
  // -------------------------------------------------------------------------
  test("SCEN-COOKIE-10K: 10,000 full multi-domain cookie import scenarios", async (t) => {
    const HARNESS = "SCEN-COOKIE-10K";
    const BROWSERS = [
      "chrome:Default",
      "edge:Profile 1",
      "arc:Default",
      "brave:Default",
      "firefox:default-release",
      "safari:default",
    ] as const;
    const BROWSER_LABELS = [
      "Google Chrome",
      "Microsoft Edge",
      "Arc",
      "Brave",
      "Firefox",
      "Safari",
    ] as const;
    const SAME_SITES = ["Strict", "Lax", "None", undefined] as const;
    const ROOT_ZONES = [
      "example.com",
      "example.org",
      "example.net",
      "docs.example.com",
      "shop.example.org",
      "media.example.net",
      "auth.example.com",
      "api.example.org",
    ] as const;
    const PATH_CHOICES = ["/", "/app", "/api/v1", "account/profile"] as const;

    const nowSec = Math.floor(Date.now() / 1000);
    const prevWindow = simGlobal.window;
    const prevInvoke = simGlobal.__hpSimTauriInvoke;
    simGlobal.window = { __TAURI_INTERNALS__: {} };

    let totalSteps = 0;
    let totalCookiesProcessed = 0;

    try {
      for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
        const rng = deriveIterRng(3, iter);

        // Domain distribution: 1..80 distinct domains (weighted toward 2..12 for speed, bursts up to 80 & >200 cookies for multi-chunk!)
        const multiChunkBurst = iter % 200 === 0;
        const domainCount = multiChunkBurst
          ? randInt(rng, 55, 80)
          : iter % 40 === 0
            ? randInt(rng, 35, 75)
            : iter % 10 === 0
              ? randInt(rng, 14, 34)
              : randInt(rng, 1, 10);

        const domains: string[] = [];
        for (let d = 0; d < domainCount; d += 1) {
          const zone = ROOT_ZONES[d % ROOT_ZONES.length]!;
          const sub = d < ROOT_ZONES.length ? zone : `s${d}.${zone}`;
          domains.push(sub);
        }

        const cookies: ProtoCookieInput[] = [];
        const expectedValidDomains = new Set<string>();
        let expectedApplied = 0;
        let expectedRejected = 0;
        let expectedExpired = 0;
        let canarySecret = "";

        for (let d = 0; d < domainCount; d += 1) {
          const dom = domains[d]!;
          const perDom = multiChunkBurst ? 4 : d < 4 ? randInt(rng, 1, 3) : 1;
          for (let c = 0; c < perDom; c += 1) {
            totalSteps += 1;
            const roll = rng();
            const isHostPrefix = roll < 0.08;
            const isSecurePrefix = !isHostPrefix && roll < 0.16;
            const nameBase = isHostPrefix
              ? `__Host-sid_${d}_${c}`
              : isSecurePrefix
                ? `__Secure-tok_${d}_${c}`
                : `ck_${d}_${c}`;
            const val = `v_${iter}_${d}_${c}_${chance(rng, 0.25) ? "中文=a/b+c" : "ok_val"}`;
            if (!canarySecret) canarySecret = val;

            const isExpired = chance(rng, 0.12);
            const isSession = !isExpired && chance(rng, 0.3);
            const expires = isExpired
              ? nowSec - randInt(rng, 120, 86_400 * 14)
              : isSession
                ? chance(rng, 0.5)
                  ? 0
                  : undefined
                : nowSec + randInt(rng, 7200, 86_400 * 180);

            const sameSite = pick(rng, SAME_SITES);
            const secure = isHostPrefix || isSecurePrefix || chance(rng, 0.55);
            const useDotDomain = chance(rng, 0.5);
            const useUrlOnly = !isHostPrefix && chance(rng, 0.18);
            const path = pick(rng, PATH_CHOICES);
            const partitionKey = chance(rng, 0.15)
              ? { topLevelSite: `https://${dom}`, hasCrossSiteAncestor: chance(rng, 0.4) }
              : undefined;

            const cookie: ProtoCookieInput = {
              name: nameBase,
              value: val,
              ...(useUrlOnly
                ? { url: `${secure ? "https" : "http"}://${dom}/login` }
                : { domain: useDotDomain ? `.${dom}` : dom }),
              path,
              secure,
              httpOnly: chance(rng, 0.5),
              ...(sameSite ? { sameSite } : {}),
              ...(expires !== undefined ? { expires } : {}),
              ...(partitionKey ? { partitionKey } : {}),
            };

            cookies.push(cookie);
            if (isExpired) {
              expectedExpired += 1;
            } else {
              expectedApplied += 1;
              expectedValidDomains.add(dom.toLowerCase());
            }
          }
        }

        // Inject 0..2 malformed cookies (control char in value or missing name/domain) to test batch fault isolation!
        const injectedFaults = chance(rng, 0.55) ? randInt(rng, 1, 2) : 0;
        for (let f = 0; f < injectedFaults; f += 1) {
          totalSteps += 1;
          const faultKind = f % 3;
          if (faultKind === 0) {
            // Passes pre-check, rejected by Chromium Storage.setCookies -> exercises binary split isolation!
            cookies.push({
              name: `bad_ctrl_${f}`,
              value: `bad\r\nval_${iter}`,
              domain: domains[0]!,
              path: "/",
              secure: true,
            });
          } else if (faultKind === 1) {
            // Missing name -> rejected in pre-check
            cookies.push({
              name: "   ",
              value: `v_noname_${iter}`,
              domain: domains[0]!,
            });
          } else {
            // Missing both domain and url -> rejected in pre-check
            cookies.push({
              name: `bad_nodom_${f}`,
              value: `v_nodom_${iter}`,
            });
          }
          expectedRejected += 1;
        }

        // Inject duplicate key on same domain with different path (both must apply cleanly!)
        if (chance(rng, 0.25) && domains.length > 0) {
          totalSteps += 1;
          const dupDom = domains[0]!;
          cookies.push({
            name: "dup_key",
            value: `dup_a_${iter}`,
            domain: dupDom,
            path: "/a",
            secure: true,
            expires: nowSec + 86_400,
          });
          cookies.push({
            name: "dup_key",
            value: `dup_b_${iter}`,
            domain: dupDom,
            path: "/b",
            secure: true,
            expires: nowSec + 86_400,
          });
          expectedApplied += 2;
          expectedValidDomains.add(dupDom.toLowerCase());
        }

        totalCookiesProcessed += cookies.length;

        // 1. Run REAL `CdpSession.setCookies` with isolated browserContextId against Chromium-accurate backend
        const ctxId = `sim-ctx-${iter}`;
        const backend = new SimChromiumCookieBackend(nowSec);
        const sess = new CdpSession(`portal-${iter}`, `target-${iter}`, "https://example.com/", ctxId);
        (
          sess as unknown as {
            cdp: (m: string, p: Record<string, unknown>, t?: number) => Promise<Record<string, unknown>>;
          }
        ).cdp = (method, params) => backend.handleCdp(method, params);

        const cdpRes = await sess.setCookies(cookies);
        assert.equal(
          cdpRes.applied,
          expectedApplied,
          failMsg(HARNESS, iter, "cdp-applied", "applied cookie count mismatch (silent drop or fault abort)", {
            input: { domainCount, total: cookies.length, injectedFaults },
            expected: expectedApplied,
            actual: cdpRes.applied,
          }),
        );
        assert.equal(
          cdpRes.rejected,
          expectedRejected,
          failMsg(HARNESS, iter, "cdp-rejected", "rejected cookie count mismatch", {
            expected: expectedRejected,
            actual: cdpRes.rejected,
          }),
        );
        assert.equal(
          cdpRes.applied + cdpRes.rejected + expectedExpired,
          cookies.length,
          failMsg(HARNESS, iter, "cdp-accounting", "applied + rejected + expired != total input cookies", {
            expected: cookies.length,
            actual: cdpRes.applied + cdpRes.rejected + expectedExpired,
          }),
        );
        assert.equal(
          cdpRes.domains,
          expectedValidDomains.size,
          failMsg(HARNESS, iter, "cdp-domains", "distinct imported domain count mismatch (domain dropped!)", {
            expected: expectedValidDomains.size,
            actual: cdpRes.domains,
          }),
        );
        assert.equal(
          backend.networkFallbackCalls,
          0,
          failMsg(HARNESS, iter, "cdp-isolation", "isolated context fell back to Network.setCookie(s)!"),
        );
        // Verify cross-space isolation: an unrelated browserContextId MUST have zero leaked cookies!
        assert.equal(
          backend.jarByContext.get(`other-ctx-${iter}`)?.size ?? 0,
          0,
          failMsg(HARNESS, iter, "cdp-space-isolation", "cookies leaked into sibling browserContextId"),
        );
        assert.equal(
          backend.jarByContext.get("default")?.size ?? 0,
          0,
          failMsg(HARNESS, iter, "cdp-default-isolation", "isolated context cookies leaked into default jar"),
        );

        // 2. Secret scrubbing invariant (`scrubCookieValuesFromText`)
        if (canarySecret.length >= 3) {
          const rawErr = `CDP error while setting cookie value=${canarySecret} encoded=${encodeURIComponent(canarySecret)}`;
          const scrubbed = scrubCookieValuesFromText(rawErr, cookies);
          assert.equal(
            scrubbed.includes(canarySecret),
            false,
            failMsg(HARNESS, iter, "scrub", "plaintext cookie value leaked through scrubCookieValuesFromText", {
              actual: scrubbed,
            }),
          );
        }

        // 3. Real bridge full-import request normalization (`importCookies` / `importCookiesToCef` / `injectCookiesToLocalCdpSpace`)
        const sourceIdx = iter % BROWSERS.length;
        const sourceId = BROWSERS[sourceIdx]!;
        const sourceLabel = BROWSER_LABELS[sourceIdx]!;
        const appBound = chance(rng, 0.2) ? randInt(rng, 1, 5) : 0;
        const sessionSkipped = chance(rng, 0.2) ? randInt(rng, 1, 4) : 0;
        const noteText = chance(rng, 0.15) ? "部分站点需重新登录" : undefined;

        let lastInvoke: { cmd: string; args?: Record<string, unknown> } | null = null;
        simGlobal.__hpSimTauriInvoke = async (cmd, args) => {
          lastInvoke = { cmd, args };
          return {
            imported: cdpRes.applied,
            expired: expectedExpired,
            session: sessionSkipped,
            appBound,
            failed: cdpRes.rejected,
            domains: cdpRes.domains,
            ...(noteText ? { note: noteText } : {}),
          };
        };

        const bridgeMode = iter % 4;
        const requestedDomains =
          bridgeMode === 0 ? undefined : bridgeMode === 1 ? [] : bridgeMode === 2 ? ["  "] : ["*"];
        let bridgeRes: CookieImportResult;
        if (bridgeMode === 0) {
          bridgeRes = await bridgeMod.importCookies({ sourceId, domains: requestedDomains });
        } else if (bridgeMode === 1) {
          bridgeRes = await bridgeMod.importCookiesToCef({ sourceId, domains: requestedDomains });
        } else if (bridgeMode === 2) {
          bridgeRes = await bridgeMod.injectCookiesToLocalCdpSpace({
            sourceId,
            domains: requestedDomains,
            spaceId: `sp-${iter}`,
            sourceLabel,
          });
        } else {
          bridgeRes = await bridgeMod.importCookies({ file: true, path: `/tmp/cookies-${iter}.json` });
        }

        assert.ok(lastInvoke !== null, failMsg(HARNESS, iter, "bridge", "Tauri invoke was not called"));
        if (bridgeMode !== 3) {
          assert.deepEqual(
            (lastInvoke as { cmd: string; args?: Record<string, unknown> }).args?.domains,
            ["*"],
            failMsg(HARNESS, iter, "bridge", "full-import request did not normalize domains to ['*']", {
              input: requestedDomains,
              expected: ["*"],
              actual: (lastInvoke as { cmd: string; args?: Record<string, unknown> }).args?.domains,
            }),
          );
          assert.equal(
            (lastInvoke as { cmd: string; args?: Record<string, unknown> }).args?.includeSession,
            true,
            failMsg(HARNESS, iter, "bridge", "default includeSession must be true"),
          );
        }

        const expectedSkipped = expectedExpired + sessionSkipped + appBound + cdpRes.rejected;
        assert.equal(
          bridgeRes.imported,
          cdpRes.applied,
          failMsg(HARNESS, iter, "bridge-res", "bridge imported count mismatch"),
        );
        assert.equal(
          bridgeRes.skipped,
          expectedSkipped,
          failMsg(HARNESS, iter, "bridge-res", "bridge skipped accounting mismatch", {
            expected: expectedSkipped,
            actual: bridgeRes.skipped,
          }),
        );
        assert.equal(
          bridgeRes.domainCount,
          cdpRes.domains,
          failMsg(HARNESS, iter, "bridge-res", "bridge domainCount lost under wildcard full import", {
            expected: cdpRes.domains,
            actual: bridgeRes.domainCount,
          }),
        );

        // 4. Real UI summary formatting (`describeImport` from `CookieImport.tsx`)
        const described = cookieUiMod.describeImport(bridgeRes, sourceLabel);
        assert.ok(
          described.summary.includes(sourceLabel) &&
            described.summary.includes(`${bridgeRes.imported} 个 Cookie`) &&
            described.summary.includes(`${cdpRes.domains} 个站点`),
          failMsg(HARNESS, iter, "describeImport", "summary missing source, imported count, or domain count", {
            input: bridgeRes,
            actual: described.summary,
          }),
        );
        if (expectedSkipped > 0) {
          assert.ok(
            described.summary.includes(`跳过 ${expectedSkipped} 个`),
            failMsg(HARNESS, iter, "describeImport", "summary missing skipped count", {
              expected: `跳过 ${expectedSkipped} 个`,
              actual: described.summary,
            }),
          );
        } else {
          assert.equal(
            described.summary.includes("跳过"),
            false,
            failMsg(HARNESS, iter, "describeImport", "summary mentioned skipped when skipped === 0", {
              actual: described.summary,
            }),
          );
        }
        const expectedNotesCount =
          (appBound > 0 ? 1 : 0) +
          (sessionSkipped > 0 ? 1 : 0) +
          (expectedExpired > 0 ? 1 : 0) +
          (cdpRes.rejected > 0 ? 1 : 0) +
          (noteText ? 1 : 0);
        assert.equal(
          described.notes.length,
          expectedNotesCount,
          failMsg(HARNESS, iter, "describeImport", "warning notes count mismatch", {
            expected: expectedNotesCount,
            actual: described.notes.length,
          }),
        );
      }
    } finally {
      simGlobal.window = prevWindow;
      simGlobal.__hpSimTauriInvoke = prevInvoke;
    }

    assert.ok(totalCookiesProcessed >= 50_000, `expected >= 50,000 cookies processed, got ${totalCookiesProcessed}`);
    assert.ok(totalSteps >= 50_000, `expected >= 50,000 cookie steps, ran ${totalSteps}`);
    t.diagnostic(
      `seed=${BASE_SEED} harness=${HARNESS} scenarios=${SCENARIOS_PER_HARNESS} steps=${totalSteps} cookies=${totalCookiesProcessed}`,
    );
  });

  // -------------------------------------------------------------------------
  // HARNESS 4 — SCEN-UX-10K
  // -------------------------------------------------------------------------
  test("SCEN-UX-10K: 10,000 browser UX & shortcut state-machine scenarios", (t) => {
    const HARNESS = "SCEN-UX-10K";
    const ENGINES: readonly BrowserSearchEngine[] = ["bing", "google", "baidu", "duckduckgo"];
    const UNSAFE_INPUTS = [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>1</script>",
      "vbscript:msgbox(1)",
      "blob:https://example.com/uuid",
      "chrome://settings",
    ] as const;
    const PLATFORMS = ["darwin", "win32", "linux"] as const;
    const FAIL_CASES = [
      { errorCode: -10000, errorDescription: "GUEST_CRASHED", url: "https://example.com/", kind: "guest-crashed", retry: false, unsafe: false },
      { errorCode: -202, errorDescription: "ERR_CERT_AUTHORITY_INVALID", url: "https://selfsigned.example.com/", kind: "certificate-error", retry: false, unsafe: true },
      { errorCode: -106, errorDescription: "ERR_INTERNET_DISCONNECTED", url: "https://example.com/", kind: "offline", retry: true, unsafe: false },
      { errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", url: "http://localhost:3000/", kind: "dev-server-not-running", retry: true, unsafe: false },
      { errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED", url: "https://remote.example.com/", kind: "connection-refused", retry: false, unsafe: false },
      { errorCode: -105, errorDescription: "ERR_NAME_NOT_RESOLVED", url: "https://missing.example.invalid/", kind: "dns-not-found", retry: false, unsafe: false },
      { errorCode: -118, errorDescription: "ERR_CONNECTION_TIMED_OUT", url: "https://slow.example.com/", kind: "timeout", retry: true, unsafe: false },
      { errorCode: -101, errorDescription: "ERR_CONNECTION_RESET", url: "https://flaky.example.com/", kind: "connection-reset", retry: true, unsafe: false },
      { errorCode: -20, errorDescription: "ERR_BLOCKED_BY_CLIENT", url: "https://blocked.example.com/", kind: "blocked", retry: false, unsafe: false },
      { errorCode: -999, errorDescription: "SOME_OTHER_ERR", url: "https://example.com/", kind: "unknown", retry: false, unsafe: false },
    ] as const;

    const MIN_ZOOM = uxMod.BROWSER_ZOOM_LEVELS[0];
    const MAX_ZOOM = uxMod.BROWSER_ZOOM_LEVELS[uxMod.BROWSER_ZOOM_LEVELS.length - 1]!;
    const NOW_MS = 1_796_200_000_000;
    const HOUR_MS = 3_600_000;
    const DAY_MS = 86_400_000;

    let totalSteps = 0;

    for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
      const rng = deriveIterRng(4, iter);

      // Step 1: Address normalization (unsafe schemes, localhost, RFC 5737 IPv4, bare host, search, full URL)
      totalSteps += 1;
      const engine = pick(rng, ENGINES);
      const unsafeRaw = pick(rng, UNSAFE_INPUTS);
      const unsafeRes = uxMod.normalizeBrowserAddress(unsafeRaw, engine);
      assert.ok(
        unsafeRes !== null && unsafeRes.kind === "search" && unsafeRes.url.startsWith("https://"),
        failMsg(HARNESS, iter, "addr-unsafe", "unsafe scheme was allowed to navigate", {
          input: { unsafeRaw, engine },
          expected: "kind=search https://",
          actual: unsafeRes,
        }),
      );
      assert.equal(
        uxMod.normalizeBrowserAddress("   ", engine),
        null,
        failMsg(HARNESS, iter, "addr-empty", "whitespace address must return null"),
      );
      const port = randInt(rng, 3000, 9999);
      const localRes = uxMod.normalizeBrowserAddress(`localhost:${port}/app`, engine);
      assert.deepEqual(
        localRes,
        { url: `http://localhost:${port}/app`, kind: "navigate" },
        failMsg(HARNESS, iter, "addr-local", "localhost normalization mismatch"),
      );
      const docIpRes = uxMod.normalizeBrowserAddress(`198.51.100.${randInt(rng, 1, 250)}/status`, engine);
      assert.ok(
        docIpRes !== null && docIpRes.kind === "navigate" && docIpRes.url.startsWith("https://198.51.100."),
        failMsg(HARNESS, iter, "addr-ipv4", "IPv4 normalization mismatch", { actual: docIpRes }),
      );
      const bareHostRes = uxMod.normalizeBrowserAddress(`docs-${iter % 97}.example.com/guide`, engine);
      assert.ok(
        bareHostRes !== null && bareHostRes.kind === "navigate" && bareHostRes.url.startsWith("https://"),
        failMsg(HARNESS, iter, "addr-host", "bare hostname did not upgrade to https navigate", { actual: bareHostRes }),
      );
      const searchPhrase = `pocket debug query ${iter % 500}`;
      const searchRes = uxMod.normalizeBrowserAddress(searchPhrase, engine);
      assert.ok(
        searchRes !== null && searchRes.kind === "search" && searchRes.url.includes(encodeURIComponent(searchPhrase)),
        failMsg(HARNESS, iter, "addr-search", "search phrase did not build search URL", { actual: searchRes }),
      );

      // Step 2: Browser history push/dedupe/search/day-group/remove+undo/clear-range
      totalSteps += 1;
      let hist = uxMod.createBrowserHistoryState();
      const maxHist = randInt(rng, 4, 8);
      // Unrecordable URLs must be ignored.
      hist = uxMod.recordHistoryVisit(hist, { url: "about:blank", visitedAt: NOW_MS }, maxHist);
      hist = uxMod.recordHistoryVisit(hist, { url: "javascript:void(0)", visitedAt: NOW_MS }, maxHist);
      assert.equal(hist.entries.length, 0, failMsg(HARNESS, iter, "hist-filter", "unrecordable URL added to history"));

      const histUrls = [
        `https://alpha.example.com/p/${iter % 31}`,
        `https://beta.example.com/docs/${iter % 17}`,
        `https://gamma.example.com/issues/${iter % 23}`,
        `https://delta.example.com/release/${iter % 13}`,
      ];
      const offsets = [
        -randInt(rng, 60_000, HOUR_MS - 60_000), // within last hour (today)
        -randInt(rng, HOUR_MS + 60_000, 3 * HOUR_MS), // earlier today (or near midnight; checked via cutoff)
        -DAY_MS - randInt(rng, 1000, HOUR_MS), // yesterday
        -3 * DAY_MS - randInt(rng, 1000, HOUR_MS), // older
      ];
      for (let h = 0; h < histUrls.length; h += 1) {
        hist = uxMod.recordHistoryVisit(
          hist,
          { url: histUrls[h]!, title: `Site ${h} Title`, visitedAt: NOW_MS + offsets[h]! },
          maxHist,
        );
      }
      // Re-visit first URL -> must dedupe and increment visitCount to 2 without growing length.
      hist = uxMod.recordHistoryVisit(
        hist,
        { url: histUrls[0]!, title: "", visitedAt: NOW_MS - 10_000 },
        maxHist,
      );
      assert.equal(hist.entries.length, histUrls.length, failMsg(HARNESS, iter, "hist-dedupe", "re-visit created duplicate entry"));
      assert.equal(hist.entries[0]!.url, histUrls[0], failMsg(HARNESS, iter, "hist-sort", "most recent visit not sorted first"));
      assert.equal(hist.entries[0]!.visitCount, 2, failMsg(HARNESS, iter, "hist-count", "visitCount did not increment"));
      assert.equal(hist.entries[0]!.title, "Site 0 Title", failMsg(HARNESS, iter, "hist-title", "blank revisit overwrote title"));

      const searched = uxMod.searchHistoryEntries(hist, "beta.example.com");
      assert.equal(searched.length, 1, failMsg(HARNESS, iter, "hist-search", "history search failed to match beta"));

      const grouped = uxMod.groupHistoryEntriesByDay(hist.entries, NOW_MS, 0);
      const groupedTotal = grouped.reduce((acc, g) => acc + g.entries.length, 0);
      assert.equal(groupedTotal, hist.entries.length, failMsg(HARNESS, iter, "hist-group", "day grouping lost entries"));
      const groupOrder = grouped.map((g) => g.group);
      const validOrder = ["today", "yesterday", "older"];
      for (let g = 1; g < groupOrder.length; g += 1) {
        assert.ok(
          validOrder.indexOf(groupOrder[g - 1]!) < validOrder.indexOf(groupOrder[g]!),
          failMsg(HARNESS, iter, "hist-group", "day groups out of order", { actual: groupOrder }),
        );
      }

      // Remove + undo roundtrip
      const victimUrl = hist.entries[1]!.url;
      const removedHist = uxMod.removeHistoryEntry(hist, victimUrl);
      assert.equal(removedHist.entries.length, hist.entries.length - 1, failMsg(HARNESS, iter, "hist-rm", "remove count mismatch"));
      const restoredHist = uxMod.undoRemoveHistoryEntry(removedHist);
      assert.equal(restoredHist.entries.length, hist.entries.length, failMsg(HARNESS, iter, "hist-undo", "undo remove count mismatch"));
      assert.equal(restoredHist.lastRemoved, null, failMsg(HARNESS, iter, "hist-undo", "lastRemoved not cleared after undo"));

      // Clear range ("last-hour" vs "all")
      const clearedHour = uxMod.clearHistoryRange(restoredHist, "last-hour", NOW_MS, 0);
      for (const e of clearedHour.entries) {
        assert.ok(
          e.visitedAt < NOW_MS - HOUR_MS,
          failMsg(HARNESS, iter, "hist-clear", "last-hour clear left recent entry behind"),
        );
      }
      const clearedAll = uxMod.clearHistoryRange(restoredHist, "all", NOW_MS, 0);
      assert.equal(clearedAll.entries.length, 0, failMsg(HARNESS, iter, "hist-clear", "clear all left entries"));

      // Step 3: Omnibox suggestion ranking (open-tab > history > navigate/search, deduped, bounded)
      totalSteps += 1;
      const openTabUrl = histUrls[0]!;
      const limit = randInt(rng, 2, 8);
      const ranked = uxMod.rankOmniboxSuggestions({
        query: chance(rng, 0.5) ? "example.com" : "alpha",
        openTabs: [
          { tabId: "t-blank", url: "about:blank", title: "Blank" },
          { tabId: "t-1", url: openTabUrl, title: "Alpha Tab" },
          { tabId: "t-dup", url: openTabUrl, title: "Alpha Dup" },
        ],
        history: hist.entries,
        searchEngine: engine,
        limit,
      });
      assert.ok(ranked.length <= limit, failMsg(HARNESS, iter, "omnibox", "exceeded limit"));
      const seenRanked = new Set<string>();
      for (let r = 0; r < ranked.length; r += 1) {
        const cur = ranked[r]!;
        assert.equal(seenRanked.has(cur.url), false, failMsg(HARNESS, iter, "omnibox", "duplicate URL in suggestions"));
        seenRanked.add(cur.url);
        assert.notEqual(cur.url, "about:blank", failMsg(HARNESS, iter, "omnibox", "about:blank leaked into suggestions"));
        if (r > 0) {
          assert.ok(
            ranked[r - 1]!.score >= cur.score,
            failMsg(HARNESS, iter, "omnibox", "suggestions not sorted by descending score"),
          );
        }
      }
      if (ranked.length >= 2 && ranked.some((s) => s.kind === "open-tab") && ranked.some((s) => s.kind === "history")) {
        const lastTab = Math.max(...ranked.map((s, idx) => (s.kind === "open-tab" ? idx : -1)));
        const firstHist = ranked.findIndex((s) => s.kind === "history");
        assert.ok(
          lastTab < firstHist,
          failMsg(HARNESS, iter, "omnibox", "open-tab did not outrank history suggestion", { actual: ranked }),
        );
      }

      // Step 4: FindInPage state machine (debounce, stale request/generation drop, next/prev, close reset)
      totalSteps += 1;
      const gen = randInt(rng, 1, 5);
      let find = uxMod.openFindInPage(uxMod.createFindInPageState(gen));
      find = uxMod.setFindQuery(find, `needle-${iter % 20}`);
      const reqId = randInt(rng, 10, 999);
      find = uxMod.commitDebouncedFindQuery(find, reqId);
      assert.equal(uxMod.formatFindMatchCounter(find), null, failMsg(HARNESS, iter, "find", "counter shown before result"));

      // Stale requestId and stale guestGeneration must be dropped!
      const staleReq = uxMod.applyFindInPageResult(find, { requestId: reqId - 1, activeMatch: 1, totalMatches: 9, guestGeneration: gen });
      assert.equal(staleReq, find, failMsg(HARNESS, iter, "find", "stale requestId was accepted"));
      const staleGen = uxMod.applyFindInPageResult(find, { requestId: reqId, activeMatch: 1, totalMatches: 9, guestGeneration: gen - 1 });
      assert.equal(staleGen, find, failMsg(HARNESS, iter, "find", "stale guestGeneration was accepted"));

      const totalFound = randInt(rng, 0, 12);
      const rawActive = randInt(rng, -2, totalFound + 3);
      find = uxMod.applyFindInPageResult(find, { requestId: reqId, activeMatch: rawActive, totalMatches: totalFound, guestGeneration: gen });
      const counter = uxMod.formatFindMatchCounter(find);
      if (totalFound === 0) {
        assert.equal(find.activeMatch, 0, failMsg(HARNESS, iter, "find", "activeMatch non-zero when totalMatches=0"));
        assert.equal(counter, "No matches", failMsg(HARNESS, iter, "find", "wrong zero-match label"));
      } else {
        assert.ok(
          find.activeMatch >= 1 && find.activeMatch <= totalFound,
          failMsg(HARNESS, iter, "find", "activeMatch out of [1, totalMatches]"),
        );
        assert.equal(counter, `${find.activeMatch} of ${totalFound}`, failMsg(HARNESS, iter, "find", "wrong counter format"));
      }
      assert.equal(uxMod.handleFindKeyAction(find, { key: "Enter" }).action, "next", failMsg(HARNESS, iter, "find", "Enter != next"));
      assert.equal(uxMod.handleFindKeyAction(find, { key: "Enter", shiftKey: true }).action, "prev", failMsg(HARNESS, iter, "find", "Shift+Enter != prev"));
      const closedFind = uxMod.handleFindKeyAction(find, { key: "Escape" });
      assert.equal(closedFind.action, "close", failMsg(HARNESS, iter, "find", "Escape != close"));
      assert.equal(closedFind.nextState.open, false, failMsg(HARNESS, iter, "find", "close did not set open=false"));
      assert.equal(closedFind.nextState.totalMatches, 0, failMsg(HARNESS, iter, "find", "close did not reset totalMatches"));
      assert.equal(
        uxMod.applyFindInPageResult(closedFind.nextState, { requestId: reqId, activeMatch: 1, totalMatches: 4, guestGeneration: gen }),
        closedFind.nextState,
        failMsg(HARNESS, iter, "find", "closed find accepted late result"),
      );

      // Step 5: Zoom ladder & bounds
      totalSteps += 1;
      const startZoom = pick(rng, [Number.NaN, -1, 0.1, 0.25, 0.75, 1, 1.25, 2, 3, 5, 9]);
      const clampedZ = uxMod.clampZoomFactor(startZoom);
      assert.ok(
        clampedZ >= MIN_ZOOM && clampedZ <= MAX_ZOOM,
        failMsg(HARNESS, iter, "zoom", "clampZoomFactor out of bounds", {
          input: startZoom,
          expected: [MIN_ZOOM, MAX_ZOOM],
          actual: clampedZ,
        }),
      );
      const zoomedIn = uxMod.stepZoomFactor(clampedZ, "in");
      const zoomedOut = uxMod.stepZoomFactor(clampedZ, "out");
      assert.ok(
        (clampedZ >= MAX_ZOOM ? zoomedIn === MAX_ZOOM : zoomedIn > clampedZ) && zoomedIn <= MAX_ZOOM,
        failMsg(HARNESS, iter, "zoom-in", "stepZoomFactor('in') violated monotonicity"),
      );
      assert.ok(
        (clampedZ <= MIN_ZOOM ? zoomedOut === MIN_ZOOM : zoomedOut < clampedZ) && zoomedOut >= MIN_ZOOM,
        failMsg(HARNESS, iter, "zoom-out", "stepZoomFactor('out') violated monotonicity"),
      );
      assert.equal(uxMod.stepZoomFactor(zoomedIn, "reset"), 1, failMsg(HARNESS, iter, "zoom-reset", "reset != 1"));
      assert.equal(uxMod.formatZoomBadge(1), "100%", failMsg(HARNESS, iter, "zoom-badge", "formatZoomBadge(1) != 100%"));

      // Step 6: Viewport presets & per-site color scheme isolation
      totalSteps += 1;
      const preset = pick(rng, uxMod.VIEWPORT_PRESETS);
      const resolvedPreset = uxMod.resolveViewportPreset(preset.id);
      assert.deepEqual(resolvedPreset, preset, failMsg(HARNESS, iter, "viewport-preset", "preset lookup mismatch"));
      assert.equal(uxMod.resolveViewportPreset("default"), null, failMsg(HARNESS, iter, "viewport-preset", "default must return null"));
      assert.equal(uxMod.resolveViewportPreset("unknown-preset"), null, failMsg(HARNESS, iter, "viewport-preset", "unknown must return null"));
      assert.equal(
        uxMod.formatViewportSizeBadge(preset),
        `${preset.width} × ${preset.height}`,
        failMsg(HARNESS, iter, "viewport-badge", "badge format mismatch"),
      );

      let schemeMap: Record<string, SiteColorScheme> = {};
      const originA = `https://a-${iter % 40}.example.com`;
      const originB = `https://b-${iter % 40}.example.com`;
      const chosenScheme: SiteColorScheme = chance(rng, 0.5) ? "dark" : "light";
      schemeMap = uxMod.setSiteColorScheme(schemeMap, originA, chosenScheme);
      assert.equal(uxMod.getSiteColorScheme(schemeMap, originA), chosenScheme, failMsg(HARNESS, iter, "scheme", "originA scheme mismatch"));
      assert.equal(uxMod.getSiteColorScheme(schemeMap, originB), "match", failMsg(HARNESS, iter, "scheme", "originA leaked into originB"));
      schemeMap = uxMod.setSiteColorScheme(schemeMap, originA, "match");
      assert.equal(originA in schemeMap, false, failMsg(HARNESS, iter, "scheme", "match did not remove origin override"));

      // Step 7: Toolbar overflow hysteresis stability (zero flip-flop under +-2px jitter)
      totalSteps += 1;
      let ov = uxMod.createToolbarOverflowState();
      const stageWidth = randInt(rng, 28, 56);
      // Shrink triggers 1 collapse step.
      ov = uxMod.stepToolbarOverflow(ov, { addressWidth: uxMod.TOOLBAR_MIN_ADDRESS_WIDTH - 10, overflow: 0 });
      assert.equal(ov.level, 1, failMsg(HARNESS, iter, "overflow", "shrink did not collapse to level 1"));
      // Post-collapse measurement reclaims `stageWidth` px; addressWidth is now above min, headroom = stageWidth - 10 < stageWidth.
      const eqAddr = uxMod.TOOLBAR_MIN_ADDRESS_WIDTH + stageWidth - 10;
      ov = uxMod.stepToolbarOverflow(ov, { addressWidth: eqAddr, overflow: 0 });
      assert.equal(ov.level, 1, failMsg(HARNESS, iter, "overflow", "premature restore immediately after collapse"));
      assert.equal(
        uxMod.getCollapsedToolbarStages(ov).size,
        ov.level,
        failMsg(HARNESS, iter, "overflow", "collapsed stage set size != level"),
      );
      // Apply +-2px width jitter for 6 consecutive frames -> MUST stay rock-steady at level 1!
      for (let j = 0; j < 6; j += 1) {
        const jitter = (j % 2 === 0 ? 2 : -2);
        ov = uxMod.stepToolbarOverflow(ov, { addressWidth: eqAddr + jitter, overflow: 0 });
        assert.equal(
          ov.level,
          1,
          failMsg(HARNESS, iter, `overflow-jitter-${j}`, "toolbar overflow oscillated under +-2px width jitter", {
            input: { eqAddr, jitter, stageWidth },
            expected: 1,
            actual: ov.level,
          }),
        );
      }
      // Expanding past restoreThreshold cleanly restores back to level 0.
      ov = uxMod.stepToolbarOverflow(ov, { addressWidth: uxMod.TOOLBAR_MIN_ADDRESS_WIDTH + stageWidth + 6, overflow: 0 });
      assert.equal(ov.level, 0, failMsg(HARNESS, iter, "overflow-restore", "toolbar did not restore when ample headroom returned"));

      // Step 8: Load-error classification & retry backoff bounds
      totalSteps += 1;
      const fc = pick(rng, FAIL_CASES);
      const classified = uxMod.classifyBrowserLoadFailure({
        errorCode: fc.errorCode,
        errorDescription: fc.errorDescription,
        url: fc.url,
      });
      assert.equal(classified.kind, fc.kind, failMsg(HARNESS, iter, "load-fail", "wrong failure classification", { input: fc, actual: classified }));
      assert.equal(classified.autoRetryable, fc.retry, failMsg(HARNESS, iter, "load-fail", "wrong autoRetryable flag"));
      assert.equal(classified.canProceedUnsafe, fc.unsafe, failMsg(HARNESS, iter, "load-fail", "wrong canProceedUnsafe flag"));
      let prevDelay = 0;
      for (let a = 0; a <= 7; a += 1) {
        const d = uxMod.nextLoadRetryDelayMs(a);
        assert.ok(
          d >= prevDelay && d >= uxMod.LOAD_RETRY_BACKOFF_MS[0] && d <= uxMod.LOAD_RETRY_BACKOFF_MS[uxMod.LOAD_RETRY_BACKOFF_MS.length - 1]!,
          failMsg(HARNESS, iter, "backoff", "retry backoff violated monotonic bounds", { input: a, actual: d }),
        );
        prevDelay = d;
      }

      // Step 9: Cross-platform keyboard shortcuts (editable & markupActive suppression)
      totalSteps += 1;
      const platform = pick(rng, PLATFORMS);
      const isMac = platform === "darwin";
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "l", metaKey: isMac, ctrlKey: !isMac, isEditableTarget: true }, platform),
        null,
        failMsg(HARNESS, iter, "shortcut-edit", "shortcut fired inside editable target"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "l", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.focusAddressBar",
        failMsg(HARNESS, iter, "shortcut-L", "Mod+L did not match focusAddressBar"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "f", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.find",
        failMsg(HARNESS, iter, "shortcut-F", "Mod+F did not match find"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "c", metaKey: isMac, ctrlKey: !isMac, hasNonCollapsedSelection: true }, platform),
        null,
        failMsg(HARNESS, iter, "shortcut-copy", "Mod+C hijacked non-collapsed text selection"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "c", metaKey: isMac, ctrlKey: !isMac, markupActive: true }, platform),
        null,
        failMsg(HARNESS, iter, "shortcut-markup", "Mod+C fired while markupActive=true"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "c", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.grabElement",
        failMsg(HARNESS, iter, "shortcut-grab", "Mod+C without selection did not trigger grabElement"),
      );
      const annotateEvt = isMac
        ? { key: "c", metaKey: true, shiftKey: true }
        : { key: "n", code: "KeyN", altKey: true, shiftKey: true };
      assert.equal(
        uxMod.matchBrowserShortcut(annotateEvt, platform),
        "browser.annotateElement",
        failMsg(HARNESS, iter, "shortcut-annot", "annotate shortcut did not match"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ ...annotateEvt, markupActive: true }, platform),
        null,
        failMsg(HARNESS, iter, "shortcut-annot-markup", "annotate shortcut fired while markupActive=true"),
      );
      const historyEvt = isMac ? { key: "y", metaKey: true } : { key: "h", ctrlKey: true };
      assert.equal(
        uxMod.matchBrowserShortcut(historyEvt, platform),
        "browser.showHistory",
        failMsg(HARNESS, iter, "shortcut-hist", "history shortcut did not match"),
      );
      const backEvt = isMac ? { key: "[", metaKey: true } : { key: "ArrowLeft", altKey: true };
      const fwdEvt = isMac ? { key: "]", metaKey: true } : { key: "ArrowRight", altKey: true };
      assert.equal(
        uxMod.matchBrowserShortcut(backEvt, platform),
        "browser.back",
        failMsg(HARNESS, iter, "shortcut-back", "back shortcut did not match"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut(fwdEvt, platform),
        "browser.forward",
        failMsg(HARNESS, iter, "shortcut-fwd", "forward shortcut did not match"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "r", metaKey: isMac, ctrlKey: !isMac, shiftKey: true }, platform),
        "browser.hardReload",
        failMsg(HARNESS, iter, "shortcut-hard-reload", "Mod+Shift+R did not match hardReload"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "=", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.zoomIn",
        failMsg(HARNESS, iter, "shortcut-zoom-in", "Mod+= did not match zoomIn"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "-", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.zoomOut",
        failMsg(HARNESS, iter, "shortcut-zoom-out", "Mod+- did not match zoomOut"),
      );
      assert.equal(
        uxMod.matchBrowserShortcut({ key: "0", metaKey: isMac, ctrlKey: !isMac }, platform),
        "browser.zoomReset",
        failMsg(HARNESS, iter, "shortcut-zoom-reset", "Mod+0 did not match zoomReset"),
      );
    }

    assert.ok(totalSteps >= 90_000, `expected >= 90,000 UX steps, ran ${totalSteps}`);
    t.diagnostic(`seed=${BASE_SEED} harness=${HARNESS} scenarios=${SCENARIOS_PER_HARNESS} steps=${totalSteps}`);
  });

  // -------------------------------------------------------------------------
  // HARNESS 5 — SCEN-UA-RECOVERY-10K (Failing-First for Phase 2 Contracts)
  // -------------------------------------------------------------------------
  test("SCEN-UA-RECOVERY-10K: 10,000 WKWebView UA downgrade-redirect & bookmark anti-poisoning scenarios", async (t) => {
    const HARNESS = "SCEN-UA-RECOVERY-10K";

    // Contract surface exported by Phase 2 in `apps/desktop/src/lib/browserUx.ts`
    type DowngradeRecoveryInput = {
      currentUrl: string;
      previousUrl?: string | null;
      attemptCount: number;
      maxAttempts?: number;
    };
    type DowngradeRecoveryOutput = {
      action: "recover" | "none";
      targetUrl?: string;
      clearHttpCache: boolean;
      nextAttemptCount: number;
    };
    const uxPhase2 = uxMod as unknown as {
      isLegacyUaDowngradeUrl?: (rawUrl: string) => boolean;
      recoverLegacyUaDowngradeUrl?: (rawUrl: string) => string | null;
      resolveDowngradeRecoveryAction?: (input: DowngradeRecoveryInput) => DowngradeRecoveryOutput;
    };

    const BILI_BOUNCE_HOSTS = [
      "https://www.bilibili.com",
      "https://WWW.BILIBILI.COM",
      "https://bilibili.com",
      "http://www.bilibili.com",
    ] as const;
    const BILI_BOUNCE_PATHS = [
      "/blackboard/fe/activity-CjJbuaD7Xw.html",
      "/blackboard/fe/activity-CjJbuaD7Xw.html?spm_id_from=333.1007.0.0",
      "/blackboard/fe/activity-CjJbuaD7Xw.html?from=nav&vd_source=abc#upgrade",
      "/BLACKBOARD/FE/activity-CjJbuaD7Xw.html",
    ] as const;
    const GENERIC_BOUNCE_PATHS = [
      "/unsupported-browser",
      "/low-version",
    ] as const;
    const GENERIC_REDIRECT_KEYS = ["redirect", "from", "return_url"] as const;
    const NORMAL_URLS = [
      "https://www.bilibili.com/",
      "https://www.bilibili.com/video/BV1xx411c7mD",
      "https://www.bilibili.com/blackboard/activity-normal-event.html",
      "https://www.bilibili.com/opus/12345",
      "https://search.bilibili.com/all?keyword=typescript",
      "https://docs.example.com/guide/getting-started",
      "https://portal.example.org/workspace/overview",
    ] as const;

    function buildDowngradeUrl(rng: () => number, iter: number): { url: string; expectedRecoveredPrefix: string } {
      if (chance(rng, 0.7)) {
        const host = pick(rng, BILI_BOUNCE_HOSTS);
        const path = pick(rng, BILI_BOUNCE_PATHS);
        return { url: `${host}${path}`, expectedRecoveredPrefix: "https://www.bilibili.com/" };
      }
      const target = `https://app.example.com/page/${iter % 500}`;
      const path = pick(rng, GENERIC_BOUNCE_PATHS);
      const param = pick(rng, GENERIC_REDIRECT_KEYS);
      return {
        url: `https://app.example.com${path}?${param}=${encodeURIComponent(target)}`,
        expectedRecoveredPrefix: target,
      };
    }

    await t.test("5a: browserUx legacy-UA downgrade detection, recovery & retry-loop guard (10,000 scenarios)", () => {
      assert.equal(
        typeof uxPhase2.isLegacyUaDowngradeUrl,
        "function",
        failMsg(HARNESS, 0, "contract", "missing Phase 2 export browserUx.isLegacyUaDowngradeUrl"),
      );
      assert.equal(
        typeof uxPhase2.recoverLegacyUaDowngradeUrl,
        "function",
        failMsg(HARNESS, 0, "contract", "missing Phase 2 export browserUx.recoverLegacyUaDowngradeUrl"),
      );
      assert.equal(
        typeof uxPhase2.resolveDowngradeRecoveryAction,
        "function",
        failMsg(HARNESS, 0, "contract", "missing Phase 2 export browserUx.resolveDowngradeRecoveryAction"),
      );

      const isDowngrade = uxPhase2.isLegacyUaDowngradeUrl!;
      const recoverUrl = uxPhase2.recoverLegacyUaDowngradeUrl!;
      const resolveRecovery = uxPhase2.resolveDowngradeRecoveryAction!;

      let steps = 0;

      for (let iter = 0; iter < SCENARIOS_PER_HARNESS; iter += 1) {
        const rng = deriveIterRng(5, iter);
        const bounce = buildDowngradeUrl(rng, iter);
        const normalBase = pick(rng, NORMAL_URLS);
        const normalUrl = normalBase.includes("?")
          ? `${normalBase}&iter=${iter}`
          : `${normalBase}${normalBase.endsWith("/") ? "" : ""}?v=${iter % 97}`;

        // Step 1: Known downgrade URL must be detected and recovered to a valid non-downgrade URL
        steps += 1;
        assert.equal(
          isDowngrade(bounce.url),
          true,
          failMsg(HARNESS, iter, "detect", "failed to detect legacy-UA downgrade URL", {
            input: bounce.url,
            expected: true,
            actual: false,
          }),
        );
        const recovered = recoverUrl(bounce.url);
        assert.ok(
          typeof recovered === "string" &&
            /^https?:\/\//i.test(recovered) &&
            !isDowngrade(recovered),
          failMsg(HARNESS, iter, "recover", "recoverLegacyUaDowngradeUrl did not return clean http(s) URL", {
            input: bounce.url,
            expected: bounce.expectedRecoveredPrefix,
            actual: recovered,
          }),
        );
        if (bounce.expectedRecoveredPrefix === "https://www.bilibili.com/") {
          assert.equal(
            recovered,
            "https://www.bilibili.com/",
            failMsg(HARNESS, iter, "recover-bili", "Bilibili downgrade URL must recover to https://www.bilibili.com/", {
              input: bounce.url,
              expected: "https://www.bilibili.com/",
              actual: recovered,
            }),
          );
        } else {
          assert.equal(
            recovered,
            bounce.expectedRecoveredPrefix,
            failMsg(HARNESS, iter, "recover-generic", "generic bounce redirect target mismatch", {
              input: bounce.url,
              expected: bounce.expectedRecoveredPrefix,
              actual: recovered,
            }),
          );
        }

        // Step 2: Normal modern URLs on the same hosts must NEVER false-positive
        steps += 1;
        assert.equal(
          isDowngrade(normalUrl),
          false,
          failMsg(HARNESS, iter, "no-fp", "false positive on normal modern URL", {
            input: normalUrl,
            expected: false,
            actual: true,
          }),
        );
        assert.equal(
          recoverUrl(normalUrl),
          null,
          failMsg(HARNESS, iter, "no-fp-recover", "recoverLegacyUaDowngradeUrl must return null for normal URL", {
            input: normalUrl,
          }),
        );

        // Unsafe redirect query parameter must NEVER recover into javascript:/data:
        steps += 1;
        const evilBounce = `https://app.example.com/unsupported-browser?redirect=${encodeURIComponent("javascript:alert(1)")}`;
        const evilRecovered = recoverUrl(evilBounce);
        if (evilRecovered !== null) {
          assert.ok(
            /^https?:\/\//i.test(evilRecovered),
            failMsg(HARNESS, iter, "unsafe-redirect", "recovered unsafe redirect scheme", {
              input: evilBounce,
              actual: evilRecovered,
            }),
          );
        }

        // Step 3: resolveDowngradeRecoveryAction state machine & infinite-loop prevention
        steps += 1;
        const maxAttempts = randInt(rng, 1, 2);
        const previousUrl = chance(rng, 0.5) ? normalUrl : null;
        let attemptCount = 0;

        // First `maxAttempts` bounces must recover with cache clear & incremented count.
        for (let a = 0; a < maxAttempts; a += 1) {
          const act = resolveRecovery({
            currentUrl: bounce.url,
            previousUrl,
            attemptCount,
            maxAttempts,
          });
          assert.equal(
            act.action,
            "recover",
            failMsg(HARNESS, iter, `loop-recover-${a}`, "bounce within retry budget did not recover", {
              input: { currentUrl: bounce.url, attemptCount, maxAttempts },
              expected: "recover",
              actual: act,
            }),
          );
          assert.equal(
            act.clearHttpCache,
            true,
            failMsg(HARNESS, iter, `loop-cache-${a}`, "recovery must request clearHttpCache: true"),
          );
          assert.equal(
            act.nextAttemptCount,
            attemptCount + 1,
            failMsg(HARNESS, iter, `loop-count-${a}`, "nextAttemptCount did not increment by 1"),
          );
          assert.ok(
            typeof act.targetUrl === "string" &&
              /^https?:\/\//i.test(act.targetUrl) &&
              !isDowngrade(act.targetUrl),
            failMsg(HARNESS, iter, `loop-target-${a}`, "invalid or still-downgraded targetUrl", {
              actual: act.targetUrl,
            }),
          );
          attemptCount = act.nextAttemptCount;
        }

        // Once attemptCount >= maxAttempts, further bounces MUST stop (`action: "none"`).
        steps += 1;
        const capped = resolveRecovery({
          currentUrl: bounce.url,
          previousUrl,
          attemptCount,
          maxAttempts,
        });
        assert.equal(
          capped.action,
          "none",
          failMsg(HARNESS, iter, "loop-cap", "recovery did not halt after maxAttempts (infinite loop risk!)", {
            input: { currentUrl: bounce.url, attemptCount, maxAttempts },
            expected: "none",
            actual: capped,
          }),
        );
        assert.equal(
          capped.clearHttpCache,
          false,
          failMsg(HARNESS, iter, "loop-cap-cache", "halted recovery must not clearHttpCache"),
        );
        assert.equal(
          capped.nextAttemptCount,
          attemptCount,
          failMsg(HARNESS, iter, "loop-cap-count", "halted recovery mutated attemptCount"),
        );

        // Normal URL must never trigger recovery.
        const normalAct = resolveRecovery({
          currentUrl: normalUrl,
          previousUrl: null,
          attemptCount: 0,
        });
        assert.equal(normalAct.action, "none", failMsg(HARNESS, iter, "normal-act", "normal URL triggered recovery"));
        assert.equal(normalAct.clearHttpCache, false, failMsg(HARNESS, iter, "normal-cache", "normal URL requested cache clear"));
      }

      assert.ok(steps >= 50_000, `expected >= 50,000 UA recovery steps, ran ${steps}`);
    });

    await t.test("5b: browserSpaces poisoned localStorage hydration (loadInitial recovery)", async () => {
      const prevStorage = simGlobal.localStorage;
      const memStorage = createMemoryStorage();
      simGlobal.localStorage = memStorage;

      try {
        // 20 fresh module hydrations from poisoned localStorage snapshots (`loadInitial`)
        const HYDRATE_SAMPLES = 20;
        for (let h = 0; h < HYDRATE_SAMPLES; h += 1) {
          const rng = deriveIterRng(51, h);
          const poisonedUrl = `${pick(rng, BILI_BOUNCE_HOSTS)}${pick(rng, BILI_BOUNCE_PATHS)}`;
          const cleanUrl = `https://www.bilibili.com/video/BV1sim${String(h).padStart(5, "0")}`;
          const snapshot = {
            spaces: [
              {
                id: "default",
                name: "默认浏览",
                kind: "user",
                ownership: "user",
                activeTabId: "tab-poison",
                tabs: [
                  {
                    id: "tab-poison",
                    label: "p1",
                    title: "您的浏览器版本过低哦",
                    url: poisonedUrl,
                    openedBy: "user",
                  },
                  {
                    id: "tab-clean",
                    label: "p2",
                    title: "Normal Video",
                    url: cleanUrl,
                    openedBy: "user",
                  },
                ],
              },
            ],
            activeSpaceId: "default",
            bookmarks: [
              { url: poisonedUrl, title: poisonedUrl.slice(0, 48) },
              { url: cleanUrl, title: "Normal Video" },
            ],
          };
          memStorage.setItem("hp-browser-spaces-v1", JSON.stringify(snapshot));

          const freshSpacesMod = (await import(
            `../../apps/desktop/src/lib/browserSpaces.ts?sim_hydrate=${BASE_SEED}_${h}`
          )) as typeof import("../../apps/desktop/src/lib/browserSpaces.ts");
          const hydrated = freshSpacesMod.browserSpacesStore.get();
          const tabUrls = hydrated.spaces.flatMap((s) => s.tabs.map((tab) => tab.url));
          const bmUrls = hydrated.bookmarks.map((b) => b.url);

          assert.equal(
            tabUrls.some((u) => /activity-CjJbuaD7Xw\.html/i.test(u)),
            false,
            failMsg(HARNESS, h, "hydrate-tabs", "loadInitial failed to sanitize poisoned downgrade URL in saved tabs", {
              input: poisonedUrl,
              expected: "https://www.bilibili.com/",
              actual: tabUrls,
            }),
          );
          assert.ok(
            tabUrls.includes("https://www.bilibili.com/") && tabUrls.includes(cleanUrl),
            failMsg(HARNESS, h, "hydrate-tabs-recover", "loadInitial did not recover poisoned tab URL to https://www.bilibili.com/", {
              input: poisonedUrl,
              actual: tabUrls,
            }),
          );
          assert.equal(
            bmUrls.some((u) => /activity-CjJbuaD7Xw\.html/i.test(u)),
            false,
            failMsg(HARNESS, h, "hydrate-bookmarks", "loadInitial failed to sanitize poisoned downgrade URL in saved bookmarks", {
              input: poisonedUrl,
              actual: bmUrls,
            }),
          );
          assert.ok(
            bmUrls.includes(cleanUrl),
            failMsg(HARNESS, h, "hydrate-bookmarks-keep", "loadInitial dropped clean bookmark while sanitizing"),
          );
        }
      } finally {
        simGlobal.localStorage = prevStorage;
      }
    });

    await t.test("5c: browserSpaces updateBrowserTab downgrade-URL bookmark anti-poisoning (5,000 scenarios)", async () => {
      const prevStorage = simGlobal.localStorage;
      const memStorage = createMemoryStorage();
      simGlobal.localStorage = memStorage;

      try {
        memStorage.clear();
        const spacesMod = (await import(
          `../../apps/desktop/src/lib/browserSpaces.ts?sim_runtime_poison=${BASE_SEED}`
        )) as typeof import("../../apps/desktop/src/lib/browserSpaces.ts");

        let steps = 0;
        for (let iter = 0; iter < SCENARIOS_PER_HARNESS / 2; iter += 1) {
          const rng = deriveIterRng(52, iter);
          const tabId = "panel-web";
          spacesMod.browserSpacesStore.set({
            spaces: [
              {
                id: "default",
                name: "默认浏览",
                kind: "user",
                ownership: "user",
                activeTabId: tabId,
                tabs: [{ id: tabId, label: "p1", title: "新标签页", url: "about:blank", openedBy: "user" }],
              },
            ],
            activeSpaceId: "default",
            bookmarks: [],
          });

          const bounce = buildDowngradeUrl(rng, iter);
          const normalUrl = `https://www.bilibili.com/video/BV1test${String(iter).padStart(5, "0")}`;

          // Step 1: Navigating to a downgrade bounce URL must NEVER insert it into bookmarks.
          steps += 1;
          spacesMod.updateBrowserTab(tabId, { url: bounce.url });
          const afterBounce = spacesMod.browserSpacesStore.get().bookmarks;
          assert.equal(
            afterBounce.some((b) => b.url === bounce.url || /activity-CjJbuaD7Xw\.html/i.test(b.url)),
            false,
            failMsg(HARNESS, iter, "bookmark-reject", "updateBrowserTab inserted legacy-UA downgrade URL into bookmarks", {
              input: bounce.url,
              expected: "not present in bookmarks",
              actual: afterBounce,
            }),
          );

          // Step 2: Normal URL records cleanly, and subsequent bounce must not pollute bookmarks.
          steps += 1;
          spacesMod.updateBrowserTab(tabId, { url: normalUrl, title: `Video #${iter}` });
          spacesMod.updateBrowserTab(tabId, { url: bounce.url, title: "您的浏览器版本过低哦" });
          const afterSecond = spacesMod.browserSpacesStore.get().bookmarks;
          assert.equal(
            afterSecond.some((b) => b.url === bounce.url || /activity-CjJbuaD7Xw\.html/i.test(b.url)),
            false,
            failMsg(HARNESS, iter, "bookmark-reject-2", "second downgrade bounce polluted bookmarks"),
          );
          assert.equal(
            afterSecond[0]?.url,
            normalUrl,
            failMsg(HARNESS, iter, "bookmark-preserve", "real bookmark was displaced by downgrade bounce"),
          );
        }

        assert.ok(steps >= 10_000, `expected >= 10,000 anti-poisoning steps, ran ${steps}`);
      } finally {
        simGlobal.localStorage = prevStorage;
      }
    });

    await t.test("5d: browserSpaces updateBrowserTab delayed page title bookmark hydration (5,000 scenarios)", async () => {
      const prevStorage = simGlobal.localStorage;
      const memStorage = createMemoryStorage();
      simGlobal.localStorage = memStorage;

      try {
        memStorage.clear();
        const spacesMod = (await import(
          `../../apps/desktop/src/lib/browserSpaces.ts?sim_runtime_title=${BASE_SEED}`
        )) as typeof import("../../apps/desktop/src/lib/browserSpaces.ts");

        let steps = 0;
        for (let iter = 0; iter < SCENARIOS_PER_HARNESS / 2; iter += 1) {
          const tabId = "panel-web";
          spacesMod.browserSpacesStore.set({
            spaces: [
              {
                id: "default",
                name: "默认浏览",
                kind: "user",
                ownership: "user",
                activeTabId: tabId,
                tabs: [{ id: tabId, label: "p1", title: "新标签页", url: "about:blank", openedBy: "user" }],
              },
            ],
            activeSpaceId: "default",
            bookmarks: [],
          });

          const normalUrl = `https://www.bilibili.com/video/BV1title${String(iter).padStart(5, "0")}`;
          const realTitle = `Bilibili Video Title #${iter}`;

          // Step 1: URL navigation arrives before page title (raw URL placeholder label).
          steps += 1;
          spacesMod.updateBrowserTab(tabId, { url: normalUrl });
          const afterUrl = spacesMod.browserSpacesStore.get().bookmarks;
          assert.equal(
            afterUrl[0]?.url,
            normalUrl,
            failMsg(HARNESS, iter, "bookmark-add", "normal URL was not recorded in bookmarks", {
              input: normalUrl,
              actual: afterUrl,
            }),
          );

          // Step 2: Delayed page title arrives -> existing bookmark's label MUST update to realTitle!
          steps += 1;
          spacesMod.updateBrowserTab(tabId, { title: realTitle });
          const afterTitle = spacesMod.browserSpacesStore.get().bookmarks;
          const matchingBm = afterTitle.find((b) => b.url === normalUrl);
          assert.equal(
            matchingBm?.title,
            realTitle,
            failMsg(HARNESS, iter, "bookmark-title", "delayed title update did not replace raw-URL bookmark label", {
              input: { url: normalUrl, title: realTitle },
              expected: realTitle,
              actual: matchingBm?.title,
            }),
          );
        }

        assert.ok(steps >= 10_000, `expected >= 10,000 title-hydration steps, ran ${steps}`);
      } finally {
        simGlobal.localStorage = prevStorage;
      }
    });
  });
});
