import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentStatus, PluginPackV1, PluginRegistryEntryV1 } from "@herdr-pocket/protocol";
import { contrast } from "../src/lib/ansi.ts";
import { stableHash } from "../src/lib/format.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../src/lib/themePresets.ts";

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

const HOOK_KEY = "__hpMobileStoreShimsInstalled";
const storageMap = new Map<string, string>();
let storageShouldThrow = false;

async function ensureStoreShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  g.__hpTestAsyncStorageMap = storageMap;
  g.__hpTestAsyncStorageThrow = () => storageShouldThrow;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `
        export default {
          async getItem(k) {
            if (globalThis.__hpTestAsyncStorageThrow?.()) throw new Error("SQLite full");
            const m = globalThis.__hpTestAsyncStorageMap;
            return m.has(k) ? m.get(k) : null;
          },
          async setItem(k, v) {
            if (globalThis.__hpTestAsyncStorageThrow?.()) throw new Error("SQLite full");
            globalThis.__hpTestAsyncStorageMap.set(k, String(v));
          },
          async removeItem(k) {
            if (globalThis.__hpTestAsyncStorageThrow?.()) throw new Error("SQLite full");
            globalThis.__hpTestAsyncStorageMap.delete(k);
          },
        };
      `,
    ],
    [
      "expo-router",
      `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };`,
    ],
    [
      "react-native-reanimated",
      `export const Easing = { bezier: () => (t) => t };`,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith("virtual:")) {
        const key = url.slice("virtual:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureStoreShims();

const cryptoSpec = "node:crypto";
const { createHash } = (await import(cryptoSpec)) as {
  createHash: (alg: string) => { update: (s: string, enc: string) => { digest: (enc: string) => string } };
};

const {
  DEFAULT_MOBILE_THEME_ID,
  OFFICIAL_EXT_SOURCE_ID,
  getActiveMobileThemePack,
  getAvailableMobileThemes,
  getMobilePluginSlashCommands,
  getMobilePluginWebhookPresets,
  getMobileStorePlugins,
  getMobileStoreThemes,
  isThemeUpdateAvailable,
  sha256HexSync,
  useExtensions,
} = (await import("../src/lib/extensions.ts")) as typeof import("../src/lib/extensions.ts");

const {
  allAgents,
  findAgent,
  mergeMobileTutorialStatus,
  safeAsyncStorage,
  showAppToast,
  useAppToast,
  useLive,
  usePending,
  useSettings,
} = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");

const {
  clearMobileDraft,
  getMobileDraft,
  hydrateMobileDrafts,
  setMobileDraftPictures,
  setMobileDraftText,
} = (await import("../src/lib/drafts.ts")) as typeof import("../src/lib/drafts.ts");

const { SUB_STATUS, parseTrail, subLabel } = (await import("../src/lib/subnav.ts")) as typeof import("../src/lib/subnav.ts");

const {
  agentStatusLabel,
  makePalette,
  spaceColors,
  statusColors,
  statusLabel,
} = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");

const { mockConfig } = (await import("../src/lib/mockConfig.ts")) as typeof import("../src/lib/mockConfig.ts");

async function expectRejects(fn: () => Promise<unknown>, expectedMsgSubstr?: string): Promise<Error> {
  let caught: unknown;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, `expected rejection, got ${String(caught)}`);
  if (expectedMsgSubstr) {
    assert.ok(
      caught.message.includes(expectedMsgSubstr),
      `expected "${caught.message}" to include "${expectedMsgSubstr}"`,
    );
  }
  return caught;
}

// ---------------------------------------------------------------------------
// extensions.ts
// ---------------------------------------------------------------------------

test("sha256HexSync matches node:crypto SHA-256 across NIST vectors, block boundaries, and 100 seeded unicode strings", () => {
  const vectors = [
    "",
    "abc",
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    "a".repeat(55),
    "a".repeat(56),
    "a".repeat(63),
    "a".repeat(64),
    "a".repeat(65),
    "a".repeat(119),
    "a".repeat(120),
    "a".repeat(128),
    "中文测试🚀✨\u200b\ufeff",
  ];
  for (const v of vectors) {
    const expected = createHash("sha256").update(v, "utf8").digest("hex");
    assert.equal(sha256HexSync(v), expected, `mismatch for len=${v.length}`);
  }

  const rng = createRng(0x54a256);
  const chars = ["a", "Z", "0", "\n", "\x00", "中", "日", "😀", "é", "\u200b"];
  for (let i = 0; i < 100; i++) {
    const len = Math.floor(rng() * 180);
    let s = "";
    for (let j = 0; j < len; j++) s += chars[Math.floor(rng() * chars.length)]!;
    const expected = createHash("sha256").update(s, "utf8").digest("hex");
    assert.equal(sha256HexSync(s), expected, `seeded trial ${i} mismatch`);
  }
});

test("useExtensions enforces HTTPS sources, protects official source, verifies SHA-256 on install, and filters plugins", async () => {
  const origFetch = globalThis.fetch;
  try {
    // Stub fetch so zero network calls occur
    const themePack = {
      schemaVersion: 1,
      id: "ocean-breeze",
      name: "Ocean Breeze",
      nameZh: "海风蓝",
      version: "1.2.0",
      author: { name: "Community" },
      license: "MIT",
      description: "Ocean theme",
      descriptionZh: "海风主题",
      tags: ["blue"],
      defaultMode: "light" as const,
      modes: ["light" as const],
      preview: { light: { page: "#F0F9FF", surface: "#FFFFFF", primary: "#0284C7", ink: "#0C4A6E", accent: "#E0F2FE" } },
      variants: { light: { tokens: { page: "#F0F9FF", surface: "#FFFFFF", ink: "#0C4A6E" }, terminal: { bg: "#0C4A6E" } } },
    };
    const themeJson = JSON.stringify(themePack);
    const themeSha = sha256HexSync(themeJson);

    const pluginPack: PluginPackV1 = {
      schemaVersion: 1,
      kind: "plugin",
      id: "ci-helper",
      name: "CI Helper",
      nameZh: "构建助手",
      version: "1.0.0",
      author: { name: "Community" },
      license: "MIT",
      category: "commands",
      icon: "code",
      description: "CI tools",
      descriptionZh: "CI 工具",
      tags: ["ci"],
      platforms: ["mobile", "desktop"],
      commands: [
        { name: "/ci-check", description: "Check CI status", template: "Run CI check" },
        { name: "/ci-check", description: "Duplicate command should be deduped", template: "Run CI check" },
      ],
      webhookPreset: {
        defaultName: "notify_ci",
        description: "Trigger CI webhook",
        urlPlaceholder: "https://hooks.example.com/ci",
      },
    };
    const pluginJson = JSON.stringify(pluginPack);
    const pluginSha = sha256HexSync(pluginJson);

    const catalogJson = JSON.stringify({
      schemaVersion: 1,
      store: { id: "custom", name: "Example Store" },
      themes: [
        {
          id: "ocean-breeze",
          name: "Ocean Breeze",
          nameZh: "海风蓝",
          version: "1.2.0",
          author: { name: "Community" },
          license: "MIT",
          description: "Ocean theme",
          descriptionZh: "海风主题",
          tags: ["blue"],
          defaultMode: "light",
          modes: ["light"],
          preview: themePack.preview,
          path: "themes/ocean-breeze.json",
          sha256: themeSha,
        },
      ],
      plugins: [
        {
          id: "ci-helper",
          kind: "plugin",
          name: "CI Helper",
          nameZh: "构建助手",
          version: "1.0.0",
          author: { name: "Community" },
          license: "MIT",
          category: "commands",
          icon: "code",
          description: "CI tools",
          descriptionZh: "CI 工具",
          tags: ["ci"],
          platforms: ["mobile", "desktop"],
          path: "plugins/ci-helper.json",
          sha256: pluginSha,
        },
      ],
    });

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("index.json")) return new Response(catalogJson, { status: 200 });
      if (url.endsWith("themes/ocean-breeze.json")) return new Response(themeJson, { status: 200 });
      if (url.endsWith("plugins/ci-helper.json")) return new Response(pluginJson, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const ext = useExtensions.getState();

    // Reject non-HTTPS and malformed URLs
    assert.equal(ext.addSource("http://insecure.example.com/index.json").ok, false);
    assert.equal(ext.addSource("javascript:alert(1)").ok, false);
    assert.equal(ext.addSource("not a url").ok, false);

    // Add valid custom HTTPS source and reject duplicate
    const customUrl = "https://extensions.example.com/store/index.json";
    assert.deepEqual(ext.addSource(customUrl), { ok: true });
    assert.equal(ext.addSource(customUrl).ok, false);

    const added = useExtensions.getState().sources.find((s) => s.url === customUrl)!;
    assert.ok(added);
    await useExtensions.getState().refreshSource(added.id);

    const storeThemes = getMobileStoreThemes(useExtensions.getState());
    assert.equal(storeThemes.length, 1);
    assert.equal(storeThemes[0]!.entry.id, "ocean-breeze");

    const storePlugins = getMobileStorePlugins(useExtensions.getState());
    assert.equal(storePlugins.length, 1);
    assert.equal(storePlugins[0]!.entry.id, "ci-helper");

    // Tampered SHA-256 must reject theme install
    await expectRejects(
      () =>
        useExtensions.getState().installTheme(added.id, {
          ...storeThemes[0]!.entry,
          sha256: "0".repeat(64),
        }),
      "SHA-256",
    );

    // Valid SHA-256 installs theme and activates it
    await useExtensions.getState().installTheme(added.id, storeThemes[0]!.entry);
    assert.equal(useExtensions.getState().activeThemeId, "ocean-breeze");
    assert.equal(getActiveMobileThemePack(useExtensions.getState())?.id, "ocean-breeze");
    assert.ok(getAvailableMobileThemes(useExtensions.getState()).some((t) => t.pack.id === "ocean-breeze"));

    // Unknown activeThemeId falls back to DEFAULT_MOBILE_THEME_ID
    useExtensions.getState().setActiveTheme("nonexistent-theme");
    assert.equal(useExtensions.getState().activeThemeId, DEFAULT_MOBILE_THEME_ID);

    // Uninstalling active theme resets to default; default theme cannot be uninstalled
    useExtensions.getState().setActiveTheme("ocean-breeze");
    useExtensions.getState().uninstallTheme("ocean-breeze");
    assert.equal(useExtensions.getState().activeThemeId, DEFAULT_MOBILE_THEME_ID);
    useExtensions.getState().uninstallTheme(DEFAULT_MOBILE_THEME_ID);

    // Plugin install, command dedup, enable/disable toggle, uninstall
    await useExtensions.getState().installPlugin(added.id, storePlugins[0]!.entry as PluginRegistryEntryV1);
    assert.equal(getMobilePluginSlashCommands(useExtensions.getState()).length, 1);
    assert.equal(getMobilePluginWebhookPresets(useExtensions.getState()).length, 1);

    useExtensions.getState().setPluginEnabled("ci-helper", false);
    assert.equal(getMobilePluginSlashCommands(useExtensions.getState()).length, 0);
    assert.equal(getMobilePluginWebhookPresets(useExtensions.getState()).length, 0);

    useExtensions.getState().uninstallPlugin("ci-helper");
    assert.equal(useExtensions.getState().installedPlugins.length, 0);

    // Official source cannot be removed; custom source can
    useExtensions.getState().removeSource(OFFICIAL_EXT_SOURCE_ID);
    assert.ok(useExtensions.getState().sources.some((s) => s.id === OFFICIAL_EXT_SOURCE_ID));
    useExtensions.getState().removeSource(added.id);
    assert.equal(useExtensions.getState().sources.some((s) => s.id === added.id), false);

    // Semver update check
    assert.equal(isThemeUpdateAvailable("1.2.0", "1.1.9"), true);
    assert.equal(isThemeUpdateAvailable("1.2.0", "1.2.0"), false);
    assert.equal(isThemeUpdateAvailable("1.1.0", "1.2.0"), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// store.ts
// ---------------------------------------------------------------------------

test("store helpers enforce monotonic tutorial status, signOut semantics, pending caps, and safeAsyncStorage", async () => {
  // Monotonic tutorial lattice: 0 -> 1 -> 2, never regresses
  assert.equal(mergeMobileTutorialStatus(0, 0), 0);
  assert.equal(mergeMobileTutorialStatus(0, 1), 1);
  assert.equal(mergeMobileTutorialStatus(0, 2), 2);
  assert.equal(mergeMobileTutorialStatus(1, 0), 1);
  assert.equal(mergeMobileTutorialStatus(1, 2), 2);
  assert.equal(mergeMobileTutorialStatus(2, 0), 2);
  assert.equal(mergeMobileTutorialStatus(2, 1), 2);
  assert.equal(mergeMobileTutorialStatus(1, "invalid"), 1);
  assert.equal(mergeMobileTutorialStatus(0, null), 0);

  // signOut preserves real server as lastServer, but never saves mock://demo
  useSettings.getState().set({
    server: "https://pocket.example.com",
    lastServer: null,
    deviceId: "d1",
    deviceName: "Phone",
    hostFilter: "h1",
  });
  useSettings.getState().signOut();
  assert.equal(useSettings.getState().server, null);
  assert.equal(useSettings.getState().lastServer, "https://pocket.example.com");
  assert.equal(useSettings.getState().deviceId, null);
  assert.equal(useSettings.getState().hostFilter, null);

  useSettings.getState().set({ server: "mock://demo" });
  useSettings.getState().signOut();
  assert.equal(useSettings.getState().lastServer, "https://pocket.example.com");

  // allAgents and findAgent
  const a1: Agent = {
    key: "h1:hc:1",
    deviceId: "h1",
    source: "hc",
    localId: "1",
    harness: "claude",
    status: "idle",
    statusSince: 1,
    updatedAt: 1,
    isShell: false,
  };
  const a2: Agent = { ...a1, key: "h2:hc:2", deviceId: "h2", localId: "2" };
  useLive.setState({ agents: { h1: [a1], h2: [a2] } });
  assert.equal(allAgents(useLive.getState().agents).length, 2);
  assert.equal(findAgent("h2:hc:2")?.localId, "2");
  assert.equal(findAgent("missing"), undefined);
  useLive.getState().reset();
  assert.equal(allAgents(useLive.getState().agents).length, 0);

  // usePending caps per-agent list at 20 and cleans empty agent key on drop
  const key = "h1:hc:cap";
  usePending.setState({ byAgent: {} });
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) {
    ids.push(usePending.getState().add(key, `msg-${i}`));
  }
  const list = usePending.getState().byAgent[key]!;
  assert.equal(list.length, 20);
  assert.equal(list[0]!.text, "msg-5");
  assert.equal(list[19]!.text, "msg-24");

  usePending.getState().update(key, ids[24]!, { state: "sent" });
  assert.equal(usePending.getState().byAgent[key]![19]!.state, "sent");
  usePending.getState().drop(key, ids);
  assert.equal(usePending.getState().byAgent[key], undefined);

  // Toast monotonic IDs & dismiss
  const id0 = useAppToast.getState().id;
  showAppToast("Saved", { tone: "info", duration: 2000 });
  assert.equal(useAppToast.getState().id, id0 + 1);
  assert.equal(useAppToast.getState().message, "Saved");
  assert.equal(useAppToast.getState().duration, 2000);
  useAppToast.getState().dismiss();
  assert.equal(useAppToast.getState().message, null);

  // safeAsyncStorage swallows quota/SQLite failures cleanly
  storageShouldThrow = true;
  try {
    assert.equal(await safeAsyncStorage.getItem("k"), null);
    await safeAsyncStorage.setItem("k", "v");
    await safeAsyncStorage.removeItem("k");
  } finally {
    storageShouldThrow = false;
  }
});

// ---------------------------------------------------------------------------
// drafts.ts & subnav.ts
// ---------------------------------------------------------------------------

test("drafts persist and clear cleanly after hydration, and subnav parses trails safely", async () => {
  storageMap.clear();
  await hydrateMobileDrafts();

  // Empty agentKey is a safe no-op
  setMobileDraftText("", "ignored");
  assert.deepEqual(getMobileDraft(""), { text: "", pictures: [] });

  setMobileDraftText("ag:1", "hello draft");
  const pic = { id: "p1", name: "a.jpg", mime: "image/jpeg" as const, data: "AA==", width: 10, height: 10, bytes: 1 };
  setMobileDraftPictures("ag:1", [pic]);
  assert.equal(getMobileDraft("ag:1").text, "hello draft");
  assert.equal(getMobileDraft("ag:1").pictures.length, 1);

  clearMobileDraft("ag:1");
  assert.deepEqual(getMobileDraft("ag:1"), { text: "", pictures: [] });

  // subnav
  assert.equal(subLabel({ title: "  Sub Title  ", preview: "line1\nline2", harness: "claude" }), "Sub Title");
  assert.equal(subLabel({ title: " ", preview: "first line\nsecond line", harness: "claude" }), "first line");
  assert.equal(subLabel({ harness: "codex" }), "codex");

  assert.deepEqual(parseTrail(undefined), []);
  assert.deepEqual(parseTrail(["not-string"]), []);
  assert.deepEqual(parseTrail("{bad json"), []);
  assert.deepEqual(parseTrail(JSON.stringify({ k: "not-array" })), []);
  assert.deepEqual(
    parseTrail(JSON.stringify([{ k: "s1", t: "One" }, { k: 123, t: "Bad" }, null, { k: "s2", t: "Two" }])),
    [
      { k: "s1", t: "One" },
      { k: "s2", t: "Two" },
    ],
  );
  assert.equal(SUB_STATUS.working, "工作中");
  assert.equal(SUB_STATUS.idle, "空闲");
});

// ---------------------------------------------------------------------------
// theme/tokens.ts
// ---------------------------------------------------------------------------

test("makePalette, statusColors, agentStatusLabel, and spaceColors maintain valid colors and WCAG >= 4.5 contrast", () => {
  const lightBase = makePalette(false);
  const darkBase = makePalette(true);
  assert.equal(lightBase.dark, false);
  assert.equal(darkBase.dark, true);

  // Every built-in theme renders valid hex colors in both light and dark requests
  for (const raw of MOBILE_BUILTIN_THEME_JSON) {
    const pack = raw as Parameters<typeof makePalette>[1];
    for (const dark of [false, true]) {
      const pal = makePalette(dark, pack);
      assert.ok(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(pal.page));
      assert.ok(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(pal.ink));
      assert.ok(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(pal.primary));
    }
  }

  // Invalid token strings inside a pack safely fall back to base hex colors, while 8-digit hex is accepted
  const customPack = {
    schemaVersion: 1 as const,
    id: "custom",
    name: "Custom",
    nameZh: "自定义",
    version: "1.0.0",
    author: { name: "Test" },
    license: "MIT",
    description: "",
    descriptionZh: "",
    tags: [],
    defaultMode: "light" as const,
    modes: ["light" as const],
    preview: {},
    variants: {
      light: {
        tokens: { page: "javascript:bad", ink: "#123456FF", primary: "#112233" },
        terminal: {},
      },
    },
  };
  const pal = makePalette(true, customPack); // falls back to light variant since dark is absent
  assert.equal(pal.dark, false);
  assert.equal(pal.page, lightBase.page);
  assert.equal(pal.ink, "#123456FF");
  assert.equal(pal.primary, "#112233");

  // All AgentStatus labels & WCAG >= 4.5 contrast in both light and dark modes
  const statuses: AgentStatus[] = ["blocked", "working", "done", "idle", "unknown"];
  for (const st of statuses) {
    assert.equal(agentStatusLabel({ status: st }), statusLabel[st]);
    assert.equal(agentStatusLabel({ status: st, errored: true }), "出错了");
    for (const dark of [false, true]) {
      const pair = statusColors(st, dark);
      const ratio = contrast(pair.fg, pair.bg);
      assert.ok(ratio >= 4.5, `statusColors(${st}, dark=${dark}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }

  // spaceColors contrast >= 4.5 across all 5 swatches in light & dark
  for (let i = 0; i < 15; i++) {
    for (const dark of [false, true]) {
      const pair = spaceColors(`space-${i}`, dark, stableHash);
      const ratio = contrast(pair.fg, pair.bg);
      assert.ok(ratio >= 4.5, `spaceColors(space-${i}, dark=${dark}) contrast ${ratio.toFixed(2)} < 4.5`);
    }
  }
});

// ---------------------------------------------------------------------------
// mockConfig.ts
// ---------------------------------------------------------------------------

test("mockConfig enforces optimistic concurrency (rev), validation rules, key hints, and reset", async () => {
  mockConfig.restart();
  const v0 = await mockConfig.view();
  assert.equal(v0.rev, 7);
  assert.ok(v0.providers.some((p) => p.id === "custom" && p.from === "server"));

  // Stale rev throws 409 conflict
  const conflict = await expectRejects(() => mockConfig.change({ rev: v0.rev - 1, reset: true }));
  assert.equal((conflict as { status?: number }).status, 409);

  // Server provider cannot be removed; non-server provider cannot be reset
  await expectRejects(() => mockConfig.change({ rev: v0.rev, providers: [{ id: "custom", remove: true }] }));
  await expectRejects(() => mockConfig.change({ rev: v0.rev, providers: [{ id: "deepseek", reset: true }] }));

  // Invalid provider ID, empty models, out-of-range voice speed, and whitespace key are rejected
  await expectRejects(() => mockConfig.change({ rev: v0.rev, providers: [{ id: "Bad_ID", protocol: "openai", baseUrl: "https://api.example.com" }] }));
  await expectRejects(() => mockConfig.change({ rev: v0.rev, models: [] }));
  await expectRejects(() => mockConfig.change({ rev: v0.rev, voice: { speed: 2.0 } }));
  await expectRejects(() => mockConfig.change({ rev: v0.rev, providers: [{ id: "deepseek", apiKey: "has space key" }] }));

  // Adding a provider with short key yields hint:null; >8 chars yields last 4 chars; duplicate models deduplicated
  const v1 = await mockConfig.change({
    rev: v0.rev,
    providers: [
      { id: "newprov", label: "New", protocol: "openai", baseUrl: "https://api.example.com/v1/", apiKey: "12345678" },
      { id: "deepseek", apiKey: "sk-test-placeholder-9876" },
    ],
    models: [
      { provider: "newprov", model: "demo-1" },
      { provider: "newprov", model: "demo-1" },
    ],
  });
  assert.equal(v1.rev, v0.rev + 1);
  const np = v1.providers.find((p) => p.id === "newprov")!;
  assert.equal(np.baseUrl, "https://api.example.com/v1");
  assert.equal(np.key.set, true);
  assert.equal(np.key.hint, null);
  assert.equal(v1.providers.find((p) => p.id === "deepseek")!.key.hint, "9876");
  assert.equal(v1.models.length, 1);

  // Empty prompt rejected
  await expectRejects(() => mockConfig.savePrompt("base", "   "));

  mockConfig.restart();
});
