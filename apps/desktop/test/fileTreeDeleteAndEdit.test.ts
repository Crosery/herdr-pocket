/**
 * Deterministic runtime, mock-RPC, shell-tab cleanup, SSR, and UI guardrail tests for:
 *  - FileTree right-click delete (files + directories, local + remote agents, PocketModal confirmation)
 *  - FileViewer full inline text editing (editability, Tab/Shift+Tab indent, dirty/conflict/force save)
 *  - ShellWork embedded header controls & closing deleted file tabs/panes
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { FILES_LIMITS, type Agent } from "@herdr-pocket/protocol";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) {
      return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class Terminal {} export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class CanvasAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { mockApi } = await import("../src/lib/mock.ts");
const {
  FileTree,
  FileViewer,
  applyEditorTabIndent,
  evaluateFileEditability,
  matchesDeletedFilePath,
  parentDirOfPath,
  resolveWorkspaceWritePath,
} = await import("../src/views/WorkbenchView.tsx");
const { closeDeletedFileTabsInShell } = await import("../src/shell/ShellWork.tsx");
const { openAgentTab, openFileTab, shellStore, splitTabPane, tabLeaves } = await import("../src/shell/shellStore.ts");

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const LEGACY_SAKURA_HEXES = ["#FF7EA8", "#EE5F8E", "#FFE3EC", "#FFB3C8", "#FFEAF2", "#F7C8DC", "#B8336A", "#FF9DBD"];

const DEMO_AGENT: Agent = {
  key: "dev-mac/hc:t1",
  deviceId: "dev-mac",
  source: "hc",
  localId: "t1",
  harness: "claude-code",
  title: "Demo Agent",
  cwd: "/Users/demo/proj",
  status: "idle",
  isShell: false,
  updatedAt: 1_700_000_000_000,
};

test("path matching & parent dir helpers handle nested folders, siblings, absolute paths, and separators", () => {
  assert.equal(parentDirOfPath("src/auth/callback.ts"), "src/auth");
  assert.equal(parentDirOfPath("README.md"), "");
  assert.equal(parentDirOfPath("./src\\index.ts"), "src");

  assert.equal(matchesDeletedFilePath("src/auth/callback.ts", "src/auth/callback.ts", false), true);
  assert.equal(matchesDeletedFilePath("./src\\auth\\callback.ts", "src/auth/callback.ts", false), true);
  assert.equal(matchesDeletedFilePath("src/auth/callback.ts", "src/auth", true), true);
  assert.equal(matchesDeletedFilePath("src/auth/deep/x.ts", "src/auth", true), true);
  // Must NOT match sibling directory sharing the same prefix!
  assert.equal(matchesDeletedFilePath("src/auth2/callback.ts", "src/auth", true), false);
  assert.equal(matchesDeletedFilePath("src/auth/callback.ts", "src/auth", false), false);
  assert.equal(
    matchesDeletedFilePath("/Users/demo/proj/src/auth/callback.ts", "src/auth", true, "/Users/demo/proj"),
    true,
  );
  assert.equal(
    matchesDeletedFilePath("/Users/demo/other/src/auth/callback.ts", "src/auth", true, "/Users/demo/proj"),
    false,
  );
  // B-RT3-04: external absolute/home paths outside agentCwd must NEVER match relative workspace deletions!
  assert.equal(matchesDeletedFilePath("/tmp/foo/a.ts", "tmp/foo/a.ts", false, "/Users/demo/proj"), false);
  assert.equal(matchesDeletedFilePath("/tmp/foo/a.ts", "tmp/foo", true, "/Users/demo/proj"), false);
  assert.equal(matchesDeletedFilePath("/tmp/foo/a.ts", "tmp/foo/a.ts", false, undefined), false);
  assert.equal(matchesDeletedFilePath("~/notes/a.md", "notes/a.md", false, "/Users/demo/proj"), false);
  assert.equal(matchesDeletedFilePath("C:/tmp/a.ts", "tmp/a.ts", false, "/Users/demo/proj"), false);

  assert.equal(resolveWorkspaceWritePath("src/a.ts", "src/a.ts", "/Users/demo/proj"), "src/a.ts");
  assert.equal(resolveWorkspaceWritePath("/Users/demo/proj/src/a.ts", undefined, "/Users/demo/proj"), "src/a.ts");
  assert.equal(resolveWorkspaceWritePath("/etc/hosts", undefined, "/Users/demo/proj"), null);
  assert.equal(resolveWorkspaceWritePath("../escape.ts", undefined, "/Users/demo/proj"), null);
});

test("evaluateFileEditability enables any complete workspace text file and blocks binaries, truncated, >5MB, and external files", () => {
  const baseText = {
    hasAgent: true,
    text: "const a = 1;\n",
    textComplete: true,
    loadWarning: null,
    agentCwd: "/Users/demo/proj",
  };

  for (const file of [
    "src/app.ts",
    "README.md",
    "docs/flow.html",
    "docs/icon.svg",
    "data/metrics.csv",
    "package.json",
    "config.yaml",
    "Dockerfile",
    "Makefile",
  ]) {
    const res = evaluateFileEditability({
      ...baseText,
      tabPath: file,
      data: { path: file, binary: false, kind: "text", truncated: false, text: "x" },
    });
    assert.equal(res.canEdit, true, `expected ${file} to be editable`);
    assert.equal(res.writePath, file);
  }

  // Binary / image / pdf / office files are NOT inline-editable.
  assert.equal(
    evaluateFileEditability({
      ...baseText,
      tabPath: "img.png",
      data: { path: "img.png", binary: true, kind: "image", truncated: false },
    }).canEdit,
    false,
  );
  assert.equal(
    evaluateFileEditability({
      ...baseText,
      tabPath: "doc.rtf",
      data: { path: "doc.rtf", binary: false, kind: "document", truncated: false, text: "{\\rtf1}" },
    }).canEdit,
    false,
  );

  // Truncated / partial / ceiling files are NOT editable.
  assert.equal(
    evaluateFileEditability({
      ...baseText,
      tabPath: "big.log",
      textComplete: false,
      data: { path: "big.log", binary: false, kind: "text", truncated: true, text: "part" },
    }).canEdit,
    false,
  );
  assert.equal(
    evaluateFileEditability({
      ...baseText,
      tabPath: "big.log",
      loadWarning: { cappedBySafetyCeiling: true, stalled: false, partialErrorMessage: null },
      data: { path: "big.log", binary: false, kind: "text", truncated: false, text: "part" },
    }).canEdit,
    false,
  );

  // UTF-8 > 5 MB CJK text is blocked even when JS length < 5M.
  const hugeCjk = "汉".repeat(Math.floor(FILES_LIMITS.writeMax / 3) + 1);
  const hugeRes = evaluateFileEditability({
    ...baseText,
    tabPath: "huge.md",
    text: hugeCjk,
    data: { path: "huge.md", binary: false, kind: "text", truncated: false, text: hugeCjk },
  });
  assert.equal(hugeRes.canEdit, false);

  // File outside workspace cwd is read-only.
  const extRes = evaluateFileEditability({
    ...baseText,
    tabPath: "/tmp/external.md",
    data: { path: "external.md", binary: false, kind: "text", truncated: false, text: "# ext" },
  });
  assert.equal(extRes.canEdit, false);
  assert.equal(extRes.writePath, null);
});

test("applyEditorTabIndent handles cursor Tab, multi-line Tab, and Shift+Tab outdent deterministically", () => {
  const r1 = applyEditorTabIndent("const x = 1;", 6, 6, false);
  assert.equal(r1.value, "const   x = 1;");
  assert.equal(r1.selectionStart, 8);
  assert.equal(r1.selectionEnd, 8);

  const r2 = applyEditorTabIndent("line1\nline2\nline3", 2, 10, false);
  assert.equal(r2.value, "  line1\n  line2\nline3");
  assert.equal(r2.selectionStart, 4);
  assert.equal(r2.selectionEnd, 14);

  const r3 = applyEditorTabIndent("  line1\n line2\n\tline3", 2, 21, true);
  assert.equal(r3.value, "line1\nline2\nline3");
  assert.equal(r3.selectionStart, 0);
  assert.equal(r3.selectionEnd, 17);
});

test("mockApi.call roundtrips files.write (concurrency conflict + force) and files.delete (file, dir, security)", async () => {
  const agent = "dev-mac/hc:t1";
  const initial = (await mockApi.call("dev-mac", "files.read", { agent, path: "package.json" })) as {
    path: string;
    text: string;
    mtime: number;
    size: number;
  };
  const originalBody = initial.text;

  try {
    // 1. Write with matching expectedMtime succeeds and updates readback.
    const editedBody = originalBody.replace('"demo-app"', '"demo-app-edited"');
    const saved = (await mockApi.call("dev-mac", "files.write", {
      agent,
      path: "package.json",
      content: editedBody,
      expectedMtime: initial.mtime,
    })) as { path: string; size: number; mtime: number };
    assert.equal(saved.path, "package.json");
    assert.ok(saved.mtime > initial.mtime);

    const after = (await mockApi.call("dev-mac", "files.read", { agent, path: "package.json" })) as {
      text: string;
      mtime: number;
    };
    assert.equal(after.text, editedBody);
    assert.equal(after.mtime, saved.mtime);

    // 2. Stale expectedMtime rejects with code="conflict".
    await assert.rejects(
      mockApi.call("dev-mac", "files.write", {
        agent,
        path: "package.json",
        content: '{"stale":true}\n',
        expectedMtime: initial.mtime,
      }),
      (e: unknown) => (e as { code?: string })?.code === "conflict",
    );

    // 3. Force overwrite succeeds.
    const forced = (await mockApi.call("dev-mac", "files.write", {
      agent,
      path: "package.json",
      content: originalBody,
      expectedMtime: initial.mtime,
      force: true,
    })) as { mtime: number };
    assert.ok(forced.mtime > saved.mtime);

    // 4. Security guards on write/delete (including .git internals & nested .git).
    await assert.rejects(
      mockApi.call("dev-mac", "files.write", { agent, path: ".env", content: "LEAK=1" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.write", { agent, path: ".git/hooks/pre-commit", content: "#!/bin/sh\n" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.write", { agent, path: "sub/.git/config", content: "x" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.write", { agent, path: "../escape.txt", content: "x" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: "" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: ".git", recursive: true }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: ".git/HEAD" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: "sub/.git", recursive: true }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: ".env" }),
      (e: unknown) => (e as { code?: string })?.code === "forbidden",
    );

    // 5. Non-empty folder delete requires recursive: true.
    await assert.rejects(
      mockApi.call("dev-mac", "files.delete", { agent, path: "docs", recursive: false }),
      (e: unknown) => (e as { code?: string })?.code === "bad_request",
    );

    // 6. Create & delete a scratch file cleanly.
    await mockApi.call("dev-mac", "files.write", {
      agent,
      path: "src/temp-test-file.ts",
      content: "export const tmp = 1;\n",
    });
    const delRes = (await mockApi.call("dev-mac", "files.delete", {
      agent,
      path: "src/temp-test-file.ts",
    })) as { path: string; kind: string };
    assert.deepEqual(delRes, { path: "src/temp-test-file.ts", kind: "file" });
    await assert.rejects(
      mockApi.call("dev-mac", "files.read", { agent, path: "src/temp-test-file.ts" }),
      (e: unknown) => (e as { code?: string })?.code === "not_found",
    );
  } finally {
    await mockApi.call("dev-mac", "files.write", {
      agent,
      path: "package.json",
      content: originalBody,
      force: true,
    });
  }
});

test("closeDeletedFileTabsInShell closes matching standalone tabs & split panes while preserving agent and sibling panes", () => {
  const prevState = shellStore.get();
  try {
    shellStore.set({
      ...prevState,
      tabs: [],
      active: null,
      activeBySpace: {},
      selectedSpace: "sp-test",
    });

    const agentKey = "dev-mac/hc:t1";
    const cwd = "/Users/demo/app";
    openFileTab(agentKey, "src/auth/callback.ts", "callback.ts", { spaceKey: "sp-test" });
    openFileTab(agentKey, "src/auth2/keep.ts", "keep.ts", { spaceKey: "sp-test" });
    openAgentTab(agentKey, { spaceKey: "sp-test" });

    const agentTab = shellStore
      .get()
      .tabs.find((t) => tabLeaves(t).some((l) => l.content.kind === "agent" && l.content.agentKey === agentKey));
    assert.ok(agentTab, "expected agent tab");
    const agentLeaf = tabLeaves(agentTab)[0]!;
    splitTabPane(agentTab.id, agentLeaf.id, "right", {
      kind: "file",
      agentKey,
      path: "src/auth/types.ts",
      title: "types.ts",
      spaceKey: "sp-test",
    });

    const closedCount = closeDeletedFileTabsInShell(agentKey, "src/auth", true, cwd);
    assert.equal(closedCount, 2);

    const remainingTabs = shellStore.get().tabs;
    assert.equal(remainingTabs.length, 2);
    const remainingFilePaths = remainingTabs
      .flatMap((t) => tabLeaves(t))
      .filter((l) => l.content.kind === "file")
      .map((l) => (l.content.kind === "file" ? l.content.path : ""));
    assert.deepEqual(remainingFilePaths, ["src/auth2/keep.ts"]);

    const remainingAgents = remainingTabs
      .flatMap((t) => tabLeaves(t))
      .filter((l) => l.content.kind === "agent")
      .map((l) => (l.content.kind === "agent" ? l.content.agentKey : ""));
    assert.deepEqual(remainingAgents, [agentKey]);
  } finally {
    shellStore.set(prevState);
  }
});

test("SSR smoke: FileTree and FileViewer render cleanly without browser globals", () => {
  const treeHtml = renderToStaticMarkup(
    React.createElement(FileTree, {
      agent: DEMO_AGENT,
      onOpen: () => {},
      onDeleted: () => {},
    }),
  );
  assert.match(treeHtml, /class="tree"/);

  const viewerHtml = renderToStaticMarkup(
    React.createElement(FileViewer, {
      tab: { path: "src/index.ts", title: "index.ts", agentKey: DEMO_AGENT.key },
      agent: DEMO_AGENT,
    }),
  );
  assert.match(viewerHtml, /class="viewer"/);
  assert.match(viewerHtml, /src\/index\.ts/);
});

test("Desktop UI design guardrails: FileTree delete menu, FileViewer editor, ShellWork controls, and file-editor.css", () => {
  const wbSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");
  const swSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
  const cssSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/styles/file-editor.css"), "utf8");

  // FileTree context menu has copy path & danger delete for BOTH local and remote agents (outside canLocalItem).
  assert.match(wbSrc, /className="menu-item v3-menu-item danger"/);
  assert.match(wbSrc, /ctxMenu\.isDir \? "删除文件夹" : "删除文件"/);
  assert.match(wbSrc, /"files\.delete"/);
  assert.match(wbSrc, /"files\.write"/);
  assert.match(wbSrc, /将递归删除该文件夹及其内全部内容，此操作不可撤销/);

  // FileViewer uses PocketModal for delete, conflict, and discard; NEVER native confirm/alert/select/checkbox.
  assert.match(wbSrc, /title="文件已被外部修改"/);
  assert.match(wbSrc, /重新加载最新内容/);
  assert.match(wbSrc, /强制覆盖保存/);
  assert.match(wbSrc, /title="放弃未保存的修改？"/);
  assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(wbSrc), false);

  // ShellWork wires embedded header edit controls & deleted tab cleanup.
  assert.match(swSrc, /closeDeletedFileTabsInShell/);
  assert.match(swSrc, /fileHead\?\.editing/);
  assert.match(swSrc, /fileHead\.saveEdit/);
  assert.match(swSrc, /fileHead\.cancelEdit/);
  assert.match(swSrc, /fileHead\.startEdit/);

  // CSS rules follow ui-component-rules.md (appearance: none, tokens, no hardcoded #fff/#000, no legacy sakura pink, no emojis).
  assert.match(cssSrc, /appearance:\s*none;/);
  assert.match(cssSrc, /var\(--surface\)/);
  assert.match(cssSrc, /var\(--surface-2\)/);
  assert.match(cssSrc, /var\(--ink\)/);
  assert.match(cssSrc, /var\(--blush-soft\)/);
  assert.match(cssSrc, /var\(--primary\)/);
  assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(cssSrc), false, "file-editor.css must not hardcode #fff/#000");
  assert.equal(EMOJI_RE.test(cssSrc), false, "file-editor.css must contain zero emojis");
  const upperCss = cssSrc.toUpperCase();
  for (const hex of LEGACY_SAKURA_HEXES) {
    assert.equal(upperCss.includes(hex), false, `file-editor.css must not contain legacy hex ${hex}`);
  }
});
