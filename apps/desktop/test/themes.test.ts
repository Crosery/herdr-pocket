import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// ---- browser globals the engine needs (installed before the module loads) ----
const mem = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
  clear: () => mem.clear(),
  key: () => null,
  length: 0,
} as Storage;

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
const attrs = new Map<string, string>([["data-theme", "light"]]);
const root = {
  style: new FakeStyle(),
  setAttribute: (k: string, v: string) => void attrs.set(k, v),
  getAttribute: (k: string) => attrs.get(k) ?? null,
  removeAttribute: (k: string) => void attrs.delete(k),
};
(globalThis as unknown as { document: unknown }).document = { documentElement: root, querySelector: () => null };

const themes = await import("../src/lib/themes.ts");
const { getTerminalThemeSpec } = await import("../src/lib/terminalTheme.ts");

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const minimal = () => clone(themes.BUILTIN_THEMES.find((p) => p.id === "minimal-white")!);

function resetState(): void {
  mem.clear();
  root.style.props.clear();
  attrs.clear();
  attrs.set("data-theme", "light");
  themes.themeStore.reloadFromStorage();
}

test("built-in offline presets: 12 mainstream packs with pure-white minimal-white default, Gruvbox & Catppuccin included, all schema-valid and font-free", () => {
  assert.equal(themes.DEFAULT_THEME_ID, "minimal-white");
  const ids = themes.BUILTIN_THEMES.map((p) => p.id);
  assert.deepEqual(ids, [
    "minimal-white",
    "obsidian-slate",
    "blush-pink",
    "github-clean",
    "catppuccin",
    "gruvbox",
    "tokyo-night",
    "one-dark",
    "nord",
    "dracula",
    "rose-pine",
    "solarized",
  ]);
  for (const p of themes.BUILTIN_THEMES) {
    const r = themes.validateThemePack(p);
    assert.equal(r.ok, true, `${p.id}: ${r.ok ? "" : r.errors.join("; ")}`);
    for (const m of p.modes) {
      assert.equal(Object.keys(p.variants[m]!.tokens).filter((k) => (themes.REQUIRED_TOKEN_KEYS as readonly string[]).includes(k)).length, 56);
    }
  }
  assert.equal(themes.REQUIRED_TOKEN_KEYS.length, 56);
  assert.equal(themes.OPTIONAL_TOKEN_KEYS.length, 5);
  assert.equal((themes.OPTIONAL_TOKEN_KEYS as readonly string[]).some((k) => k.startsWith("font-")), false);
  // Minimal White is pure white in light mode and carries zero pink in its light primary/accent.
  const mw = minimal().variants.light!.tokens;
  assert.equal(mw.page, "#FFFFFF");
  assert.equal(mw.surface, "#FFFFFF");
  assert.equal(mw.primary, "#18181B");
  assert.equal(/ff8fb3|ff7ea8|ffe3ec/i.test(JSON.stringify(mw)), false);
});

test("switching light/dark mode or themes NEVER clears or mutates user font CSS variables", () => {
  resetState();
  root.style.setProperty("--font-body", '"Maple Mono NF CN", sans-serif');
  root.style.setProperty("--font-cute", '"Maple Mono NF CN", sans-serif');
  root.style.setProperty("--font-mono", '"Maple Mono NF CN", monospace');

  // Switching light -> dark -> light on default theme preserves fonts.
  themes.applyActiveTheme("dark");
  assert.equal(root.style.getPropertyValue("--font-body"), '"Maple Mono NF CN", sans-serif');
  assert.equal(root.style.getPropertyValue("--font-cute"), '"Maple Mono NF CN", sans-serif');
  assert.equal(root.style.getPropertyValue("--font-mono"), '"Maple Mono NF CN", monospace');

  // Switching to blush-pink, then tokyo-night, then back to minimal-white preserves fonts.
  themes.setActiveTheme("blush-pink");
  assert.equal(root.style.getPropertyValue("--font-body"), '"Maple Mono NF CN", sans-serif');
  themes.setActiveTheme("tokyo-night");
  assert.equal(root.style.getPropertyValue("--font-body"), '"Maple Mono NF CN", sans-serif');
  themes.setActiveTheme("minimal-white");
  assert.equal(root.style.getPropertyValue("--font-body"), '"Maple Mono NF CN", sans-serif');
  assert.equal(root.style.getPropertyValue("--font-cute"), '"Maple Mono NF CN", sans-serif');
  assert.equal(root.style.getPropertyValue("--font-mono"), '"Maple Mono NF CN", monospace');
  // Only font props remain on root.style; all theme color overrides are cleared.
  assert.deepEqual([...root.style.props.keys()].sort(), ["--font-body", "--font-cute", "--font-mono"]);

  // Font tokens in theme packs are explicitly rejected by validateThemePack.
  const withFont = minimal() as Record<string, any>;
  withFont.id = "bad-font-theme";
  withFont.variants.light.tokens["font-body"] = "Comic Sans MS";
  const r = themes.validateThemePack(withFont);
  assert.equal(r.ok, false);
});

