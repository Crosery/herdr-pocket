import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = resolve(TEST_DIR, "..");
const SRC_DIR = resolve(DESKTOP_DIR, "src");
const PROTOCOL_ENTRY_URL = pathToFileURL(resolve(DESKTOP_DIR, "../../packages/protocol/src/index.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        err &&
        typeof err === "object" &&
        "code" in err &&
        err.code === "ERR_MODULE_NOT_FOUND" &&
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+$/i.test(specifier)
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
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if ((url.endsWith(".tsx") || url.endsWith(".ts")) && !url.includes("/node_modules/") && !url.endsWith("v030-settings-ext-qa.test.ts")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

// ---- Fake browser DOM + localStorage installed before importing desktop stores ----
class FakeStyle {
  props = new Map<string, string>();
  setProperty(k: string, v: string) {
    this.props.set(k, v);
  }
  removeProperty(k: string) {
    this.props.delete(k);
    return "";
  }
  getPropertyValue(k: string) {
    return this.props.get(k) ?? "";
  }
}

const mem = new Map<string, string>();
let throwQuotaOnSet = false;
const storageMock: Storage = {
  get length() {
    return mem.size;
  },
  clear() {
    mem.clear();
  },
  getItem(k: string) {
    return mem.has(k) ? mem.get(k)! : null;
  },
  key(i: number) {
    return [...mem.keys()][i] ?? null;
  },
  removeItem(k: string) {
    mem.delete(k);
  },
  setItem(k: string, v: string) {
    if (throwQuotaOnSet) {
      const err = new Error("QuotaExceededError");
      err.name = "QuotaExceededError";
      throw err;
    }
    mem.set(k, String(v));
  },
};

const attrs = new Map<string, string>([["data-theme", "light"]]);
const rootEl = {
  style: new FakeStyle(),
  setAttribute: (k: string, v: string) => void attrs.set(k, v),
  getAttribute: (k: string) => attrs.get(k) ?? null,
  removeAttribute: (k: string) => void attrs.delete(k),
};

Object.defineProperty(globalThis, "localStorage", { value: storageMock, configurable: true });
Object.defineProperty(globalThis, "document", {
  value: {
    documentElement: rootEl,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: "visible",
  },
  configurable: true,
});

const protocol = await import("@herdr-pocket/protocol");
const themes = await import("../src/lib/themes.ts");
const fileIconThemes = await import("../src/lib/fileIconThemes.ts");
const extensions = await import("../src/lib/extensions.ts");
const themeStorePanel = await import("../src/components/ThemeStorePanel.tsx");
const fileTypeIcon = await import("../src/components/FileTypeIcon.tsx");

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const minimalTheme = () => clone(themes.BUILTIN_THEMES.find((p) => p.id === themes.DEFAULT_THEME_ID)!);

function resetAll(): void {
  throwQuotaOnSet = false;
  mem.clear();
  rootEl.style.props.clear();
  attrs.clear();
  attrs.set("data-theme", "light");
  themes.themeStore.reloadFromStorage();
  fileIconThemes.fileIconThemeStore.reloadFromStorage();
  extensions.pluginStore.reloadFromStorage();
}

function makeIconPack(id: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1 as const,
    kind: "icon-theme" as const,
    id,
    name: `Pack ${id}`,
    nameZh: `图标包 ${id}`,
    version: "1.0.0",
    author: { name: "QA", url: "https://example.com" },
    license: "MIT",
    description: "Test file icon theme pack for QA verification.",
    descriptionZh: "用于 QA 回归验证的测试图标主题包。",
    tags: ["test", "icons"],
    style: "filled" as const,
    folderStyle: "filled" as const,
    extends: protocol.DEFAULT_FILE_ICON_THEME_ID,
    preview: {
      style: "filled" as const,
      folderStyle: "filled" as const,
      folder: "#90A4AE",
      folderSrc: "#4CAF50",
      ts: "#3178C6",
      js: "#F7DF1E",
      py: "#3776AB",
      html: "#E44D26",
      md: "#42A5F5",
      json: "#FBC02D",
    },
    palette: {
      ts: "#3178C6",
    },
    iconDefinitions: {},
    fileExtensions: {},
    ...overrides,
  };
}

function makeIconRegistryEntry(pack: ReturnType<typeof makeIconPack>, text: string) {
  return {
    id: pack.id,
    kind: "icon-theme" as const,
    name: pack.name,
    nameZh: pack.nameZh,
    version: pack.version,
    author: pack.author,
    license: pack.license,
    description: pack.description,
    descriptionZh: pack.descriptionZh,
    tags: pack.tags,
    style: pack.style,
    folderStyle: pack.folderStyle,
    preview: pack.preview,
    path: `icon-themes/${pack.id}/icon-theme.json`,
    sha256: sha256(text),
  };
}

// -----------------------------------------------------------------------------
// 1. P0 CSS Exfiltration (`themes.ts` + `index.html`)
// -----------------------------------------------------------------------------

test("P0 CSS exfiltration: themes.ts DANGEROUS_CSS & index.html boot sanitizer block image-set(), -webkit-image-set(), image(), cross-fade()", () => {
  const vectors = [
    'image-set("https://evil.example/track.png" 1x)',
    'IMAGE-SET ( "https://evil.example/track.png" 1x )',
    '-webkit-image-set("https://evil.example/track.png" 1x)',
    'image("https://evil.example/track.png")',
    '1px solid image("https://evil.example/track.png")',
    'cross-fade(50% #fff, 50% "https://evil.example/track.png")',
    '-webkit-cross-fade(url(x), #fff, 50%)',
    "url(https://evil.example/a.png)",
    "@import 'https://evil.example/x.css'",
    "expression(alert(1))",
    "javascript:alert(1)",
    "data:image/svg+xml,<svg/>",
  ];

  const html = readFileSync(resolve(DESKTOP_DIR, "index.html"), "utf8");
  const bootRegexMatch = /!\/([^/\n]+)\/i\.test\(v\)/.exec(html);
  assert.ok(bootRegexMatch, "index.html boot script must contain the CSS value sanitizer regex");
  const bootRe = new RegExp(bootRegexMatch[1]!, "i");

  for (const evil of vectors) {
    assert.equal(themes.isSafeCssValue(evil), false, `isSafeCssValue must block ${evil}`);
    assert.equal(bootRe.test(evil), true, `index.html boot sanitizer must block ${evil}`);
    const p = minimalTheme() as Record<string, any>;
    p.id = "evil-exfil";
    p.variants.light.tokens.surface = evil;
    assert.equal(themes.validateThemePack(p).ok, false, `validateThemePack must reject ${evil}`);
  }

  for (const safe of [
    "#FFFFFF",
    "rgba(24, 24, 27, 0.28)",
    "linear-gradient(180deg, #FFFFFF 0%, #F7F8FA 100%)",
    "radial-gradient(circle, #fff 0%, #000 100%)",
    "color-mix(in srgb, #fff 80%, #000 20%)",
    "0 2px 8px rgba(15, 23, 42, 0.05)",
    "14px",
  ]) {
    assert.equal(themes.isSafeCssValue(safe), true, `isSafeCssValue must allow safe CSS value ${safe}`);
    assert.equal(bootRe.test(safe), false, `index.html boot sanitizer must allow safe CSS value ${safe}`);
  }
});

// -----------------------------------------------------------------------------
// 2. P0 Default File Icon Theme Shadowing Trap
// -----------------------------------------------------------------------------

test("P0 shadowing trap: DEFAULT_FILE_ICON_THEME_ID (vscode-material) is rejected on import, store install, and storage load", async () => {
  resetAll();
  const shadowed = JSON.parse(fileIconThemes.exportFileIconThemeTemplate(protocol.DEFAULT_FILE_ICON_THEME_ID));
  shadowed.palette.ts = "#FF00FF";
  const shadowedText = JSON.stringify(shadowed);

  // 1) Local import rejected
  const imp = fileIconThemes.importFileIconThemeJson(shadowedText);
  assert.equal(imp.ok, false);
  if (!imp.ok) assert.ok(imp.errors.some((e) => e.includes(protocol.DEFAULT_FILE_ICON_THEME_ID)));
  assert.equal(fileIconThemes.fileIconThemeStore.get().installed.length, 0);

  // 2) Store install rejected
  const fakeEntry = makeIconRegistryEntry(shadowed, shadowedText);
  await assert.rejects(
    () =>
      fileIconThemes.installFileIconThemeFromStore(themes.OFFICIAL_SOURCE_ID, fakeEntry, {
        fetchImpl: (async () => new Response(shadowedText, { status: 200 })) as unknown as typeof fetch,
        staggerMs: 0,
      }),
    /默认内置图标主题/,
  );
  assert.equal(fileIconThemes.fileIconThemeStore.get().installed.length, 0);

  // 3) Poisoned localStorage entry stripped on loadInstalled / reloadFromStorage
  mem.set(
    "herdr-pocket-icon-theme-installed-v1",
    JSON.stringify([{ pack: shadowed, source: "local", installedAt: Date.now() }]),
  );
  fileIconThemes.fileIconThemeStore.reloadFromStorage();
  assert.equal(fileIconThemes.fileIconThemeStore.get().installed.length, 0);
  const tsSpec = fileIconThemes.resolveActiveFileIcon({ name: "app.ts", mode: "dark" });
  assert.notEqual(tsSpec.color, "#FF00FF", "built-in vscode-material must remain unshadowed");

  // 4) Store catalog advertising newer vscode-material must NOT attach an unactionable update button
  const cat = {
    schemaVersion: 1,
    store: { id: "official", name: "Official" },
    updatedAt: "2026-12-05T00:00:00Z",
    themes: [],
    iconThemes: [{ ...fakeEntry, version: "9.9.9" }],
    plugins: [],
  };
  await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, {
    fetchImpl: (async () => new Response(JSON.stringify(cat), { status: 200 })) as unknown as typeof fetch,
    staggerMs: 0,
    freshnessWindowMs: 0,
  });
  const cards = fileIconThemes.buildFileIconThemeGallery("all", "");
  const defCard = cards.find((c) => c.id === protocol.DEFAULT_FILE_ICON_THEME_ID);
  assert.ok(defCard);
  assert.equal(defCard.store, undefined, "non-overridable default icon theme must not show an infinite update button");
});

// -----------------------------------------------------------------------------
// 3. P1 Stale `mergedCache` Invalidation on Parent Update / Uninstall
// -----------------------------------------------------------------------------

test("P1 mergedCache refreshes immediately when a parent icon theme is updated or uninstalled", () => {
  resetAll();
  const parentV1 = makeIconPack("parent-a", {
    palette: { customA: "#112233" },
    lightPalette: { customA: "#112233" },
    iconDefinitions: {
      "a-icon": { glyph: "code", color: "$customA" },
    },
    fileExtensions: { aaa: "a-icon" },
  });
  const childB = makeIconPack("child-b", {
    extends: "parent-a",
    palette: { ts: "#3178C6" },
    iconDefinitions: {},
    fileExtensions: {},
  });

  const impParent = fileIconThemes.importFileIconThemeJson(JSON.stringify(parentV1));
  assert.equal(impParent.ok, true, impParent.ok ? "" : impParent.errors.join("; "));
  const impChild = fileIconThemes.importFileIconThemeJson(JSON.stringify(childB));
  assert.equal(impChild.ok, true, impChild.ok ? "" : impChild.errors.join("; "));

  const before = fileIconThemes.resolveActiveFileIcon({ name: "demo.aaa", mode: "dark", themeId: "child-b" });
  assert.equal(before.iconKey, "a-icon");
  assert.equal(before.color, "#112233");

  // Update parent-a -> child-b must reflect the new parent color immediately (never stale #112233)
  const parentV2 = clone(parentV1);
  parentV2.version = "1.0.1";
  parentV2.palette.customA = "#ABCDEF";
  parentV2.lightPalette.customA = "#ABCDEF";
  assert.equal(fileIconThemes.importFileIconThemeJson(JSON.stringify(parentV2)).ok, true);

  const afterUpdate = fileIconThemes.resolveActiveFileIcon({ name: "demo.aaa", mode: "dark", themeId: "child-b" });
  assert.equal(afterUpdate.iconKey, "a-icon");
  assert.equal(afterUpdate.color, "#ABCDEF");

  // Uninstall parent-a -> child-b must drop parent-a mapping cleanly
  fileIconThemes.uninstallFileIconTheme("parent-a");
  const afterUninstall = fileIconThemes.resolveActiveFileIcon({ name: "demo.aaa", mode: "dark", themeId: "child-b" });
  assert.notEqual(afterUninstall.iconKey, "a-icon");
  assert.notEqual(afterUninstall.color, "#ABCDEF");
});

// -----------------------------------------------------------------------------
// 4. P1 LIVE CDN Stale Mirror Race + Background Seamless Upgrade + Forward Compat
// -----------------------------------------------------------------------------

test("P1 live CDN stale mirror race: fresher updatedAt beats fast stale jsDelivr mirror, and slower mirror upgrades seamlessly", async () => {
  resetAll();
  const sampleIcon = makeIconPack("dracula-icons");
  const sampleIconText = JSON.stringify(sampleIcon);
  const iconEntry = makeIconRegistryEntry(sampleIcon, sampleIconText);

  const staleCatalog = {
    schemaVersion: 1,
    store: { id: "official", name: "Herdr Pocket Extensions" },
    updatedAt: "2026-11-30T00:00:00Z",
    themes: [],
    iconThemes: [],
    plugins: [],
  };
  const freshCatalog = {
    schemaVersion: 1,
    store: { id: "official", name: "Herdr Pocket Extensions" },
    updatedAt: "2026-12-05T00:00:00Z",
    themes: [],
    iconThemes: [iconEntry],
    plugins: [],
  };

  // Case A: jsDelivr wins speed (2ms) with stale catalog; raw.githubusercontent.com finishes at 20ms within freshness window -> fresh wins!
  const fetchWithinWindow = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("cdn.jsdelivr.net")) {
      await new Promise((r) => setTimeout(r, 2));
      return new Response(JSON.stringify(staleCatalog), { status: 200 });
    }
    if (url.includes("gh-proxy.com")) {
      return new Response("upstream error", { status: 502 });
    }
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify(freshCatalog), { status: 200 });
  }) as unknown as typeof fetch;

  const resA = await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, {
    fetchImpl: fetchWithinWindow,
    staggerMs: 5,
    freshnessWindowMs: 120,
    timeoutMs: 2_000,
  });
  assert.equal(resA.status, "ready");
  assert.equal(resA.registry?.updatedAt, "2026-12-05T00:00:00Z");
  assert.equal(resA.registry?.iconThemes?.length, 1);
  assert.ok(resA.via?.includes("raw.githubusercontent.com"));

  // Case B: tie on updatedAt -> catalog with more entries (themes + iconThemes + plugins) wins
  assert.equal(
    themes.compareCatalogFreshness(
      { ...freshCatalog, updatedAt: "2026-12-05T00:00:00Z" } as never,
      { ...staleCatalog, updatedAt: "2026-12-05T00:00:00Z" } as never,
    ) > 0,
    true,
  );

  // Case C: raw mirror finishes AFTER the freshness window -> initial call resolves quickly, then store seamlessly upgrades
  resetAll();
  let resolveSlowRaw!: () => void;
  const slowRawDone = new Promise<void>((r) => {
    resolveSlowRaw = r;
  });
  const fetchSlowUpgrade = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("cdn.jsdelivr.net")) {
      return new Response(JSON.stringify(staleCatalog), { status: 200 });
    }
    if (url.includes("gh-proxy.com")) {
      return new Response("bad gateway", { status: 502 });
    }
    await new Promise((r) => setTimeout(r, 65));
    resolveSlowRaw();
    return new Response(JSON.stringify(freshCatalog), { status: 200 });
  }) as unknown as typeof fetch;

  const resC = await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, {
    fetchImpl: fetchSlowUpgrade,
    staggerMs: 0,
    freshnessWindowMs: 20,
    timeoutMs: 2_000,
  });
  assert.equal(resC.status, "ready");
  assert.equal(resC.registry?.iconThemes?.length, 0, "initial fast return uses stale mirror after freshness window");

  await slowRawDone;
  await new Promise((r) => setTimeout(r, 20));
  const upgraded = themes.themeStore.get().catalogs[themes.OFFICIAL_SOURCE_ID];
  assert.equal(upgraded?.status, "ready");
  assert.equal(upgraded?.registry?.updatedAt, "2026-12-05T00:00:00Z");
  assert.equal(upgraded?.registry?.iconThemes?.length, 1, "slower fresher mirror must seamlessly upgrade catalog");
});

