/**
 * Hermetic unit & contract tests for Mobile Fast Zero-Dependency File Browser,
 * Clickable `file://` Links in Chat, and Syntax-Highlighted File Viewer (`B-MFB-01`..`B-MFB-06`).
 *
 * Runs cleanly via:
 *   pnpm --dir apps/mobile exec node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-file-browser.test.ts
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";

interface ParsedFileTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
  displayName: string;
  dirPath: string;
  isAbsolute: boolean;
}

interface FileLinksModule {
  isSafeMarkdownLink: (url: string) => boolean;
  parseClickableFileTarget: (href: string) => ParsedFileTarget | null;
  preprocessMarkdownFileLinks: (raw: string) => string;
}

interface CodeSpan {
  kind: string;
  text: string;
}

interface CodeHighlightModule {
  detectCodeLanguage: (pathOrLang?: string) => string;
  tokenizeCodeLine: (line: string, lang: string) => CodeSpan[];
}

interface FsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc: string) => string;
}

interface UrlApi {
  fileURLToPath: (u: URL) => string;
  pathToFileURL: (p: string) => URL;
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

const HOOK_KEY = "__hpMobileFileBrowserShimsInstalled";
const storageMap = new Map<string, string>();

const LEGACY_SAKURA_PINK_HEXES = [
  "#FF7EA8",
  "#EE5F8E",
  "#FFE3EC",
  "#FFB3C8",
  "#FFEAF2",
  "#F7C8DC",
  "#B8336A",
  "#FF9DBD",
];

const BASELINE_MOBILE_DEPS = new Set([
  "@expo-google-fonts/nunito",
  "@expo-google-fonts/zcool-kuaile",
  "@expo/vector-icons",
  "@noble/ciphers",
  "@react-native-async-storage/async-storage",
  "@shopify/flash-list",
  "@tanstack/react-query",
  "expo",
  "expo-camera",
  "expo-clipboard",
  "expo-constants",
  "expo-font",
  "expo-haptics",
  "expo-linear-gradient",
  "expo-linking",
  "expo-router",
  "expo-secure-store",
  "expo-splash-screen",
  "expo-status-bar",
  "expo-system-ui",
  "punycode",
  "react",
  "react-dom",
  "react-native",
  "react-native-markdown-display",
  "react-native-paper",
  "react-native-qrcode-svg",
  "react-native-reanimated",
  "react-native-safe-area-context",
  "react-native-screens",
  "react-native-svg",
  "react-native-worklets",
  "zustand",
]);

const EMOJI_RE = /\p{Extended_Pictographic}/u;

/** Deterministic Mulberry32 PRNG (zero Math.random). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nowMs(): number {
  const perf = (globalThis as { performance?: { now: () => number } }).performance;
  return perf ? perf.now() : Date.now();
}

async function getFsUrl(): Promise<{ fs: FsApi; url: UrlApi }> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const fs = (await import(fsSpec)) as FsApi;
  const url = (await import(urlSpec)) as UrlApi;
  return { fs, url };
}

async function resolveMobilePath(relFromTestDir: string): Promise<string> {
  const { url } = await getFsUrl();
  return url.fileURLToPath(new URL(relFromTestDir, import.meta.url));
}

async function readMobileText(relFromTestDir: string): Promise<string> {
  const { fs, url } = await getFsUrl();
  return fs.readFileSync(url.fileURLToPath(new URL(relFromTestDir, import.meta.url)), "utf8");
}

function extractBareRuntimeImports(source: string): string[] {
  const specs: string[] = [];
  const re = /^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s+["']([^"']+)["']/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const spec = m[1]!;
    if (!spec.startsWith("./") && !spec.startsWith("../")) {
      specs.push(spec);
    }
  }
  return specs;
}

function packageRootName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0]!;
}

async function ensureMobileRuntimeShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  g.__hpMfbMobileStorage = storageMap;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { fs, url } = await getFsUrl();
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `
        export default {
          async getItem(k) { return globalThis.__hpMfbMobileStorage.has(k) ? globalThis.__hpMfbMobileStorage.get(k) : null; },
          async setItem(k, v) { globalThis.__hpMfbMobileStorage.set(k, String(v)); },
          async removeItem(k) { globalThis.__hpMfbMobileStorage.delete(k); },
        };
      `,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "ios", Version: "18.0", constants: {} };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = {
          PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" },
          RESULTS: { GRANTED: "granted" },
          request: async () => "granted",
        };
        export const AppState = {
          currentState: "active",
          addEventListener() { return { remove() {} }; },
        };
      `,
    ],
    [
      "expo-constants",
      `export default { expoConfig: { version: "0.2.80" }, nativeAppVersion: "0.2.80" };`,
    ],
    [
      "expo-secure-store",
      `
        export async function getItemAsync() { return null; }
        export async function setItemAsync() {}
        export async function deleteItemAsync() {}
      `,
    ],
    [
      "expo-router",
      `
        export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };
        export function useFocusEffect() {}
      `,
    ],
    [
      "react-native-reanimated",
      `
        export const Easing = { bezier: () => (t) => t };
        export function makeMutable(v) { return { value: v }; }
        export function withTiming(v) { return v; }
      `,
    ],
    [
      "react",
      `
        export function useCallback(fn) { return fn; }
        export function useEffect() {}
        export function useMemo(fn) { return fn(); }
        export function useRef(v) { return { current: v }; }
        export function useState(v) { return [typeof v === "function" ? v() : v, () => {}]; }
        export default { useCallback, useEffect, useMemo, useRef, useState };
      `,
    ],
    [
      "@noble/ciphers/chacha.js",
      `
        export function chacha20poly1305() {
          return { encrypt: (b) => b, decrypt: (b) => b };
        }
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
            state = replace ? next : Object.assign({}, state, next);
            for (const l of listeners) l(state);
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
            getItem: async (name) => {
              const raw = await getStorage().getItem(name);
              return raw ? JSON.parse(raw) : null;
            },
            setItem: async (name, value) => {
              await getStorage().setItem(name, JSON.stringify(value));
            },
            removeItem: async (name) => {
              await getStorage().removeItem(name);
            },
          };
        }
        export function persist(initializer) {
          return (set, get, api) => initializer(set, get, api);
        }
      `,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual-mfb-mob:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-mfb-mob:${specifier}`, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx", "/index.ts"]) {
          const candidate = new URL(base.href + ext);
          if (fs.existsSync(url.fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(u, context, nextLoad) {
      if (u === "virtual-mfb-mob:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (u.startsWith("virtual-mfb-mob:")) {
        return {
          format: "module",
          source: virtualModules.get(u.slice("virtual-mfb-mob:".length))!,
          shortCircuit: true,
        };
      }
      return nextLoad(u, context);
    },
  });
}

async function loadFileLinks(): Promise<FileLinksModule> {
  const { fs, url } = await getFsUrl();
  const absPath = await resolveMobilePath("../src/lib/fileLinks.ts");
  assert.ok(
    fs.existsSync(absPath),
    "B-MFB-01: apps/mobile/src/lib/fileLinks.ts must exist",
  );
  const spec = url.pathToFileURL(absPath).href;
  const mod = (await import(spec)) as Partial<FileLinksModule>;
  assert.equal(typeof mod.isSafeMarkdownLink, "function", "fileLinks.ts must export isSafeMarkdownLink");
  assert.equal(
    typeof mod.parseClickableFileTarget,
    "function",
    "fileLinks.ts must export parseClickableFileTarget",
  );
  assert.equal(
    typeof mod.preprocessMarkdownFileLinks,
    "function",
    "fileLinks.ts must export preprocessMarkdownFileLinks",
  );
  return mod as FileLinksModule;
}

async function loadCodeHighlight(): Promise<CodeHighlightModule> {
  const { fs, url } = await getFsUrl();
  const absPath = await resolveMobilePath("../src/lib/codeHighlight.ts");
  assert.ok(
    fs.existsSync(absPath),
    "B-MFB-03: apps/mobile/src/lib/codeHighlight.ts must exist",
  );
  const spec = url.pathToFileURL(absPath).href;
  const mod = (await import(spec)) as Partial<CodeHighlightModule>;
  assert.equal(
    typeof mod.detectCodeLanguage,
    "function",
    "codeHighlight.ts must export detectCodeLanguage",
  );
  assert.equal(
    typeof mod.tokenizeCodeLine,
    "function",
    "codeHighlight.ts must export tokenizeCodeLine",
  );
  return mod as CodeHighlightModule;
}

// ---------------------------------------------------------------------------
// B-MFB-01: fileLinks.ts
// ---------------------------------------------------------------------------

test("B-MFB-01: isSafeMarkdownLink allows safe URLs & file:// links and blocks script/data schemes", async () => {
  const { isSafeMarkdownLink } = await loadFileLinks();

  assert.equal(isSafeMarkdownLink("file:///tmp/demo/kit-pub.css"), true);
  assert.equal(isSafeMarkdownLink("file:///tmp/demo/kit-pub.css#L10-L20"), true);
  assert.equal(isSafeMarkdownLink("https://example.com"), true);
  assert.equal(isSafeMarkdownLink("http://localhost:3000"), true);
  assert.equal(isSafeMarkdownLink("mailto:test@example.com"), true);
  assert.equal(isSafeMarkdownLink("#section"), true);
  assert.equal(isSafeMarkdownLink("src/app.ts"), true);

  assert.equal(isSafeMarkdownLink("javascript:alert(1)"), false);
  assert.equal(isSafeMarkdownLink("vbscript:msgbox(1)"), false);
  assert.equal(isSafeMarkdownLink("data:text/html,<script>"), false);
  assert.equal(isSafeMarkdownLink("JAVASCRIPT:void(0)"), false);
  assert.equal(isSafeMarkdownLink("\t javascript:alert(1)"), false);
  assert.equal(isSafeMarkdownLink(""), false);
});

test("B-MFB-01: parseClickableFileTarget parses file:// URIs, line suffixes, percent-encoding, and relative paths", async () => {
  const { parseClickableFileTarget } = await loadFileLinks();

  const t1 = parseClickableFileTarget("file:///tmp/demo/kit-pub.css");
  assert.ok(t1, "expected parsed target for file:///tmp/demo/kit-pub.css");
  assert.equal(t1.path, "/tmp/demo/kit-pub.css");
  assert.equal(t1.displayName, "kit-pub.css");
  assert.equal(t1.dirPath, "/tmp/demo");
  assert.equal(t1.isAbsolute, true);
  assert.equal(t1.lineStart, undefined);
  assert.equal(t1.lineEnd, undefined);

  const t2 = parseClickableFileTarget("file:///tmp/demo/kit-pub.js#L12-L34");
  assert.ok(t2, "expected parsed target for file:///tmp/demo/kit-pub.js#L12-L34");
  assert.equal(t2.path, "/tmp/demo/kit-pub.js");
  assert.equal(t2.lineStart, 12);
  assert.equal(t2.lineEnd, 34);
  assert.equal(t2.displayName, "kit-pub.js");
  assert.equal(t2.dirPath, "/tmp/demo");
  assert.equal(t2.isAbsolute, true);

  const t3 = parseClickableFileTarget("file:///tmp/demo/My%20File.ts:42");
  assert.ok(t3, "expected parsed target for file:///tmp/demo/My%20File.ts:42");
  assert.equal(t3.path, "/tmp/demo/My File.ts");
  assert.equal(t3.lineStart, 42);
  assert.equal(t3.lineEnd, undefined);
  assert.equal(t3.displayName, "My File.ts");
  assert.equal(t3.dirPath, "/tmp/demo");
  assert.equal(t3.isAbsolute, true);

  const t4 = parseClickableFileTarget("src/components/App.tsx#L8");
  assert.ok(t4, "expected parsed target for src/components/App.tsx#L8");
  assert.equal(t4.path, "src/components/App.tsx");
  assert.equal(t4.lineStart, 8);
  assert.equal(t4.lineEnd, undefined);
  assert.equal(t4.displayName, "App.tsx");
  assert.equal(t4.dirPath, "src/components");
  assert.equal(t4.isAbsolute, false);

  const t5 = parseClickableFileTarget("file://localhost/tmp/demo/src/app.ts:15:4");
  assert.ok(t5, "expected parsed target for file://localhost URI with line:col");
  assert.equal(t5.path, "/tmp/demo/src/app.ts");
  assert.equal(t5.lineStart, 15);
  assert.equal(t5.displayName, "app.ts");
  assert.equal(t5.dirPath, "/tmp/demo/src");
  assert.equal(t5.isAbsolute, true);

  assert.equal(parseClickableFileTarget("https://example.com"), null);
  assert.equal(parseClickableFileTarget("http://example.com/a.js"), null);
  assert.equal(parseClickableFileTarget("mailto:a@b.com"), null);
  assert.equal(parseClickableFileTarget("javascript:alert(1)"), null);
  assert.equal(parseClickableFileTarget("#heading"), null);
  assert.equal(parseClickableFileTarget(""), null);
});

test("B-MFB-01: preprocessMarkdownFileLinks rejoins wrapped file:// links, wraps bare file:// URIs, preserves code blocks/spans, and is idempotent across seeded inputs", async () => {
  const { preprocessMarkdownFileLinks } = await loadFileLinks();

  assert.equal(
    preprocessMarkdownFileLinks("[kit-pub.css](file:///tmp/demo/\nkit-pub.css)"),
    "[kit-pub.css](file:///tmp/demo/kit-pub.css)",
  );
  assert.equal(
    preprocessMarkdownFileLinks("Open file:///tmp/demo/app.css now"),
    "Open [app.css](file:///tmp/demo/app.css) now",
  );
  assert.equal(
    preprocessMarkdownFileLinks("Inline `file:///tmp/demo/app.css` stays code"),
    "Inline `file:///tmp/demo/app.css` stays code",
  );

  const fenced = "```\n[kit-pub.css](file:///tmp/demo/\nkit-pub.css)\nfile:///tmp/demo/app.css\n```";
  assert.equal(preprocessMarkdownFileLinks(fenced), fenced);

  // Deterministic seeded idempotence property test
  const rng = createRng(0x51a9f31d);
  const fragments = [
    "Paragraph ",
    "[kit-pub.css](file:///tmp/demo/\nkit-pub.css)",
    "[app.ts](file:///tmp/demo/app.ts#L3-L9)",
    "file:///tmp/demo/styles/main.css",
    "`file:///tmp/demo/code.ts`",
    "\n```ts\nfile:///tmp/demo/inside.ts\n```\n",
    "\n",
    "中文说明 ",
  ];
  for (let trial = 0; trial < 80; trial += 1) {
    const count = 1 + Math.floor(rng() * 8);
    let doc = "";
    for (let i = 0; i < count; i += 1) {
      doc += fragments[Math.floor(rng() * fragments.length)]!;
    }
    const once = preprocessMarkdownFileLinks(doc);
    const twice = preprocessMarkdownFileLinks(once);
    assert.equal(twice, once, `preprocessMarkdownFileLinks must be idempotent (trial ${trial})`);
  }
});

// ---------------------------------------------------------------------------
// B-MFB-02: md.tsx & chat.tsx clickable link wiring
// ---------------------------------------------------------------------------

test("B-MFB-02: md.tsx and chat.tsx wire safe file:// link rendering and onOpenFile dispatch", async () => {
  const mdSrc = await readMobileText("../src/components/md.tsx");
  const chatSrc = await readMobileText("../src/components/chat.tsx");

  assert.ok(
    /isSafeMarkdownLink/.test(mdSrc) && /PARSER\.validateLink\s*=/.test(mdSrc),
    "md.tsx must configure PARSER.validateLink with isSafeMarkdownLink",
  );
  assert.ok(
    /\bpreprocessMarkdownFileLinks\s*\(/.test(mdSrc),
    "md.tsx must preprocess markdown with preprocessMarkdownFileLinks",
  );
  assert.ok(
    /\bonLinkPress\b/.test(mdSrc) &&
      !/new\s+Renderer\s*\([^;]*,\s*StyleSheet\.create\([^)]*\)\s*,\s*undefined\s*,/.test(mdSrc),
    "md.tsx must wire onLinkPress into AstRenderer instead of hardcoding undefined",
  );

  assert.ok(
    /\bparseClickableFileTarget\b/.test(chatSrc),
    "chat.tsx must import and use parseClickableFileTarget",
  );
  assert.ok(
    /\bonOpenFile\s*\?:/.test(chatSrc),
    "chat.tsx must expose onOpenFile callback prop",
  );
  assert.ok(
    /<Md\b[^>]*\bonLinkPress\s*=/.test(chatSrc),
    "chat.tsx must pass onLinkPress to <Md>",
  );
  assert.ok(
    /\bLinking\.openURL\s*\(/.test(chatSrc),
    "chat.tsx must fall back to Linking.openURL for http(s) links",
  );
});

// ---------------------------------------------------------------------------
// B-MFB-03: codeHighlight.ts
// ---------------------------------------------------------------------------

test("B-MFB-03: codeHighlight.ts satisfies lossless invariant across all 11 languages and seeded stress lines", async () => {
  const { detectCodeLanguage, tokenizeCodeLine } = await loadCodeHighlight();

  assert.equal(detectCodeLanguage("src/kit-pub.css"), "css");
  assert.equal(detectCodeLanguage("src/kit-pub.js"), "js");
  assert.ok(["ts", "tsx"].includes(detectCodeLanguage("src/App.tsx")), "detects tsx");
  assert.equal(detectCodeLanguage("package.json"), "json");
  assert.equal(detectCodeLanguage("index.html"), "html");
  assert.ok(["rs", "rust"].includes(detectCodeLanguage("main.rs")), "detects rs");
  assert.equal(detectCodeLanguage("tool.py"), "py");
  assert.equal(detectCodeLanguage("run.sh"), "sh");
  assert.equal(detectCodeLanguage("README.md"), "md");
  assert.equal(detectCodeLanguage("patch.diff"), "diff");

  const langs = ["ts", "tsx", "js", "css", "html", "json", "rs", "py", "sh", "md", "diff"] as const;
  const rng = createRng(0x2026cafe);
  const pieces = [
    "export ",
    "const ",
    "fn ",
    "def ",
    "class ",
    '"hello\\"world"',
    "'single'",
    "// 中文注释",
    "/* block */",
    "# py comment",
    "42",
    "3.14",
    "true",
    "null",
    '<div class="box">',
    "color: #18181B;",
    "\t",
    "   ",
    "+added",
    "-removed",
    "@@ -1,3 +1,4 @@",
    "日本語テスト",
  ];

  for (const lang of langs) {
    assert.equal(tokenizeCodeLine("", lang).map((s) => s.text).join(""), "", `empty line lossless (${lang})`);
    for (let i = 0; i < 20; i += 1) {
      const n = 1 + Math.floor(rng() * 5);
      let line = "";
      for (let k = 0; k < n; k += 1) line += pieces[Math.floor(rng() * pieces.length)]!;
      const spans = tokenizeCodeLine(line, lang);
      assert.equal(
        spans.map((s) => s.text).join(""),
        line,
        `lossless join failed for lang=${lang} line=${JSON.stringify(line)}`,
      );
    }
  }
});

