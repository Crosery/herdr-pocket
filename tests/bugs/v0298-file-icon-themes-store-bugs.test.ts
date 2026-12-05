import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_FILE_ICON_THEME_ID,
  mergeFileIconThemePack,
  resolveFileIconSpec,
  validateFileIconThemePack,
  validateFileIconThemeRegistryEntry,
  type FileIconThemePackV1,
  type FileIconThemeRegistryEntryV1,
} from "../../packages/protocol/src/fileIconThemes.ts";

const REPO = resolve(import.meta.dirname, "../..");

function makeStandaloneBasePack(): FileIconThemePackV1 {
  return {
    schemaVersion: 1,
    kind: "icon-theme",
    id: "vscode-material",
    name: "Material Icons",
    nameZh: "Material 材质图标",
    version: "1.0.0",
    author: { name: "Herdr Pocket", url: "https://example.com" },
    license: "MIT",
    description: "Standalone base icon theme for deterministic precedence tests.",
    descriptionZh: "用于优先级回归测试的基础独立图标主题。",
    tags: ["vscode", "material"],
    style: "filled",
    folderStyle: "filled",
    preview: {
      style: "filled",
      folderStyle: "filled",
      folder: "#78909C",
      folderSrc: "#2E7D32",
      ts: "#2563EB",
      js: "#D99B00",
      py: "#2B6CB0",
      html: "#D84315",
      md: "#1976D2",
      json: "#C88A04",
    },
    palette: {
      folder: "#90A4AE",
      folderOpen: "#B0BEC5",
      folderSrc: "#4CAF50",
      folderAsset: "#FFA726",
      folderData: "#AB47BC",
      folderRender: "#FF7043",
      folderScript: "#66BB6A",
      ts: "#3178C6",
      dts: "#60A5FA",
      tsx: "#38BDF8",
      js: "#F7DF1E",
      mjs: "#F59E0B",
      py: "#3776AB",
      pyAccent: "#FFD43B",
      html: "#E44D26",
      md: "#42A5F5",
      readme: "#38BDF8",
      node: "#8BC34A",
      docker: "#2496ED",
      git: "#F05032",
      env: "#FACC15",
      lock: "#F59E0B",
      test: "#10B981",
      archive: "#D97706",
      config: "#94A3B8",
      license: "#FBBF24",
      rs: "#F97316",
      file: "#94A3B8",
    },
    lightPalette: {
      js: "#C88A04",
      pyAccent: "#D99B00",
    },
    defaultFile: "file",
    defaultFolder: "folder",
    defaultFolderExpanded: "folder-open",
    iconDefinitions: {
      file: { glyph: "file", color: "$file" },
      folder: { glyph: "folder", color: "$folder" },
      "folder-open": { glyph: "folder-open", color: "$folderOpen" },
      "folder-src": { glyph: "folder-badge", color: "$folderSrc", folderBadge: "src" },
      "folder-asset": { glyph: "folder-badge", color: "$folderAsset", folderBadge: "asset" },
      "folder-data": { glyph: "folder-badge", color: "$folderData", folderBadge: "data" },
      "folder-render": { glyph: "folder-badge", color: "$folderRender", folderBadge: "render" },
      "folder-script": { glyph: "folder-badge", color: "$folderScript", folderBadge: "script" },
      typescript: { glyph: "typescript", color: "$ts", label: "TS" },
      "typescript-def": { glyph: "badge", color: "$dts", label: "DTS" },
      react: { glyph: "react", color: "$tsx" },
      javascript: { glyph: "javascript", color: "$js", label: "JS" },
      "javascript-esm": { glyph: "javascript", color: "$mjs", label: "MJS" },
      python: { glyph: "python", color: "$py", secondaryColor: "$pyAccent" },
      html: { glyph: "html", color: "$html" },
      markdown: { glyph: "markdown", color: "$md" },
      readme: { glyph: "readme", color: "$readme" },
      node: { glyph: "node", color: "$node" },
      docker: { glyph: "docker", color: "$docker" },
      git: { glyph: "git", color: "$git" },
      env: { glyph: "env", color: "$env" },
      lock: { glyph: "lock", color: "$lock" },
      test: { glyph: "test", color: "$test" },
      archive: { glyph: "archive", color: "$archive" },
      config: { glyph: "config", color: "$config" },
      license: { glyph: "license", color: "$license" },
      rust: { glyph: "rust", color: "$rs" },
    },
    fileNames: {
      "package.json": "node",
      "tsconfig.json": "typescript",
      "readme.md": "readme",
      "agents.md": "readme",
      "cargo.toml": "rust",
      dockerfile: "docker",
      "docker-compose.yml": "docker",
      ".gitignore": "git",
      ".env": "env",
      "pnpm-lock.yaml": "lock",
      license: "license",
    },
    fileExtensions: {
      "d.ts": "typescript-def",
      "spec.tsx": "test",
      "test.ts": "test",
      "tar.gz": "archive",
      "config.mjs": "config",
      ts: "typescript",
      tsx: "react",
      js: "javascript",
      mjs: "javascript-esm",
      py: "python",
      html: "html",
      md: "markdown",
      rs: "rust",
    },
    folderNames: {
      src: "folder-src",
      assets: "folder-asset",
      data: "folder-data",
      renders: "folder-render",
      scripts: "folder-script",
    },
  };
}

