/**
 * Failing-first bug-source regression suite for Bug Report E:
 * Mobile Fast Zero-Dependency PC-Parity File Browser, Clickable `file://` Links in Chat,
 * and Syntax-Highlighted Code/Markdown/Image Viewer (`B-MFB-01`..`B-MFB-06`).
 *
 * Companion bug ledger:
 *   - `tests/bugs/mobile-file-browser-and-links-bugs.md`
 * Paired mobile unit/contract suite:
 *   - `apps/mobile/test/mobile-file-browser.test.ts`
 *
 * Run standalone from repository root (zero `node_modules` required):
 *   node --test tests/bugs/mobile-file-browser-and-links-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTOCOL_ENTRY_URL = pathToFileURL(
  path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
).href;

const FILE_LINKS_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/fileLinks.ts");
const CODE_HIGHLIGHT_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/codeHighlight.ts");
const MOBILE_FILE_VIEWER_PATH = path.resolve(
  REPO_ROOT,
  "apps/mobile/src/components/MobileFileViewer.tsx",
);
const MD_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/components/md.tsx");
const CHAT_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/components/chat.tsx");
const AGENT_DETAIL_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/app/agent/[key].tsx");
const RELAY_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/relay.ts");
const MOCK_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/mock.ts");
const MOBILE_PKG_PATH = path.resolve(REPO_ROOT, "apps/mobile/package.json");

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

const FORBIDDEN_EXTERNAL_HIGHLIGHTER_DEPS = [
  "prismjs",
  "highlight.js",
  "shiki",
  "lowlight",
  "refractor",
  "react-syntax-highlighter",
  "react-native-code-highlighter",
  "react-native-syntax-highlighter",
  "codemirror",
  "monaco-editor",
];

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

const EMOJI_RE = /\p{Extended_Pictographic}/u;

// Self-contained virtual RN shims so `apps/mobile/src/lib/mock.ts` and pure mobile modules
// can be dynamically imported and executed directly in bare git worktrees without node_modules.
const storageMap = new Map<string, string>();
(globalThis as Record<string, unknown>).__hpMfbStorage = storageMap;

const VIRTUAL_SHIMS = new Map<string, string>([
  [
    "@react-native-async-storage/async-storage",
    `
      export default {
        async getItem(k) { return globalThis.__hpMfbStorage.has(k) ? globalThis.__hpMfbStorage.get(k) : null; },
        async setItem(k, v) { globalThis.__hpMfbStorage.set(k, String(v)); },
        async removeItem(k) { globalThis.__hpMfbStorage.delete(k); },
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
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-mfb:pocket-native", shortCircuit: true };
    }
    if (VIRTUAL_SHIMS.has(specifier)) {
      return { url: `virtual-mfb:${specifier}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-mfb:pocket-native") {
      return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
    }
    if (url.startsWith("virtual-mfb:")) {
      return {
        format: "module",
        source: VIRTUAL_SHIMS.get(url.slice("virtual-mfb:".length))!,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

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

function readSource(filePath: string): string {
  return readFileSync(filePath, "utf8");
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

async function loadFileLinksModule(): Promise<FileLinksModule> {
  assert.ok(
    existsSync(FILE_LINKS_PATH),
    "B-MFB-01: apps/mobile/src/lib/fileLinks.ts must exist and export isSafeMarkdownLink, parseClickableFileTarget, preprocessMarkdownFileLinks",
  );
  const mod = (await import(pathToFileURL(FILE_LINKS_PATH).href)) as Partial<FileLinksModule>;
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

async function loadCodeHighlightModule(): Promise<CodeHighlightModule> {
  assert.ok(
    existsSync(CODE_HIGHLIGHT_PATH),
    "B-MFB-03: apps/mobile/src/lib/codeHighlight.ts must exist and export detectCodeLanguage & tokenizeCodeLine",
  );
  const mod = (await import(pathToFileURL(CODE_HIGHLIGHT_PATH).href)) as Partial<CodeHighlightModule>;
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
// B-MFB-01: Zero-Dep File Link Parser & Preprocessor
// ---------------------------------------------------------------------------

test("B-MFB-01a: isSafeMarkdownLink permits file://, http(s), mailto, anchors, and relative paths while rejecting dangerous schemes", async () => {
  const { isSafeMarkdownLink } = await loadFileLinksModule();

  const src = readSource(FILE_LINKS_PATH);
  assert.deepEqual(
    extractBareRuntimeImports(src),
    [],
    "B-MFB-01: fileLinks.ts must have zero external runtime npm imports",
  );
  assert.equal(EMOJI_RE.test(src), false, "B-MFB-01: fileLinks.ts must contain zero emojis");

  const allowed = [
    "file:///tmp/demo/kit-pub.css",
    "file:///tmp/demo/kit-pub.css#L10-L20",
    "file:///tmp/demo/My%20File.ts:42",
    "https://example.com",
    "http://localhost:3000",
    "mailto:test@example.com",
    "#section",
    "src/app.ts",
    "./docs/readme.md",
  ];
  for (const url of allowed) {
    assert.equal(isSafeMarkdownLink(url), true, `Expected safe markdown link to be allowed: ${url}`);
  }

  const rejected = [
    "javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>",
    "JAVASCRIPT:void(0)",
    "  javascript:alert(1)",
    "DaTa:text/html,<svg onload=alert(1)>",
    "",
    "   ",
  ];
  for (const url of rejected) {
    assert.equal(
      isSafeMarkdownLink(url),
      false,
      `Expected unsafe/empty markdown link to be rejected: ${JSON.stringify(url)}`,
    );
  }
});

test("B-MFB-01b: parseClickableFileTarget decodes file:// URIs, line ranges, percent-encoding, and relative paths while ignoring non-file URLs", async () => {
  const { parseClickableFileTarget } = await loadFileLinksModule();

  const cssTarget = parseClickableFileTarget("file:///tmp/demo/kit-pub.css");
  assert.ok(cssTarget, "file:///tmp/demo/kit-pub.css must parse to a clickable file target");
  assert.equal(cssTarget.path, "/tmp/demo/kit-pub.css");
  assert.equal(cssTarget.displayName, "kit-pub.css");
  assert.equal(cssTarget.dirPath, "/tmp/demo");
  assert.equal(cssTarget.isAbsolute, true);
  assert.equal(cssTarget.lineStart, undefined);
  assert.equal(cssTarget.lineEnd, undefined);

  const rangeTarget = parseClickableFileTarget("file:///tmp/demo/kit-pub.js#L12-L34");
  assert.ok(rangeTarget, "file:///tmp/demo/kit-pub.js#L12-L34 must parse with line range");
  assert.equal(rangeTarget.path, "/tmp/demo/kit-pub.js");
  assert.equal(rangeTarget.lineStart, 12);
  assert.equal(rangeTarget.lineEnd, 34);
  assert.equal(rangeTarget.displayName, "kit-pub.js");
  assert.equal(rangeTarget.dirPath, "/tmp/demo");
  assert.equal(rangeTarget.isAbsolute, true);

  const encodedTarget = parseClickableFileTarget("file:///tmp/demo/My%20File.ts:42");
  assert.ok(encodedTarget, "file:///tmp/demo/My%20File.ts:42 must decode %20 and :42");
  assert.equal(encodedTarget.path, "/tmp/demo/My File.ts");
  assert.equal(encodedTarget.lineStart, 42);
  assert.equal(encodedTarget.lineEnd, undefined);
  assert.equal(encodedTarget.displayName, "My File.ts");
  assert.equal(encodedTarget.dirPath, "/tmp/demo");
  assert.equal(encodedTarget.isAbsolute, true);

  const relTarget = parseClickableFileTarget("src/components/App.tsx#L8");
  assert.ok(relTarget, "src/components/App.tsx#L8 must parse as relative file target");
  assert.equal(relTarget.path, "src/components/App.tsx");
  assert.equal(relTarget.lineStart, 8);
  assert.equal(relTarget.lineEnd, undefined);
  assert.equal(relTarget.displayName, "App.tsx");
  assert.equal(relTarget.dirPath, "src/components");
  assert.equal(relTarget.isAbsolute, false);

  const nonFileUrls = [
    "https://example.com",
    "http://example.com/a.js",
    "mailto:a@b.com",
    "javascript:alert(1)",
    "#heading",
    "",
    "   ",
  ];
  for (const href of nonFileUrls) {
    assert.equal(
      parseClickableFileTarget(href),
      null,
      `Expected non-file link to return null: ${JSON.stringify(href)}`,
    );
  }
});

test("B-MFB-01c: preprocessMarkdownFileLinks rejoins hard-wrapped file:// links and wraps bare file:// URIs outside code spans/fences", async () => {
  const { preprocessMarkdownFileLinks } = await loadFileLinksModule();

  // Rejoins hard line-wrapped Markdown file:// link
  const wrapped = "Updated [kit-pub.css](file:///tmp/demo/\nkit-pub.css) now.";
  assert.equal(
    preprocessMarkdownFileLinks(wrapped),
    "Updated [kit-pub.css](file:///tmp/demo/kit-pub.css) now.",
  );

  // Rejoins multi-line wrapped link with continuation indentation
  const multiWrapped = "See [kit-pub.js](file:///tmp/demo-project/\n  styles/\n  kit-pub.js#L12-L34).";
  assert.equal(
    preprocessMarkdownFileLinks(multiWrapped),
    "See [kit-pub.js](file:///tmp/demo-project/styles/kit-pub.js#L12-L34).",
  );

  // Wraps bare file:// URI outside code spans/fences
  const bare = "Inspect file:///tmp/demo/app.css for styles";
  assert.equal(
    preprocessMarkdownFileLinks(bare),
    "Inspect [app.css](file:///tmp/demo/app.css) for styles",
  );

  // Leaves inline code spans and fenced code blocks completely untouched
  const mixed = [
    "Before [kit-pub.css](file:///tmp/demo/\nkit-pub.css) and `file:///tmp/demo/inline.css`",
    "```md",
    "[kit-pub.css](file:///tmp/demo/",
    "kit-pub.css)",
    "file:///tmp/demo/in-fence.css",
    "```",
    "~~~txt",
    "file:///tmp/demo/in-tilde-fence.css",
    "~~~",
    "After file:///tmp/demo/app.css",
  ].join("\n");

  const processed = preprocessMarkdownFileLinks(mixed);
  const expected = [
    "Before [kit-pub.css](file:///tmp/demo/kit-pub.css) and `file:///tmp/demo/inline.css`",
    "```md",
    "[kit-pub.css](file:///tmp/demo/",
    "kit-pub.css)",
    "file:///tmp/demo/in-fence.css",
    "```",
    "~~~txt",
    "file:///tmp/demo/in-tilde-fence.css",
    "~~~",
    "After [app.css](file:///tmp/demo/app.css)",
  ].join("\n");
  assert.equal(processed, expected);

  // Idempotent: running twice produces identical Markdown (never double-wraps)
  assert.equal(
    preprocessMarkdownFileLinks(processed),
    processed,
    "preprocessMarkdownFileLinks must be idempotent and never double-wrap links",
  );
});

// ---------------------------------------------------------------------------
// B-MFB-02: md.tsx & chat.tsx Clickable File Links
// ---------------------------------------------------------------------------

test("B-MFB-02: md.tsx enables file:// links via validateLink + preprocessMarkdownFileLinks + onLinkPress, and chat.tsx dispatches file links to onOpenFile with Linking.openURL fallback", () => {
  const mdSrc = readSource(MD_PATH);
  const chatSrc = readSource(CHAT_PATH);

  // md.tsx contracts
  assert.match(
    mdSrc,
    /import\s*\{[^}]*\bisSafeMarkdownLink\b[^}]*\}\s*from\s*["']\.\.\/lib\/fileLinks["']/,
    "B-MFB-02: md.tsx must import isSafeMarkdownLink from ../lib/fileLinks",
  );
  assert.match(
    mdSrc,
    /import\s*\{[^}]*\bpreprocessMarkdownFileLinks\b[^}]*\}\s*from\s*["']\.\.\/lib\/fileLinks["']/,
    "B-MFB-02: md.tsx must import preprocessMarkdownFileLinks from ../lib/fileLinks",
  );
  assert.match(
    mdSrc,
    /PARSER\.validateLink\s*=\s*(?:isSafeMarkdownLink|\([^)]*\)\s*=>[\s\S]{0,80}\bisSafeMarkdownLink\b)/,
    "B-MFB-02: md.tsx must configure PARSER.validateLink using isSafeMarkdownLink",
  );
  assert.match(
    mdSrc,
    /\bpreprocessMarkdownFileLinks\s*\(/,
    "B-MFB-02: md.tsx must preprocess markdown text with preprocessMarkdownFileLinks(...)",
  );
  assert.match(
    mdSrc,
    /\bonLinkPress\b/,
    "B-MFB-02: md.tsx must accept and wire onLinkPress into Md and AstRenderer",
  );
  assert.match(
    mdSrc,
    /new\s+(?:Renderer|AstRenderer)\s*\([\s\S]{0,300}\b(?:onLinkPress|handleLinkPress|linkPress)\b/,
    "B-MFB-02: md.tsx must wire onLinkPress into AstRenderer instead of hardcoding undefined",
  );
  assert.equal(
    /new\s+(?:Renderer|AstRenderer)\s*\([^;]*,\s*undefined\s*,\s*null\s*,/.test(mdSrc),
    false,
    "B-MFB-02: md.tsx must not hardcode AstRenderer onLinkPress argument to undefined",
  );
  assert.equal(
    /onLinkPress\s*:\s*undefined\s*,/.test(mdSrc),
    false,
    "B-MFB-02: md.tsx Renderer type must allow a real onLinkPress callback rather than only undefined",
  );

  // chat.tsx contracts
  assert.match(
    chatSrc,
    /import\s*\{[^}]*\bparseClickableFileTarget\b[^}]*\}\s*from\s*["']\.\.\/lib\/fileLinks["']/,
    "B-MFB-02: chat.tsx must import parseClickableFileTarget from ../lib/fileLinks",
  );
  assert.match(
    chatSrc,
    /import\s*\{[^}]*\bLinking\b[^}]*\}\s*from\s*["']react-native["']/,
    "B-MFB-02: chat.tsx must import Linking from react-native for external http(s) link fallback",
  );
  assert.match(
    chatSrc,
    /\bonOpenFile\s*\?:/,
    "B-MFB-02: chat.tsx ChatView must accept an onOpenFile callback prop",
  );
  assert.match(
    chatSrc,
    /<Md\b[^>]*\bonLinkPress\s*=/,
    "B-MFB-02: chat.tsx must pass onLinkPress into <Md>",
  );
  assert.match(
    chatSrc,
    /\bparseClickableFileTarget\s*\(/,
    "B-MFB-02: chat.tsx link handler must parse clicked URLs via parseClickableFileTarget",
  );
  assert.match(
    chatSrc,
    /\bonOpenFile\s*(?:\?\.)?\(/,
    "B-MFB-02: chat.tsx link handler must invoke onOpenFile(target) for file links",
  );
  assert.match(
    chatSrc,
    /\bLinking\.openURL\s*\(/,
    "B-MFB-02: chat.tsx link handler must fall back to Linking.openURL for http(s) links",
  );
});

// ---------------------------------------------------------------------------
// B-MFB-03: Zero-Dep Fast Syntax Highlighter
// ---------------------------------------------------------------------------

test("B-MFB-03: codeHighlight.ts enforces lossless tokenization across 11 languages, accurate spans, and <250ms for 2,000 lines", async () => {
  const { detectCodeLanguage, tokenizeCodeLine } = await loadCodeHighlightModule();

  const src = readSource(CODE_HIGHLIGHT_PATH);
  assert.deepEqual(
    extractBareRuntimeImports(src),
    [],
    "B-MFB-03: codeHighlight.ts must have zero external runtime npm imports",
  );
  assert.equal(EMOJI_RE.test(src), false, "B-MFB-03: codeHighlight.ts must contain zero emojis");
  assert.match(
    src,
    /\bexport\s+type\s+SyntaxTokenKind\b/,
    "B-MFB-03: codeHighlight.ts must export type SyntaxTokenKind",
  );
  assert.match(
    src,
    /\bexport\s+(?:interface|type)\s+CodeSpan\b/,
    "B-MFB-03: codeHighlight.ts must export CodeSpan",
  );

  // Language detection sanity
  assert.ok(["ts", "tsx"].includes(detectCodeLanguage("src/app.ts")), "detects .ts");
  assert.ok(["ts", "tsx"].includes(detectCodeLanguage("src/App.tsx")), "detects .tsx");
  assert.equal(detectCodeLanguage("src/kit-pub.js"), "js");
  assert.equal(detectCodeLanguage("src/kit-pub.css"), "css");
  assert.equal(detectCodeLanguage("public/index.html"), "html");
  assert.equal(detectCodeLanguage("package.json"), "json");
  assert.ok(["rs", "rust"].includes(detectCodeLanguage("src/lib.rs")), "detects .rs");
  assert.equal(detectCodeLanguage("scripts/run.py"), "py");
  assert.equal(detectCodeLanguage("scripts/build.sh"), "sh");
  assert.equal(detectCodeLanguage("README.md"), "md");
  assert.equal(detectCodeLanguage("changes.diff"), "diff");

  // Lossless invariant across all 11 required languages (including Unicode/CJK/tabs/empty lines)
  const samplesByLang: Record<string, string[]> = {
    ts: [
      'export const answer: number = 42; // 中文注释',
      '\tasync function greet(name: string) { return "hello " + name; }',
      "",
    ],
    tsx: [
      'export const Badge = ({ label }: { label: string }) => <Text>{label}</Text>;',
      "\t/* 块注释 */ const ok = true;",
    ],
    js: [
      "const items = [1, 2.5, 0xff]; // count",
      "export default function run() { return 'ok\\nline'; }",
    ],
    css: [
      ".card { color: #18181B; padding: 12px; /* 中文样式注释 */ }",
      "@media (max-width: 640px) { .btn:hover { opacity: 0.85; } }",
    ],
    html: [
      '<div class="box" data-id="7">你好 World</div>',
      "<!-- html comment --> <img src='preview.png' />",
    ],
    json: [
      '  "name": "pocket", "count": 42, "ok": true, "extra": null',
      '{"title": "测试文件", "items": [1, 2, 3]}',
    ],
    rs: [
      "pub fn compute(n: usize) -> usize { n + 42 } // rust note",
      "pub struct FileEntry { pub name: String }",
      "impl FileEntry { fn empty() -> bool { false } }",
    ],
    py: [
      "import pathlib  # stdlib",
      'def load_file(path: str) -> str: return "ok"',
      "class FileViewer: pass",
    ],
    sh: [
      '#!/usr/bin/env bash',
      'export APP_ENV="prod" # shell comment',
      'for f in src/*.ts; do echo "$f"; done',
    ],
    md: [
      "# Heading 标题",
      "- [kit-pub.css](file:///tmp/demo/kit-pub.css) `inline`",
    ],
    diff: [
      "@@ -1,3 +1,4 @@ export function main()",
      "+const added = 1;",
      "-const removed = 0;",
      " const unchanged = true;",
    ],
  };

  for (const [lang, lines] of Object.entries(samplesByLang)) {
    for (const line of lines) {
      const spans = tokenizeCodeLine(line, lang);
      assert.ok(Array.isArray(spans), `tokenizeCodeLine(${lang}) must return an array`);
      assert.equal(
        spans.map((s) => s.text).join(""),
        line,
        `Lossless invariant violated for lang=${lang}, line=${JSON.stringify(line)}`,
      );
    }
  }

  // JS/TS semantic checks
  const tsLine1 = tokenizeCodeLine('export const answer = 42; // note', "ts");
  assert.ok(tsLine1.some((s) => s.kind === "keyword" && s.text === "export"), "TS highlights export as keyword");
  assert.ok(tsLine1.some((s) => s.kind === "keyword" && s.text === "const"), "TS highlights const as keyword");
  assert.ok(tsLine1.some((s) => s.kind === "number" && s.text === "42"), "TS highlights 42 as number");
  assert.ok(tsLine1.some((s) => s.kind === "comment" && s.text.includes("// note")), "TS highlights // note as comment");

  const tsLine2 = tokenizeCodeLine('async function run() { return "hello"; }', "ts");
  assert.ok(tsLine2.some((s) => s.kind === "keyword" && s.text === "async"), "TS highlights async as keyword");
  assert.ok(tsLine2.some((s) => s.kind === "keyword" && s.text === "return"), "TS highlights return as keyword");
  assert.ok(tsLine2.some((s) => s.kind === "string" && s.text === '"hello"'), 'TS highlights "hello" as string');

  // CSS semantic checks
  const cssSpans = tokenizeCodeLine(".card { color: #18181B; /* comment */ }", "css");
  assert.ok(
    cssSpans.some((s) => s.kind === "comment" && s.text.includes("/* comment */")),
    "CSS highlights /* comment */ as comment",
  );
  assert.ok(
    cssSpans.some((s) => s.kind !== "plain" && s.text.includes("color")),
    "CSS highlights property name color",
  );
  assert.ok(
    cssSpans.some((s) => s.kind !== "plain" && s.text.includes("#18181B")),
    "CSS highlights color value #18181B",
  );
  assert.ok(
    cssSpans.some((s) => s.kind !== "plain" && s.text.includes(".card")),
    "CSS highlights selector .card",
  );

  // JSON semantic checks
  const jsonSpans = tokenizeCodeLine('  "name": "pocket", "count": 42, "ok": true, "extra": null', "json");
  assert.ok(
    jsonSpans.some((s) => s.text === '"name"' && s.kind !== "plain" && s.kind !== "string"),
    'JSON highlights key "name" distinctly from plain text and string values',
  );
  assert.ok(
    jsonSpans.some((s) => s.text === '"pocket"' && s.kind === "string"),
    'JSON highlights string value "pocket" as string',
  );
  assert.ok(
    jsonSpans.some((s) => s.text === "42" && s.kind === "number"),
    "JSON highlights number 42 as number",
  );
  assert.ok(
    jsonSpans.some((s) => s.text === "true" && (s.kind === "keyword" || s.kind === "boolean")),
    "JSON highlights true as keyword/boolean",
  );
  assert.ok(
    jsonSpans.some((s) => s.text === "null" && (s.kind === "keyword" || s.kind === "boolean")),
    "JSON highlights null as keyword/boolean",
  );

  // Diff semantic checks (exact diffAdd / diffDel / diffHunk token kinds)
  const diffAdd = tokenizeCodeLine("+const added = 1;", "diff");
  assert.ok(diffAdd.some((s) => s.kind === "diffAdd"), "Diff +added must emit diffAdd");
  const diffDel = tokenizeCodeLine("-const removed = 0;", "diff");
  assert.ok(diffDel.some((s) => s.kind === "diffDel"), "Diff -removed must emit diffDel");
  const diffHunk = tokenizeCodeLine("@@ -1,3 +1,4 @@ fn main()", "diff");
  assert.ok(diffHunk.some((s) => s.kind === "diffHunk"), "Diff @@ hunk must emit diffHunk");

  // HTML semantic checks
  const htmlSpans = tokenizeCodeLine('<div class="box">Hello</div>', "html");
  assert.ok(htmlSpans.some((s) => s.kind === "tag" && s.text.includes("div")), "HTML highlights div tag");
  assert.ok(htmlSpans.some((s) => s.kind === "attr" && s.text === "class"), "HTML highlights class attr");
  assert.ok(htmlSpans.some((s) => s.kind === "string" && s.text === '"box"'), 'HTML highlights "box" string');

  // Rust semantic checks
  const rsSpans = tokenizeCodeLine("pub fn render() {} struct App {} impl App {}", "rs");
  for (const kw of ["pub", "fn", "struct", "impl"]) {
    assert.ok(
      rsSpans.some((s) => s.kind === "keyword" && s.text === kw),
      `Rust highlights ${kw} as keyword`,
    );
  }

  // Python semantic checks
  const pySpans = tokenizeCodeLine("import os; class App: def run(): # comment", "py");
  for (const kw of ["import", "class", "def"]) {
    assert.ok(
      pySpans.some((s) => s.kind === "keyword" && s.text === kw),
      `Python highlights ${kw} as keyword`,
    );
  }
  assert.ok(
    pySpans.some((s) => s.kind === "comment" && s.text.includes("# comment")),
    "Python highlights # comment as comment",
  );

  // Performance sanity: 2,000 realistic lines in < 250ms
  const perfCorpus: Array<{ lang: string; line: string }> = [
    { lang: "ts", line: 'export const item = computeValue(42, "hello"); // fast highlight' },
    { lang: "css", line: ".toolbar-chip { background: #18181B; border-radius: 12px; /* chip */ }" },
    { lang: "json", line: '  "path": "/tmp/demo/kit-pub.css", "lines": 128, "cached": true' },
    { lang: "html", line: '<section class="viewer-body" data-mode="code"><span>content</span></section>' },
    { lang: "rs", line: "pub fn read_slice(offset: usize, max_bytes: usize) -> Result<Vec<u8>, Error> {" },
    { lang: "py", line: "def parse_target(raw_href: str) -> dict: # decode file link" },
    { lang: "diff", line: "+export function tokenizeCodeLine(line: string, lang: string): CodeSpan[] {" },
  ];
  const t0 = performance.now();
  let totalChars = 0;
  for (let i = 0; i < 2000; i += 1) {
    const sample = perfCorpus[i % perfCorpus.length]!;
    const spans = tokenizeCodeLine(sample.line, sample.lang);
    totalChars += spans.reduce((acc, s) => acc + s.text.length, 0);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(totalChars > 0, "performance loop must produce spans");
  assert.ok(
    elapsedMs < 250,
    `B-MFB-03: tokenizing 2,000 lines took ${elapsedMs.toFixed(1)}ms (budget < 250ms)`,
  );
});