test("forward compatibility: validateThemeRegistry skips unrecognized future plugins/iconThemes entries without failing catalog", () => {
  const sampleIcon = makeIconPack("valid-icons");
  const sampleIconText = JSON.stringify(sampleIcon);
  const reg = {
    schemaVersion: 1,
    store: { id: "official", name: "Official" },
    updatedAt: "2026-12-05T00:00:00Z",
    themes: [],
    iconThemes: [
      makeIconRegistryEntry(sampleIcon, sampleIconText),
      {
        id: "future-holo-icons",
        kind: "icon-theme",
        name: "Future Holo",
        nameZh: "未来全息图标",
        version: "2.0.0",
        author: { name: "Future" },
        license: "MIT",
        description: "Future icon theme with new style enum.",
        descriptionZh: "未来风格枚举。",
        tags: ["future"],
        style: "hologram-3d",
        folderStyle: "filled",
        preview: sampleIcon.preview,
        path: "icon-themes/future/icon-theme.json",
        sha256: sha256("future"),
      },
    ],
    plugins: [
      {
        id: "future-quantum-plugin",
        kind: "plugin",
        name: "Future Quantum",
        nameZh: "未来量子插件",
        version: "2.0.0",
        author: { name: "Future" },
        license: "MIT",
        category: "quantum-future",
        icon: "quantum-orb",
        description: "Future plugin category and icon.",
        descriptionZh: "未来分类与图标。",
        tags: ["future"],
        platforms: ["desktop"],
        path: "plugins/future/plugin.json",
        sha256: sha256("future-plugin"),
      },
    ],
  };

  const res = themes.validateThemeRegistry(reg);
  assert.equal(res.ok, true, `validateThemeRegistry must skip future entries: ${res.ok ? "" : res.errors.join("; ")}`);
  if (res.ok) {
    assert.equal(res.value.iconThemes?.length, 1);
    assert.equal(res.value.iconThemes?.[0]?.id, "valid-icons");
    assert.equal(res.value.plugins?.length, 0);
  }
});

