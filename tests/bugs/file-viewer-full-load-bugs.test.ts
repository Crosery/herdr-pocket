/**
 * Failing-first 5-gate bug-source regression suite for File Viewer Full-Load Auto-Assembly
 * (`B-FVL-01`..`B-FVL-08`).
 *
 * Reproduces the Desktop File Viewer truncation defect (3,429 KB HTML file stopping at 1 MB /
 * 3072 KB with manual click-by-click `继续加载` pagination), plus full-chain & sibling defects:
 *   - `apps/desktop/src/lib/fileFullLoad.ts` (new shared pure async auto-loader & render guards)
 *   - `apps/desktop/src/views/WorkbenchView.tsx` (`FileViewer`)
 *   - `apps/desktop/src-tauri/src/commands.rs` (`local_read_file`, `MAX_LOCAL_READ_BYTES`, `MEM_HTML_MAX_BYTES`)
 *   - `apps/desktop/src/lib/native.ts` (`localReadFile` offset forwarding)
 *   - `apps/mobile/src/lib/fileFullLoad.ts` & `apps/mobile/src/components/MobilePortalModal.tsx`
 *   - `apps/desktop/src/components/SessionPortalPiP.tsx`
 *   - `apps/hostd/src/files.ts` (`readFileSlice` real runtime end-to-end 3,429 KB UTF-8 HTML assembly)
 *
 * Companion bug ledger:
 *   - `tests/bugs/file-viewer-full-load-bugs.md`
 * Paired focused desktop unit suite:
 *   - `apps/desktop/test/fileViewerFullLoad.test.ts`
 *
 * Run standalone from repository root (zero external loader or node_modules required):
 *   node --test tests/bugs/file-viewer-full-load-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTOCOL_ENTRY_URL = pathToFileURL(
  path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
).href;

// Self-contained resolver for `@herdr-pocket/protocol` and extensionless relative `.ts` imports
// so plain `node --test` works from both full checkouts and bare git worktrees.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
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
});

const { FILES_LIMITS } = await import("../../packages/protocol/src/index.ts");
const { readFileSlice } = await import("../../apps/hostd/src/files.ts");

const WORKBENCH_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/views/WorkbenchView.tsx");
const DESKTOP_FULL_LOAD_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/lib/fileFullLoad.ts");
const DESKTOP_FULL_LOAD_URL = pathToFileURL(DESKTOP_FULL_LOAD_PATH).href;
const COMMANDS_RS_PATH = path.resolve(REPO_ROOT, "apps/desktop/src-tauri/src/commands.rs");
const NATIVE_TS_PATH = path.resolve(REPO_ROOT, "apps/desktop/src/lib/native.ts");
const MOBILE_PORTAL_PATH = path.resolve(
  REPO_ROOT,
  "apps/mobile/src/components/MobilePortalModal.tsx",
);
const MOBILE_FULL_LOAD_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/fileFullLoad.ts");
const MOBILE_FULL_LOAD_URL = pathToFileURL(MOBILE_FULL_LOAD_PATH).href;
const SESSION_PIP_PATH = path.resolve(
  REPO_ROOT,
  "apps/desktop/src/components/SessionPortalPiP.tsx",
);

const ONE_MIB = 1024 * 1024;
const THIRTY_TWO_MIB = 32 * 1024 * 1024;
const TARGET_HTML_BYTES = 3429 * 1024; // 3,511,296 bytes (~3,429 KB)

interface FileReadSlice {
  path: string;
  size: number;
  mtime: number;
  binary: boolean;
  kind?: string;
  truncated: boolean;
  offset: number;
  bytes: number;
  text?: string;
  base64?: string;
  mime?: string;
  previewHtml?: string;
  language?: string;
}

interface FileFullLoadModule {
  FILE_FULL_LOAD_CHUNK_BYTES: number;
  FILE_FULL_LOAD_MAX_BYTES: number;
  FILE_SOURCE_RICH_MAX_LINES: number;
  FILE_SOURCE_RICH_MAX_CHARS: number;
  isAbortError: (err: unknown) => boolean;
  loadFileFull: (
    readSlice: (req: { offset: number; maxBytes: number }) => Promise<FileReadSlice>,
    options?: {
      chunkBytes?: number;
      maxTotalBytes?: number;
      signal?: AbortSignal;
      onProgress?: (progress: { loadedBytes: number; totalBytes: number; chunksLoaded: number }) => void;
    },
  ) => Promise<{
    slice: FileReadSlice;
    text: string;
    complete: boolean;
    cappedBySafetyCeiling: boolean;
    stalled: boolean;
    chunksLoaded: number;
    loadedBytes: number;
    partialError?: Error;
  }>;
  shouldUseRichCodeLines: (input: {
    textLength: number;
    lineCount: number;
    hasLineHighlight?: boolean;
  }) => boolean;
  shouldShowTextTruncationNotice: (input: {
    isBinary: boolean;
    isHtmlPreviewWithUrl: boolean;
    cappedBySafetyCeiling: boolean;
    stalled?: boolean;
    partialError?: boolean;
  }) => boolean;
  resolveHtmlSrcDoc: (input: {
    bundledHtml: string | null;
    text: string;
    textComplete: boolean;
  }) => string | null;
  shouldComputeSourceView: (input: {
    preview: boolean;
    isHtml: boolean;
    isMd: boolean;
    isSvg: boolean;
    isTextTable: boolean;
    isRichDocPreview: boolean;
  }) => boolean;
}

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readSource(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

function sliceFileViewer(wbSource: string): string {
  const start = wbSource.indexOf("export function FileViewer(");
  assert.ok(start >= 0, "expected export function FileViewer in WorkbenchView.tsx");
  const end = wbSource.indexOf("// Web pane", start);
  assert.ok(end > start, "expected '// Web pane' marker after FileViewer in WorkbenchView.tsx");
  return wbSource.slice(start, end);
}

/** Evaluates simple Rust integer/product constant expressions such as `32 * 1024 * 1024` or `33_554_432`. */
function parseRustByteConst(rustSource: string, constName: string): number {
  const re = new RegExp(`const\\s+${constName}\\s*:\\s*(?:usize|u64)\\s*=\\s*([^;]+);`);
  const match = re.exec(rustSource);
  assert.ok(match?.[1], `expected Rust constant ${constName} in commands.rs`);
  const expr = match[1].trim();
  const factors = expr.split("*").map((part) => {
    const clean = part.trim().replace(/_/g, "");
    assert.match(clean, /^\d+$/, `expected integer literal in ${constName} expression: ${expr}`);
    return Number.parseInt(clean, 10);
  });
  return factors.reduce((acc, n) => acc * n, 1);
}