test("B-MFB-03: codeHighlight.ts accurately highlights TS/CSS/JSON/Diff/HTML/Rust/Python and runs 2,000 lines in <250ms", async () => {
  const { tokenizeCodeLine } = await loadCodeHighlight();

  const tsSpans = tokenizeCodeLine('export const v = 42; async function f() { return "hello"; } // note', "ts");
  assert.ok(tsSpans.some((s) => s.kind === "keyword" && s.text === "export"));
  assert.ok(tsSpans.some((s) => s.kind === "keyword" && s.text === "const"));
  assert.ok(tsSpans.some((s) => s.kind === "keyword" && s.text === "async"));
  assert.ok(tsSpans.some((s) => s.kind === "keyword" && s.text === "return"));
  assert.ok(tsSpans.some((s) => s.kind === "string" && s.text === '"hello"'));
  assert.ok(tsSpans.some((s) => s.kind === "number" && s.text === "42"));
  assert.ok(tsSpans.some((s) => s.kind === "comment" && s.text.includes("// note")));

  const cssSpans = tokenizeCodeLine(".btn { color: #18181B; /* comment */ }", "css");
  assert.ok(cssSpans.some((s) => s.kind === "comment" && s.text.includes("/* comment */")));
  assert.ok(cssSpans.some((s) => s.kind !== "plain" && s.text.includes("color")));
  assert.ok(cssSpans.some((s) => s.kind !== "plain" && s.text.includes("#18181B")));

  const jsonSpans = tokenizeCodeLine('{"name": "demo", "size": 99, "ok": true, "err": null}', "json");
  assert.ok(jsonSpans.some((s) => s.text === '"name"' && s.kind !== "plain" && s.kind !== "string"));
  assert.ok(jsonSpans.some((s) => s.text === '"demo"' && s.kind === "string"));
  assert.ok(jsonSpans.some((s) => s.text === "99" && s.kind === "number"));
  assert.ok(jsonSpans.some((s) => s.text === "true" && (s.kind === "keyword" || s.kind === "boolean")));
  assert.ok(jsonSpans.some((s) => s.text === "null" && (s.kind === "keyword" || s.kind === "boolean")));

  assert.ok(tokenizeCodeLine("+added line", "diff").some((s) => s.kind === "diffAdd"));
  assert.ok(tokenizeCodeLine("-removed line", "diff").some((s) => s.kind === "diffDel"));
  assert.ok(tokenizeCodeLine("@@ -1,3 +1,4 @@", "diff").some((s) => s.kind === "diffHunk"));

  const htmlSpans = tokenizeCodeLine('<div class="box">ok</div>', "html");
  assert.ok(htmlSpans.some((s) => s.kind === "tag" && s.text.includes("div")));
  assert.ok(htmlSpans.some((s) => s.kind === "attr" && s.text === "class"));
  assert.ok(htmlSpans.some((s) => s.kind === "string" && s.text === '"box"'));

  const rsSpans = tokenizeCodeLine("pub fn go() {} struct S {} impl S {}", "rs");
  assert.ok(rsSpans.some((s) => s.kind === "keyword" && s.text === "pub"));
  assert.ok(rsSpans.some((s) => s.kind === "keyword" && s.text === "fn"));
  assert.ok(rsSpans.some((s) => s.kind === "keyword" && s.text === "struct"));
  assert.ok(rsSpans.some((s) => s.kind === "keyword" && s.text === "impl"));

  const pySpans = tokenizeCodeLine("import sys; class X: def y(): # note", "py");
  assert.ok(pySpans.some((s) => s.kind === "keyword" && s.text === "import"));
  assert.ok(pySpans.some((s) => s.kind === "keyword" && s.text === "class"));
  assert.ok(pySpans.some((s) => s.kind === "keyword" && s.text === "def"));
  assert.ok(pySpans.some((s) => s.kind === "comment" && s.text.includes("# note")));

  const lines = [
    'export async function loadFile(path: string) { return path.length + 42; } // ts',
    ".panel { color: #18181B; background: #FFFFFF; /* css */ }",
    '  "file": "kit-pub.css", "lines": 200, "active": true, "next": null',
    '<main class="shell"><header id="top">Title</header></main>',
    "pub struct Viewer { lines: Vec<String> } // rs",
    "def render_page(items): # py",
    "+const highlighted = true;",
  ];
  const start = nowMs();
  let chars = 0;
  for (let i = 0; i < 2000; i += 1) {
    const idx = i % lines.length;
    const lang = (["ts", "css", "json", "html", "rs", "py", "diff"] as const)[idx]!;
    const spans = tokenizeCodeLine(lines[idx]!, lang);
    chars += spans.reduce((sum, s) => sum + s.text.length, 0);
  }
  const elapsed = nowMs() - start;
  assert.ok(chars > 0);
  assert.ok(elapsed < 250, `Expected 2,000 lines in <250ms, took ${elapsed.toFixed(1)}ms`);
});