// -----------------------------------------------------------------------------
// 5. P1 themes.ts Hardening: QuotaExceededError, minimal-white loop, races, boot `--r-*`, kind:"theme"
// -----------------------------------------------------------------------------

test("P1 themes.ts hardening: QuotaExceededError safe, no minimal-white infinite update loop, race guards, boot --r-* cleanup, kind:theme import", async () => {
  resetAll();

  // 1) QuotaExceededError in setActiveTheme never throws
  throwQuotaOnSet = true;
  assert.doesNotThrow(() => {
    const ok = themes.setActiveTheme("nord");
    assert.equal(ok, true);
  });
  assert.equal(themes.themeStore.get().activeId, "nord");
  throwQuotaOnSet = false;

  // 2) Boot-script optional `--r-*` var cleanup when switching to a theme that omits it
  rootEl.style.setProperty("--font-body", '"Maple Mono NF CN", sans-serif');
  rootEl.style.setProperty("--r-card", "4px");
  themes.setActiveTheme("blush-pink");
  assert.equal(rootEl.style.getPropertyValue("--r-card"), "", "untracked boot --r-card must be cleared when switching themes");
  assert.equal(rootEl.style.getPropertyValue("--font-body"), '"Maple Mono NF CN", sans-serif', "user --font-* must remain untouched");

  // 3) Store publishing newer minimal-white must NOT produce an unactionable update button
  const mw = minimalTheme();
  const mwText = JSON.stringify(mw);
  const mwCatalog = {
    schemaVersion: 1,
    store: { id: "official", name: "Official" },
    updatedAt: "2026-12-05T00:00:00Z",
    themes: [
      {
        id: themes.DEFAULT_THEME_ID,
        name: mw.name,
        nameZh: mw.nameZh,
        version: "9.9.9",
        author: mw.author,
        license: mw.license,
        description: mw.description,
        descriptionZh: mw.descriptionZh,
        tags: mw.tags,
        defaultMode: mw.defaultMode,
        modes: mw.modes,
        preview: mw.preview,
        path: "themes/minimal-white/theme.json",
        sha256: sha256(mwText),
      },
    ],
  };
  await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, {
    fetchImpl: (async () => new Response(JSON.stringify(mwCatalog), { status: 200 })) as unknown as typeof fetch,
    staggerMs: 0,
    freshnessWindowMs: 0,
  });
  const mwCard = themeStorePanel.buildThemeGallery("all", "").find((c) => c.id === themes.DEFAULT_THEME_ID);
  assert.ok(mwCard);
  assert.equal(mwCard.store, undefined, "minimal-white must NEVER offer an infinite update button");

  // 4) Overlapping refreshThemeSource: stale slow error must NOT overwrite fresher ready catalog
  const added = themes.addThemeSource("https://custom.example.com/extensions.json");
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const customId = added.source.id;

  let rejectSlowFirst!: (err: Error) => void;
  const slowFailFetch = (() =>
    new Promise<Response>((_, rej) => {
      rejectSlowFirst = rej;
    })) as unknown as typeof fetch;
  const fastOkFetch = (async () =>
    new Response(JSON.stringify({ schemaVersion: 1, store: { id: "c", name: "Custom" }, themes: [] }), {
      status: 200,
    })) as unknown as typeof fetch;

  const p1 = themes.refreshThemeSource(customId, { fetchImpl: slowFailFetch, freshnessWindowMs: 0 });
  const p2 = themes.refreshThemeSource(customId, { fetchImpl: fastOkFetch, freshnessWindowMs: 0 });
  const r2 = await p2;
  assert.equal(r2.status, "ready");
  rejectSlowFirst(new Error("late network error"));
  await p1;
  assert.equal(themes.themeStore.get().catalogs[customId]?.status, "ready", "stale error must not overwrite ready catalog");

  // 5) removeThemeSource mid-refresh must NOT leave a zombie catalog entry
  let resolveZombie!: (res: Response) => void;
  const zombieFetch = (() =>
    new Promise<Response>((res) => {
      resolveZombie = res;
    })) as unknown as typeof fetch;
  const pZombie = themes.refreshThemeSource(customId, { fetchImpl: zombieFetch, freshnessWindowMs: 0 });
  themes.removeThemeSource(customId);
  resolveZombie(new Response(JSON.stringify({ schemaVersion: 1, store: { id: "c", name: "Custom" }, themes: [] }), { status: 200 }));
  await pZombie;
  assert.equal(themes.themeStore.get().catalogs[customId], undefined, "removed source must not receive zombie catalog");

  // 6) Mid-download user theme switch must NOT be hijacked when slow install completes
  const slowTheme = minimalTheme() as Record<string, any>;
  slowTheme.id = "slow-race-theme";
  slowTheme.name = "Slow Race";
  slowTheme.nameZh = "慢速竞态主题";
  const slowText = JSON.stringify(slowTheme);
  let resolveSlowDownload!: (res: Response) => void;
  const slowDownloadFetch = (() =>
    new Promise<Response>((res) => {
      resolveSlowDownload = res;
    })) as unknown as typeof fetch;

  themes.setActiveTheme("minimal-white");
  const installPromise = themes.installThemeFromStore(
    themes.OFFICIAL_SOURCE_ID,
    {
      id: slowTheme.id,
      name: slowTheme.name,
      nameZh: slowTheme.nameZh,
      version: slowTheme.version,
      author: slowTheme.author,
      license: slowTheme.license,
      description: slowTheme.description,
      descriptionZh: slowTheme.descriptionZh,
      tags: slowTheme.tags,
      defaultMode: slowTheme.defaultMode,
      modes: slowTheme.modes,
      preview: slowTheme.preview,
      path: "themes/slow-race-theme/theme.json",
      sha256: sha256(slowText),
    },
    { fetchImpl: slowDownloadFetch, staggerMs: 0 },
  );
  // User switches manually to nord while download is in-flight
  themes.setActiveTheme("nord");
  resolveSlowDownload(new Response(slowText, { status: 200 }));
  await installPromise;
  assert.equal(themes.themeStore.get().activeId, "nord", "slow theme install must not hijack manually switched activeId");
  assert.equal(themes.themeStore.get().installed.some((t) => t.pack.id === "slow-race-theme"), true);

  // 7) Importing theme JSON with explicit `kind: "theme"` succeeds cleanly
  const withKind = minimalTheme() as Record<string, any>;
  withKind.kind = "theme";
  withKind.id = "theme-with-kind";
  const impKind = themes.importThemeJson(JSON.stringify(withKind));
  assert.equal(impKind.ok, true, `kind:"theme" must be accepted: ${impKind.ok ? "" : impKind.errors.join("; ")}`);
});

