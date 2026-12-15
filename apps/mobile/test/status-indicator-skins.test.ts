/**
 * Permanent regression suite for Mobile selectable status indicator skins
 * (`equalizer` default + 5 additional visual skins, nameless 3×2 picker,
 * zero idle freeze, and hygiene guardrails).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualModules = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "zustand",
    `
      function createImpl(initializer) {
        let state;
        const listeners = new Set();
        const getState = () => state;
        const setState = (partial, replace) => {
          const next = typeof partial === "function" ? partial(state) : partial;
          if (next === state) return;
          const prev = state;
          state = replace ? next : Object.assign({}, state, next);
          for (const l of listeners) l(state, prev);
        };
        const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
        const api = { getState, setState, subscribe };
        state = initializer(setState, getState, api);
        const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
        Object.assign(useStore, api);
        return useStore;
      }
      export function create(initializer) {
        return typeof initializer === "function" ? createImpl(initializer) : createImpl;
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(getStorage) {
        return {
          getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
          setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
          removeItem: async (n) => { await getStorage().removeItem(n); },
        };
      }
      export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-skins:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(base.href + ext);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-skins:")) {
      return { format: "module", source: virtualModules.get(url.slice("virtual-skins:".length))!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protocol = await import("@herdr-pocket/protocol");
const storeMod = await import("../src/lib/store.ts");

describe("Mobile Status Indicator Skins (equalizer default + 6 skins + nameless picker)", () => {
  test("useSettings defaults to `equalizer`, accepts all 6 protocol skins, and normalizes invalid values safely", () => {
    assert.equal(protocol.DEFAULT_STATUS_INDICATOR_SKIN, "equalizer");
    assert.deepEqual(protocol.STATUS_INDICATOR_SKINS, ["equalizer", "radar", "beacon", "sector", "arc", "spark"]);
    assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "equalizer");

    for (const skin of protocol.STATUS_INDICATOR_SKINS) {
      storeMod.useSettings.getState().set({ statusIndicatorSkin: skin });
      assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, skin);
    }

    // Invalid/corrupted values MUST normalize back to DEFAULT_STATUS_INDICATOR_SKIN ("equalizer")
    storeMod.useSettings.getState().set({
      statusIndicatorSkin: "unknown-skin" as unknown as typeof protocol.DEFAULT_STATUS_INDICATOR_SKIN,
    });
    assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "equalizer");

    storeMod.useSettings.getState().set({
      statusIndicatorSkin: "" as unknown as typeof protocol.DEFAULT_STATUS_INDICATOR_SKIN,
    });
    assert.equal(storeMod.useSettings.getState().statusIndicatorSkin, "equalizer");
  });

  test("StatusIndicatorGlyph implements all 6 skins × all states with native-driver motion and zero Reanimated withRepeat loops", () => {
    const src = stripComments(readMobileText("src/components/StatusIndicatorGlyph.tsx"));
    for (const skin of protocol.STATUS_INDICATOR_SKINS) {
      assert.match(src, new RegExp(`case "${skin}":`), `StatusIndicatorGlyph must implement skin "${skin}"`);
    }
    for (const st of ["working", "done", "blocked", "idle", "offline", "error"]) {
      assert.equal(src.includes(`"${st}"`), true, `StatusIndicatorGlyph must support state "${st}"`);
    }
    assert.match(src, /useNativeDriver:\s*true/);
    assert.match(src, /AppState\.addEventListener/);
    assert.match(src, /AccessibilityInfo\.isReduceMotionEnabled/);
    assert.equal(src.includes("withRepeat"), false, "Must NOT use Reanimated withRepeat");
  });

  test("StatusIndicatorSkinPickerSheet and Settings 外观 row show ONLY live visual glyphs with ZERO visible scheme names", () => {
    const glyphSrc = stripComments(readMobileText("src/components/StatusIndicatorGlyph.tsx"));
    const settingsSrc = stripComments(readMobileText("src/app/(tabs)/settings.tsx"));

    // Picker sheet structure
    const pickerBody = glyphSrc.slice(glyphSrc.indexOf("export const StatusIndicatorSkinPickerSheet"));
    assert.match(pickerBody, /<PocketSheet\b/);
    assert.match(pickerBody, /title="状态样式"/);
    assert.match(pickerBody, /accessibilityRole="radiogroup"/);
    assert.match(pickerBody, /accessibilityRole="radio"/);
    assert.match(pickerBody, /accessibilityLabel=\{`状态样式 \$\{idx \+ 1\}`\}/);
    assert.equal(pickerBody.includes("<Text"), false, "3×2 skin picker grid must display visual glyphs ONLY with ZERO visible text labels");

    // Settings row placed right below ColorThemePickerRow inside 外观 section
    const lookIdx = settingsSrc.indexOf('title="外观"');
    const colorIdx = settingsSrc.indexOf("<ColorThemePickerRow />");
    const skinIdx = settingsSrc.indexOf("<StatusIndicatorSkinPickerRow />");
    const displayIdx = settingsSrc.indexOf("<DisplaySettingsEntryRow />");
    assert.ok(lookIdx > 0 && colorIdx > lookIdx && skinIdx > colorIdx && displayIdx > skinIdx);
    const rowBody = settingsSrc.slice(
      settingsSrc.indexOf("function StatusIndicatorSkinPickerRow()"),
      settingsSrc.indexOf("function DisplaySettingsEntryRow()"),
    );
    assert.match(rowBody, /title="状态样式"/);
    assert.match(rowBody, /<StatusIndicatorSkinPreviewStrip\b/);
    assert.equal(/sub=/.test(rowBody), false, "状态样式 row must NOT show scheme name text in sub=");

    // Forbidden scheme names must NEVER appear in StatusIndicatorGlyph.tsx or settings.tsx
    const FORBIDDEN_SCHEME_NAMES = [
      "OpenCode",
      "T3 Code",
      "Linear",
      "Vercel",
      "Orca",
      "Raycast",
      "Plane",
      "律动音轨",
      "像素雷达",
      "呼吸语义点",
      "扇形进度环",
      "极细赛道光弧",
      "暖琥珀星芒",
      "方案 1",
      "方案1",
    ];
    for (const [label, code] of [
      ["StatusIndicatorGlyph.tsx", glyphSrc],
      ["settings.tsx", settingsSrc],
    ] as const) {
      for (const name of FORBIDDEN_SCHEME_NAMES) {
        assert.equal(code.includes(name), false, `${label} must NOT contain scheme name "${name}"`);
      }
    }
  });

  test("ui.tsx, agents.tsx, and AgentsHubV3.tsx wire StatusIndicatorGlyph cleanly and all touched files keep zero emoji / legacy pink / forbidden brand terms", () => {
    const uiSrc = stripComments(readMobileText("src/components/ui.tsx"));
    const agentsSrc = stripComments(readMobileText("src/components/agents.tsx"));
    const hubV3Src = stripComments(readMobileText("src/components/AgentsHubV3.tsx"));
    const glyphSrc = stripComments(readMobileText("src/components/StatusIndicatorGlyph.tsx"));
    const settingsSrc = stripComments(readMobileText("src/app/(tabs)/settings.tsx"));
    const storeSrc = stripComments(readMobileText("src/lib/store.ts"));

    assert.match(uiSrc, /<StatusIndicatorGlyph\b/);
    assert.match(agentsSrc, /<StatusIndicatorGlyph\b/);
    assert.match(hubV3Src, /<StatusIndicatorGlyph\b/);

    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const FORBIDDEN_HEXES = ["#FEE9F2", "#FF7EA8", "#FFE3EC", "#B8336A", "#1E1A26", "#27212F"];
    for (const [label, code] of [
      ["StatusIndicatorGlyph.tsx", glyphSrc],
      ["settings.tsx", settingsSrc],
      ["agents.tsx", agentsSrc],
      ["AgentsHubV3.tsx", hubV3Src],
      ["store.ts", storeSrc],
    ] as const) {
      assert.equal(EMOJI_RE.test(code), false, `${label} must contain ZERO emojis`);
      assert.equal(/\bP2P\b/.test(code), false, `${label} must contain ZERO P2P copy`);
      assert.equal(code.includes("豆包"), false, `${label} must contain ZERO 豆包`);
      assert.equal(code.includes("阿墨"), false, `${label} must contain ZERO 阿墨`);
      const upper = code.toUpperCase();
      for (const hex of FORBIDDEN_HEXES) {
        assert.equal(upper.includes(hex), false, `${label} must contain ZERO legacy pink/plum hex ${hex}`);
      }
    }
  });
});
