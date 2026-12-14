import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ChatRow } from "../src/lib/chatFold.ts";
import {
  extractToolStepImages,
  isAbsoluteImageTarget,
  parseMessageImageSegments,
  type ToolStepImageLike,
} from "../src/lib/chatImages.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // fall back to local package.json
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-img-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-img-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-img-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-img-stub:asset", shortCircuit: true };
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
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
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
      !specifier.startsWith("herdr-img-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "herdr-img-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-img-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }`,
      };
    }
    if (url === "herdr-img-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function listen() { return () => {}; } export async function emit() {}`,
      };
    }
    if (url === "herdr-img-stub:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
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

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");

test("extractToolStepImages never scrapes rg/test/shell stdout into phantom images (exact live repro)", () => {
  const rgStep: ToolStepImageLike = {
    name: "run_command",
    category: "run",
    input: {
      CommandLine: 'rg -n "Release Console|browser-ai" /Users/demo/work/other-worktree/docs/readme/',
    },
    summary: 'rg -n "Release Console|browser-ai" /Users/demo/work/other-worktree/docs/readme/',
    result: {
      output: [
        '/Users/demo/work/other-worktree/docs/readme/build/showcase.mjs:22:    "apps/site/public/assets/showcase/browser-ai-light.webp",',
        '/Users/demo/work/other-worktree/docs/readme/build/showcase.mjs:24:    "apps/site/public/assets/showcase/ai-browser-portal.webp",',
      ].join("\n"),
    },
  };
  assert.deepEqual(extractToolStepImages(rgStep), []);

  const testRunnerStep: ToolStepImageLike = {
    name: "run_command",
    category: "run",
    input: {
      CommandLine: "cd /Users/demo/work/other-worktree && node --test tests/contracts/monochrome-brand-parity.test.ts",
    },
    summary: "cd /Users/demo/work/other-worktree && node --test ...",
    result: {
      output: [
        "✔ CONTRACT-BRAND-PARITY-02: docs/brand/logo.svg and apps/relay/src/logo.ts ship monochrome anime Pocket Xiaoyang",
        "✔ CONTRACT-SITE-MANGA-01: assets/showcase/desktop-light.webp and /tmp/debug-output.png",
      ].join("\n"),
    },
  };
  assert.deepEqual(extractToolStepImages(testRunnerStep), []);

  const searchStep: ToolStepImageLike = {
    name: "grep_search",
    category: "search",
    input: { Query: "logo.svg", SearchPath: "/Users/demo/work/repo" },
    summary: "logo.svg",
    result: { output: "docs/brand/logo.svg:1:<svg></svg>\n/Users/demo/work/repo/public/banner.png" },
  };
  assert.deepEqual(extractToolStepImages(searchStep), []);

  const webStep: ToolStepImageLike = {
    name: "search_web",
    category: "web",
    input: { query: "png showcase" },
    summary: "png showcase",
    result: { output: "See docs/brand/logo.svg and /tmp/fake-web-shot.png" },
  };
  assert.deepEqual(extractToolStepImages(webStep), []);
});

test("extractToolStepImages renders real read/edit image targets while ignoring source-code file bodies and directories", () => {
  // Real read_file on an image returns the FULL absolute input path (even when summary was shortened).
  const readImg: ToolStepImageLike = {
    name: "read_file",
    category: "read",
    input: { Path: "/Users/demo/.local/state/herdr-pocket/attachments/image-1797239824043.png" },
    summary: "attachments/image-1797239824043.png",
    result: { output: "Showing binary file of type image/png" },
  };
  assert.deepEqual(extractToolStepImages(readImg), [
    "/Users/demo/.local/state/herdr-pocket/attachments/image-1797239824043.png",
  ]);

  // JSON-string input (streaming or serialized) also extracts the exact image path.
  const readImgJson: ToolStepImageLike = {
    name: "read_file",
    category: "read",
    input: JSON.stringify({ file_path: "/Users/demo/Desktop/Screen Shot 1.webp" }),
    summary: "Desktop/Screen Shot 1.webp",
  };
  assert.deepEqual(extractToolStepImages(readImgJson), ["/Users/demo/Desktop/Screen Shot 1.webp"]);

  // Reading a text/HTML/MJS file whose body references images MUST NOT emit those images.
  const readHtml: ToolStepImageLike = {
    name: "read_file",
    category: "read",
    input: { Path: "/Users/demo/work/apps/site/index.html" },
    summary: "site/index.html",
    result: {
      output: [
        '<img src="assets/showcase/desktop-light.webp" />',
        '<link rel="icon" href="docs/brand/logo.svg" />',
        "<!-- /tmp/screenshot.png -->",
      ].join("\n"),
    },
  };
  assert.deepEqual(extractToolStepImages(readHtml), []);

  // Editing a TypeScript test referencing image paths MUST NOT emit those images.
  const editTest: ToolStepImageLike = {
    name: "edit_file",
    category: "edit",
    input: { Path: "/Users/demo/work/tests/contracts/monochrome-brand-parity.test.ts" },
    summary: "contracts/monochrome-brand-parity.test.ts",
    result: { output: "Updated docs/brand/logo.svg assertion and /tmp/shot.png fixture." },
  };
  assert.deepEqual(extractToolStepImages(editTest), []);

  // Directory listing (`list_dir` has category "read") MUST NOT render every image in the listing.
  const listDir: ToolStepImageLike = {
    name: "list_dir",
    category: "read",
    input: { path: "/Users/demo/work/docs/brand" },
    summary: "docs/brand",
    result: { output: "docs/brand/logo.svg\n/Users/demo/work/docs/brand/mascot.png\n" },
  };
  assert.deepEqual(extractToolStepImages(listDir), []);

  // Legacy read event with no structured input falls back to summary ONLY if standalone image path.
  const legacyStandalone: ToolStepImageLike = {
    name: "read_file",
    category: "read",
    summary: "/tmp/legacy-shot.png",
    result: { output: "ignored docs/brand/logo.svg" },
  };
  assert.deepEqual(extractToolStepImages(legacyStandalone), ["/tmp/legacy-shot.png"]);

  const legacyNonStandalone: ToolStepImageLike = {
    name: "read_file",
    category: "read",
    summary: "checked docs/brand/logo.svg in repo",
  };
  assert.deepEqual(extractToolStepImages(legacyNonStandalone), []);
});

test("extractToolStepImages allows only explicit screenshot/image-gen tools with absolute paths", () => {
  const screenshotTool: ToolStepImageLike = {
    name: "capture_web_screenshot",
    category: "other",
    input: { url: "http://127.0.0.1:4173" },
    summary: "http://127.0.0.1:4173",
    result: {
      output: "Saved screenshot to /tmp/hp-verify/capture-1.png (relative ref docs/brand/logo.svg ignored)",
    },
  };
  assert.deepEqual(extractToolStepImages(screenshotTool), ["/tmp/hp-verify/capture-1.png"]);

  const imgGenAgent: ToolStepImageLike = {
    name: "invoke_subagent",
    category: "agent",
    input: { TypeName: "image-generator", Role: "Brand Artist", Prompt: "Draw monochrome icon" },
    summary: "image-generator",
    result: {
      output: "Generated /Users/demo/.gemini/brain/art.jpg and relative assets/stale.png",
    },
  };
  assert.deepEqual(extractToolStepImages(imgGenAgent), ["/Users/demo/.gemini/brain/art.jpg"]);

  const normalAgent: ToolStepImageLike = {
    name: "invoke_subagent",
    category: "agent",
    input: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Audit docs/brand/logo.svg" },
    summary: "research",
    result: { output: "Checked /Users/demo/repo/docs/brand/logo.svg and assets/old.png" },
  };
  assert.deepEqual(extractToolStepImages(normalAgent), []);

  const manageTask: ToolStepImageLike = {
    name: "manage_task",
    category: "agent",
    input: { Action: "status" },
    result: { output: "Log mentioned /tmp/foo.png and docs/brand/logo.svg" },
  };
  assert.deepEqual(extractToolStepImages(manageTask), []);
});

test("parseMessageImageSegments assistant options ignore inline code and bare relative paths while keeping Markdown and absolute images", () => {
  const opts = { respectCodeFences: true, ignoreInlineCode: true, relativeMarkdownOnly: true };

  const prose = [
    "已检查 `docs/brand/logo.svg`、`apps/site/public/assets/showcase/ai-browser-portal.webp` 和 ``/tmp/quoted.png``。",
    "旧文件 docs/brand/logo.svg 与 apps/site/public/assets/showcase/browser-ai-light.webp 仅作说明提及。",
    "```bash",
    "cp /tmp/in-fence.png /tmp/out-fence.png",
    "```",
  ].join("\n");
  const clean = parseMessageImageSegments(prose, opts);
  assert.equal(clean.hasInlineImages, false);
  assert.deepEqual(clean.targets, []);

  const mixed = [
    "对比说明：`docs/brand/logo.svg` 已替换，见下方实机图：",
    "![新预览](docs/brand/new-preview.png)",
    "/tmp/fresh-verify.png",
    "补充：`apps/site/old.webp` 与 /tmp/second-shot.webp 对比",
  ].join("\n");
  const parsed = parseMessageImageSegments(mixed, opts);
  assert.deepEqual(parsed.targets, [
    "docs/brand/new-preview.png",
    "/tmp/fresh-verify.png",
    "/tmp/second-shot.webp",
  ]);
  const mixedLineSeg = parsed.segments.find((s) => s.kind === "text" && s.text.includes("`apps/site/old.webp`"));
  assert.ok(mixedLineSeg, "text containing backticked code span must not be swallowed when another image is on the line");

  // Unmatched single backtick in finalized prose must not suppress a genuine absolute path later on the same line.
  const unmatched = parseMessageImageSegments("It's ready at /tmp/unmatched-ok.png", opts);
  assert.deepEqual(unmatched.targets, ["/tmp/unmatched-ok.png"]);
  const finalizedStrayTick = parseMessageImageSegments("Note ` stray tick then /tmp/finalized-real.png", opts);
  assert.deepEqual(finalizedStrayTick.targets, ["/tmp/finalized-real.png"]);

  // Multi-line inline code span across real LF inside a paragraph must NOT extract either path.
  const multilineCode = parseMessageImageSegments("The command `cat /tmp/a.png\n/tmp/b.png` produced no files.", opts);
  assert.equal(multilineCode.hasInlineImages, false);
  assert.deepEqual(multilineCode.targets, []);

  // Blockquoted fenced code blocks (`> ```sh ... > ``` `) must NOT extract paths inside.
  const quotedFence = parseMessageImageSegments("> ```sh\n> cat /tmp/q.png\n> ```", opts);
  assert.equal(quotedFence.hasInlineImages, false);
  assert.deepEqual(quotedFence.targets, []);

  // Nested 4-backtick outer fence containing ```sh inside must stay fenced until matching 4+ closing ticks.
  const nestedFence = parseMessageImageSegments("````md\n```sh\ncat /tmp/nested.png\n```\n/tmp/still-inside.png\n````", opts);
  assert.equal(nestedFence.hasInlineImages, false);
  assert.deepEqual(nestedFence.targets, []);

  // Active streaming partial with unclosed backtick must suppress premature phantom thumbnail fetches.
  const streamingPartial = parseMessageImageSegments("In code `cat /tmp/only-code.png", {
    ...opts,
    maskUnclosedInlineCode: true,
  });
  assert.equal(streamingPartial.hasInlineImages, false);
  assert.deepEqual(streamingPartial.targets, []);

  // Streaming partial still renders a finalized real image in an earlier completed paragraph before `\n\n`.
  const streamingMultiPara = parseMessageImageSegments(
    "Completed preview:\n/tmp/real-before.png\n\nIn code `cat /tmp/pending-code.png",
    { ...opts, maskUnclosedInlineCode: true },
  );
  assert.deepEqual(streamingMultiPara.targets, ["/tmp/real-before.png"]);

  // Once the streaming turn finalizes, a genuine unmatched tick in prose still allows real image preview.
  const streamingCompletedWithStrayTick = parseMessageImageSegments("Note ` stray tick /tmp/final-ok.png", {
    ...opts,
    maskUnclosedInlineCode: false,
  });
  assert.deepEqual(streamingCompletedWithStrayTick.targets, ["/tmp/final-ok.png"]);

  // Single trailing LF (with or without unfinished trailing space/tab/blockquote prefix) during streaming must stay masked.
  for (const partial of [
    "In code `cat /tmp/trailing.png\n",
    "Run `cat /qa/space.png\n ",
    "Run `cat /qa/space.png\n\t",
    "Run `cat /qa/space.png\r\n  ",
    "> Run `cat /qa/space.png\n> ",
  ]) {
    const res = parseMessageImageSegments(partial, { ...opts, maskUnclosedInlineCode: true });
    assert.equal(res.hasInlineImages, false, `streaming partial must stay masked: ${JSON.stringify(partial)}`);
    assert.deepEqual(res.targets, []);
  }
  // Two completed newlines (`\n\n` or `\n \n`) ARE a real paragraph boundary (unmatched tick in para 1 does not swallow para 2).
  const realParaBreak = parseMessageImageSegments("Note ` stray tick\n\n/tmp/after-para-break.png", {
    ...opts,
    maskUnclosedInlineCode: true,
  });
  assert.deepEqual(realParaBreak.targets, ["/tmp/after-para-break.png"]);
  const realWsParaBreak = parseMessageImageSegments("Note ` stray tick\n \n/tmp/after-ws-break.png", {
    ...opts,
    maskUnclosedInlineCode: true,
  });
  assert.deepEqual(realWsParaBreak.targets, ["/tmp/after-ws-break.png"]);

  // Literal `> ``` ` inside a top-level 3-tick fence must NOT prematurely close the fence.
  const literalQuotedTicksInFence = parseMessageImageSegments(
    "```md\n> ```\n/tmp/inside-fence.png\n```\n/tmp/outside-fence.png",
    opts,
  );
  assert.deepEqual(literalQuotedTicksInFence.targets, ["/tmp/outside-fence.png"]);

  // Escaped literal backtick (`\``) before a real inline code span must NOT mispair and unmask the code span.
  const escapedBacktickBeforeCode = parseMessageImageSegments(
    "Use \\`not-code and `cat /tmp/real-code.png` then /tmp/after-code.png",
    opts,
  );
  assert.deepEqual(escapedBacktickBeforeCode.targets, ["/tmp/after-code.png"]);
  // Double backslash before backtick (`\\``) is a literal backslash followed by a real opening backtick.
  const doubleBackslashOpensCode = parseMessageImageSegments(
    "Path \\\\`cat /tmp/masked-after-bs.png` then /tmp/visible-after-bs.png",
    opts,
  );
  assert.deepEqual(doubleBackslashOpensCode.targets, ["/tmp/visible-after-bs.png"]);

  // User/assistant indented or [图片 #1]/[Image #1]-prefixed multi-image lines must split cleanly into 2 separate targets.
  const userIndentedPair = parseMessageImageSegments(
    "Question\n  /tmp/indented.png /tmp/second.png\nEnd",
    { respectCodeFences: true, splitInlinePaths: true },
  );
  assert.deepEqual(userIndentedPair.targets, ["/tmp/indented.png", "/tmp/second.png"]);

  const userTagPair = parseMessageImageSegments(
    "[图片 #1] /tmp/foo2.png /tmp/bar2.png",
    { respectCodeFences: true, splitInlinePaths: true },
  );
  assert.deepEqual(userTagPair.targets, ["/tmp/foo2.png", "/tmp/bar2.png"]);

  const assistantTagPair = parseMessageImageSegments("[Image #1] /tmp/asst1.png /tmp/asst2.png", opts);
  assert.deepEqual(assistantTagPair.targets, ["/tmp/asst1.png", "/tmp/asst2.png"]);

  assert.equal(isAbsoluteImageTarget("/tmp/a.png"), true);
  assert.equal(isAbsoluteImageTarget("~/Desktop/a.png"), true);
  assert.equal(isAbsoluteImageTarget("file:///Users/demo/a.png"), true);
  assert.equal(isAbsoluteImageTarget("C:\\Users\\demo\\a.png"), true);
  assert.equal(isAbsoluteImageTarget("docs/brand/logo.svg"), false);
  assert.equal(isAbsoluteImageTarget("./assets/a.webp"), false);
  assert.equal(isAbsoluteImageTarget("../a.png"), false);
});

test("ChatTimeline SSR & wiring: shell rg/test commands render 0 inline images while read_file image still renders", () => {
  const timelineSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/components/ChatTimeline.tsx"), "utf8");
  assert.match(timelineSrc, /extractToolStepImages\(step\)/);
  assert.match(timelineSrc, /ignoreInlineCode:\s*true,\s*\n\s*relativeMarkdownOnly:\s*true/);

  const rows: ChatRow[] = [
    {
      kind: "tool",
      id: "t-rg",
      pos: 1,
      ts: 1001,
      step: {
        id: "t-rg",
        callId: "c1",
        name: "run_command",
        category: "run",
        input: { CommandLine: 'rg -n "browser-ai" /Users/demo/work/other' },
        summary: 'rg -n "browser-ai" /Users/demo/work/other',
        result: {
          id: "r1",
          kind: "tool_result",
          callId: "c1",
          output: 'docs/readme/build/showcase.mjs:22: "apps/site/public/assets/showcase/ai-browser-portal.webp"\n✔ docs/brand/logo.svg',
          ts: 1002,
        },
        ts: 1001,
        running: false,
        isError: false,
      },
    },
    {
      kind: "assistant",
      id: "a-1",
      pos: 2,
      ts: 1003,
      text: "已核对 `docs/brand/logo.svg` 与 apps/site/public/assets/showcase/browser-ai-light.webp。",
      partial: false,
    },
  ];

  const htmlNoImages = renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows,
      subs: [],
      agentKey: "demo/agent",
      deviceId: "dev-1",
      cwd: "/Users/demo/stale-checkout",
    }),
  );
  assert.match(htmlNoImages, /t3-work-block/, "standalone run_command step must render");
  assert.doesNotMatch(
    htmlNoImages,
    /chat-img-strip/,
    "collapsed shell rg/test output and assistant backtick code refs must render zero image strips",
  );

  const readImageRows: ChatRow[] = [
    {
      kind: "tool",
      id: "t-read-img",
      pos: 1,
      ts: 2001,
      step: {
        id: "t-read-img",
        callId: "c2",
        name: "read_file",
        category: "read",
        input: { Path: "/Users/demo/.local/state/herdr-pocket/attachments/real-user-shot.png" },
        summary: "attachments/real-user-shot.png",
        result: {
          id: "r2",
          kind: "tool_result",
          callId: "c2",
          output: "Showing binary file of type image/png",
          ts: 2002,
        },
        ts: 2001,
        running: false,
        isError: false,
      },
    },
  ];
  const htmlWithRealImg = renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: readImageRows,
      subs: [],
      agentKey: "demo/agent",
      deviceId: "dev-1",
      cwd: "/Users/demo/stale-checkout",
    }),
  );
  assert.match(htmlWithRealImg, /chat-img-strip/, "real read_file on an image must continue rendering inline thumbnail strip");

  // Streaming partial with unclosed inline code, blockquoted fence, nested 4-tick fence, and multi-line code span -> 0 strips.
  const trickyAssistantRows: ChatRow[] = [
    {
      kind: "assistant",
      id: "a-multiline",
      pos: 10,
      ts: 3001,
      text: "The command `cat /tmp/a.png\n/tmp/b.png` produced no files.\n\n> ```sh\n> cat /tmp/q.png\n> ```\n\n````md\n```sh\ncat /tmp/nested.png\n```\n````",
      partial: false,
    },
    {
      kind: "assistant",
      id: "a-streaming-partial",
      pos: 11,
      ts: 3002,
      text: "In code `cat /tmp/only-code.png",
      partial: true,
      streaming: true,
    },
  ];
  const htmlTricky = renderToStaticMarkup(
    React.createElement(ChatTimelineRows, {
      rows: trickyAssistantRows,
      subs: [],
      agentKey: "demo/agent",
      deviceId: "dev-1",
      cwd: "/Users/demo/stale-checkout",
      isWorking: true,
    }),
  );
  assert.doesNotMatch(
    htmlTricky,
    /chat-img-strip/,
    "multi-line backticks, blockquoted fences, 4-tick nested fences, and streaming unclosed inline code must render 0 image strips",
  );
});