async function importDesktopFullLoad(): Promise<FileFullLoadModule> {
  assert.equal(
    existsSync(DESKTOP_FULL_LOAD_PATH),
    true,
    "Expected shared full-load module apps/desktop/src/lib/fileFullLoad.ts to exist",
  );
  return (await import(DESKTOP_FULL_LOAD_URL)) as FileFullLoadModule;
}

/**
 * Generates a synthetic 3,429 KB UTF-8 HTML document (`design-preview-v5.html`) whose multi-byte
 * characters deliberately straddle the 1 MiB, 2 MiB, and 3 MiB chunk boundaries:
 *   - 3-byte CJK `汉` starting at byte 1,048,575 (spans 1,048,575..1,048,577 across 1 MiB)
 *   - 3-byte CJK `字` starting at byte 2,097,150 (spans 2,097,150..2,097,152 across 2 MiB)
 *   - 4-byte CJK Ext-B `\u{20000}` starting at byte 3,145,724 (spans 3,145,724..3,145,727 across 3 MiB)
 * plus a closing `<script id="tail-runtime">` block at the tail.
 */
function buildSynthetic3429KbHtml(): string {
  const parts: string[] = [];
  let byteLen = 0;

  const push = (chunk: string) => {
    parts.push(chunk);
    byteLen += Buffer.byteLength(chunk, "utf8");
  };

  const padAsciiTo = (targetByteOffset: number) => {
    const needed = targetByteOffset - byteLen;
    assert.ok(needed >= 0, `padding overshoot at ${targetByteOffset}: current=${byteLen}`);
    if (needed > 0) {
      push("a".repeat(needed));
    }
  };

  push(
    "<!doctype html>\n<html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>Design Preview v5</title></head><body>\n<main data-fixture=\"design-preview-v5.html\">\n<!-- ",
  );
  // Boundary 1: 3-byte CJK char starts at 1 MiB - 1 (1,048,575) -> cut at 1,048,575
  padAsciiTo(ONE_MIB - 1);
  push("汉边界一结束");

  // Boundary 2: chunk 2 starts at 1,048,575, requests 1,048,576 -> reaches 2,097,151.
  // Place 3-byte CJK char at 2,097,150 so it straddles 2,097,151.
  padAsciiTo(2 * ONE_MIB - 2);
  push("字边界二结束");

  // Boundary 3: chunk 3 starts at 2,097,150, requests 1,048,576 -> reaches 3,145,726.
  // Place 4-byte CJK Extension B ideograph (U+20000, non-emoji) at 3,145,724 so it straddles 3,145,726.
  padAsciiTo(3 * ONE_MIB - 4);
  push("\u{20000}四字节边界三结束");

  const tail =
    " -->\n<section id=\"summary\">完整渲染校验</section>\n<script id=\"tail-runtime\">window.__DESIGN_PREVIEW_FULL__ = \"TAIL_OK_3429KB\";</script>\n</main></body></html>\n";
  const tailBytes = Buffer.byteLength(tail, "utf8");
  padAsciiTo(TARGET_HTML_BYTES - tailBytes);
  push(tail);

  const html = parts.join("");
  assert.equal(Buffer.byteLength(html, "utf8"), TARGET_HTML_BYTES);
  return html;
}