test("validateThemePack enforces schema v1 and blocks CSS injection", () => {
  const ok = minimal();
  assert.equal(themes.validateThemePack(ok).ok, true);
  const bad = (mutate: (p: Record<string, any>) => void) => {
    const p = clone(ok) as Record<string, any>;
    mutate(p);
    const r = themes.validateThemePack(p);
    assert.equal(r.ok, false);
    return r.ok ? [] : r.errors;
  };
  bad((p) => (p.schemaVersion = 2));
  bad((p) => (p.id = "Bad Id"));
  bad((p) => (p.extra = true));
  bad((p) => delete p.variants.light.tokens.primary);
  bad((p) => (p.variants.light.tokens["--evil"] = "red"));
  bad((p) => (p.variants.light.tokens.position = "fixed"));
  bad((p) => (p.preview.light.page = "pink"));
  bad((p) => (p.modes = ["light"]) && (p.defaultMode = "dark"));
  bad((p) => delete p.variants.dark);
  bad((p) => delete p.variants.dark.terminal.red);
  for (const evil of [
    "url(https://x.example/a.png)",
    "URL (x)",
    "red; background: url(x)",
    "@import 'x.css'",
    "red} body{display:none",
    "{",
    "expression(alert(1))",
    "javascript:alert(1)",
    "data:text/html,x",
    "<script>alert(1)</script>",
    "red !important",
    "\\75rl(x)",
    "",
    "x".repeat(601),
  ]) {
    const errs = bad((p) => (p.variants.light.tokens.aura = evil));
    assert.ok(errs.some((e) => e.includes("aura")), `must reject ${JSON.stringify(evil.slice(0, 30))}`);
    assert.equal(themes.isSafeCssValue(evil), false);
  }
  bad((p) => (p.variants.dark.terminal.background = "url(x)"));
  assert.equal(themes.isSafeCssValue("linear-gradient(180deg, #FFFFFF 0%, #F7F8FA 100%)"), true);
  assert.equal(themes.isSafeCssValue("0 0 0 3px rgba(24, 24, 27, 0.28)"), true);
});

function registryFor(entries: Array<{ pack: any; text: string }>) {
  return {
    schemaVersion: 1,
    store: { id: "test-store", name: "Test Store" },
    themes: entries.map(({ pack, text }) => ({
      id: pack.id,
      name: pack.name,
      nameZh: pack.nameZh,
      version: pack.version,
      author: pack.author,
      license: pack.license,
      description: pack.description,
      descriptionZh: pack.descriptionZh,
      tags: pack.tags,
      featured: false,
      defaultMode: pack.defaultMode,
      modes: pack.modes,
      preview: pack.preview,
      path: `themes/${pack.id}/theme.json`,
      sha256: sha(text),
    })),
  };
}