// -----------------------------------------------------------------------------
// 6. P1 FileTypeIcon Fixes: duotone PDF contrast, all 11 filled glyphs, single-mode theme mode, no inline display style, preview contrast
// -----------------------------------------------------------------------------

test("P1 FileTypeIcon: duotone PDF text contrasts against banner, all 11 filled glyphs use isBrightHex ink, no inline display style, single-mode theme mode & preview contrast", () => {
  resetAll();

  // 1) duotone PDF contrast (dark red and bright yellow)
  for (const color of ["#EF4444", "#F1FA8C"]) {
    const svg = renderToStaticMarkup(
      createElement(
        "svg",
        { viewBox: "0 0 16 16" },
        fileTypeIcon.renderFileGlyph({
          iconKey: "pdf",
          glyph: "pdf",
          color,
          style: "duotone",
          folderStyle: "duotone",
          isDir: false,
          expanded: false,
        }),
      ),
    );
    const expectedInk = fileTypeIcon.isBrightHex(color) ? "#1F2328" : "#FFFFFF";
    const textFill = /<text[^>]*fill="([^"]+)"/.exec(svg)?.[1];
    assert.equal(textFill, expectedInk, `duotone PDF text on ${color} must use contrasting ink ${expectedInk}, got ${textFill}`);
    assert.notEqual(textFill, color, `duotone PDF text must NEVER match solid banner fill ${color}`);
  }

  // 2) All 11 filled glyphs use dark ink #1F2328 on bright pastel hex and #FFFFFF on dark hex
  const elevenGlyphs = [
    "html",
    "css",
    "markdown",
    "readme",
    "node",
    "shell",
    "git",
    "lock",
    "video",
    "pdf",
    "lua",
  ] as const;
  for (const glyph of elevenGlyphs) {
    const brightSvg = renderToStaticMarkup(
      createElement(
        "svg",
        { viewBox: "0 0 16 16" },
        fileTypeIcon.renderFileGlyph({
          iconKey: glyph,
          glyph,
          color: "#F1FA8C",
          style: "filled",
          folderStyle: "filled",
          isDir: false,
          expanded: false,
        }),
      ),
    );
    assert.equal(brightSvg.includes("#1F2328"), true, `filled glyph "${glyph}" on bright #F1FA8C must render #1F2328 contrast ink`);
    assert.equal(brightSvg.includes("#FFFFFF"), false, `filled glyph "${glyph}" on bright #F1FA8C must not hardcode #FFFFFF`);

    const darkSvg = renderToStaticMarkup(
      createElement(
        "svg",
        { viewBox: "0 0 16 16" },
        fileTypeIcon.renderFileGlyph({
          iconKey: glyph,
          glyph,
          color: "#3178C6",
          style: "filled",
          folderStyle: "filled",
          isDir: false,
          expanded: false,
        }),
      ),
    );
    assert.equal(darkSvg.includes("#FFFFFF"), true, `filled glyph "${glyph}" on dark #3178C6 must render #FFFFFF contrast ink`);
  }

  // 3) No inline display:inline-block style on rendered <FileTypeIcon> svg
  const iconMarkup = renderToStaticMarkup(createElement(fileTypeIcon.FileTypeIcon, { name: "index.ts", size: 15 }));
  assert.match(iconMarkup, /class="file-type-icon"/);
  assert.equal(iconMarkup.includes("display:inline-block") || iconMarkup.includes("display: inline-block"), false);

  // 4) resolveEffectiveIconMode honors single-mode dark color theme even when pref is "light"
  const darkOnly = minimalTheme() as Record<string, any>;
  darkOnly.id = "single-dark-qa";
  darkOnly.modes = ["dark"];
  darkOnly.defaultMode = "dark";
  delete darkOnly.variants.light;
  delete darkOnly.preview.light;
  assert.equal(themes.importThemeJson(JSON.stringify(darkOnly)).ok, true);
  assert.equal(
    fileTypeIcon.resolveEffectiveIconMode("light", false, themes.themeStore.get()),
    "dark",
    "dark-only color theme must resolve icon mode to dark even when app pref is light",
  );
  themes.setActiveTheme(themes.DEFAULT_THEME_ID);
  assert.equal(fileTypeIcon.resolveEffectiveIconMode("system", true, themes.themeStore.get()), "dark");
  assert.equal(fileTypeIcon.resolveEffectiveIconMode("system", false, themes.themeStore.get()), "light");

  // 5) FileIconThemePreviewGrid SSR & surface contrast inversion for pastel dark palettes in light mode
  const draculaPreview = {
    style: "filled" as const,
    folderStyle: "filled" as const,
    folder: "#6272A4",
    folderSrc: "#50FA7B",
    ts: "#8BE9FD",
    js: "#F1FA8C",
    py: "#BD93F9",
    html: "#FF79C6",
    md: "#8BE9FD",
    json: "#F1FA8C",
  };
  assert.equal(
    fileTypeIcon.shouldInvertFileIconPreviewSurface(draculaPreview, "light"),
    true,
    "dracula-style bright pastel icons must invert to dark preview plate in light mode",
  );
  const draculaGridHtml = renderToStaticMarkup(
    createElement(fileTypeIcon.FileIconThemePreviewGrid, { preview: draculaPreview }),
  );
  assert.match(draculaGridHtml, /fit-preview is-contrast-inverted/);
  assert.match(draculaGridHtml, /data-preview-surface="dark"/);

  const monoPreview = {
    style: "minimal" as const,
    folderStyle: "minimal" as const,
    folder: "currentColor",
    folderSrc: "currentColor",
    ts: "currentColor",
    js: "currentColor",
    py: "currentColor",
    html: "currentColor",
    md: "currentColor",
    json: "currentColor",
  };
  assert.equal(
    fileTypeIcon.shouldInvertFileIconPreviewSurface(monoPreview, "light"),
    false,
    "minimal-mono currentColor icons must stay on native surface",
  );
  const monoGridHtml = renderToStaticMarkup(
    createElement(fileTypeIcon.FileIconThemePreviewGrid, { preview: monoPreview }),
  );
  assert.equal(monoGridHtml.includes("is-contrast-inverted"), false);
});