// ---------------------------------------------------------------------------
// B-FVL-01: Desktop FileViewer single-chunk cap & shared auto-loader
// ---------------------------------------------------------------------------

test("B-FVL-01: Desktop FileViewer uses shared fileFullLoad auto-loader instead of single-chunk 256KB/1MB/2MB truncation", async () => {
  const mod = await importDesktopFullLoad();
  assert.equal(typeof mod.loadFileFull, "function", "fileFullLoad.ts must export loadFileFull");
  assert.ok(
    mod.FILE_FULL_LOAD_CHUNK_BYTES > 0 && mod.FILE_FULL_LOAD_CHUNK_BYTES <= FILES_LIMITS.readMax,
    `FILE_FULL_LOAD_CHUNK_BYTES (${mod.FILE_FULL_LOAD_CHUNK_BYTES}) must be <= FILES_LIMITS.readMax (${FILES_LIMITS.readMax})`,
  );
  assert.ok(
    mod.FILE_FULL_LOAD_MAX_BYTES >= THIRTY_TWO_MIB,
    `FILE_FULL_LOAD_MAX_BYTES (${mod.FILE_FULL_LOAD_MAX_BYTES}) must be >= 32 MiB`,
  );

  const wbSrc = readSource(WORKBENCH_PATH);
  const fvSrc = sliceFileViewer(wbSrc);

  assert.match(
    wbSrc,
    /import\s*\{[^}]*\bloadFileFull\b[^}]*\}\s*from\s*["']\.\.\/lib\/fileFullLoad["']/,
    "WorkbenchView.tsx must import loadFileFull from ../lib/fileFullLoad",
  );
  assert.match(
    fvSrc,
    /\bloadFileFull\s*\(/,
    "FileViewer must drive text/HTML/code loading via loadFileFull(...)",
  );
  assert.equal(
    /const\s+wantBytes\s*=\s*isCsv\s*\|\|\s*isJsonLines\s*\|\|\s*isJson\s*\|\|\s*isHtml/.test(fvSrc),
    false,
    "FileViewer must remove the old single-chunk 1MB/2MB wantBytes cap",
  );

  // Preserve protected splitAndSpaceTabs.test.ts invariants: primitive agent deps & capHtmlResolvedFor.
  assert.equal(
    /,\s*\[agent\s*(?:,|\])/.test(fvSrc),
    false,
    "FileViewer hooks must depend on primitive agent fields, not object identity",
  );
  assert.equal(
    fvSrc.includes("capHtmlResolvedFor"),
    true,
    "FileViewer must preserve capHtmlResolvedFor gating",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-02: Zero click-by-click `继续加载` pagination, no bogus HTML preview
//           truncation banner, and standalone local files work past chunk 1
// ---------------------------------------------------------------------------

test("B-FVL-02: FileViewer eliminates '继续加载' / '只显示了前' pagination, hides text notice over activeHtmlUrl preview, and supports local offset reads", async () => {
  const wbSrc = readSource(WORKBENCH_PATH);
  const fvSrc = sliceFileViewer(wbSrc);

  assert.equal(
    fvSrc.includes("继续加载"),
    false,
    "FileViewer must not render manual 1 MB click-by-click '继续加载' pagination",
  );
  assert.equal(
    fvSrc.includes("只显示了前"),
    false,
    "FileViewer must not render manual '只显示了前 X KB' chunk pagination copy",
  );

  // Must gate any residual >32 MiB safety-ceiling notice through shouldShowTextTruncationNotice
  // so full live HTML preview (`activeHtmlUrl`) never renders a bogus text-truncation bar.
  assert.match(
    fvSrc,
    /\bshouldShowTextTruncationNotice\s*\(/,
    "FileViewer must use shouldShowTextTruncationNotice(...) so live activeHtmlUrl HTML previews never display a truncation bar",
  );

  // Must NOT restrict `native.localReadFile` strictly to `offset === 0` (which breaks standalone local files past chunk 1).
  assert.equal(
    /if\s*\(\s*offset\s*===\s*0\s*&&\s*native\.available\(\)\s*\)/.test(fvSrc),
    false,
    "FileViewer must allow native.localReadFile for offset >= 0 so standalone local files never fail past chunk 1",
  );
  assert.match(
    fvSrc,
    /native\.localReadFile\s*\(\s*\{[^}]*\boffset\b/s,
    "FileViewer must pass offset to native.localReadFile when reading local files",
  );

  const mod = await importDesktopFullLoad();
  assert.equal(
    mod.shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: true,
      cappedBySafetyCeiling: true,
    }),
    false,
    "Live activeHtmlUrl HTML preview must suppress text truncation notices",
  );
  assert.equal(
    mod.shouldShowTextTruncationNotice({
      isBinary: false,
      isHtmlPreviewWithUrl: false,
      cappedBySafetyCeiling: true,
    }),
    true,
    "Non-URL text view exceeding safety ceiling must show an honest ceiling guard",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-03: Never pass truncated HTML into <iframe srcDoc> or registerMemHtmlPreview;
//           never download truncated remote text slices
// ---------------------------------------------------------------------------

test("B-FVL-03: Truncated/in-progress HTML never feeds <iframe srcDoc> or registerMemHtmlPreview, and handleDownloadRemote guards against truncated text", async () => {
  const wbSrc = readSource(WORKBENCH_PATH);
  const fvSrc = sliceFileViewer(wbSrc);

  assert.match(
    fvSrc,
    /\bresolveHtmlSrcDoc\s*\(/,
    "FileViewer must resolve fallback HTML via resolveHtmlSrcDoc(...) instead of feeding partial text into registerMemHtmlPreview / srcDoc",
  );
  assert.equal(
    /srcDoc=\{\s*remoteBundledHtml\s*\|\|\s*text\s*\}/.test(fvSrc),
    false,
    "FileViewer must not pass unguarded `remoteBundledHtml || text` directly into <iframe srcDoc>",
  );
  assert.equal(
    /const\s+rawRemoteHtml\s*=\s*!isLocalOwner\s*&&\s*isHtml\s*\?\s*\(\s*remoteBundledHtml\s*\|\|\s*text\s*\|\|\s*""\s*\)/.test(
      fvSrc,
    ),
    false,
    "FileViewer must not feed unguarded partial `text` into rawRemoteHtml / registerMemHtmlPreview",
  );

  const dlStart = fvSrc.indexOf("const handleDownloadRemote =");
  assert.ok(dlStart >= 0, "expected handleDownloadRemote in FileViewer");
  const dlEnd = fvSrc.indexOf("const compactExternalAction =", dlStart);
  assert.ok(dlEnd > dlStart, "expected compactExternalAction after handleDownloadRemote");
  const dlSrc = fvSrc.slice(dlStart, dlEnd);
  assert.equal(
    /if\s*\(\s*text\s*\|\|\s*data\?\.text\s*!==\s*undefined\s*\)/.test(dlSrc),
    false,
    "handleDownloadRemote must not download a truncated text prefix; guard on !data?.truncated or textComplete",
  );

  const mod = await importDesktopFullLoad();
  assert.equal(
    mod.resolveHtmlSrcDoc({
      bundledHtml: null,
      text: "<!doctype html><html><body>partial...",
      textComplete: false,
    }),
    null,
    "resolveHtmlSrcDoc must return null when text is incomplete/truncated",
  );
  assert.equal(
    mod.resolveHtmlSrcDoc({
      bundledHtml: null,
      text: "<!doctype html><html><body>complete</body></html>",
      textComplete: true,
    }),
    "<!doctype html><html><body>complete</body></html>",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-04: AbortController cancellation prevents stale chunk leaks on tab switch
// ---------------------------------------------------------------------------

test("B-FVL-04: FileViewer cancels in-flight multi-chunk text and binary loads via AbortController on tab switch or unmount", async () => {
  const wbSrc = readSource(WORKBENCH_PATH);
  const fvSrc = sliceFileViewer(wbSrc);

  // Locate the main file-loading useEffect that resets loadedInfoRef.current = null
  const effectIdx = fvSrc.indexOf("loadedInfoRef.current = null;");
  assert.ok(effectIdx >= 0, "expected main file-loading useEffect in FileViewer");
  const effectSlice = fvSrc.slice(Math.max(0, effectIdx - 400), effectIdx + 2200);

  assert.match(
    effectSlice,
    /new\s+AbortController\s*\(/,
    "FileViewer loading effect must allocate an AbortController per load",
  );
  assert.match(
    effectSlice,
    /\.abort\s*\(\s*\)/,
    "FileViewer loading effect cleanup must call abort() to cancel stale loads on tab switch/unmount",
  );

  // Binary chunk loop inside FileViewer must also respect cancellation
  const chunkLoopIdx = fvSrc.indexOf("while (!eof && chunkOff < res.size)");
  if (chunkLoopIdx >= 0) {
    const loopSlice = fvSrc.slice(chunkLoopIdx, chunkLoopIdx + 700);
    assert.match(
      loopSlice,
      /signal\?\.aborted/,
      "Binary files.readChunk loop inside FileViewer must check signal?.aborted across chunks",
    );
  }

  // Runtime cancellation proof via shared loadFileFull
  const mod = await importDesktopFullLoad();
  const ac = new AbortController();
  let calls = 0;
  await assert.rejects(
    () =>
      mod.loadFileFull(
        async ({ offset }) => {
          calls += 1;
          if (calls === 1) {
            ac.abort();
            return {
              path: "design-preview-v5.html",
              size: 3 * ONE_MIB,
              mtime: 1,
              binary: false,
              kind: "text",
              truncated: true,
              offset,
              bytes: ONE_MIB,
              text: "x".repeat(16),
            };
          }
          throw new Error("should never fetch chunk 2 after abort");
        },
        { signal: ac.signal },
      ),
    (err: unknown) => mod.isAbortError(err),
  );
  assert.equal(calls, 1, "aborted loadFileFull must not fetch subsequent chunks");
});

// ---------------------------------------------------------------------------
// B-FVL-05: Tauri local_read_file cap (32 MiB), offset slicing & MEM_HTML cap
// ---------------------------------------------------------------------------

test("B-FVL-05: Tauri local_read_file raises MAX_LOCAL_READ_BYTES & MEM_HTML_MAX_BYTES to >= 32 MiB and supports UTF-8-safe offset reads", () => {
  const rsSrc = readSource(COMMANDS_RS_PATH);
  const maxLocalRead = parseRustByteConst(rsSrc, "MAX_LOCAL_READ_BYTES");
  const memHtmlMax = parseRustByteConst(rsSrc, "MEM_HTML_MAX_BYTES");

  assert.ok(
    maxLocalRead >= THIRTY_TWO_MIB,
    `MAX_LOCAL_READ_BYTES in commands.rs must be >= 32 MiB (${THIRTY_TWO_MIB}), got ${maxLocalRead}`,
  );
  assert.ok(
    memHtmlMax >= THIRTY_TWO_MIB,
    `MEM_HTML_MAX_BYTES in commands.rs must be >= 32 MiB (${THIRTY_TWO_MIB}), got ${memHtmlMax}`,
  );

  const cmdStart = rsSrc.indexOf("pub async fn local_read_file(");
  assert.ok(cmdStart >= 0, "expected pub async fn local_read_file in commands.rs");
  const cmdSigEnd = rsSrc.indexOf("{", cmdStart);
  const cmdSig = rsSrc.slice(cmdStart, cmdSigEnd);
  assert.match(
    cmdSig,
    /\boffset\s*:\s*Option<u64>/,
    `local_read_file Tauri command must accept \`offset: Option<u64>\`; got:\n${cmdSig}`,
  );

  const syncStart = rsSrc.indexOf("pub(crate) fn read_local_file");
  assert.ok(syncStart >= 0, "expected read_local_file_* helper in commands.rs");
  const syncSlice = rsSrc.slice(syncStart, cmdStart);
  assert.match(
    syncSlice,
    /SeekFrom::Start|\.seek\s*\(/,
    "Rust local file reader must seek to requested byte offset",
  );
  assert.match(
    syncSlice,
    /0xc0\s*\)?\s*==\s*0x80/,
    "Rust local file reader must skip leading UTF-8 continuation bytes when offset lands mid-character",
  );

  const nativeSrc = readSource(NATIVE_TS_PATH);
  const localReadStart = nativeSrc.indexOf("localReadFile:");
  assert.ok(localReadStart >= 0, "expected localReadFile in apps/desktop/src/lib/native.ts");
  const localReadSlice = nativeSrc.slice(localReadStart, localReadStart + 500);
  assert.match(
    localReadSlice,
    /\boffset\?:\s*number/,
    "native.localReadFile params must accept optional offset?: number",
  );
  assert.match(
    localReadSlice,
    /offset\s*:\s*params\.offset\s*\?\?\s*null/,
    "native.localReadFile must forward offset to Tauri invoke('local_read_file')",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-06: Large-file source rendering performance guardrails
// ---------------------------------------------------------------------------

test("B-FVL-06: FileViewer skips eager source splitting/tokenization during HTML preview and guards rich .code-lines by character budget", async () => {
  const wbSrc = readSource(WORKBENCH_PATH);
  const fvSrc = sliceFileViewer(wbSrc);

  assert.match(
    fvSrc,
    /\bshouldComputeSourceView\s*\(/,
    "FileViewer must gate codeLines/tokenizedCodeLines/lines computation via shouldComputeSourceView(...)",
  );
  assert.match(
    fvSrc,
    /\bshouldUseRichCodeLines\s*\(/,
    "FileViewer must gate per-line .code-lines rendering via shouldUseRichCodeLines(...) instead of only codeLines.length <= 5000",
  );
  assert.equal(
    /codeLines\.length\s*<=\s*5000\s*&&\s*codeLang\s*!==\s*"plain"/.test(fvSrc),
    false,
    "FileViewer must not allow 3.5-10 MB files with <= 5000 long lines to mount per-line .code-lines DOM nodes",
  );

  const mod = await importDesktopFullLoad();
  assert.equal(
    mod.shouldComputeSourceView({
      preview: true,
      isHtml: true,
      isMd: false,
      isSvg: false,
      isTextTable: false,
      isRichDocPreview: false,
    }),
    false,
    "HTML preview mode must skip source line splitting and syntax tokenization",
  );
  assert.equal(
    mod.shouldUseRichCodeLines({
      textLength: TARGET_HTML_BYTES,
      lineCount: 1200,
    }),
    false,
    "3,429 KB file with 1,200 long lines must fall back to fast <pre> .code-view",
  );
  assert.equal(
    mod.shouldUseRichCodeLines({
      textLength: 12_000,
      lineCount: 300,
    }),
    true,
    "Normal source files (<= 5,000 lines and <= 300,000 chars) must keep rich syntax highlighting",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-07: Sibling MobilePortalModal multi-chunk full load & abort guard
// ---------------------------------------------------------------------------

test("B-FVL-07: Sibling MobilePortalModal auto-loads multi-chunk text files beyond 256 KB and cancels stale file taps", async () => {
  assert.equal(
    existsSync(MOBILE_FULL_LOAD_PATH),
    true,
    "Expected sibling mobile helper apps/mobile/src/lib/fileFullLoad.ts to exist",
  );
  const mobileMod = (await import(MOBILE_FULL_LOAD_URL)) as Pick<
    FileFullLoadModule,
    "FILE_FULL_LOAD_CHUNK_BYTES" | "FILE_FULL_LOAD_MAX_BYTES" | "isAbortError" | "loadFileFull"
  >;
  assert.equal(typeof mobileMod.loadFileFull, "function");
  assert.ok(
    mobileMod.FILE_FULL_LOAD_MAX_BYTES >= 8 * ONE_MIB,
    `mobile FILE_FULL_LOAD_MAX_BYTES (${mobileMod.FILE_FULL_LOAD_MAX_BYTES}) must be >= 8 MiB`,
  );

  // Verify mobile loadFileFull assembles a 3,429 KB multi-chunk file cleanly
  const sampleHtml = buildSynthetic3429KbHtml();
  const buf = Buffer.from(sampleHtml, "utf8");
  const mobileRes = await mobileMod.loadFileFull(async ({ offset, maxBytes }) => {
    const chunkMax = Math.min(maxBytes, FILES_LIMITS.readMax);
    let end = Math.min(buf.length, offset + chunkMax);
    if (end < buf.length) {
      for (let i = end - 1; i >= Math.max(offset, end - 4); i -= 1) {
        const b = buf[i]!;
        if ((b & 0xc0) === 0x80) continue;
        const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
        if (i + len > end) end = i;
        break;
      }
    }
    return {
      path: "design-preview-v5.html",
      size: buf.length,
      mtime: 1,
      binary: false,
      kind: "text",
      truncated: end < buf.length,
      offset,
      bytes: end - offset,
      text: buf.subarray(offset, end).toString("utf8"),
    };
  });
  assert.equal(mobileRes.complete, true);
  assert.equal(mobileRes.text, sampleHtml);
  assert.equal(mobileRes.text.includes("\uFFFD"), false);

  const mobilePortalSrc = readSource(MOBILE_PORTAL_PATH);
  assert.match(
    mobilePortalSrc,
    /import\s*\{[^}]*\bloadFileFull\b[^}]*\}\s*from\s*["']\.\.\/lib\/fileFullLoad["']/,
    "MobilePortalModal.tsx must import loadFileFull from ../lib/fileFullLoad",
  );
  const loadPreviewStart = mobilePortalSrc.indexOf("const loadPreviewFile =");
  assert.ok(loadPreviewStart >= 0, "expected loadPreviewFile in MobilePortalModal.tsx");
  const loadPreviewSlice = mobilePortalSrc.slice(loadPreviewStart, loadPreviewStart + 2400);
  assert.match(
    loadPreviewSlice,
    /\bloadFileFull\s*\(/,
    "MobilePortalModal.loadPreviewFile must use loadFileFull(...) instead of a single 256 KB files.read call",
  );
  assert.match(
    loadPreviewSlice,
    /AbortController|\.abort\s*\(/,
    "MobilePortalModal.loadPreviewFile must cancel stale in-flight loads via AbortController",
  );
});

// ---------------------------------------------------------------------------
// B-FVL-08: End-to-end real hostd readFileSlice -> loadFileFull on 3,429 KB
//           multi-byte UTF-8 HTML + sibling SessionPortalPiP image chunk loop
// ---------------------------------------------------------------------------

test("B-FVL-08: Real hostd readFileSlice + loadFileFull assembles a 3,429 KB multi-byte UTF-8 HTML file with zero mojibake, and SessionPortalPiP does not truncate images ignoring eof", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hp-fvl-e2e-"));
  tempDirs.push(dir);
  const originalHtml = buildSynthetic3429KbHtml();
  const relPath = "design-preview-v5.html";
  writeFileSync(path.join(dir, relPath), originalHtml, "utf8");

  // 1. Reproduce the exact single-chunk truncation symptom with REAL hostd `readFileSlice`:
  const singleChunk = await readFileSlice(dir, {
    path: relPath,
    offset: 0,
    maxBytes: ONE_MIB,
  });
  assert.equal(singleChunk.binary, false);
  assert.equal(singleChunk.size, TARGET_HTML_BYTES);
  assert.equal(singleChunk.truncated, true, "single 1 MiB slice of a 3,429 KB file must be truncated");
  assert.equal(
    singleChunk.bytes,
    ONE_MIB - 1,
    "hostd utf8Cut must back up 1 byte so 3-byte CJK char straddling 1 MiB is never split",
  );
  assert.equal(
    singleChunk.text?.includes("TAIL_OK_3429KB"),
    false,
    "single chunk does not contain tail script",
  );

  // 2. End-to-end auto-load via shared `loadFileFull` directly backed by REAL hostd `readFileSlice`:
  const mod = await importDesktopFullLoad();
  const offsetsSeen: number[] = [];
  const full = await mod.loadFileFull(async ({ offset, maxBytes }) => {
    offsetsSeen.push(offset);
    return readFileSlice(dir, { path: relPath, offset, maxBytes });
  });

  assert.equal(full.complete, true, "3,429 KB HTML file must auto-load completely");
  assert.equal(full.cappedBySafetyCeiling, false);
  assert.equal(full.stalled, false);
  assert.equal(full.chunksLoaded, 4, "3,429 KB file must assemble in 4 x 1 MiB chunks");
  assert.deepEqual(
    offsetsSeen,
    [0, ONE_MIB - 1, 2 * ONE_MIB - 2, 3 * ONE_MIB - 4],
    "loadFileFull must advance by exact res.offset + res.bytes across UTF-8 boundary cuts",
  );
  assert.equal(full.slice.truncated, false);
  assert.equal(full.slice.offset, 0);
  assert.equal(full.slice.bytes, TARGET_HTML_BYTES);
  assert.equal(full.loadedBytes, TARGET_HTML_BYTES);
  assert.equal(full.text.includes("\uFFFD"), false, "assembled UTF-8 HTML must contain zero replacement chars");
  assert.equal(full.text.includes("汉边界一结束"), true, "1 MiB CJK boundary marker must survive intact");
  assert.equal(full.text.includes("字边界二结束"), true, "2 MiB CJK boundary marker must survive intact");
  assert.equal(
    full.text.includes("\u{20000}四字节边界三结束"),
    true,
    "3 MiB 4-byte UTF-8 boundary marker must survive intact",
  );
  assert.equal(
    full.text.includes('window.__DESIGN_PREVIEW_FULL__ = "TAIL_OK_3429KB"'),
    true,
    "tail <script> must be present in full assembled HTML",
  );
  assert.equal(full.text, originalHtml, "assembled HTML must match disk file byte-for-byte");

  // 3. Sibling audit on SessionPortalPiP.tsx:
  //    - Image preview must NOT hardcode a single 1.5 MiB `files.readChunk` ignoring `eof`.
  //    - Compact 1,200-char text snippet must pass an explicit small `maxBytes` cap.
  const pipSrc = readSource(SESSION_PIP_PATH);
  const imgIdx = pipSrc.indexOf("const isInlineImageFile =");
  const textIdx = pipSrc.indexOf("const isInlineTextFile =");
  assert.ok(imgIdx >= 0 && textIdx > imgIdx, "expected image & text inline preview effects in SessionPortalPiP.tsx");
  const pipImgSlice = pipSrc.slice(imgIdx, textIdx);
  const singleTruncatedChunkPattern =
    /rpcCall\([^)]*"files\.readChunk"[^)]*offset:\s*0,\s*length:\s*1536\s*\*\s*1024/s;
  assert.equal(
    singleTruncatedChunkPattern.test(pipImgSlice) && !/\beof\b/.test(pipImgSlice),
    false,
    "SessionPortalPiP inline image preview must not read a single 1.5 MiB chunk ignoring eof",
  );
  const pipTextSlice = pipSrc.slice(textIdx, textIdx + 900);
  assert.match(
    pipTextSlice,
    /maxBytes\s*:/,
    "SessionPortalPiP 1,200-char card snippet should pass explicit small maxBytes to files.read",
  );
});