test("validateThemeRegistry checks entries, hashes and relative paths", () => {
  const p = minimal();
  p.id = "test-dusk";
  const text = JSON.stringify(p);
  const reg = registryFor([{ pack: p, text }]);
  assert.equal(themes.validateThemeRegistry(reg).ok, true);
  for (const mutate of [
    (r: any) => (r.themes[0].sha256 = "abc"),
    (r: any) => (r.themes[0].path = "../../etc/passwd.json"),
    (r: any) => (r.themes[0].path = "/abs/theme.json"),
    (r: any) => (r.themes[0].path = "themes/x/theme.css"),
    (r: any) => r.themes.push(clone(r.themes[0])),
    (r: any) => (r.schemaVersion = 3),
    (r: any) => delete r.store,
  ]) {
    const r = clone(reg);
    mutate(r);
    assert.equal(themes.validateThemeRegistry(r).ok, false);
  }
});

test("SHA-256 verification matches a known vector", async () => {
  assert.equal(await themes.sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await themes.sha256Hex("主题"), sha("主题"));
});

test("store source mirrors: raw GitHub URLs race jsDelivr, gh-proxy and direct", () => {
  assert.deepEqual(themes.mirrorCandidates(themes.OFFICIAL_SOURCE_URL), [
    "https://cdn.jsdelivr.net/gh/Crosery/herdr-pocket-extensions@main/extensions.json",
    "https://gh-proxy.com/https://raw.githubusercontent.com/Crosery/herdr-pocket-extensions/main/extensions.json",
    "https://raw.githubusercontent.com/Crosery/herdr-pocket-extensions/main/extensions.json",
  ]);
  assert.deepEqual(themes.mirrorCandidates("https://themes.example.com/registry.json"), ["https://themes.example.com/registry.json"]);
  assert.deepEqual(themes.mirrorCandidates("http://themes.example.com/registry.json"), []);
  assert.deepEqual(themes.mirrorCandidates("not a url"), []);
});

test("a stale mirror loses the SHA-verified race; all candidates failing reports a clear error", async () => {
  const good = "fresh";
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.includes("jsdelivr")) return new Response("stale");
    if (url.includes("gh-proxy")) return new Response("nope", { status: 502 });
    return new Response(good);
  }) as unknown as typeof fetch;
  const r = await themes.fetchTextWithMirrors("https://raw.githubusercontent.com/o/r/main/t.json", { fetchImpl, expectedSha256: sha(good), staggerMs: 0 });
  assert.equal(r.text, good);
  assert.equal(r.via, "https://raw.githubusercontent.com/o/r/main/t.json");
  await assert.rejects(
    themes.fetchTextWithMirrors("https://raw.githubusercontent.com/o/r/main/t.json", {
      fetchImpl: (async () => new Response("x", { status: 404 })) as unknown as typeof fetch,
      staggerMs: 0,
    }),
    /主题源无法访问/,
  );
});

test("store sources: add (HTTPS only, no duplicates), toggle, remove; official is permanent; all persisted", () => {
  resetState();
  assert.equal(themes.themeStore.get().sources.length, 1);
  assert.equal(themes.themeStore.get().sources[0]!.url, themes.OFFICIAL_SOURCE_URL);
  assert.equal(themes.addThemeSource("http://insecure.example.com/registry.json").ok, false);
  assert.equal(themes.addThemeSource("https://user:pw@x.example.com/registry.json").ok, false);
  const added = themes.addThemeSource("https://themes.example.com/registry.json");
  assert.equal(added.ok, true);
  assert.equal(themes.addThemeSource("https://themes.example.com/registry.json").ok, false, "duplicate");
  if (!added.ok) return;
  themes.toggleThemeSource(added.source.id, false);
  themes.removeThemeSource(themes.OFFICIAL_SOURCE_ID);
  themes.themeStore.reloadFromStorage();
  const sources = themes.themeStore.get().sources;
  assert.equal(sources.length, 2);
  assert.equal(sources[1]!.enabled, false);
  themes.removeThemeSource(added.source.id);
  themes.themeStore.reloadFromStorage();
  assert.equal(themes.themeStore.get().sources.length, 1);
});

