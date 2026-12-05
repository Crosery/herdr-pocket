import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  DEFAULT_FILE_ICON_THEME_ID,
  validateFileIconThemePack,
  type FileIconThemePackV1,
} from "@herdr-pocket/protocol";
import { BUILTIN_FILE_ICON_THEMES } from "../src/lib/fileIconPresets.ts";
import {
  availableFileIconThemes,
  buildFileIconThemeGallery,
  buildInstalledFileIconThemeOptions,
  exportFileIconThemeTemplate,
  fileIconThemeStore,
  importFileIconThemeJson,
  installFileIconThemeFromStore,
  resolveActiveFileIcon,
  setActiveFileIconTheme,
  uninstallFileIconTheme,
} from "../src/lib/fileIconThemes.ts";
import {
  OFFICIAL_SOURCE_ID,
  refreshThemeSource,
  themeStore,
  validateThemeRegistry,
} from "../src/lib/themes.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

function withFreshStorage<T>(fn: () => T | Promise<T>): Promise<T> {
  const prev = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { value: makeMemoryStorage(), configurable: true });
  themeStore.reloadFromStorage();
  fileIconThemeStore.reloadFromStorage();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", { value: prev, configurable: true });
      }
      themeStore.reloadFromStorage();
      fileIconThemeStore.reloadFromStorage();
    });
}

function makeDownloadablePack(id = "tokyo-test-icons", version = "1.0.0"): FileIconThemePackV1 {
  return {
    schemaVersion: 1,
    kind: "icon-theme",
    id,
    name: "Tokyo Test Icons",
    nameZh: "东京测试图标",
    version,
    author: { name: "Test Author", url: "https://example.com" },
    license: "MIT",
    description: "Downloadable test file icon pack with safe custom SVG shapes.",
    descriptionZh: "带安全矢量图元的可下载测试图标主题。",
    tags: ["tokyo", "test", "vscode"],
    style: "outlined",
    folderStyle: "outlined",
    extends: DEFAULT_FILE_ICON_THEME_ID,
    preview: {
      style: "outlined",
      folderStyle: "outlined",
      folder: "#7AA2F7",
      folderSrc: "#73DACA",
      ts: "#38BDF8",
      js: "#FACC15",
      py: "#60A5FA",
      html: "#FB7185",
      md: "#C084FC",
      json: "#FBBF24",
    },
    palette: {
      folder: "#7AA2F7",
      folderSrc: "#73DACA",
      ts: "#38BDF8",
      py: "#60A5FA",
      customStar: "#F472B6",
    },
    lightPalette: {
      folder: "#34548A",
      folderSrc: "#166775",
      ts: "#0284C7",
      py: "#2563EB",
      customStar: "#DB2777",
    },
    iconDefinitions: {
      "star-file": {
        glyph: "custom",
        color: "$customStar",
        shapes: [
          {
            tag: "polygon",
            points: "8,1.5 10,6 14.5,6.4 11,9.5 12.1,14.2 8,11.7 3.9,14.2 5,9.5 1.5,6.4 6,6",
            fill: "$customStar",
          },
        ],
      },
    },
    fileExtensions: {
      star: "star-file",
    },
  };
}

test("ships 4 validated offline VS Code-style built-in file icon themes", async () => {
  await withFreshStorage(() => {
    assert.ok(BUILTIN_FILE_ICON_THEMES.length >= 4);
    for (const pack of BUILTIN_FILE_ICON_THEMES) {
      const r = validateFileIconThemePack(pack);
      assert.equal(r.ok, true, `Built-in pack ${pack.id} failed: ${!r.ok ? r.errors.join("; ") : ""}`);
    }
    const ids = availableFileIconThemes().map((t) => t.pack.id);
    assert.equal(ids.includes("vscode-material"), true);
    assert.equal(ids.includes("vscode-seti"), true);
    assert.equal(ids.includes("catppuccin-icons"), true);
    assert.equal(ids.includes("minimal-mono"), true);
  });
});