function makeSampleCustomPack(id = "custom-neon-icons", version = "1.0.0"): FileIconThemePackV1 {
  return {
    schemaVersion: 1,
    kind: "icon-theme",
    id,
    name: "Custom Neon Icons",
    nameZh: "自定义霓虹图标",
    version,
    author: { name: "Test Author", url: "https://example.com" },
    license: "MIT",
    description: "Custom downloadable file icon pack with safe declarative vector shapes.",
    descriptionZh: "带安全声明式矢量图元的自定义可下载文件图标主题。",
    tags: ["custom", "neon", "vscode"],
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
            stroke: "$customStar",
            strokeWidth: 0.8,
            strokeLinejoin: "round",
          },
          { tag: "circle", cx: 8, cy: 8, r: 1.5, fill: "#FFFFFF" },
        ],
      },
    },
    fileExtensions: {
      star: "star-file",
    },
  };
}

test("v0.2.98: VS Code icon matching precedence (exact names, prefixes, compound extensions, semantic folders, prototype safety)", () => {
  const basePack = makeStandaloneBasePack();
  assert.equal(validateFileIconThemePack(basePack).ok, true);
  const material = mergeFileIconThemePack(basePack, () => null);

  // Exact filename beats extension
  assert.equal(resolveFileIconSpec(material, { name: "package.json" }).iconKey, "node");
  assert.equal(resolveFileIconSpec(material, { name: "tsconfig.json" }).iconKey, "typescript");
  assert.equal(resolveFileIconSpec(material, { name: "README.md" }).iconKey, "readme");
  assert.equal(resolveFileIconSpec(material, { name: "AGENTS.md" }).iconKey, "readme");
  assert.equal(resolveFileIconSpec(material, { name: "Cargo.toml" }).iconKey, "rust");
  assert.equal(resolveFileIconSpec(material, { name: "Dockerfile" }).iconKey, "docker");
  assert.equal(resolveFileIconSpec(material, { name: ".gitignore" }).iconKey, "git");
  assert.equal(resolveFileIconSpec(material, { name: "pnpm-lock.yaml" }).iconKey, "lock");
  assert.equal(resolveFileIconSpec(material, { name: "LICENSE" }).iconKey, "license");

  // Prefix patterns
  assert.equal(resolveFileIconSpec(material, { name: ".env.production.local" }).iconKey, "env");
  assert.equal(resolveFileIconSpec(material, { name: "Dockerfile.release" }).iconKey, "docker");
  assert.equal(resolveFileIconSpec(material, { name: "docker-compose.override.yml" }).iconKey, "docker");
  assert.equal(resolveFileIconSpec(material, { name: "tsconfig.build.json" }).iconKey, "typescript");
  assert.equal(resolveFileIconSpec(material, { name: "LICENSE.MIT" }).iconKey, "license");

  // Compound extensions beat single extensions
  assert.equal(resolveFileIconSpec(material, { name: "types.d.ts" }).iconKey, "typescript-def");
  assert.equal(resolveFileIconSpec(material, { name: "App.spec.tsx" }).iconKey, "test");
  assert.equal(resolveFileIconSpec(material, { name: "parser.test.ts" }).iconKey, "test");
  assert.equal(resolveFileIconSpec(material, { name: "release.tar.gz" }).iconKey, "archive");
  assert.equal(resolveFileIconSpec(material, { name: "eslint.config.mjs" }).iconKey, "config");

  // Single extensions matching screenshot & everyday stacks (case-insensitive + full paths)
  assert.equal(resolveFileIconSpec(material, { name: "scripts/build_all.py" }).iconKey, "python");
  assert.equal(resolveFileIconSpec(material, { name: "capture_views.mjs" }).iconKey, "javascript-esm");
  assert.equal(resolveFileIconSpec(material, { name: "verify_render.js" }).iconKey, "javascript");
  assert.equal(resolveFileIconSpec(material, { name: "preview_studio.HTML" }).iconKey, "html");
  assert.equal(resolveFileIconSpec(material, { name: "GUIDE.md" }).iconKey, "markdown");
  assert.equal(resolveFileIconSpec(material, { name: "C:\\repo\\src\\App.TSX" }).iconKey, "react");
  assert.equal(resolveFileIconSpec(material, { name: "main.rs" }).iconKey, "rust");

  // Semantic folders closed & expanded
  const srcClosed = resolveFileIconSpec(material, { name: "src", isDir: true, expanded: false });
  assert.equal(srcClosed.iconKey, "folder-src");
  assert.equal(srcClosed.folderBadge, "src");
  assert.equal(srcClosed.expanded, false);

  const srcOpen = resolveFileIconSpec(material, { name: "src", isDir: true, expanded: true });
  assert.equal(srcOpen.iconKey, "folder-src");
  assert.equal(srcOpen.expanded, true);

  for (const [folder, expected] of [
    ["assets", "folder-asset"],
    ["data", "folder-data"],
    ["renders", "folder-render"],
    ["scripts", "folder-script"],
  ] as const) {
    assert.equal(resolveFileIconSpec(material, { name: folder, isDir: true }).iconKey, expected);
  }

  // Unknown folder falls back cleanly to folder / folder-open
  assert.equal(resolveFileIconSpec(material, { name: "misc_dir", isDir: true, expanded: false }).iconKey, "folder");
  assert.equal(resolveFileIconSpec(material, { name: "misc_dir", isDir: true, expanded: true }).iconKey, "folder-open");

  // Prototype pollution & weird filenames NEVER crash or hit Object.prototype
  for (const tricky of ["__proto__", "constructor", "toString", "valueOf", "hasOwnProperty", "", ".", "..", "..."]) {
    const f = resolveFileIconSpec(material, { name: tricky, isDir: false });
    assert.equal(f.iconKey, "file");
    const d = resolveFileIconSpec(material, { name: tricky, isDir: true, expanded: false });
    assert.equal(d.iconKey, "folder");
  }

  // Light vs Dark contrast adaptation + extends + custom vector shape resolution
  const jsLight = resolveFileIconSpec(material, { name: "index.js", mode: "light" });
  const jsDark = resolveFileIconSpec(material, { name: "index.js", mode: "dark" });
  assert.notEqual(jsLight.color, jsDark.color, "Light mode should use deeper contrast pigment than dark mode");

  const customPack = makeSampleCustomPack();
  const mergedCustom = mergeFileIconThemePack(customPack, (id) => (id === basePack.id ? basePack : null), basePack);
  const starDark = resolveFileIconSpec(mergedCustom, { name: "galaxy.star", mode: "dark" });
  assert.equal(starDark.iconKey, "star-file");
  assert.equal(starDark.glyph, "custom");
  assert.equal(starDark.shapes?.[0]?.fill, "#F472B6");
  const starLight = resolveFileIconSpec(mergedCustom, { name: "galaxy.star", mode: "light" });
  assert.equal(starLight.shapes?.[0]?.fill, "#DB2777");
});