test("install from store (SHA-256 verified) applies DOM tokens + xterm palette; switching back to blush-pink cleans up", async () => {
  resetState();
  const pack = minimal();
  pack.id = "test-dusk";
  pack.nameZh = "测试暮色";
  const text = JSON.stringify(pack, null, 2);
  const reg = registryFor([{ pack, text }]);
  const fetchImpl = (async (url: string) => {
    if (url.endsWith("extensions.json") || url.endsWith("registry.json")) return new Response(JSON.stringify(reg));
    if (url.endsWith("themes/test-dusk/theme.json")) return new Response(text);
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
  const cat = await themes.refreshThemeSource(themes.OFFICIAL_SOURCE_ID, { fetchImpl, staggerMs: 0 });
  assert.equal(cat.status, "ready");
  assert.deepEqual(themes.storeEntries().map((e) => e.entry.id), ["test-dusk"]);

  // Tampered file: SHA mismatch on every mirror, nothing installed.
  const tampered = (async (url: string) => (url.endsWith("theme.json") ? new Response(text.replace("#18181B", "#FF0000")) : new Response("", { status: 404 }))) as unknown as typeof fetch;
  await assert.rejects(themes.installThemeFromStore(themes.OFFICIAL_SOURCE_ID, reg.themes[0] as never, { fetchImpl: tampered, staggerMs: 0 }));
  assert.equal(themes.themeStore.get().installed.length, 0);

  await themes.installThemeFromStore(themes.OFFICIAL_SOURCE_ID, reg.themes[0] as never, { fetchImpl, staggerMs: 0 });
  assert.equal(themes.themeStore.get().activeId, "test-dusk");
  assert.equal(root.style.getPropertyValue("--primary"), "#18181B");
  assert.equal(root.style.getPropertyValue("--page"), "#FFFFFF");
  assert.equal(attrs.get("data-pocket-theme"), "test-dusk");
  assert.equal(getTerminalThemeSpec("light").theme.background, "#FFFFFF");
  assert.equal(getTerminalThemeSpec("dark").theme.background, "#0B0C0F");
  assert.ok(mem.get(themes.THEME_BOOT_KEY)?.includes("test-dusk"), "boot cache written for zero-FOUC startup");

  themes.applyActiveTheme("dark");
  assert.equal(root.style.getPropertyValue("--primary"), "#E4E4E7");

  themes.setActiveTheme("minimal-white");
  assert.equal(root.style.props.size, 0, "default theme leaves zero overrides");
  assert.equal(attrs.has("data-pocket-theme"), false);
  assert.equal(mem.has(themes.THEME_BOOT_KEY), false);
  assert.equal(getTerminalThemeSpec("light").theme.background, "#ffffff", "built-in Paper preset back");

  // Persisted across reloads; uninstall of the active theme falls back to the default.
  themes.setActiveTheme("test-dusk");
  themes.themeStore.reloadFromStorage();
  assert.equal(themes.themeStore.get().activeId, "test-dusk");
  themes.uninstallTheme("test-dusk");
  assert.equal(themes.themeStore.get().activeId, "minimal-white");
  assert.equal(root.style.props.size, 0);
});

test("single-mode themes paint their own variant in the other app mode", () => {
  resetState();
  const p = minimal() as any;
  p.id = "test-dark-only";
  p.modes = ["dark"];
  p.defaultMode = "dark";
  delete p.variants.light;
  delete p.preview.light;
  const r = themes.importThemeJson(JSON.stringify(p));
  assert.equal(r.ok, true);
  assert.equal(themes.resolveThemeMode("light"), "dark");
  assert.equal(themes.applyActiveTheme("light"), "dark");
  assert.equal(root.style.getPropertyValue("--page"), "#0E0F12");
  assert.equal(getTerminalThemeSpec("light").mode, "dark");
});

test("local JSON import validates with Chinese feedback, updates the same id, and export round-trips", () => {
  resetState();
  const bad = themes.importThemeJson("{ not json");
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.errors[0]!, /JSON/);
  const evil = minimal() as any;
  evil.id = "evil";
  evil.variants.light.tokens.aura = "url(https://x.example/p.png)";
  const ev = themes.importThemeJson(JSON.stringify(evil));
  assert.equal(ev.ok, false);
  if (!ev.ok) assert.ok(ev.errors.some((e) => /不安全/.test(e)));
  const def = themes.importThemeJson(JSON.stringify(themes.BUILTIN_THEMES[0]));
  assert.equal(def.ok, false, "minimal-white id is reserved for the default");

  const mine = minimal() as any;
  mine.id = "my-theme";
  const first = themes.importThemeJson(JSON.stringify(mine));
  assert.equal(first.ok && first.replaced, false);
  assert.equal(themes.themeStore.get().activeId, "my-theme");
  mine.variants.light.tokens.primary = "#123456";
  mine.version = "1.0.1";
  const second = themes.importThemeJson(JSON.stringify(mine));
  assert.equal(second.ok && second.replaced, true);
  assert.equal(themes.themeStore.get().installed.length, 1);
  assert.equal(root.style.getPropertyValue("--primary"), "#123456", "re-import applies immediately");

  const exported = JSON.parse(themes.exportThemeTemplate());
  assert.equal(exported.id, "my-theme");
  assert.equal(themes.validateThemePack(exported).ok, true);
  assert.equal(JSON.parse(themes.exportThemeTemplate("blush-pink")).id, "blush-pink");
});

test("stylesheets: no stray pink literals left in terminal/app CSS; H5 parity follows installed themes", () => {
  const css = (f: string) => readFileSync(new URL(`../src/styles/${f}`, import.meta.url), "utf8");
  const term = css("terminal.css");
  assert.equal(/#ff8fb3|#f9d7e5/i.test(term), false);
  const app = css("app.css");
  assert.equal(/rgba\(184, 58, 82|#ec4899|#e11d48|#f43f5e|rgba\(244, 63, 94/i.test(app), false);
  const mp = css("mobile-parity.css");
  assert.match(mp, /\.mp-shell \{[^}]*--mp-primary: var\(--primary\);/);
  assert.equal(/rgba\(255, 126, 168|#FF7EA8|#FFE3EC/i.test(mp), false);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes(themes.THEME_BOOT_KEY), "index.html boot script paints the cached theme before first frame");
  assert.ok(html.includes('k.indexOf("font-") !== 0'), "index.html boot script never overwrites user fonts");
  const lookPane = readFileSync(new URL("../src/views/settings/FramePanes.tsx", import.meta.url), "utf8");
  assert.match(lookPane, /<ActiveThemeRow\b[^\n]*openSettingsFrame\("plugins",\s*"themes"\)/, "Desktop LookPane must render ActiveThemeRow jumping to themes tab");
  const pluginsPane = readFileSync(new URL("../src/views/settings/PluginsPane.tsx", import.meta.url), "utf8");
  assert.match(pluginsPane, /<ThemeStorePanel\b/, "Desktop Extensions Marketplace (PluginsPane) must host ThemeStorePanel");
  assert.equal(/<ActiveThemeRow\b/.test(pluginsPane), false, "Extensions Marketplace must NOT duplicate ActiveThemeRow");
  assert.equal(/id:\s*"browser"/.test(pluginsPane), false, "AI Browser must NOT be hardcoded in built-in base assistant plugins");
  const panel = readFileSync(new URL("../src/components/ThemeStorePanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /<PocketSelect[\s\S]*ariaLabel="选择当前配色主题"/, "ThemeStorePanel must expose PocketSelect theme switcher");
  assert.match(panel, /更多主题/, "ActiveThemeRow must label the marketplace jump button as 更多主题");
  assert.match(panel, /isNewerSemver\(/, "ThemeStorePanel must use strict semver comparison instead of !==");
});

test("compareSemver & isNewerSemver prevent stale CDN downgrades (v1.0.0 must NEVER update v1.0.1)", async () => {
  const { compareSemver, isNewerSemver } = await import("@herdr-pocket/protocol");
  assert.equal(compareSemver("1.0.0", "1.0.1"), -1);
  assert.equal(isNewerSemver("1.0.0", "1.0.1"), false);
  assert.equal(isNewerSemver("1.0.1", "1.0.1"), false);
  assert.equal(isNewerSemver("1.0.2", "1.0.1"), true);
  assert.equal(isNewerSemver("1.10.0", "1.2.0"), true);
  assert.equal(isNewerSemver("2.0.0", "1.9.9"), true);
});

test("unified extensions store: plugin packs install, toggle, inject slash commands & webhook presets, and uninstall cleanly", async () => {
  resetState();
  const ext = await import("../src/lib/extensions.ts");
  ext.pluginStore.reloadFromStorage();
  const samplePlugin = {
    schemaVersion: 1,
    kind: "plugin",
    id: "prompt-test-pack",
    name: "Test Pack",
    nameZh: "测试指令包",
    version: "1.1.0",
    author: { name: "Herdr Pocket", url: "https://github.com/Crosery/herdr-pocket-extensions" },
    license: "MIT",
    category: "commands",
    icon: "code",
    description: "Test command pack for extensions marketplace.",
    descriptionZh: "测试扩展指令包",
    tags: ["test", "commands"],
    platforms: ["desktop", "h5", "mobile"],
    commands: [{ name: "/ext-demo", description: "示例指令", template: "执行示例检查流程" }],
  };
  const imp = ext.importPluginJson(JSON.stringify(samplePlugin));
  assert.equal(imp.ok, true);
  assert.equal(ext.getInstalledPluginCommands().length, 1);
  assert.equal(ext.getInstalledPluginCommands()[0]!.name, "/ext-demo");
  ext.setInstalledPluginEnabled("prompt-test-pack", false);
  assert.equal(ext.getInstalledPluginCommands().length, 0);
  ext.setInstalledPluginEnabled("prompt-test-pack", true);
  assert.equal(ext.getInstalledPluginCommands().length, 1);
  ext.uninstallPlugin("prompt-test-pack");
  assert.equal(ext.getInstalledPluginCommands().length, 0);
});

test("buildInstalledThemeOptions exposes all installed/built-in/local themes with swatches and groups custom packs first", () => {
  resetState();
  const baseOpts = themes.buildInstalledThemeOptions(themes.themeStore.get(), "light");
  assert.equal(baseOpts.length, 12);
  assert.equal(baseOpts.every((o) => !o.group), true, "flat list when only built-in packs exist");
  const gruv = baseOpts.find((o) => o.value === "gruvbox");
  assert.ok(gruv);
  assert.equal(gruv.label, "Gruvbox 复古暖调");
  assert.deepEqual(gruv.swatches, ["#F2E5BC", "#AF3A03", "#F6DFC9"]);
  const cat = baseOpts.find((o) => o.value === "catppuccin");
  assert.ok(cat);
  assert.equal(cat.label, "Catppuccin 小猫柔彩");

  const darkOpts = themes.buildInstalledThemeOptions(themes.themeStore.get(), "dark");
  const gruvDark = darkOpts.find((o) => o.value === "gruvbox");
  assert.deepEqual(gruvDark?.swatches, ["#1D2021", "#FABD2F", "#44371B"]);

  // Importing a local pack puts it at the top under 已安装（商店与本地）.
  const custom = minimal() as any;
  custom.id = "custom-vesper";
  custom.name = "Custom Vesper";
  custom.nameZh = "自定义暮光";
  const r = themes.importThemeJson(JSON.stringify(custom));
  assert.equal(r.ok, true);
  const withCustom = themes.buildInstalledThemeOptions(themes.themeStore.get(), "dark");
  assert.equal(withCustom.length, 13);
  assert.equal(withCustom[0]!.value, "custom-vesper");
  assert.equal(withCustom[0]!.group, "已安装（商店与本地）");
  assert.equal(withCustom[0]!.badge, "本地");
  assert.equal(withCustom[1]!.group, "内置主流主题");
});
