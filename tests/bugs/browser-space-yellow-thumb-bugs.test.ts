/**
 * Failing-first TDD regression suite for the BrowserSpacesHub mustard-yellow
 * (`#8e6403`) thumbnail defect (`BUG-YTHUMB-001`..`BUG-YTHUMB-004`).
 *
 * Root-cause summary:
 *   Inactive `WebPane` tabs mount inside `display:none` (`0x0` layout bounds)
 *   and still call `native.browserOpen` / `native.browserSetBounds`; Rust
 *   `clamp()` floors `0x0` to `1x1` pt, and `browser_snapshot` upscales that
 *   single top-left pixel 320x into a `640x640` solid mustard-yellow JPEG
 *   (mean RGB ~`[142, 99, 4]`, `#8e6403`, std < 1.5, dominant ratio ~1.0).
 *
 * Covers:
 *   - `BUG-YTHUMB-001`: Rust bounds & collapsed-rect guards (`should_apply_bounds`,
 *     `normalize_open_rect`, `browser_set_bounds`, `open`) in `apps/desktop/src-tauri/src/browser.rs`
 *   - `BUG-YTHUMB-002`: Rust snapshot & screenshot guards (`is_valid_snapshot_view_size`,
 *     `validate_snapshot_rgba`, http(s) URL check, opaque RGB white flattening,
 *     sibling `browser_capture_screenshot` guard) in `apps/desktop/src-tauri/src/browser.rs`
 *   - `BUG-YTHUMB-003`: `WebPane` inactive/collapsed lifecycle guard in
 *     `apps/desktop/src/views/WorkbenchView.tsx`
 *   - `BUG-YTHUMB-004`: Frontend defense-in-depth (`apps/desktop/src/lib/browserPreviewGuard.ts`,
 *     `apps/desktop/src/lib/browserSpaces.ts`, `apps/desktop/src/components/BrowserSpacesHub.tsx`)
 *
 * Paired bug ledger:
 *   `tests/bugs/browser-space-yellow-thumb-bugs.md`
 *
 * Run standalone from repository root (zero extra flags required):
 *   node --test tests/bugs/browser-space-yellow-thumb-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

const BROWSER_RS_PATH = path.resolve(REPO_ROOT, "apps/desktop/src-tauri/src/browser.rs");
const WORKBENCH_TSX_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/views/WorkbenchView.tsx");
const BROWSER_SPACES_TS_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/lib/browserSpaces.ts");
const BROWSER_SPACES_URL = pathToFileURL(BROWSER_SPACES_TS_PATH).href;
const HUB_TSX_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/components/BrowserSpacesHub.tsx");
const PREVIEW_GUARD_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/lib/browserPreviewGuard.ts");
const PREVIEW_GUARD_URL = pathToFileURL(PREVIEW_GUARD_PATH).href;

// ---------------------------------------------------------------------------
// Self-contained Desktop ESM Loader (works from repo root & clean worktrees)
// ---------------------------------------------------------------------------

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(REPO_ROOT, "apps/desktop/package.json");
  if (existsSync(path.resolve(REPO_ROOT, "apps/desktop/node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // Fall back to local package.json path.
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-ythumb-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-ythumb-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-ythumb-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-ythumb-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-ythumb-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // Fall through to default resolution.
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-ythumb-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-ythumb-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-ythumb-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-ythumb-stub:tauri-noop") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function openUrl() {}
          export async function isPermissionGranted() { return false; }
          export async function requestPermission() { return "denied"; }
          export function sendNotification() {}
          export default {};
        `,
      };
    }

    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const sourceText = readFileSync(fsPath, "utf8");
          const out = ts.transpileModule(sourceText, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }

    return nextLoad(url, context);
  },
});

// ---------------------------------------------------------------------------
// Pinned Frontend Contract Types (`apps/desktop/src/lib/browserPreviewGuard.ts`)
// ---------------------------------------------------------------------------

interface PreviewQualityResult {
  valid: boolean;
  reason?: string;
  maxChannelStd: number;
  dominantRatio: number;
  width: number;
  height: number;
}

interface BrowserPreviewGuardModule {
  analyzePreviewPixels: (
    rgba: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
  ) => PreviewQualityResult;
  isValidPreviewDimensions: (width: number, height: number) => boolean;
  validatePreviewDataUrlInBrowser: (dataUrl: string) => Promise<PreviewQualityResult | null>;
}

async function loadPreviewGuard(): Promise<BrowserPreviewGuardModule> {
  assert.ok(
    existsSync(PREVIEW_GUARD_PATH),
    "Expected pure preview quality guard module at apps/desktop/src/lib/browserPreviewGuard.ts",
  );
  const mod = (await import(PREVIEW_GUARD_URL)) as Partial<BrowserPreviewGuardModule>;
  assert.equal(
    typeof mod.analyzePreviewPixels,
    "function",
    "browserPreviewGuard.ts must export analyzePreviewPixels(rgba, width, height)",
  );
  assert.equal(
    typeof mod.isValidPreviewDimensions,
    "function",
    "browserPreviewGuard.ts must export isValidPreviewDimensions(width, height)",
  );
  assert.equal(
    typeof mod.validatePreviewDataUrlInBrowser,
    "function",
    "browserPreviewGuard.ts must export validatePreviewDataUrlInBrowser(dataUrl)",
  );
  return mod as BrowserPreviewGuardModule;
}

// ---------------------------------------------------------------------------
// Brace-Matched Rust & TypeScript Source Extraction Helpers
// ---------------------------------------------------------------------------

function findMatchingDelim(src: string, openIdx: number, openCh: "{" | "(" | "[", closeCh: "}" | ")" | "]"): number {
  let depth = 0;
  let i = openIdx;
  const len = src.length;
  while (i < len) {
    const ch = src[i]!;
    const next = src[i + 1];

    if (ch === "/" && next === "/" && src[i - 1] !== "\\") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*" && src[i - 1] !== "\\") {
      let blockDepth = 1;
      i += 2;
      while (i < len && blockDepth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Rust raw strings: r#"..."# or r"..."
    if (ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let j = i + 1;
      while (j < len && src[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (src[j] === '"') {
        const endToken = `"${"#".repeat(hashes)}`;
        const endIdx = src.indexOf(endToken, j + 1);
        i = endIdx < 0 ? len : endIdx + endToken.length;
        continue;
      }
    }
    if (ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    // Single-quoted JS string or Rust char literal (skip Rust lifetime tokens like `'static`)
    if (ch === "'") {
      if (src[i + 1] === "\\") {
        const endChar = src.indexOf("'", i + 3);
        if (endChar > i && endChar - i <= 8) {
          i = endChar + 1;
          continue;
        }
      } else if (src[i + 2] === "'") {
        i += 3;
        continue;
      } else if (/[A-Za-z_]/.test(next ?? "")) {
        // Distinguish TS single-quoted strings from Rust lifetimes (`'static`, `'a`)
        const nextQuote = src.indexOf("'", i + 1);
        const nextNl = src.indexOf("\n", i + 1);
        const isLifetime =
          nextQuote < 0 ||
          (nextNl >= 0 && nextQuote > nextNl) ||
          /^'(?:static|_[A-Za-z0-9_]*|[a-z][A-Za-z0-9_]*)\b/.test(src.slice(i, i + 24)) &&
            !/^'[^'\n]+'/.test(src.slice(i, Math.min(len, i + 80)));
        if (!isLifetime && nextQuote > i) {
          i += 1;
          while (i < len) {
            if (src[i] === "\\") {
              i += 2;
              continue;
            }
            if (src[i] === "'") {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
      }
    }

    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function stripTsComments(src: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.ES2022, false, ts.LanguageVariant.JSX, src);
  const out: string[] = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out.push(scanner.getTokenText().replace(/[^\n]/g, " "));
    } else {
      out.push(scanner.getTokenText());
    }
    token = scanner.scan();
  }
  return out.join("");
}

function stripRustComments(src: string): string {
  const out: string[] = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < len && src[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      out.push(" ", " ");
      i += 2;
      while (i < len && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          out.push(" ", " ");
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          out.push(" ", " ");
          i += 2;
        } else {
          out.push(src[i] === "\n" ? "\n" : " ");
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = src[i]!;
        out.push(c);
        i += 1;
        if (c === "\\" && i < len) {
          out.push(src[i]!);
          i += 1;
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function extractJsxImgTagWithClass(src: string, classToken: string): string | null {
  let pos = 0;
  while (pos < src.length) {
    const imgStart = src.indexOf("<img", pos);
    if (imgStart < 0) return null;
    const afterImg = src[imgStart + 4] ?? "";
    if (!/[\s/>]/.test(afterImg)) {
      pos = imgStart + 4;
      continue;
    }
    let i = imgStart + 4;
    let braceDepth = 0;
    let quote: '"' | "'" | "`" | null = null;
    while (i < src.length) {
      const ch = src[i]!;
      if (quote) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}" && braceDepth > 0) {
        braceDepth -= 1;
        i += 1;
        continue;
      }
      if (braceDepth === 0 && ch === ">") {
        const tag = src.slice(imgStart, i + 1);
        if (tag.includes(classToken)) return tag;
        pos = i + 1;
        break;
      }
      i += 1;
    }
    if (i >= src.length) return null;
  }
  return null;
}

function extractRustFnBlock(src: string, fnName: string): { header: string; body: string } | null {
  const re = new RegExp(`(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${fnName}\\s*\\(`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const parenOpen = src.indexOf("(", m.index);
    const parenClose = findMatchingDelim(src, parenOpen, "(", ")");
    if (parenClose < 0) continue;
    const braceOpen = src.indexOf("{", parenClose);
    if (braceOpen < 0) continue;
    const header = src.slice(m.index, braceOpen).trim();
    const braceClose = findMatchingDelim(src, braceOpen, "{", "}");
    if (braceClose < 0) continue;
    return {
      header,
      body: src.slice(braceOpen, braceClose + 1),
    };
  }
  return null;
}

function extractRustCfgTestMod(src: string): string {
  const m = /#\[cfg\(\s*test\s*\)\][\s\S]{0,80}\bmod\s+tests\s*\{/.exec(src);
  if (!m) return "";
  const braceOpen = src.indexOf("{", m.index);
  const braceClose = findMatchingDelim(src, braceOpen, "{", "}");
  return braceClose < 0 ? "" : src.slice(braceOpen, braceClose + 1);
}

/**
 * Collects a Rust function body plus bodies of any local helper functions defined in
 * the same file and referenced from that body (1 hop deep) so modular helper extraction
 * satisfies seam checks cleanly.
 */
