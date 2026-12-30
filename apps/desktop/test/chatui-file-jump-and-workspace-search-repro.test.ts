import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("chatui-file-jump-and-workspace-search-repro.test.ts")
    ) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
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

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  looksLikeClickableFilePath,
  parseFileTarget,
  splitFileLineSuffix,
} = await import("../src/lib/openFileTarget.ts");
const { isSafeLinkUrl, resolveRelativeRepoPath } = await import("../src/lib/markdownHtmlAst.ts");
const { normalizeMarkdownText, RichMarkdown } = await import("../src/lib/markdown.tsx");
const { resolveHtmlPreview } = await import("../src/lib/htmlPreview.ts");
const { shouldFallbackFromLocalMediaError } = await import("../src/lib/mediaPlayerController.ts");
const {
  createWorkspaceSearchController,
  FileTree,
  isDirectoryReadError,
  isLocalFileTabOwner,
  shouldDefaultHtmlPreview,
  splitHighlightedSnippet,
} = await import("../src/views/WorkbenchView.tsx");

const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("openFileTarget sanitizes 2-slash file://Users, file:///~/, percent encoding, #anchor, ?query, line ranges, CJK punct, and ../", () => {
  // 1. 2-slash file://Users/... -> /Users/...
  const twoSlash = parseFileTarget("file://Users/dev/work/app/src/index.ts#L12", "/Users/dev/work/app");
  assert.deepEqual(twoSlash, {
    path: "src/index.ts",
    title: "index.ts",
    absPath: "/Users/dev/work/app/src/index.ts",
    line: 12,
  });

  // 2. file:///~/... -> ~/...
  const fileTilde = parseFileTarget("file:///~/Desktop/report.md", "/Users/dev/work/app");
  assert.deepEqual(fileTilde, {
    path: "~/Desktop/report.md",
    title: "report.md",
    absPath: "~/Desktop/report.md",
  });

  // 3. Non-file:// percent-encoded CJK path
  const encoded = parseFileTarget("/Users/dev/docs/%E5%85%A5%E6%A2%A6%E4%BA%91%E5%A2%83.html", "/Users/dev/work/app");
  assert.deepEqual(encoded, {
    path: "/Users/dev/docs/入梦云境.html",
    title: "入梦云境.html",
    absPath: "/Users/dev/docs/入梦云境.html",
  });

  // 4. #anchor and ?query stripped on BOTH file:// and non-file:// paths
  const mdAnchor = parseFileTarget("docs/guide.md#install-steps", "/Users/dev/work/app");
  assert.deepEqual(mdAnchor, {
    path: "docs/guide.md",
    title: "guide.md",
    absPath: "/Users/dev/work/app/docs/guide.md",
  });
  const htmlQuery = parseFileTarget("file:///Users/dev/work/app/dist/page.html?v=42#top", "/Users/dev/work/app");
  assert.deepEqual(htmlQuery, {
    path: "dist/page.html",
    title: "page.html",
    absPath: "/Users/dev/work/app/dist/page.html",
  });

  // 5. Extended line/column range syntaxes: :10-20, :10:5-20, #L10C5-L20C10, (10,5)
  assert.deepEqual(splitFileLineSuffix("src/main.rs:10-20"), {
    target: "src/main.rs",
    suffix: ":10-20",
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(splitFileLineSuffix("src/main.rs:10:5-20"), {
    target: "src/main.rs",
    suffix: ":10:5-20",
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(splitFileLineSuffix("src/main.rs#L10C5-L20C10"), {
    target: "src/main.rs",
    suffix: "#L10C5-L20C10",
    line: 10,
    endLine: 20,
  });
  assert.deepEqual(splitFileLineSuffix("src/main.rs(10,5)"), {
    target: "src/main.rs",
    suffix: "(10,5)",
    line: 10,
  });

  // 6. Trailing ASCII & CJK punctuation stripped cleanly
  const cjkPunct = parseFileTarget("（src/app.ts:42。）", "/Users/dev/work/app");
  assert.deepEqual(cjkPunct, {
    path: "src/app.ts",
    title: "app.ts",
    absPath: "/Users/dev/work/app/src/app.ts",
    line: 42,
  });
  const trailingDot = parseFileTarget("README.md.", "/Users/dev/work/app");
  assert.equal(trailingDot?.path, "README.md");

  // 7. Parent relative `../` resolved against cwd into normalized absPath
  const parentRel = parseFileTarget("../wt-sibling/docs/v0.3.36-beta.5.md", "/Users/dev/work/main-repo");
  assert.deepEqual(parentRel, {
    path: "../wt-sibling/docs/v0.3.36-beta.5.md",
    title: "v0.3.36-beta.5.md",
    absPath: "/Users/dev/work/wt-sibling/docs/v0.3.36-beta.5.md",
  });
  const internalBacktrack = parseFileTarget("src/../README.md", "/Users/dev/work/main-repo");
  assert.equal(internalBacktrack?.path, "README.md");
  assert.equal(internalBacktrack?.absPath, "/Users/dev/work/main-repo/README.md");
});

test("looksLikeClickableFilePath blocks bare tech-brand tokens while allowing explicit paths with spaces", () => {
  for (const brand of [
    "Node.js",
    "Next.js",
    "Vue.js",
    "React.js",
    "Three.js",
    "Express.js",
    "Nuxt.js",
    "Nest.js",
    "Deno.js",
  ]) {
    assert.equal(looksLikeClickableFilePath(brand), false, `bare prose token ${brand} must not be clickable`);
  }
  // Explicit path or line suffix IS clickable
  assert.equal(looksLikeClickableFilePath("src/node.js"), true);
  assert.equal(looksLikeClickableFilePath("./next.js"), true);
  assert.equal(looksLikeClickableFilePath("node.js:12"), true);

  // Explicit absolute/relative paths with spaces ARE clickable
  assert.equal(looksLikeClickableFilePath("/Users/dev/My Docs/guide.md"), true);
  assert.equal(looksLikeClickableFilePath("~/Desktop/屏幕 截图.png"), true);
  assert.equal(looksLikeClickableFilePath("./docs/My Guide.pdf"), true);
  assert.equal(looksLikeClickableFilePath("../My Folder/app.ts"), true);
  assert.equal(looksLikeClickableFilePath("C:\\Users\\dev\\My Report.docx"), true);

  // Multi-word prose without explicit path prefix is NOT clickable
  assert.equal(looksLikeClickableFilePath("see README.md for details"), false);
});

test("markdownHtmlAst allows Windows paths and file.ext:line links and preserves leading slash on absolute basePath", () => {
  assert.equal(isSafeLinkUrl("C:/Users/dev/project/app.ts"), true);
  assert.equal(isSafeLinkUrl("C:\\Users\\dev\\project\\app.ts"), true);
  assert.equal(isSafeLinkUrl("main.rs:42"), true);
  assert.equal(isSafeLinkUrl("Cargo.toml:14:2"), true);
  assert.equal(isSafeLinkUrl("docs/guide.md:10-20"), true);

  // XSS schemes stay strictly blocked
  assert.equal(isSafeLinkUrl("javascript:alert(1)"), false);
  assert.equal(isSafeLinkUrl("vbscript:msgbox(1)"), false);
  assert.equal(isSafeLinkUrl("data:text/html,<script>alert(1)</script>"), false);

  // Absolute basePath keeps its leading slash
  assert.equal(
    resolveRelativeRepoPath("./guide.md", "/Users/dev/docs/README.md"),
    "/Users/dev/docs/guide.md",
  );
  assert.equal(
    resolveRelativeRepoPath("../img/shot.png", "/Users/dev/docs/sub/README.md"),
    "/Users/dev/docs/img/shot.png",
  );
  // Relative basePath still behaves identically
  assert.equal(resolveRelativeRepoPath("./guide.md", "docs/README.md"), "docs/guide.md");
});

test("markdown normalizes hard-wrapped bare file:// URIs and stops plain-text path extraction at CJK punctuation and sentence dots", () => {
  const wrapped = "产物路径：file:///Users/dev/.gemini/antigravity-\ncli/brain/u1/report.md";
  const norm = normalizeMarkdownText(wrapped);
  assert.equal(norm, "产物路径：file:///Users/dev/.gemini/antigravity-cli/brain/u1/report.md");

  const html = renderToStaticMarkup(
    createElement(RichMarkdown, {
      text: "请查看 /private/tmp/demo.log。另外检查 /Volumes/Data/clip.mp4，以及 /workspace/app.ts.",
      onOpenFile: () => {},
    }),
  );
  assert.match(html, /data-full-path="\/private\/tmp\/demo\.log"/);
  assert.match(html, /data-full-path="\/Volumes\/Data\/clip\.mp4"/);
  assert.match(html, /data-full-path="\/workspace\/app\.ts"/);
  assert.ok(!html.includes('data-full-path="/private/tmp/demo.log。"'));
  assert.ok(!html.includes('data-full-path="/workspace/app.ts."'));
});

test("htmlPreview and mediaPlayerController log/fallback cleanly on local preview miss and HTTP 404 probe", async () => {
  let seenLocalErr: unknown = null;
  const fallbackRes = await resolveHtmlPreview({
    local: async () => {
      throw new Error("no such file");
    },
    bundle: async () => ({ html: "<h1>healed-from-hostd</h1>", title: "index.html" }),
    onLocalError: (e) => {
      seenLocalErr = e;
    },
    fallbackBundleOnLocalMiss: true,
  });
  assert.ok(seenLocalErr instanceof Error);
  assert.deepEqual(fallbackRes, { srcDoc: "<h1>healed-from-hostd</h1>" });

  // Media HTTP 404 probe overrides MEDIA_ERR_SRC_NOT_SUPPORTED (4) so hostd smartResolveFile can heal it
  assert.equal(shouldFallbackFromLocalMediaError(4), false);
  assert.equal(shouldFallbackFromLocalMediaError(4, { httpStatus: 200 }), false);
  assert.equal(shouldFallbackFromLocalMediaError(4, { httpStatus: 404 }), true);
  assert.equal(shouldFallbackFromLocalMediaError(3, { httpStatus: 404 }), true);
});

test("WorkbenchView guards offline remote host tabs, keeps HTML preview default ON with #L1, detects directory errors, and cancels stale search races", async () => {
  // 1. Offline remote agent tab MUST NOT be treated as local disk!
  assert.equal(
    isLocalFileTabOwner({
      nativeAvailable: true,
      hasLiveAgent: false,
      inferredDeviceId: "remote-linux-server",
      localHostId: "mac-local-host",
      absPath: "/home/dev/repo/main.rs",
    }),
    false,
  );
  // Explicit "local" or matching localHostId IS local disk
  assert.equal(
    isLocalFileTabOwner({
      nativeAvailable: true,
      hasLiveAgent: false,
      inferredDeviceId: "local",
      localHostId: "mac-local-host",
      absPath: "/Users/dev/Desktop/note.md",
    }),
    true,
  );
  assert.equal(
    isLocalFileTabOwner({
      nativeAvailable: true,
      hasLiveAgent: false,
      inferredDeviceId: "mac-local-host",
      localHostId: "mac-local-host",
      absPath: "/Users/dev/work/note.md",
    }),
    true,
  );

  // 2. HTML preview stays ON by default even when `#L1` is present
  assert.equal(
    shouldDefaultHtmlPreview({
      isHtml: true,
      isMd: false,
      isSvg: false,
      isCsv: false,
      isJsonLines: false,
      isRtfExt: false,
      line: 1,
    }),
    true,
  );
  // Markdown with explicit line jump still opens source at that line
  assert.equal(
    shouldDefaultHtmlPreview({
      isHtml: false,
      isMd: true,
      isSvg: false,
      isCsv: false,
      isJsonLines: false,
      isRtfExt: false,
      line: 25,
    }),
    false,
  );

  // 3. Directory error detection covers hostd, Rust, and POSIX EISDIR errors
  assert.equal(isDirectoryReadError(new Error("这是一个目录，用 files.list 看")), true);
  assert.equal(isDirectoryReadError(new Error("这是一个目录，无法当文件打开")), true);
  assert.equal(isDirectoryReadError(new Error("EISDIR: illegal operation on a directory")), true);
  assert.equal(isDirectoryReadError(new Error("没有这个文件或目录")), false);

  // 4. Snippet highlighting bounds safety
  assert.deepEqual(splitHighlightedSnippet("const Needle = 1;", 6, 12), {
    before: "const ",
    match: "Needle",
    after: " = 1;",
  });
  assert.deepEqual(splitHighlightedSnippet("abc", -5, 999), {
    before: "",
    match: "abc",
    after: "",
  });

  // 5. Dual-mode workspace search controller: out-of-order race cancellation + local-to-RPC fallback
  const slowDef = Promise.withResolvers<{
    mode: "files";
    root: string;
    engine: "rust-ignore";
    tookMs: number;
    fileHits: Array<{ relPath: string; absPath: string; name: string; score: number }>;
  }>();
  const fastDef = Promise.withResolvers<{
    mode: "content";
    root: string;
    engine: "rg";
    tookMs: number;
    contentHits: Array<{
      relPath: string;
      absPath: string;
      name: string;
      line: number;
      column: number;
      text: string;
      matchStart: number;
      matchEnd: number;
    }>;
  }>();

  let rpcFallbacks = 0;
  let lastState: ReturnType<typeof createWorkspaceSearchController> extends { getState: () => infer S } ? S : never;
  const ctrl = createWorkspaceSearchController({
    runLocal: async (req) => {
      if (req.query === "slow") return slowDef.promise;
      throw new Error("local unavailable");
    },
    runRpc: async () => {
      rpcFallbacks += 1;
      return fastDef.promise;
    },
    onState: (s) => {
      lastState = s;
    },
  });

  const pSlow = ctrl.execute({ query: "slow", mode: "files" });
  const pFast = ctrl.execute({ query: "needle", mode: "content", caseSensitive: true });

  // Fast query resolves first (via RPC fallback after local error)
  fastDef.resolve({
    mode: "content",
    root: "/Users/dev/repo",
    engine: "rg",
    tookMs: 4,
    contentHits: [
      {
        relPath: "src/app.ts",
        absPath: "/Users/dev/repo/src/app.ts",
        name: "app.ts",
        line: 9,
        column: 7,
        text: "const needle = true;",
        matchStart: 6,
        matchEnd: 12,
      },
    ],
  });
  await pFast;
  assert.equal(rpcFallbacks, 1);
  assert.equal(lastState!.result?.mode, "content");
  assert.equal(lastState!.result?.contentHits?.[0]?.line, 9);

  // Late stale slow query arrives afterward -> MUST be discarded!
  slowDef.resolve({
    mode: "files",
    root: "/Users/dev/repo",
    engine: "rust-ignore",
    tookMs: 50,
    fileHits: [{ relPath: "stale.ts", absPath: "/Users/dev/repo/stale.ts", name: "stale.ts", score: 100 }],
  });
  await pSlow;
  assert.equal(lastState!.result?.mode, "content", "stale response must not overwrite newer search state");
  assert.equal(lastState!.result?.contentHits?.[0]?.relPath, "src/app.ts");

  // 6. FileTree renders dual-mode search bar (`搜文件名` / `搜文件内容`) cleanly
  const treeHtml = renderToStaticMarkup(
    createElement(FileTree, {
      agent: {
        key: "dev1/hc:t1",
        deviceId: "dev1",
        source: "hc",
        localId: "t1",
        harness: "codex",
        status: "idle",
        cwd: "/Users/dev/repo",
        updatedAt: Date.now(),
      },
      onOpen: () => {},
    }),
  );
  assert.match(treeHtml, /data-testid="file-tree-search-bar"/);
  assert.match(treeHtml, /搜文件名/);
  assert.match(treeHtml, /搜文件内容/);
  assert.match(treeHtml, /data-testid="file-tree-search-input"/);
});

test("AssistantView wires onOpenFile into RichMarkdown and defines all browser step labels", () => {
  const src = fs.readFileSync(path.join(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
  assert.match(src, /<RichMarkdown text=\{n\.details\} onOpenFile=\{handleOpenFile\} \/>/);
  assert.match(src, /<RichMarkdown text=\{item\.text \|\| "(?:…|本次回复未完成)"\} onOpenFile=\{handleOpenFile\} \/>/);
  for (const [key, label] of [
    ["resume", "交还控制权"],
    ["batch", "批量操作浏览器"],
    ["visual_tags", "视觉地标定位"],
    ["visual_diff", "校验画面变化"],
    ["drag", "拖拽元素"],
    ["wait", "等待页面就绪"],
    ["verify", "校验页面状态"],
  ]) {
    assert.ok(
      src.includes(`${key}: "${label}"`),
      `expected BROWSER_STEP_LABELS.${key} = "${label}"`,
    );
  }
});