test("stress & async race: slow file icon theme install never hijacks manually switched activeId & rapid parent churn stays consistent", async () => {
  resetAll();
  const slowPack = makeIconPack("slow-icon-race");
  const slowText = JSON.stringify(slowPack);
  const entry = makeIconRegistryEntry(slowPack, slowText);
  let resolveFetch!: (res: Response) => void;
  const slowFetch = (() =>
    new Promise<Response>((res) => {
      resolveFetch = res;
    })) as unknown as typeof fetch;

  fileIconThemes.setActiveFileIconTheme(protocol.DEFAULT_FILE_ICON_THEME_ID);
  const p = fileIconThemes.installFileIconThemeFromStore(themes.OFFICIAL_SOURCE_ID, entry, {
    fetchImpl: slowFetch,
    staggerMs: 0,
  });
  // User manually switches to vscode-seti while download is in-flight
  fileIconThemes.setActiveFileIconTheme("vscode-seti");
  resolveFetch(new Response(slowText, { status: 200 }));
  await p;
  assert.equal(
    fileIconThemes.fileIconThemeStore.get().activeId,
    "vscode-seti",
    "slow icon theme install must NOT hijack manually switched activeId",
  );
  assert.equal(fileIconThemes.fileIconThemeStore.get().installed.some((t) => t.pack.id === "slow-icon-race"), true);

  // Rapid 50-cycle parent update + child resolution consistency check
  const child = makeIconPack("stress-child", { extends: "stress-parent", palette: { ts: "#3178C6" } });
  for (let i = 0; i < 50; i += 1) {
    const hex = `#${((0x102030 + i * 0x030201) & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
    const parent = makeIconPack("stress-parent", {
      version: `1.0.${i}`,
      palette: { dyn: hex },
      lightPalette: { dyn: hex },
      iconDefinitions: { "dyn-icon": { glyph: "code", color: "$dyn" } },
      fileExtensions: { dyn: "dyn-icon" },
    });
    assert.equal(fileIconThemes.importFileIconThemeJson(JSON.stringify(parent)).ok, true);
    if (i === 0) assert.equal(fileIconThemes.importFileIconThemeJson(JSON.stringify(child)).ok, true);
    const resolved = fileIconThemes.resolveActiveFileIcon({ name: "file.dyn", mode: "dark", themeId: "stress-child" });
    assert.equal(resolved.color, hex, `iteration ${i} must never serve stale cached parent color`);
  }
});

// -----------------------------------------------------------------------------
// 7. Settings > Appearance 1024x768 Layout, H5 Scrollbar, Races & Custom Capability Visibility
// -----------------------------------------------------------------------------

test("Settings > Appearance 1024x768 single-line layout, H5 segmented scroll, busyIds Set & BUILT_IN_XIAOYANG_IDS guardrails", () => {
  const css = readFileSync(resolve(SRC_DIR, "styles/theme-store.css"), "utf8");
  const mq1199 = /@media\s*\(max-width:\s*1199px\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.ok(mq1199.length > 0, "theme-store.css must define @media (max-width: 1199px)");
  assert.match(mq1199, /\.ts-active-select\s*\{[^}]*width:\s*170px;[^}]*min-width:\s*170px;[^}]*max-width:\s*170px;/);
  assert.match(mq1199, /\.ts-active-control\s*\{[^}]*gap:\s*6px;/);
  assert.match(mq1199, /\.settings-frame\s+\.ts-active-control\s+\.pk-btn\.sm\.ts-active-more-btn\s*\{[^}]*padding:\s*0\s+9px;[^}]*height:\s*32px;/);
  assert.match(css, /\.ext-mkt-head\s+\.segmented\s*\{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/);
  assert.match(css, /\.file-type-icon\s*\{[^}]*display:\s*inline-block;/);

  const panelSrc = readFileSync(resolve(SRC_DIR, "components/ThemeStorePanel.tsx"), "utf8");
  assert.equal(/useState<string \| null>\(null\)/.test(panelSrc), false, "ThemeStorePanel must use Set<string> busyIds, not single string|null");
  assert.match(panelSrc, /busyIds/);
  assert.match(panelSrc, /try\s*\{\s*text = await file\.text\(\);/);

  const pluginsSrc = readFileSync(resolve(SRC_DIR, "views/settings/PluginsPane.tsx"), "utf8");
  assert.match(pluginsSrc, /BUILT_IN_XIAOYANG_IDS\.has\(p\.id\)/, "PluginsPane must hide only BUILT_IN_XIAOYANG_IDS, never custom imported capability plugins");
  assert.equal(/p\.category === "capability" && p\.id !== "ai-browser"/.test(pluginsSrc), false);
  assert.match(pluginsSrc, /busyIds/);
});

// -----------------------------------------------------------------------------
// 8. OpenCU `computer-use` Plugin Card, Attribution & Runtime Controls
// -----------------------------------------------------------------------------

test("OpenCU computer-use plugin: explicit Daily-AC/opencu MIT attribution, fallback descriptor, v0.2.98 compatibility & PluginsPane wiring", async () => {
  resetAll();

  // 1) Explicit attribution constants & offline fallback item
  assert.equal(extensions.OPENCU_UPSTREAM.name, "Daily-AC/opencu");
  assert.equal(extensions.OPENCU_UPSTREAM.repoUrl, "https://github.com/Daily-AC/opencu");
  assert.equal(extensions.OPENCU_UPSTREAM.license, "MIT");
  assert.equal(extensions.OPENCU_UPSTREAM.copyright, "Copyright (c) 2026 OpenCU contributors");
  assert.equal(extensions.OPENCU_UPSTREAM.version, "0.9.2");

  const fallback = extensions.buildComputerUseFallbackItem(false);
  assert.equal(fallback.id, "computer-use");
  assert.equal(fallback.icon, "monitor");
  assert.equal(fallback.capability?.pocketPluginId, "computer-use");
  assert.equal(fallback.upstream?.name, "Daily-AC/opencu");
  assert.equal(fallback.upstream?.repoUrl, "https://github.com/Daily-AC/opencu");
  assert.equal(fallback.upstream?.license, "MIT");

  // 2) Store entry using legacy icon:"terminal" (for v0.2.98 compat) still upgrades to Monitor icon + Daily-AC/opencu MIT attribution
  const legacyCuEntry = {
    id: "computer-use",
    kind: "plugin" as const,
    name: "Computer Use (OpenCU)",
    nameZh: "跨端桌面操控 (OpenCU)",
    version: "1.0.0",
    author: { name: "Herdr Pocket", url: "https://github.com/Crosery/herdr-pocket-extensions" },
    license: "MIT",
    category: "workflow" as const,
    icon: "terminal" as const,
    description: "Cross-platform desktop and Android automation powered by Daily-AC/opencu.",
    descriptionZh: "基于 Daily-AC/opencu (MIT) 的跨端桌面操控插件。",
    tags: ["computer-use", "opencu"],
    platforms: ["desktop" as const, "h5" as const, "mobile" as const],
    capability: { pocketPluginId: "computer-use" as const, cli: "hrp cu" },
    path: "plugins/computer-use/plugin.json",
    sha256: sha256("cu-pack"),
  };
  const cat = {
    schemaVersion: 1,
    store: { id: "official", name: "Official" },
    updatedAt: "2026-12-05T00:00:00Z",
    themes: [],
    plugins: [legacyCuEntry],
  };
  await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, {
    fetchImpl: (async () => new Response(JSON.stringify(cat), { status: 200 })) as unknown as typeof fetch,
    staggerMs: 0,
    freshnessWindowMs: 0,
  });

  const market = extensions.buildPluginMarketplace("opencu");
  assert.equal(market.length, 1);
  assert.equal(market[0]!.id, "computer-use");
  assert.equal(market[0]!.icon, "monitor", "computer-use must render Monitor icon even when store uses terminal for v0.2.98 compat");
  assert.equal(market[0]!.upstream?.name, "Daily-AC/opencu");
  assert.equal(market[0]!.upstream?.repoUrl, "https://github.com/Daily-AC/opencu");
  assert.equal(market[0]!.upstream?.license, "MIT");

  // 3) Imported custom category:"capability" plugin is NOT hidden by BUILT_IN_XIAOYANG_IDS
  assert.equal(extensions.BUILT_IN_XIAOYANG_IDS.size, 5);
  assert.equal(extensions.BUILT_IN_XIAOYANG_IDS.has("xiaoyang-herdr"), true);
  assert.equal(extensions.BUILT_IN_XIAOYANG_IDS.has("custom-capability-pack"), false);

  // 4) PluginsPane.tsx wiring & UI component rule guardrails
  const pluginsSrc = readFileSync(resolve(SRC_DIR, "views/settings/PluginsPane.tsx"), "utf8");
  assert.match(pluginsSrc, /\bMonitor\b/);
  assert.match(pluginsSrc, /monitor:\s*Monitor/);
  assert.match(pluginsSrc, /"plugins\.computerUse"/);
  assert.match(pluginsSrc, /"cu\.status"/);
  assert.match(pluginsSrc, /"cu\.install"/);
  assert.match(pluginsSrc, /actor:\s*"user"/);
  assert.match(pluginsSrc, /"cu\.doctor"/);
  assert.match(pluginsSrc, /openExternalUrl\(/);
  assert.match(pluginsSrc, /安装 OpenCU 运行时/);
  assert.match(pluginsSrc, /环境诊断/);
  assert.match(pluginsSrc, /Powered by /);
  assert.doesNotMatch(pluginsSrc, /<(?:select|option)\b|window\.(?:confirm|alert|prompt)/);
});