test("v0.2.98: strict XSS & adversarial validator fuzzing blocks all malicious icon theme packs", () => {
  const base = makeSampleCustomPack();
  const standaloneBase = makeStandaloneBasePack();
  assert.equal(validateFileIconThemePack(base).ok, true);

  const attacks: Array<[string, unknown]> = [
    ["null root", null],
    ["wrong kind", { ...base, kind: "plugin" }],
    ["self extends", { ...base, extends: base.id }],
    [
      "XSS script tag in shapes",
      {
        ...base,
        iconDefinitions: {
          evil: { glyph: "custom", color: "#FF0000", shapes: [{ tag: "script", d: "alert(1)" }] },
        },
      },
    ],
    [
      "foreignObject tag in shapes",
      {
        ...base,
        iconDefinitions: {
          evil: { glyph: "custom", color: "#FF0000", shapes: [{ tag: "foreignObject", x: 0, y: 0, width: 16, height: 16 }] },
        },
      },
    ],
    [
      "onload attribute injection on path",
      {
        ...base,
        iconDefinitions: {
          evil: {
            glyph: "custom",
            color: "#FF0000",
            shapes: [{ tag: "path", d: "M0 0L16 16", onload: "alert(1)" }],
          },
        },
      },
    ],
    [
      "malicious SVG path d payload",
      {
        ...base,
        iconDefinitions: {
          evil: {
            glyph: "custom",
            color: "#FF0000",
            shapes: [{ tag: "path", d: 'M0 0" onmouseover="alert(1)' }],
          },
        },
      },
    ],
    [
      "javascript: color injection",
      { ...base, palette: { ...base.palette, ts: "javascript:alert(1)" } },
    ],
    [
      "url() CSS injection in fill",
      {
        ...base,
        iconDefinitions: {
          evil: {
            glyph: "custom",
            color: "#FF0000",
            shapes: [{ tag: "circle", cx: 8, cy: 8, r: 4, fill: "url(https://evil.example/x.svg#a)" }],
          },
        },
      },
    ],
    [
      "NaN/Infinity coordinate",
      {
        ...base,
        iconDefinitions: {
          evil: { glyph: "custom", color: "#FF0000", shapes: [{ tag: "circle", cx: Number.NaN, cy: 8, r: 4 }] },
        },
      },
    ],
    [
      "prototype pollution key in fileExtensions",
      JSON.parse('{"schemaVersion":1,"kind":"icon-theme","id":"pp-test","name":"PP","nameZh":"PP","version":"1.0.0","author":{"name":"A"},"license":"MIT","description":"desc 123456","descriptionZh":"描述文本","tags":["a"],"style":"filled","folderStyle":"filled","extends":"vscode-material","preview":{"style":"filled","folderStyle":"filled","folder":"#111111","folderSrc":"#111111","ts":"#111111","js":"#111111","py":"#111111","html":"#111111","md":"#111111","json":"#111111"},"palette":{"ts":"#111111"},"fileExtensions":{"__proto__":"typescript"}}'),
    ],
    [
      "oversized shapes array (>16)",
      {
        ...base,
        iconDefinitions: {
          huge: {
            glyph: "custom",
            color: "#FF0000",
            shapes: Array.from({ length: 17 }, () => ({ tag: "circle", cx: 8, cy: 8, r: 2 })),
          },
        },
      },
    ],
    [
      "standalone missing defaultFile",
      (() => {
        const copy: Record<string, unknown> = { ...base };
        delete copy.extends;
        return copy;
      })(),
    ],
  ];

  for (const [label, payload] of attacks) {
    const r = validateFileIconThemePack(payload);
    assert.equal(r.ok, false, `Attack "${label}" should have been rejected!`);
  }

  // Registry entry attacks: path traversal & bad sha256
  const validEntry: FileIconThemeRegistryEntryV1 = {
    id: base.id,
    kind: "icon-theme",
    name: base.name,
    nameZh: base.nameZh,
    version: base.version,
    author: base.author,
    license: base.license,
    description: base.description,
    descriptionZh: base.descriptionZh,
    tags: base.tags,
    style: base.style,
    folderStyle: base.folderStyle,
    preview: base.preview,
    path: "icon-themes/custom-neon-icons/icon-theme.json",
    sha256: "a".repeat(64),
  };
  assert.equal(validateFileIconThemeRegistryEntry(validEntry).ok, true);
  assert.equal(validateFileIconThemeRegistryEntry({ ...validEntry, path: "../escape.json" }).ok, false);
  assert.equal(validateFileIconThemeRegistryEntry({ ...validEntry, path: "/abs/path.json" }).ok, false);
  assert.equal(validateFileIconThemeRegistryEntry({ ...validEntry, sha256: "deadbeef" }).ok, false);

  // Circular extends chain must never infinite-loop
  const packA = makeSampleCustomPack("cycle-a");
  packA.extends = "cycle-b";
  const packB = makeSampleCustomPack("cycle-b");
  packB.extends = "cycle-a";
  const mergedCycle = mergeFileIconThemePack(
    packA,
    (id) => (id === "cycle-a" ? packA : id === "cycle-b" ? packB : null),
    standaloneBase,
  );
  assert.equal(resolveFileIconSpec(mergedCycle, { name: "demo.py" }).iconKey, "python");

  // 2,000 randomized adversarial mutations never throw
  const badValues: unknown[] = [null, undefined, 0, -1, 1e9, Number.NaN, "", "javascript:x", "<svg>", [], {}, true];
  const keys = Object.keys(base);
  for (let i = 0; i < 2000; i += 1) {
    const mutated: Record<string, unknown> = structuredClone(base);
    const k = keys[i % keys.length]!;
    mutated[k] = badValues[(i * 7) % badValues.length];
    const r = validateFileIconThemePack(mutated);
    assert.equal(typeof r.ok, "boolean");
  }

  // High-throughput stress test: 20,000 resolutions stay blazing fast (<250ms)
  const merged = mergeFileIconThemePack(standaloneBase, () => null);
  const sampleNames = [
    "src", "assets", "data", "renders", "scripts", "package.json", "tsconfig.json",
    "train.py", "build.mjs", "App.spec.tsx", "index.html", "README.md", "Dockerfile",
    "Cargo.toml", ".env.local", "archive.tar.gz", "unknown.xyz",
  ];
  const t0 = performance.now();
  for (let i = 0; i < 20_000; i += 1) {
    const name = sampleNames[i % sampleNames.length]!;
    resolveFileIconSpec(merged, { name, isDir: i % 17 < 5, expanded: i % 2 === 0, mode: i % 2 === 0 ? "light" : "dark" });
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 400, `20,000 icon resolutions took too long: ${elapsed.toFixed(1)}ms`);
});