function expandRustBodyWithHelpers(src: string, rootBody: string): string {
  const prodSrc = src.split("#[cfg(test)]")[0] ?? src;
  const pieces = [rootBody];
  const seen = new Set<string>();
  const callRe = /\b([a-z_][a-z0-9_]{2,})\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(rootBody)) !== null) {
    const name = m[1]!;
    if (seen.has(name)) continue;
    seen.add(name);
    const helper = extractRustFnBlock(prodSrc, name);
    if (helper) pieces.push(helper.body);
  }
  return pieces.join("\n");
}

function rustDefinesNumericValue(scopeCode: string, fileCode: string, literalRe: RegExp): boolean {
  if (literalRe.test(scopeCode)) return true;
  // Also accept named Rust constants (`const MIN_...: f64 = 64.0;`) referenced by identifier in scopeCode.
  const constRe = new RegExp(`\\bconst\\s+([A-Z][A-Z0-9_]*)\\s*:[^=]+=\\s*[^;]*${literalRe.source}`, "g");
  let m: RegExpExecArray | null;
  while ((m = constRe.exec(fileCode)) !== null) {
    const ident = m[1]!;
    if (new RegExp(`\\b${ident}\\b`).test(scopeCode)) return true;
  }
  return false;
}

function extractWebPaneUseLayoutEffect(src: string): { body: string; deps: string } | null {
  const openIdx = src.search(/native\s*\.\s*browserOpen\s*\(/);
  if (openIdx < 0) return null;
  const effectStart = src.lastIndexOf("useLayoutEffect(", openIdx);
  if (effectStart < 0) return null;
  const parenOpen = src.indexOf("(", effectStart);
  const parenClose = findMatchingDelim(src, parenOpen, "(", ")");
  if (parenClose < 0) return null;
  const fullCall = src.slice(parenOpen + 1, parenClose);
  const bodyBraceOpen = fullCall.indexOf("{");
  if (bodyBraceOpen < 0) return null;
  const bodyBraceClose = findMatchingDelim(fullCall, bodyBraceOpen, "{", "}");
  if (bodyBraceClose < 0) return null;
  const body = fullCall.slice(bodyBraceOpen, bodyBraceClose + 1);
  const afterBody = fullCall.slice(bodyBraceClose + 1);
  const depsOpen = afterBody.indexOf("[");
  const depsClose = depsOpen >= 0 ? findMatchingDelim(afterBody, depsOpen, "[", "]") : -1;
  const deps = depsOpen >= 0 && depsClose > depsOpen ? afterBody.slice(depsOpen, depsClose + 1) : "";
  return { body, deps };
}

function extractTsFunctionBlock(src: string, pattern: RegExp): string | null {
  const m = pattern.exec(src);
  if (!m) return null;
  const braceOpen = src.indexOf("{", m.index + m[0]!.length - 1);
  if (braceOpen < 0) return null;
  const braceClose = findMatchingDelim(src, braceOpen, "{", "}");
  return braceClose < 0 ? null : src.slice(braceOpen, braceClose + 1);
}

// ---------------------------------------------------------------------------
// Deterministic Pixel Buffer Fixtures (Fully Reproducible)
// ---------------------------------------------------------------------------

/**
 * Generates an RGBA buffer matching the forensically reproduced `1x1 -> 640x640`
 * mustard-yellow `#8e6403` snapshot (mean ~[141, 99, 4], deterministic +/-2
 * JPEG 8x8 block variation, max channel std ~1.4, dominant ratio = 1.0).
 */
function makeMustardYellowJpegRgba(width: number, height: number, usePlainUint8 = false): Uint8ClampedArray | Uint8Array {
  const buf = usePlainUint8 ? new Uint8Array(width * height * 4) : new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      // Deterministic +/-2 variation keeping R in [139..143], G in [97..101], B in [2..6]
      const blockNoise = (((x >> 3) * 31 + (y >> 3) * 17 + (x & 7) * 3 + (y & 7)) % 5) - 2;
      buf[idx] = 141 + blockNoise;
      buf[idx + 1] = 99 + blockNoise;
      buf[idx + 2] = 4 + blockNoise;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

/**
 * High-contrast multi-color strip (`640x10`, aspect 64:1) so dimension/aspect
 * guards are tested independently of pixel variance.
 */
function makeColorfulStripRgba(width: number, height: number): Uint8ClampedArray {
  const palette: ReadonlyArray<[number, number, number]> = [
    [255, 143, 179],
    [24, 24, 28],
    [16, 185, 129],
    [255, 255, 255],
  ];
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const [r, g, b] = palette[((x >> 4) + y) % palette.length]!;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

/**
 * Minimal real webpage (`320x200`): 97.5% crisp white background (`#FFFFFF`) plus
 * ~2.5% dark charcoal header/text bands (`#18181C`), producing maxChannelStd ~36
 * under both full-frame and strided sampling.
 */
function makeMinimalRealPageRgba(width = 320, height = 200, usePlainUint8 = false): Uint8ClampedArray | Uint8Array {
  const buf = usePlainUint8 ? new Uint8Array(width * height * 4) : new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = 255;
    buf[i + 1] = 255;
    buf[i + 2] = 255;
    buf[i + 3] = 255;
  }
  const paintRect = (x0: number, y0: number, rw: number, rh: number, r: number, g: number, b: number) => {
    for (let y = y0; y < Math.min(height, y0 + rh); y += 1) {
      for (let x = x0; x < Math.min(width, x0 + rw); x += 1) {
        const idx = (y * width + x) * 4;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
      }
    }
  };
  // 200x6 = 1200 px + 66x6 = 396 px -> 1596 / 64000 = 2.494% dark header + body text
  paintRect(16, 0, 200, 6, 24, 24, 28);
  paintRect(16, 100, 66, 6, 24, 24, 28);
  return buf;
}

/**
 * Rich multi-color webpage (`320x200` or `640x400`): dark nav bar, rose hero banner,
 * light canvas, and three colorful content cards.
 */
function makeRichWebpageRgba(width = 320, height = 200): Uint8ClampedArray {
  const buf = makeSolidRgba(width, height, 248, 249, 251, 255);
  const paintRect = (x0: number, y0: number, rw: number, rh: number, r: number, g: number, b: number) => {
    for (let y = Math.max(0, y0); y < Math.min(height, y0 + rh); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(width, x0 + rw); x += 1) {
        const idx = (y * width + x) * 4;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
      }
    }
  };
  const navH = Math.round(height * 0.14);
  const heroH = Math.round(height * 0.24);
  paintRect(0, 0, width, navH, 24, 24, 32);
  paintRect(0, navH, width, heroH, 255, 143, 179);
  const cardTop = navH + heroH + Math.round(height * 0.08);
  const cardH = Math.round(height * 0.44);
  const cardW = Math.round(width * 0.27);
  const gap = Math.round(width * 0.04);
  paintRect(gap, cardTop, cardW, cardH, 30, 41, 59);
  paintRect(gap * 2 + cardW, cardTop, cardW, cardH, 16, 185, 129);
  paintRect(gap * 3 + cardW * 2, cardTop, cardW, cardH, 245, 158, 11);
  return buf;
}

// ===========================================================================
// BUG-YTHUMB-001: Rust Bounds & Collapsed-Rect Protection (`browser.rs`)
// ===========================================================================

describe("BUG-YTHUMB-001: Rust bounds & collapsed-rect protection in browser.rs", () => {
  test("BUG-YTHUMB-001a: browser.rs defines should_apply_bounds (>= 64x64) and normalize_open_rect (fallback window/1024x680) with inline Rust unit tests", () => {
    const rawSrc = readFileSync(BROWSER_RS_PATH, "utf8");
    const prodSrc = stripRustComments(rawSrc.split("#[cfg(test)]")[0] ?? rawSrc);
    const testMod = extractRustCfgTestMod(rawSrc);

    const shouldApply = extractRustFnBlock(prodSrc, "should_apply_bounds");
    assert.ok(
      shouldApply,
      "apps/desktop/src-tauri/src/browser.rs must define `pub(crate) fn should_apply_bounds(width: f64, height: f64) -> bool`",
    );
    assert.ok(
      /pub\(crate\)\s+fn\s+should_apply_bounds\s*\(\s*width\s*:\s*f64\s*,\s*height\s*:\s*f64\s*,?\s*\)\s*->\s*bool/.test(
        shouldApply.header,
      ),
      "should_apply_bounds must have signature `pub(crate) fn should_apply_bounds(width: f64, height: f64) -> bool`",
    );
    assert.ok(
      rustDefinesNumericValue(shouldApply.body, prodSrc, /\b64(?:\.0)?\b/),
      "should_apply_bounds must enforce minimum width/height threshold of 64.0",
    );
    assert.ok(
      /width\s*>=\s*[\w.]+\s*&&[\s\S]*height\s*>=\s*[\w.]+|height\s*>=\s*[\w.]+\s*&&[\s\S]*width\s*>=\s*[\w.]+/.test(
        shouldApply.body,
      ),
      "should_apply_bounds must require BOTH width >= 64.0 and height >= 64.0",
    );

    const normalizeOpen = extractRustFnBlock(prodSrc, "normalize_open_rect");
    assert.ok(
      normalizeOpen,
      "apps/desktop/src-tauri/src/browser.rs must define `pub(crate) fn normalize_open_rect(...)`",
    );
    assert.ok(
      /pub\(crate\)\s+fn\s+normalize_open_rect\s*\(/.test(normalizeOpen.header),
      "normalize_open_rect must have `pub(crate)` visibility",
    );
    const normalizeExpanded = expandRustBodyWithHelpers(prodSrc, normalizeOpen.body);
    assert.ok(
      /should_apply_bounds\s*\(/.test(normalizeExpanded) ||
        rustDefinesNumericValue(normalizeExpanded, prodSrc, /\b64(?:\.0)?\b/),
      "normalize_open_rect must reject collapsed < 64.0x64.0 incoming rects instead of clamping them to 1x1",
    );
    assert.ok(
      rustDefinesNumericValue(normalizeExpanded, prodSrc, /\b1024(?:\.0)?\b/) &&
        rustDefinesNumericValue(normalizeExpanded, prodSrc, /\b680(?:\.0)?\b/),
      "normalize_open_rect must provide a sane fallback size of 1024x680 when incoming/window bounds are collapsed",
    );

    assert.ok(testMod.length > 0, "browser.rs must keep an inline #[cfg(test)] mod tests suite");
    assert.ok(
      /should_apply_bounds\s*\(/.test(testMod),
      "browser.rs inline #[cfg(test)] must exercise should_apply_bounds",
    );
    assert.ok(
      /normalize_open_rect\s*\(/.test(testMod),
      "browser.rs inline #[cfg(test)] must exercise normalize_open_rect",
    );
  });

  test("BUG-YTHUMB-001b: browser_set_bounds no-ops on collapsed < 64x64 rects and open() guards existing-panel reuse without shrinking or flashing w.show()", () => {
    const rawSrc = readFileSync(BROWSER_RS_PATH, "utf8");
    const prodSrc = stripRustComments(rawSrc.split("#[cfg(test)]")[0] ?? rawSrc);

    const setBounds = extractRustFnBlock(prodSrc, "browser_set_bounds");
    assert.ok(setBounds, "Expected browser_set_bounds command in browser.rs");
    const guardIdx = setBounds.body.search(/should_apply_bounds\s*\(/);
    const setPosIdx = setBounds.body.search(/\.\s*set_position\s*\(/);
    const setSizeIdx = setBounds.body.search(/\.\s*set_size\s*\(/);
    assert.ok(
      guardIdx >= 0 && (setPosIdx < 0 || guardIdx < setPosIdx) && (setSizeIdx < 0 || guardIdx < setSizeIdx),
      "browser_set_bounds must guard with `should_apply_bounds(...)` BEFORE calling set_position/set_size so collapsed 0x0 bounds become a no-op instead of clamping to 1x1",
    );
    assert.ok(
      /Ok\(\s*\(\s*\)\s*\)/.test(setBounds.body),
      "browser_set_bounds must return Ok(()) as a clean no-op when bounds are collapsed",
    );

    const openFn = extractRustFnBlock(prodSrc, "open");
    assert.ok(openFn, "Expected fn open(...) in browser.rs");
    const existingMatch = /if\s+let\s+Some\(\s*([A-Za-z0-9_]+)\s*\)\s*=\s*app\.get_webview\(\s*&label\s*\)\s*\{/.exec(
      openFn.body,
    );
    assert.ok(existingMatch, "Expected existing-panel reuse branch in open()");
    const webviewIdent = existingMatch[1]!;
    const branchOpen = openFn.body.indexOf("{", existingMatch.index);
    const branchClose = findMatchingDelim(openFn.body, branchOpen, "{", "}");
    assert.ok(branchClose > branchOpen, "Expected balanced existing-panel branch in open()");
    const existingBranch = openFn.body.slice(branchOpen, branchClose + 1);

    const existingGuardIdx = existingBranch.search(/should_apply_bounds\s*\(/);
    const existingSizeIdx = existingBranch.search(new RegExp(`\\b${webviewIdent}\\s*\\.\\s*set_size\\s*\\(`));
    const existingShowIdx = existingBranch.search(new RegExp(`\\b${webviewIdent}\\s*\\.\\s*show\\s*\\(`));
    assert.ok(
      existingGuardIdx >= 0 &&
        (existingSizeIdx < 0 || existingGuardIdx < existingSizeIdx) &&
        (existingShowIdx < 0 || existingGuardIdx < existingShowIdx),
      "open() existing-panel branch must check should_apply_bounds(...) BEFORE set_size() and show()",
    );
    assert.ok(
      /Ok\(\s*\(\s*\)\s*\)/.test(existingBranch),
      "open() existing-panel branch must return Ok(()) without shrinking or flashing w.show() on collapsed 0x0 bounds",
    );

    const addChildIdx = openFn.body.search(/\.add_child\s*\(/);
    const normIdx = openFn.body.search(/normalize_open_rect\s*\(/);
    assert.ok(
      normIdx >= 0 && addChildIdx > normIdx,
      "open() new-panel creation path must normalize collapsed incoming rects via normalize_open_rect(...) before window.add_child(...)",
    );
  });
});

// ===========================================================================
// BUG-YTHUMB-002: Rust browser_snapshot & browser_capture_screenshot Guards
// ===========================================================================

describe("BUG-YTHUMB-002: Rust snapshot & screenshot validation guards in browser.rs", () => {
  test("BUG-YTHUMB-002a: browser.rs defines is_valid_snapshot_view_size and validate_snapshot_rgba with inline Rust unit tests for #8e6403 rejection and real-page acceptance", () => {
    const rawSrc = readFileSync(BROWSER_RS_PATH, "utf8");
    const prodSrc = stripRustComments(rawSrc.split("#[cfg(test)]")[0] ?? rawSrc);
    const testMod = extractRustCfgTestMod(rawSrc);

    const viewSizeFn = extractRustFnBlock(prodSrc, "is_valid_snapshot_view_size");
    assert.ok(
      viewSizeFn,
      "browser.rs must define `pub(crate) fn is_valid_snapshot_view_size(width: f64, height: f64) -> bool`",
    );
    assert.ok(
      /pub\(crate\)\s+fn\s+is_valid_snapshot_view_size\s*\(\s*width\s*:\s*f64\s*,\s*height\s*:\s*f64\s*,?\s*\)\s*->\s*bool/.test(
        viewSizeFn.header,
      ),
      "is_valid_snapshot_view_size must match pinned signature `(width: f64, height: f64) -> bool`",
    );
    assert.ok(
      rustDefinesNumericValue(viewSizeFn.body, prodSrc, /\b120(?:\.0)?\b/) &&
        rustDefinesNumericValue(viewSizeFn.body, prodSrc, /\b80(?:\.0)?\b/),
      "is_valid_snapshot_view_size must enforce minimum 120.0 x 80.0 viewport dimensions",
    );
    assert.ok(
      rustDefinesNumericValue(viewSizeFn.body, prodSrc, /\b0\.25\b/) &&
        rustDefinesNumericValue(viewSizeFn.body, prodSrc, /\b5(?:\.0)?\b/),
      "is_valid_snapshot_view_size must enforce aspect ratio within [0.25, 5.0]",
    );

    assert.ok(
      /struct\s+SnapshotQualityStats\s*\{[\s\S]*max_channel_std\s*:\s*f64[\s\S]*dominant_ratio\s*:\s*f64|struct\s+SnapshotQualityStats\s*\{[\s\S]*dominant_ratio\s*:\s*f64[\s\S]*max_channel_std\s*:\s*f64/.test(
        prodSrc,
      ),
      "browser.rs must define SnapshotQualityStats with max_channel_std: f64 and dominant_ratio: f64",
    );

    const validateFn = extractRustFnBlock(prodSrc, "validate_snapshot_rgba");
    assert.ok(
      validateFn,
      "browser.rs must define `pub(crate) fn validate_snapshot_rgba(pixels: &[u8], width: usize, height: usize, bytes_per_row: usize, samples_per_pixel: usize) -> Result<SnapshotQualityStats, &'static str>`",
    );
    assert.ok(
      /pub\(crate\)\s+fn\s+validate_snapshot_rgba\s*\(\s*pixels\s*:\s*&\[u8\]\s*,\s*width\s*:\s*usize\s*,\s*height\s*:\s*usize\s*,\s*bytes_per_row\s*:\s*usize\s*,\s*samples_per_pixel\s*:\s*usize\s*,?\s*\)\s*->\s*Result\s*<\s*SnapshotQualityStats\s*,\s*&'static\s+str\s*>/.test(
        validateFn.header,
      ),
      "validate_snapshot_rgba must match the pinned Rust signature",
    );
    assert.ok(
      rustDefinesNumericValue(validateFn.body, prodSrc, /\b4\.5\b/) &&
        rustDefinesNumericValue(validateFn.body, prodSrc, /\b0\.97\b/),
      "validate_snapshot_rgba must reject flat/monochrome frames when max_channel_std < 4.5 && dominant_ratio >= 0.97",
    );

    assert.ok(
      /is_valid_snapshot_view_size\s*\(/.test(testMod),
      "browser.rs inline #[cfg(test)] must test is_valid_snapshot_view_size",
    );
    assert.ok(
      /validate_snapshot_rgba\s*\(/.test(testMod),
      "browser.rs inline #[cfg(test)] must test validate_snapshot_rgba",
    );
    assert.ok(
      /(?:142|141|0x8e)[\s\S]{0,40}(?:99|100|0x64)[\s\S]{0,40}(?:3|4|0x03)/i.test(testMod),
      "browser.rs inline #[cfg(test)] must explicitly include a mustard-yellow (#8e6403) regression fixture",
    );
    assert.ok(
      /\.is_err\(\)|Err\(/.test(testMod) && /\.is_ok\(\)|Ok\(/.test(testMod),
      "browser.rs inline #[cfg(test)] must verify both degenerate rejection (Err) and real-page acceptance (Ok)",
    );
  });

  test("BUG-YTHUMB-002b: browser_snapshot enforces http(s) URL check, view-size guard, RGBA validation, and opaque RGB white flattening; sibling browser_capture_screenshot guards collapsed viewports", () => {
    const rawSrc = readFileSync(BROWSER_RS_PATH, "utf8");
    const prodSrc = stripRustComments(rawSrc.split("#[cfg(test)]")[0] ?? rawSrc);

    const snapshotFn = extractRustFnBlock(prodSrc, "browser_snapshot");
    assert.ok(snapshotFn, "Expected browser_snapshot command in browser.rs");
    const snapshotExpanded = expandRustBodyWithHelpers(prodSrc, snapshotFn.body);

    // 1. Pre-capture http(s) URL guard (rejects about:blank / file:// before snapshot capture)
    const urlCheckIdx = snapshotFn.body.search(/\.url\(\)|is_snapshot_url|snapshot_url|panel_url/);
    const takeSnapIdx = snapshotFn.body.search(/takeSnapshotWithConfiguration/);
    assert.ok(
      urlCheckIdx >= 0 && takeSnapIdx > urlCheckIdx,
      "browser_snapshot must inspect w.url() before taking a snapshot",
    );
    assert.ok(
      /["']http["'][\s\S]{0,40}["']https["']|starts_with\(\s*["']http|scheme\(\)/.test(snapshotExpanded),
      "browser_snapshot must restrict snapshots to http/https URLs",
    );

    // 2. Pre-capture WKWebView bounds guard (`is_valid_snapshot_view_size`)
    const viewGuardIdx = snapshotFn.body.search(/is_valid_snapshot_view_size\s*\(/);
    assert.ok(
      viewGuardIdx >= 0 && takeSnapIdx > viewGuardIdx,
      "browser_snapshot must call is_valid_snapshot_view_size(...) on wk.bounds().size BEFORE takeSnapshotWithConfiguration",
    );

    // 3. Post-capture pixel-variance guard (`validate_snapshot_rgba`)
    assert.ok(
      /validate_snapshot_rgba\s*\(/.test(snapshotExpanded),
      "browser_snapshot must validate captured bitmap pixels via validate_snapshot_rgba(...) before encoding JPEG",
    );

    // 4. Opaque RGB white flattening before JPEG encoding (prevents RGBA-to-JPEG alpha/premul artifacts)
    const hasOpaqueRgbFlatten =
      /(?:flatten|opaque|composite|white)/i.test(snapshotExpanded) &&
      /samplesPerPixel|samples_per_pixel|hasAlpha|bitmapData|initWithBitmapDataPlanes|CGContext|NSGraphicsContext|rgb/i.test(
        snapshotExpanded,
      );
    assert.ok(
      hasOpaqueRgbFlatten,
      "browser_snapshot must flatten RGBA bitmaps onto an opaque white RGB buffer before JPEG encoding",
    );

    // 5. Sibling audit: browser_capture_screenshot must ALSO guard collapsed viewports via is_valid_snapshot_view_size
    const captureFn = extractRustFnBlock(prodSrc, "browser_capture_screenshot");
    assert.ok(captureFn, "Expected sibling browser_capture_screenshot command in browser.rs");
    const captureGuardIdx = captureFn.body.search(/is_valid_snapshot_view_size\s*\(/);
    const captureTakeIdx = captureFn.body.search(/takeSnapshotWithConfiguration/);
    assert.ok(
      captureGuardIdx >= 0 && captureTakeIdx > captureGuardIdx,
      "Sibling browser_capture_screenshot must guard collapsed viewports via is_valid_snapshot_view_size(...) BEFORE takeSnapshotWithConfiguration",
    );
  });
});

// ===========================================================================
// BUG-YTHUMB-003: WorkbenchView.tsx WebPane Inactive/Collapsed Lifecycle Guard
// ===========================================================================

describe("BUG-YTHUMB-003: WorkbenchView.tsx WebPane inactive/collapsed lifecycle guard", () => {
  test("BUG-YTHUMB-003a: WebPane useLayoutEffect includes active in deps and skips native.browserOpen / native.browserSetBounds whenever !active or bounds < 64x64", () => {
    const rawSrc = readFileSync(WORKBENCH_TSX_PATH, "utf8");
    const wbCode = stripTsComments(rawSrc);

    const effect = extractWebPaneUseLayoutEffect(wbCode);
    assert.ok(effect, "Expected WebPane useLayoutEffect managing native.browserOpen / native.browserSetBounds");

    // 1. Dependency array MUST include `active` so opening/syncing re-runs cleanly when a tab activates
    assert.ok(
      /\bactive\b/.test(effect.deps),
      `WebPane useLayoutEffect dependency array must include \`active\` (got ${effect.deps})`,
    );

    // 2. Active guard protecting BOTH browserOpen and browserSetBounds
    const earlyActiveReturn = /if\s*\(\s*!active\b[^)]*\)\s*return\s*;/.exec(effect.body);
    const openIdx = effect.body.search(/native\s*\.\s*browserOpen\s*\(/);
    const setBoundsIdx = effect.body.search(/native\s*\.\s*browserSetBounds\s*\(/);
    assert.ok(
      openIdx > 0 && setBoundsIdx > 0,
      "Expected both native.browserOpen and native.browserSetBounds in WebPane useLayoutEffect",
    );

    const openGuardedByActive =
      (earlyActiveReturn !== null && earlyActiveReturn.index < openIdx) ||
      /\bactive\b|\bactiveRef\.current\b/.test(effect.body.slice(Math.max(0, openIdx - 320), openIdx));
    assert.ok(
      openGuardedByActive,
      "WebPane must skip native.browserOpen when !active so hidden display:none tabs never spawn 1x1 native panels",
    );

    const setBoundsGuardedByActive =
      (earlyActiveReturn !== null && earlyActiveReturn.index < setBoundsIdx) ||
      /\bactive\b|\bactiveRef\.current\b/.test(effect.body.slice(Math.max(0, setBoundsIdx - 320), setBoundsIdx));
    assert.ok(
      setBoundsGuardedByActive,
      "WebPane must skip native.browserSetBounds when !active so tab switching never shrinks live panels to 1x1",
    );

    // 3. Collapsed-bounds (>= 64x64) guard protecting BOTH browserOpen and browserSetBounds
    const has64BoundsHelper =
      /(?:const|let)\s+[A-Za-z0-9_]+\s*=\s*64\b/.test(wbCode) ||
      /function\s+[A-Za-z0-9_]+\s*\([^)]*\)[\s\S]{0,180}(?:width\s*>=\s*64|width\s*<\s*64)/.test(wbCode) ||
      /\bisValidPreviewDimensions\b/.test(wbCode);
    const minDimRefRe = /(?:width\s*(?:>=|<)\s*(?:64|[A-Z][A-Z0-9_]*)|hasValid|isValid|isUsable|shouldApply|MIN_)/;

    const openWindow = effect.body.slice(Math.max(0, openIdx - 360), openIdx + 120);
    assert.ok(
      (minDimRefRe.test(openWindow) && (/\b64\b/.test(openWindow) || has64BoundsHelper)) ||
        /\bwidth\s*>=\s*64\b[\s\S]{0,80}\bheight\s*>=\s*64\b/.test(openWindow),
      "WebPane must verify bounds.width >= 64 && bounds.height >= 64 before calling native.browserOpen",
    );

    const setBoundsWindow = effect.body.slice(Math.max(0, setBoundsIdx - 320), setBoundsIdx + 80);
    assert.ok(
      (minDimRefRe.test(setBoundsWindow) && (/\b64\b/.test(setBoundsWindow) || has64BoundsHelper)) ||
        /\bwidth\s*>=\s*64\b[\s\S]{0,80}\bheight\s*>=\s*64\b/.test(setBoundsWindow),
      "WebPane must verify bounds.width >= 64 && bounds.height >= 64 before calling native.browserSetBounds",
    );
  });

  test('BUG-YTHUMB-003b: WebPane "loaded" auto-snapshot skips captureNativeSpacePreview when !active or collapsed while preserving about:blank guard', () => {
    const rawSrc = readFileSync(WORKBENCH_TSX_PATH, "utf8");

    // Preserve BUG-HUB-LAY-004a compatibility contract (about:blank within 420 chars of captureNativeSpacePreview(tab.id))
    const loadedMatch =
      /if\s*\(\s*e\.kind\s*===\s*"loaded"\s*&&\s*supported[\s\S]{0,420}captureNativeSpacePreview\(tab\.id\)/.exec(
        rawSrc,
      );
    assert.ok(
      loadedMatch,
      'Expected WorkbenchView loaded-event captureNativeSpacePreview(tab.id) block within 420 chars of `e.kind === "loaded" && supported`',
    );
    assert.ok(
      /about:blank|isBlankStart/.test(loadedMatch[0]!),
      "WorkbenchView loaded-event capture must preserve about:blank / isBlankStart guard",
    );

    // Extract the complete `if (e.kind === "loaded" && supported) { ... }` block
    const braceOpen = rawSrc.indexOf("{", loadedMatch.index);
    const braceClose = findMatchingDelim(rawSrc, braceOpen, "{", "}");
    assert.ok(braceClose > braceOpen, 'Expected balanced `if (e.kind === "loaded" && supported)` block');
    const loadedBlock = stripTsComments(rawSrc.slice(braceOpen, braceClose + 1));

    // Must check active state (via activeRef.current or active)
    assert.ok(
      /\bactiveRef\.current\b|\bactive\b/.test(loadedBlock),
      'WebPane "loaded" auto-snapshot must guard against inactive (!active) tabs before calling captureNativeSpacePreview(tab.id)',
    );

    // Must check non-collapsed host bounds (>= 64x64) before capturing
    const hasBoundsGuard =
      /getBoundingClientRect\s*\(\)|stageRect|hasValid|isValid|isUsable|canCapture/.test(loadedBlock);
    assert.ok(
      hasBoundsGuard,
      'WebPane "loaded" auto-snapshot must verify the host container is non-collapsed (>= 64x64) before calling captureNativeSpacePreview(tab.id)',
    );
  });
});

// ===========================================================================
// BUG-YTHUMB-004: Frontend browserPreviewGuard + browserSpaces + BrowserSpacesHub
// ===========================================================================

describe("BUG-YTHUMB-004: Frontend preview quality guard & Hub defense-in-depth", () => {
  test("BUG-YTHUMB-004a: browserPreviewGuard rejects solid mustard-yellow (#8e6403 +/- JPEG variation at 640x640 and 32x20), pure white/black, 1x1, and 640x10 strip, and returns null in Node SSR", async () => {
    const { analyzePreviewPixels, isValidPreviewDimensions, validatePreviewDataUrlInBrowser } =
      await loadPreviewGuard();

    // Dimension & aspect-ratio boundary checks
    assert.equal(isValidPreviewDimensions(640, 400), true, "640x400 must be valid preview dimensions");
    assert.equal(isValidPreviewDimensions(64, 40), true, "64x40 lower boundary must be valid preview dimensions");
    assert.equal(isValidPreviewDimensions(640, 640), true, "640x640 (aspect 1.0) has valid dimensions");
    assert.equal(isValidPreviewDimensions(63, 40), false, "width < 64 must be rejected");
    assert.equal(isValidPreviewDimensions(64, 39), false, "height < 40 must be rejected");
    assert.equal(isValidPreviewDimensions(1, 1), false, "1x1 collapsed image must be rejected");
    assert.equal(isValidPreviewDimensions(0, 0), false, "0x0 collapsed image must be rejected");
    assert.equal(isValidPreviewDimensions(640, 10), false, "640x10 extreme strip must be rejected");
    assert.equal(isValidPreviewDimensions(640, 100), false, "aspect ratio 6.4 > 5.0 must be rejected");
    assert.equal(isValidPreviewDimensions(100, 500), false, "aspect ratio 0.2 < 0.25 must be rejected");
    assert.equal(isValidPreviewDimensions(Number.NaN, 200), false, "NaN dimensions must be rejected");

    // 1. Solid mustard-yellow #8e6403 with deterministic +/-2 JPEG-block variation at 640x640
    const yellow640 = analyzePreviewPixels(makeMustardYellowJpegRgba(640, 640), 640, 640);
    assert.equal(
      yellow640.valid,
      false,
      "640x640 solid mustard-yellow (#8e6403 +/- JPEG noise) must be rejected as invalid",
    );
    assert.equal(yellow640.width, 640);
    assert.equal(yellow640.height, 640);
    assert.ok(yellow640.maxChannelStd < 4.5, `Expected low maxChannelStd (< 4.5), got ${yellow640.maxChannelStd}`);
    assert.ok(yellow640.dominantRatio >= 0.97, `Expected dominantRatio >= 0.97, got ${yellow640.dominantRatio}`);
    assert.ok(typeof yellow640.reason === "string" && yellow640.reason.length > 0, "Invalid result should report a reason");

    // 2. Solid mustard-yellow #8e6403 with +/-2 variation at 32x20 (canvas probe size, Uint8Array)
    const yellow32 = analyzePreviewPixels(makeMustardYellowJpegRgba(32, 20, true), 32, 20);
    assert.equal(
      yellow32.valid,
      false,
      "32x20 solid mustard-yellow (#8e6403 +/- JPEG noise) must be rejected as invalid",
    );

    // 3. Pure white #FFFFFF & pure black #000000
    const solidWhite = analyzePreviewPixels(makeSolidRgba(320, 200, 255, 255, 255), 320, 200);
    assert.equal(solidWhite.valid, false, "Solid pure white #FFFFFF frame must be rejected");

    const solidBlack = analyzePreviewPixels(makeSolidRgba(320, 200, 0, 0, 0), 320, 200);
    assert.equal(solidBlack.valid, false, "Solid pure black #000000 frame must be rejected");

    // 4. 1x1 collapsed image & extreme 640x10 colorful strip
    const oneByOne = analyzePreviewPixels(makeSolidRgba(1, 1, 142, 99, 4), 1, 1);
    assert.equal(oneByOne.valid, false, "1x1 single-pixel image must be rejected");

    const extremeStrip = analyzePreviewPixels(makeColorfulStripRgba(640, 10), 640, 10);
    assert.equal(
      extremeStrip.valid,
      false,
      "Extreme 640x10 strip (aspect 64:1) must be rejected even with varied colors",
    );

    // 5. Node SSR (no DOM canvas): validatePreviewDataUrlInBrowser must resolve cleanly to null
    const ssrRes = await validatePreviewDataUrlInBrowser("data:image/jpeg;base64,/9j/4AAQSkZJRg==");
    assert.equal(
      ssrRes,
      null,
      "validatePreviewDataUrlInBrowser must return null when DOM canvas is unavailable (Node SSR)",
    );
  });

  test("BUG-YTHUMB-004b: browserPreviewGuard accepts minimal real webpages (97.5% white + 2.5% dark text/header bar) and rich multi-color webpages", async () => {
    const { analyzePreviewPixels } = await loadPreviewGuard();

    // 1. Minimal real webpage (97.5% white + 2.5% dark text/header bar) — Uint8ClampedArray & Uint8Array
    const minimalClamped = analyzePreviewPixels(makeMinimalRealPageRgba(320, 200, false), 320, 200);
    assert.equal(
      minimalClamped.valid,
      true,
      `Minimal real webpage (97.5% white + 2.5% dark text) must be accepted (got valid=false, reason=${minimalClamped.reason}, std=${minimalClamped.maxChannelStd}, dom=${minimalClamped.dominantRatio})`,
    );
    assert.equal(minimalClamped.width, 320);
    assert.equal(minimalClamped.height, 200);
    assert.ok(minimalClamped.maxChannelStd >= 4.5, `Expected maxChannelStd >= 4.5, got ${minimalClamped.maxChannelStd}`);

    const minimalPlain = analyzePreviewPixels(makeMinimalRealPageRgba(320, 200, true), 320, 200);
    assert.equal(minimalPlain.valid, true, "analyzePreviewPixels must also accept Uint8Array for minimal real webpages");

    // 2. Rich multi-color webpage (nav bar + banner + cards)
    for (const [w, h] of [
      [320, 200],
      [640, 400],
    ] as const) {
      const rich = analyzePreviewPixels(makeRichWebpageRgba(w, h), w, h);
      assert.equal(
        rich.valid,
        true,
        `Rich multi-color ${w}x${h} webpage must be accepted (got reason=${rich.reason}, std=${rich.maxChannelStd}, dom=${rich.dominantRatio})`,
      );
      assert.ok(rich.maxChannelStd >= 20, `Expected high maxChannelStd on rich ${w}x${h} page, got ${rich.maxChannelStd}`);
      assert.ok(rich.dominantRatio < 0.9, `Expected dominantRatio < 0.9 on rich ${w}x${h} page, got ${rich.dominantRatio}`);
    }
  });

  test("BUG-YTHUMB-004c: browserSpaces.ts loadInitial() strips any legacy persisted previewDataUrl from localStorage across reload", async () => {
    const g = globalThis as unknown as { localStorage?: Storage };
    const prevStorage = g.localStorage;
    const storeMap = new Map<string, string>();
    storeMap.set(
      "hp-browser-spaces-v1",
      JSON.stringify({
        activeSpaceId: "sp-legacy-yellow",
        spaces: [
          {
            id: "sp-legacy-yellow",
            name: "媒体空间",
            kind: "user",
            ownership: "user",
            previewDataUrl: "data:image/jpeg;base64,LEGACY_STALE_MUSTARD_YELLOW_THUMB",
            activeTabId: "w-legacy-1",
            tabs: [
              {
                id: "w-legacy-1",
                label: "p1",
                title: "Media Portal",
                url: "https://portal.example.com/watch",
                openedBy: "user",
              },
            ],
          },
        ],
        bookmarks: [],
      }),
    );

    g.localStorage = {
      get length() {
        return storeMap.size;
      },
      clear() {
        storeMap.clear();
      },
      getItem(key: string) {
        return storeMap.has(key) ? storeMap.get(key)! : null;
      },
      key(index: number) {
        return Array.from(storeMap.keys())[index] ?? null;
      },
      removeItem(key: string) {
        storeMap.delete(key);
      },
      setItem(key: string, value: string) {
        storeMap.set(key, String(value));
      },
    };

    try {
      // Cache-busted dynamic import evaluates browserSpaces.ts `loadInitial()` freshly against our mocked localStorage
      const freshSpacesMod = (await import(`${BROWSER_SPACES_URL}?ythumbLegacyStrip=1`)) as {
        browserSpacesStore: { get: () => { spaces: Array<{ id: string; previewDataUrl?: string; tabs: Array<{ url: string }> }> } };
        updateBrowserSpacePreview: (id: string, dataUrl: string) => void;
      };
      const loaded = freshSpacesMod.browserSpacesStore.get().spaces.find((s) => s.id === "sp-legacy-yellow");
      assert.ok(loaded, "Expected persisted user space to load from localStorage");
      assert.equal(loaded.tabs[0]?.url, "https://portal.example.com/watch");
      assert.equal(
        loaded.previewDataUrl,
        undefined,
        "loadInitial() must strip any legacy persisted previewDataUrl from localStorage so stale/corrupt thumbnails never survive reload",
      );

      // Compatibility with protected test apps/desktop/test/browserSpaces.test.ts:53
      freshSpacesMod.updateBrowserSpacePreview("w-legacy-1", "data:image/jpeg;base64,/9j/4AAQ");
      assert.equal(
        freshSpacesMod.browserSpacesStore.get().spaces.find((s) => s.id === "sp-legacy-yellow")?.previewDataUrl,
        "data:image/jpeg;base64,/9j/4AAQ",
        "Synchronous updateBrowserSpacePreview must remain compatible with existing protected tests",
      );
    } finally {
      if (prevStorage === undefined) {
        delete g.localStorage;
      } else {
        g.localStorage = prevStorage;
      }
    }
  });

  test("BUG-YTHUMB-004d: captureNativeSpacePreview uses validatePreviewDataUrlInBrowser and SpacePreviewCard validates loaded <img> pixels in onLoad via analyzePreviewPixels -> .bhub-preview-fallback", async () => {
    const spacesSrc = stripTsComments(readFileSync(BROWSER_SPACES_TS_PATH, "utf8"));
    const hubSrc = stripTsComments(readFileSync(HUB_TSX_PATH, "utf8"));

    // 1. browserSpaces.ts imports and invokes validatePreviewDataUrlInBrowser inside captureNativeSpacePreview
    assert.ok(
      /import\s*\{[^}]*\bvalidatePreviewDataUrlInBrowser\b[^}]*\}\s*from\s*["']\.\/browserPreviewGuard["']/.test(
        spacesSrc,
      ),
      "apps/desktop/src/lib/browserSpaces.ts must import validatePreviewDataUrlInBrowser from ./browserPreviewGuard",
    );
    const captureBody = extractTsFunctionBlock(spacesSrc, /export\s+async\s+function\s+captureNativeSpacePreview\s*\(/);
    assert.ok(captureBody, "Expected export async function captureNativeSpacePreview in browserSpaces.ts");
    const validateCallIdx = captureBody.search(/validatePreviewDataUrlInBrowser\s*\(/);
    const updatePreviewIdx = captureBody.search(/updateBrowserSpacePreview\s*\(/);
    assert.ok(
      validateCallIdx >= 0 && updatePreviewIdx > validateCallIdx,
      "captureNativeSpacePreview must call validatePreviewDataUrlInBrowser(dataUrl) BEFORE updateBrowserSpacePreview(...)",
    );
    assert.ok(
      /\.valid\s*===\s*false|!\s*[A-Za-z0-9_?.]+\.valid|\?\.\s*valid\s*===\s*false/.test(captureBody),
      "captureNativeSpacePreview must drop degenerate snapshots when validatePreviewDataUrlInBrowser reports valid === false",
    );

    // 2. BrowserSpacesHub.tsx imports analyzePreviewPixels and validates <img> pixels in SpacePreviewCard onLoad -> setImgFailed(true)
    assert.ok(
      /import\s*\{[^}]*\banalyzePreviewPixels\b[^}]*\}\s*from\s*["']\.\.\/lib\/browserPreviewGuard["']/.test(hubSrc),
      "apps/desktop/src/components/BrowserSpacesHub.tsx must import analyzePreviewPixels from ../lib/browserPreviewGuard",
    );
    const cardBody = extractTsFunctionBlock(hubSrc, /const\s+SpacePreviewCard\s*=\s*memo\(\s*function\s+SpacePreviewCard\s*\(/);
    assert.ok(cardBody, "Expected SpacePreviewCard component in BrowserSpacesHub.tsx");
    const previewImgTag = extractJsxImgTagWithClass(cardBody, "bhub-preview-img");
    assert.ok(previewImgTag, 'Expected <img className="bhub-preview-img" ... /> inside SpacePreviewCard');
    assert.ok(
      /\bonLoad\s*=/.test(previewImgTag),
      'SpacePreviewCard <img className="bhub-preview-img"> must attach an onLoad validator handler',
    );
    assert.ok(
      /getContext\(\s*["']2d["']\s*\)[\s\S]{0,600}getImageData[\s\S]{0,600}analyzePreviewPixels\s*\(|analyzePreviewPixels\s*\([\s\S]{0,300}getImageData/.test(
        hubSrc,
      ),
      "SpacePreviewCard onLoad inspection must sample rendered <img> pixels via an offscreen 2d canvas and call analyzePreviewPixels(...)",
    );
    assert.ok(
      /setImgFailed\(\s*true\s*\)/.test(cardBody),
      "SpacePreviewCard must flip imgFailed=true -> .bhub-preview-fallback when a loaded thumbnail fails pixel validation",
    );

    // 3. Real SSR render compatibility: navigated space with previewDataUrl still renders <img> in Node SSR
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
    const { BrowserSpacesHub } = await import("../../apps/desktop/src/components/BrowserSpacesHub.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(BrowserSpacesHub, {
          previewSpaces: [
            {
              hostId: "host-a",
              hostName: "workstation",
              isLocalHost: true,
              engineKind: "native",
              space: {
                id: "sp-ssr-check",
                name: "示例站点",
                kind: "user",
                ownership: "user",
                previewDataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
                pages: [{ label: "p1", title: "Portal", url: "https://portal.example.com/", active: true }],
              },
            },
          ],
        }),
      ),
    );
    assert.match(
      html,
      /<img\b[^>]*class="bhub-preview-img"[^>]*src="data:image\/jpeg;base64,\/9j\/4AAQSkZJRg=="/,
      "Node SSR must keep rendering preview <img> for navigated spaces (preserving browserSpacesHub.test.ts compatibility)",
    );
  });
});