test("stress: 500 noisy shell/search/edit/assistant payloads produce zero phantom images and stay fast", () => {
  const started = performance.now();
  const noisyLines = Array.from(
    { length: 40 },
    (_, i) => `src/file-${i}.ts:${i + 1}: "docs/brand/logo.svg" && "/tmp/noise-${i}.png" && "assets/shot-${i}.webp"`,
  ).join("\n");

  for (let i = 0; i < 500; i += 1) {
    assert.deepEqual(
      extractToolStepImages({
        name: i % 2 === 0 ? "run_command" : "grep_search",
        category: i % 2 === 0 ? "run" : "search",
        input: { CommandLine: `rg logo.svg /work/wt-${i}` },
        summary: `rg logo.svg /work/wt-${i}`,
        result: { output: noisyLines },
      }),
      [],
    );
    const parsed = parseMessageImageSegments(
      `第 ${i} 轮检查 \`docs/brand/logo.svg\`、\`\`assets/pic-${i}.png\`\` 与 apps/site/a-${i}.webp`,
      { respectCodeFences: true, ignoreInlineCode: true, relativeMarkdownOnly: true },
    );
    assert.equal(parsed.hasInlineImages, false);
  }
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 2000, `500 noisy payloads should finish well under 2000ms (got ${elapsedMs.toFixed(1)}ms)`);
});