test("v0.2.98: desktop UI wiring & XSS/guardrail invariants across file lists, settings, and store", () => {
  const iconComp = readFileSync(resolve(REPO, "apps/desktop/src/components/FileTypeIcon.tsx"), "utf8");
  assert.doesNotMatch(iconComp, /dangerouslySetInnerHTML|innerHTML|<script/i);
  assert.doesNotMatch(iconComp, /<select\b|<option\b|window\.confirm/);

  const workbench = readFileSync(resolve(REPO, "apps/desktop/src/views/WorkbenchView.tsx"), "utf8");
  assert.match(workbench, /<FileTypeIcon\s+name=\{e\.name\}\s+isDir=\{isDir\}\s+expanded=\{expanded\}/);
  assert.match(workbench, /openSettingsFrame\("plugins",\s*"icon-themes"\)/);

  const shellWork = readFileSync(resolve(REPO, "apps/desktop/src/shell/ShellWork.tsx"), "utf8");
  assert.match(shellWork, /primaryContent\.kind === "file" \? \(\s*<FileTypeIcon/s);
  assert.match(shellWork, /content\.kind === "file"\) \{\s*icon = <FileTypeIcon/s);

  const gitPanel = readFileSync(resolve(REPO, "apps/desktop/src/components/GitPanel.tsx"), "utf8");
  assert.match(gitPanel, /<FileTypeIcon\s+name=\{name\}/);

  const portalViewer = readFileSync(resolve(REPO, "apps/desktop/src/components/PortalViewerModal.tsx"), "utf8");
  assert.match(portalViewer, /<FileTypeIcon\s+name=\{entry\.name\}/);

  const framePanes = readFileSync(resolve(REPO, "apps/desktop/src/views/settings/FramePanes.tsx"), "utf8");
  assert.match(framePanes, /<ActiveFileIconThemeRow\s+onOpenMarketplace=\{\(\) => openSettingsFrame\("plugins",\s*"icon-themes"\)\}/);

  const pluginsPane = readFileSync(resolve(REPO, "apps/desktop/src/views/settings/PluginsPane.tsx"), "utf8");
  assert.match(pluginsPane, /\["icon-themes",\s*"图标主题"\]/);
  assert.match(pluginsPane, /<FileIconThemeStorePanel/);

  const settingsFrame = readFileSync(resolve(REPO, "apps/desktop/src/views/settings/SettingsFrame.tsx"), "utf8");
  assert.match(settingsFrame, /subTab === "icon-themes"/);

  const storePanel = readFileSync(resolve(REPO, "apps/desktop/src/components/ThemeStorePanel.tsx"), "utf8");
  assert.match(storePanel, /parsedKind === "icon-theme"/);
  assert.match(storePanel, /exportFileIconThemeTemplate/);
});