// ---------------------------------------------------------------------------
// B-MFB-04 & B-MFB-05: MobileFileViewer.tsx + Agent Detail integration
// ---------------------------------------------------------------------------

test("B-MFB-04 & B-MFB-05: MobileFileViewer.tsx and agent/[key].tsx meet PC-parity, zero-dep, palette, and no-emoji contracts", async () => {
  const { fs } = await getFsUrl();
  const viewerPath = await resolveMobilePath("../src/components/MobileFileViewer.tsx");
  assert.ok(
    fs.existsSync(viewerPath),
    "B-MFB-04: apps/mobile/src/components/MobileFileViewer.tsx must exist",
  );

  const viewerSrc = await readMobileText("../src/components/MobileFileViewer.tsx");
  const detailSrc = await readMobileText("../src/app/agent/[key].tsx");
  const pkgJson = JSON.parse(await readMobileText("../package.json")) as {
    dependencies?: Record<string, string>;
  };

  const addedDeps = Object.keys(pkgJson.dependencies ?? {}).filter((d) => !BASELINE_MOBILE_DEPS.has(d));
  assert.deepEqual(addedDeps, [], "apps/mobile/package.json must not add any new npm dependencies");

  for (const spec of extractBareRuntimeImports(viewerSrc)) {
    const root = packageRootName(spec);
    assert.ok(
      root === "@herdr-pocket/protocol" || BASELINE_MOBILE_DEPS.has(root),
      `MobileFileViewer.tsx imported non-baseline package: ${spec}`,
    );
  }

  assert.ok(/\bexport\s+(?:const|function)\s+MobileFileBrowser\b/.test(viewerSrc));
  assert.ok(/\bexport\s+(?:const|function)\s+MobileFileViewerModal\b/.test(viewerSrc));
  assert.ok(/["']files\.list["']/.test(viewerSrc));
  assert.ok(/\.sort\s*\([\s\S]{0,220}["']dir["']/.test(viewerSrc));
  assert.ok(/from\s+["']\.\.\/lib\/fileFullLoad["']/.test(viewerSrc));
  assert.ok(/\b(?:loadFileFull|loadFullFileReadSlice)\s*\(/.test(viewerSrc));
  assert.ok(/from\s+["']@shopify\/flash-list["']/.test(viewerSrc) && /<FlashList\b/.test(viewerSrc));
  assert.ok(/\btokenizeCodeLine\s*\(/.test(viewerSrc));
  assert.ok(/\blineStart\b/.test(viewerSrc) && /\b(?:scrollToIndex|initialScrollIndex)\b/.test(viewerSrc));
  assert.ok(/<Md\b/.test(viewerSrc) && /<Image\b/.test(viewerSrc));
  assert.ok(/from\s+["']expo-clipboard["']/.test(viewerSrc) && /\bsetStringAsync\s*\(/.test(viewerSrc));
  assert.ok(/\busePalette\s*\(\s*\)/.test(viewerSrc));

  const upper = viewerSrc.toUpperCase();
  for (const hex of LEGACY_SAKURA_PINK_HEXES) {
    assert.equal(upper.includes(hex), false, `MobileFileViewer.tsx must not contain legacy pink ${hex}`);
  }
  assert.equal(EMOJI_RE.test(viewerSrc), false, "MobileFileViewer.tsx must contain zero emojis");

  assert.ok(/MobileFileBrowser/.test(detailSrc) && /MobileFileViewerModal/.test(detailSrc));
  assert.ok(/type\s+Tab\s*=[^;\n]*["']files["']/.test(detailSrc));
  assert.ok(/label\s*:\s*["']文件["']/.test(detailSrc));
  assert.ok(/<ChatView\b[^>]*\bonOpenFile\s*=/.test(detailSrc));
  assert.ok(/<MobileFileBrowser\b[^>]*\bonOpenFile\s*=/.test(detailSrc));
  assert.ok(/<MobileFileViewerModal\b/.test(detailSrc));
});

// ---------------------------------------------------------------------------
// B-MFB-06: relay.ts SAFE_AGAIN & mock.ts runtime RPC handlers
// ---------------------------------------------------------------------------

test("B-MFB-06a: relay.ts SAFE_AGAIN includes files.list and files.read", async () => {
  const relaySrc = await readMobileText("../src/lib/relay.ts");
  const safeMatch = /const\s+SAFE_AGAIN\s*=\s*new\s+Set<RpcMethod>\(\[([\s\S]*?)\]\);/.exec(relaySrc);
  assert.ok(safeMatch?.[1], "expected SAFE_AGAIN in apps/mobile/src/lib/relay.ts");
  assert.ok(/["']files\.list["']/.test(safeMatch[1]), 'SAFE_AGAIN must include "files.list"');
  assert.ok(/["']files\.read["']/.test(safeMatch[1]), 'SAFE_AGAIN must include "files.read"');
});

test("B-MFB-06b: mockLink() handles files.list and files.read cleanly at runtime", async () => {
  await ensureMobileRuntimeShims();
  const mockSpec = "../src/lib/mock.ts";
  const mockMod = (await import(mockSpec)) as {
    mockLink: () => {
      call: (to: string, method: string, params: unknown, timeoutMs: number) => Promise<unknown>;
      close: () => void;
    };
  };
  const link = mockMod.mockLink();
  try {
    let listRes: unknown = null;
    let listErr: unknown = null;
    try {
      listRes = await link.call("dev_macbook", "files.list", { agent: "dev_macbook/hc:t47", path: "" }, 5000);
    } catch (e) {
      listErr = e;
    }
    assert.equal(
      listErr,
      null,
      `mockLink files.list must not throw: ${listErr instanceof Error ? listErr.message : String(listErr)}`,
    );
    const listed = listRes as {
      root?: string;
      path?: string;
      entries?: Array<{ name: string; path: string; kind: string }>;
      truncated?: boolean;
    };
    assert.equal(typeof listed?.root, "string");
    assert.ok(Array.isArray(listed?.entries) && listed.entries.length > 0);
    assert.equal(typeof listed?.truncated, "boolean");

    const fileEntry = listed.entries.find((e) => e.kind === "file") ?? listed.entries[0]!;
    let readRes: unknown = null;
    let readErr: unknown = null;
    try {
      readRes = await link.call(
        "dev_macbook",
        "files.read",
        { agent: "dev_macbook/hc:t47", path: fileEntry.path },
        5000,
      );
    } catch (e) {
      readErr = e;
    }
    assert.equal(
      readErr,
      null,
      `mockLink files.read must not throw: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
    );
    const read = readRes as {
      path?: string;
      size?: number;
      binary?: boolean;
      truncated?: boolean;
      offset?: number;
      bytes?: number;
      text?: string;
    };
    assert.equal(typeof read?.path, "string");
    assert.equal(typeof read?.size, "number");
    assert.equal(typeof read?.binary, "boolean");
    assert.equal(typeof read?.truncated, "boolean");
    assert.equal(typeof read?.offset, "number");
    assert.equal(typeof read?.bytes, "number");
    assert.equal(typeof read?.text, "string");
  } finally {
    link.close();
  }
});