// ---------------------------------------------------------------------------
// B-MFB-04: Virtualized PC-Parity Mobile File Browser & Viewer + Zero New Deps
// ---------------------------------------------------------------------------

test("B-MFB-04: MobileFileViewer.tsx provides MobileFileBrowser & MobileFileViewerModal using existing deps, usePalette(), zero legacy Sakura Pink hexes, and zero emojis", () => {
  assert.ok(
    existsSync(MOBILE_FILE_VIEWER_PATH),
    "B-MFB-04: apps/mobile/src/components/MobileFileViewer.tsx must exist",
  );

  const viewerSrc = readSource(MOBILE_FILE_VIEWER_PATH);
  const pkgJson = JSON.parse(readSource(MOBILE_PKG_PATH)) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  // Zero new npm dependencies added to apps/mobile/package.json
  const depNames = Object.keys(pkgJson.dependencies ?? {});
  for (const forbidden of FORBIDDEN_EXTERNAL_HIGHLIGHTER_DEPS) {
    assert.equal(
      depNames.includes(forbidden),
      false,
      `B-MFB-04: apps/mobile/package.json must not add external highlighter/viewer dep "${forbidden}"`,
    );
  }
  const unexpectedDeps = depNames.filter((d) => !BASELINE_MOBILE_DEPS.has(d));
  assert.deepEqual(
    unexpectedDeps,
    [],
    `B-MFB-04: apps/mobile/package.json must require ZERO new npm dependencies (found: ${unexpectedDeps.join(", ")})`,
  );

  // Every non-relative import in MobileFileViewer.tsx must be @herdr-pocket/protocol or an existing baseline dep
  for (const spec of extractBareRuntimeImports(viewerSrc)) {
    const root = packageRootName(spec);
    assert.ok(
      root === "@herdr-pocket/protocol" || BASELINE_MOBILE_DEPS.has(root),
      `B-MFB-04: MobileFileViewer.tsx imported disallowed dependency "${spec}"`,
    );
  }

  // Exports both MobileFileBrowser and MobileFileViewerModal
  assert.match(
    viewerSrc,
    /\bexport\s+(?:const|function)\s+MobileFileBrowser\b/,
    "B-MFB-04: MobileFileViewer.tsx must export MobileFileBrowser",
  );
  assert.match(
    viewerSrc,
    /\bexport\s+(?:const|function)\s+MobileFileViewerModal\b/,
    "B-MFB-04: MobileFileViewer.tsx must export MobileFileViewerModal",
  );

  // MobileFileBrowser capabilities: files.list RPC, folder-first sorting, breadcrumb, search filter, pull-to-refresh
  assert.match(
    viewerSrc,
    /["']files\.list["']/,
    "B-MFB-04: MobileFileBrowser must load directories via files.list RPC",
  );
  assert.match(
    viewerSrc,
    /\.sort\s*\([\s\S]{0,220}["']dir["']/,
    "B-MFB-04: MobileFileBrowser must sort folders before files",
  );
  assert.match(
    viewerSrc,
    /\bTextInput\b/,
    "B-MFB-04: MobileFileBrowser/Viewer must include search filter TextInput",
  );
  assert.match(
    viewerSrc,
    /\b(?:RefreshControl|onRefresh)\b/,
    "B-MFB-04: MobileFileBrowser must support pull-to-refresh",
  );
  assert.match(
    viewerSrc,
    /(?:breadcrumb|segments|crumb|parent)/i,
    "B-MFB-04: MobileFileBrowser must support breadcrumb / parent directory navigation",
  );

  // MobileFileViewerModal capabilities: loadFileFull, FlashList virtualization, tokenizeCodeLine, #L jump,
  // in-file search, soft-wrap toggle, Markdown preview/source toggle via <Md>, Image preview, copy path/content, jump-to-parent-folder
  assert.match(
    viewerSrc,
    /from\s+["']\.\.\/lib\/fileFullLoad["']/,
    "B-MFB-04: MobileFileViewerModal must import full-load helper from ../lib/fileFullLoad",
  );
  assert.match(
    viewerSrc,
    /\b(?:loadFileFull|loadFullFileReadSlice)\s*\(/,
    "B-MFB-04: MobileFileViewerModal must assemble full files via loadFileFull (from ../lib/fileFullLoad)",
  );
  assert.match(
    viewerSrc,
    /import\s*\{[^}]*\bFlashList\b[^}]*\}\s*from\s*["']@shopify\/flash-list["']/,
    "B-MFB-04: MobileFileViewerModal must import FlashList from @shopify/flash-list",
  );
  assert.match(
    viewerSrc,
    /<FlashList\b/,
    "B-MFB-04: MobileFileViewerModal must virtualize code lines with <FlashList>",
  );
  assert.match(
    viewerSrc,
    /import\s*\{[^}]*\btokenizeCodeLine\b[^}]*\}\s*from\s*["']\.\.\/lib\/codeHighlight["']/,
    "B-MFB-04: MobileFileViewerModal must import tokenizeCodeLine from ../lib/codeHighlight",
  );
  assert.match(
    viewerSrc,
    /\btokenizeCodeLine\s*\(/,
    "B-MFB-04: MobileFileViewerModal must highlight lines using tokenizeCodeLine(...)",
  );
  assert.match(
    viewerSrc,
    /\blineStart\b/,
    "B-MFB-04: MobileFileViewerModal must support #L lineStart/lineEnd highlight & jump",
  );
  assert.match(
    viewerSrc,
    /\b(?:scrollToIndex|initialScrollIndex)\b/,
    "B-MFB-04: MobileFileViewerModal must jump/scroll to target line index",
  );
  assert.match(
    viewerSrc,
    /\b(?:softWrap|wrapLines|wordWrap|lineWrap|setSoftWrap|setWrap)\b/i,
    "B-MFB-04: MobileFileViewerModal must provide a soft-wrap toggle",
  );
  assert.match(
    viewerSrc,
    /<Md\b/,
    "B-MFB-04: MobileFileViewerModal must support Markdown preview/source toggle via <Md>",
  );
  assert.match(
    viewerSrc,
    /<Image\b/,
    "B-MFB-04: MobileFileViewerModal must support inline Image preview",
  );
  assert.match(
    viewerSrc,
    /from\s+["']expo-clipboard["']/,
    "B-MFB-04: MobileFileViewerModal must use expo-clipboard to copy path/content",
  );
  assert.match(
    viewerSrc,
    /\bsetStringAsync\s*\(/,
    "B-MFB-04: MobileFileViewerModal must copy path/content via Clipboard.setStringAsync",
  );
  assert.match(
    viewerSrc,
    /\bon(?:Open|Reveal|Jump|Browse)(?:Parent)?(?:Folder|Dir)\b/,
    "B-MFB-04: MobileFileViewerModal must support jump-to-parent-folder callback",
  );

  // Theme & hygiene guardrails
  assert.match(
    viewerSrc,
    /\busePalette\s*\(\s*\)/,
    "B-MFB-04: MobileFileViewer.tsx must style via usePalette()",
  );
  const upperSrc = viewerSrc.toUpperCase();
  for (const hex of LEGACY_SAKURA_PINK_HEXES) {
    assert.equal(
      upperSrc.includes(hex),
      false,
      `B-MFB-04: MobileFileViewer.tsx must not hardcode legacy Sakura Pink hex ${hex}`,
    );
  }
  assert.equal(
    EMOJI_RE.test(viewerSrc),
    false,
    "B-MFB-04: MobileFileViewer.tsx must contain zero emojis",
  );
});

// ---------------------------------------------------------------------------
// B-MFB-05: Agent Detail Integration (`apps/mobile/src/app/agent/[key].tsx`)
// ---------------------------------------------------------------------------

test("B-MFB-05: agent/[key].tsx exposes 文件 tab (MobileFileBrowser) and connects MobileFileViewerModal to both ChatView onOpenFile and MobileFileBrowser", () => {
  const detailSrc = readSource(AGENT_DETAIL_PATH);

  assert.match(
    detailSrc,
    /import\s*\{[^}]*\bMobileFileBrowser\b[^}]*\bMobileFileViewerModal\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/components\/MobileFileViewer["']|import\s*\{[^}]*\bMobileFileViewerModal\b[^}]*\bMobileFileBrowser\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/components\/MobileFileViewer["']/,
    "B-MFB-05: agent/[key].tsx must import MobileFileBrowser and MobileFileViewerModal from ../../components/MobileFileViewer",
  );
  assert.match(
    detailSrc,
    /type\s+Tab\s*=[^;\n]*["']files["']/,
    'B-MFB-05: agent/[key].tsx Tab union must include "files"',
  );
  assert.match(
    detailSrc,
    /label\s*:\s*["']文件["']/,
    'B-MFB-05: agent/[key].tsx segmented controls must include a "文件" tab',
  );
  assert.match(
    detailSrc,
    /<MobileFileBrowser\b[^>]*\bonOpenFile\s*=/,
    "B-MFB-05: MainDetail must render <MobileFileBrowser> wired to open files in MobileFileViewerModal",
  );
  assert.match(
    detailSrc,
    /<ChatView\b[^>]*\bonOpenFile\s*=/,
    "B-MFB-05: MainDetail must pass onOpenFile into <ChatView> so tapping file:// links opens MobileFileViewerModal",
  );
  assert.match(
    detailSrc,
    /<MobileFileViewerModal\b/,
    "B-MFB-05: MainDetail must render <MobileFileViewerModal>",
  );
  // Preserve protected lifecycle key invariant (B-MTCL-08)
  assert.match(
    detailSrc,
    /<MainDetail\s+key=\{agent\.key\}/,
    "B-MFB-05: MainDetail must remain keyed by agent.key",
  );
  assert.match(
    detailSrc,
    /<ChatView\s+key=\{agent\.key\}/,
    "B-MFB-05: ChatView must remain keyed by agent.key",
  );
});

// ---------------------------------------------------------------------------
// B-MFB-06: Relay Replay Safety & Mock Mode
// ---------------------------------------------------------------------------

test("B-MFB-06a: apps/mobile/src/lib/relay.ts SAFE_AGAIN includes files.list and files.read", () => {
  const relaySrc = readSource(RELAY_PATH);
  const safeMatch = /const\s+SAFE_AGAIN\s*=\s*new\s+Set<RpcMethod>\(\[([\s\S]*?)\]\);/.exec(relaySrc);
  assert.ok(safeMatch?.[1], "Expected SAFE_AGAIN Set<RpcMethod> declaration in apps/mobile/src/lib/relay.ts");
  const body = safeMatch[1];
  assert.match(
    body,
    /["']files\.list["']/,
    'B-MFB-06: relay.ts SAFE_AGAIN must include "files.list" for P2P drop replay recovery',
  );
  assert.match(
    body,
    /["']files\.read["']/,
    'B-MFB-06: relay.ts SAFE_AGAIN must include "files.read" for P2P drop replay recovery',
  );
});

test("B-MFB-06b: apps/mobile/src/lib/mock.ts handles files.list and files.read cleanly at runtime", async () => {
  const mockMod = (await import(pathToFileURL(MOCK_PATH).href)) as {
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
      `B-MFB-06: mockLink().call("files.list") must succeed cleanly, got error: ${listErr instanceof Error ? listErr.message : String(listErr)}`,
    );
    const listed = listRes as {
      root?: string;
      path?: string;
      entries?: Array<{ name: string; path: string; kind: string }>;
      truncated?: boolean;
    };
    assert.equal(typeof listed?.root, "string", "files.list mock result must include root string");
    assert.equal(typeof listed?.path, "string", "files.list mock result must include path string");
    assert.ok(Array.isArray(listed?.entries) && listed.entries.length > 0, "files.list mock must return non-empty entries");
    assert.equal(typeof listed?.truncated, "boolean", "files.list mock result must include truncated boolean");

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
      `B-MFB-06: mockLink().call("files.read") must succeed cleanly, got error: ${readErr instanceof Error ? readErr.message : String(readErr)}`,
    );
    const read = readRes as {
      path?: string;
      size?: number;
      mtime?: number;
      binary?: boolean;
      truncated?: boolean;
      offset?: number;
      bytes?: number;
      text?: string;
    };
    assert.equal(typeof read?.path, "string", "files.read mock result must include path");
    assert.equal(typeof read?.size, "number", "files.read mock result must include numeric size");
    assert.equal(typeof read?.binary, "boolean", "files.read mock result must include boolean binary");
    assert.equal(typeof read?.truncated, "boolean", "files.read mock result must include boolean truncated");
    assert.equal(typeof read?.offset, "number", "files.read mock result must include numeric offset");
    assert.equal(typeof read?.bytes, "number", "files.read mock result must include numeric bytes");
    assert.equal(typeof read?.text, "string", "files.read mock result for text file must include text");
  } finally {
    link.close();
  }

  const mockSrc = readSource(MOCK_PATH);
  assert.match(
    mockSrc,
    /case\s+["']files\.list["']\s*:/,
    'B-MFB-06: mock.ts must handle case "files.list":',
  );
  assert.match(
    mockSrc,
    /case\s+["']files\.read["']\s*:/,
    'B-MFB-06: mock.ts must handle case "files.read":',
  );
});