test("downloads, verifies SHA-256 with mirror failover, installs, persists, and uninstalls cleanly", async () => {
  await withFreshStorage(async () => {
    const packV1 = makeDownloadablePack("tokyo-test-icons", "1.0.0");
    const packV1Text = `${JSON.stringify(packV1, null, 2)}\n`;
    const packV1Sha = sha256(packV1Text);

    const catalog = {
      schemaVersion: 1,
      store: { id: "test-store", name: "Test Extensions", nameZh: "测试扩展市场" },
      updatedAt: "2026-12-05T00:00:00Z",
      themes: [],
      iconThemes: [
        {
          id: packV1.id,
          kind: "icon-theme",
          name: packV1.name,
          nameZh: packV1.nameZh,
          version: packV1.version,
          author: packV1.author,
          license: packV1.license,
          description: packV1.description,
          descriptionZh: packV1.descriptionZh,
          tags: packV1.tags,
          style: packV1.style,
          folderStyle: packV1.folderStyle,
          preview: packV1.preview,
          path: "icon-themes/tokyo-test-icons/icon-theme.json",
          sha256: packV1Sha,
        },
      ],
      plugins: [],
    };
    assert.equal(validateThemeRegistry(catalog).ok, true);

    // Tampered jsDelivr mirror loses the race; authentic raw URL wins SHA-256 check
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("extensions.json")) return new Response(JSON.stringify(catalog), { status: 200 });
      if (url.includes("cdn.jsdelivr.net")) return new Response('{"tampered":true}', { status: 200 });
      if (url.includes("icon-themes/tokyo-test-icons/icon-theme.json")) {
        return new Response(packV1Text, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const cat = await refreshThemeSource(OFFICIAL_SOURCE_ID, { fetchImpl: mockFetch, staggerMs: 5 });
    assert.equal(cat.status, "ready");
    assert.equal(cat.registry?.iconThemes?.length, 1);

    const storeCards = buildFileIconThemeGallery("store", "");
    assert.equal(storeCards.some((c) => c.id === "tokyo-test-icons"), true);

    const entry = cat.registry!.iconThemes![0]!;
    const installed = await installFileIconThemeFromStore(OFFICIAL_SOURCE_ID, entry, {
      fetchImpl: mockFetch,
      staggerMs: 5,
    });
    assert.equal(installed.id, "tokyo-test-icons");
    assert.equal(fileIconThemeStore.get().activeId, "tokyo-test-icons");

    const star = resolveActiveFileIcon({ name: "constellation.star", mode: "dark" });
    assert.equal(star.iconKey, "star-file");
    assert.equal(star.glyph, "custom");
    assert.equal(star.shapes?.[0]?.fill, "#F472B6");

    // Persistence round-trip
    fileIconThemeStore.reloadFromStorage();
    assert.equal(fileIconThemeStore.get().activeId, "tokyo-test-icons");
    const opts = buildInstalledFileIconThemeOptions();
    assert.equal(opts.some((o) => o.value === "tokyo-test-icons" && o.badge === "商店"), true);

    // Reject download if every mirror fails SHA-256
    const evilFetch: typeof fetch = async () => new Response('{"evil":true}', { status: 200 });
    await assert.rejects(
      () => installFileIconThemeFromStore(OFFICIAL_SOURCE_ID, entry, { fetchImpl: evilFetch, staggerMs: 1 }),
      /无法访问|SHA-256/,
    );

    // Uninstall active store pack falls back to default built-in
    uninstallFileIconTheme("tokyo-test-icons");
    assert.equal(fileIconThemeStore.get().activeId, DEFAULT_FILE_ICON_THEME_ID);
    assert.equal(availableFileIconThemes().some((t) => t.pack.id === "tokyo-test-icons"), false);
  });
});

test("imports and exports local JSON icon themes and resolves built-in theme palettes distinctly", async () => {
  await withFreshStorage(() => {
    const exported = exportFileIconThemeTemplate("catppuccin-icons");
    const parsed = JSON.parse(exported) as FileIconThemePackV1;
    parsed.id = "my-local-icons";
    parsed.nameZh = "本地自定义图标";

    const imp = importFileIconThemeJson(JSON.stringify(parsed));
    assert.equal(imp.ok, true);
    assert.equal(fileIconThemeStore.get().activeId, "my-local-icons");

    assert.equal(setActiveFileIconTheme("minimal-mono"), true);
    const monoTs = resolveActiveFileIcon({ name: "app.ts", mode: "light" });
    assert.equal(monoTs.color, "currentColor");
    assert.equal(monoTs.style, "minimal");

    assert.equal(setActiveFileIconTheme("vscode-material"), true);
    const py = resolveActiveFileIcon({ name: "scripts/train.py", mode: "light" });
    assert.equal(py.iconKey, "python");
    assert.notEqual(py.color, "currentColor");
  });
});
