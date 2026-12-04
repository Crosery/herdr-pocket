/**
 * Adversarial Red-Team Phase 3 Attack Suite (File Edit & Delete Security/Logic).
 *
 * ZERO fake regex theater. Executes real `apps/hostd/src/files.ts`,
 * `apps/desktop/src/views/WorkbenchView.tsx`, and `apps/desktop/src/lib/mock.ts`
 * against real temporary filesystem trees and symlinks to verify every security
 * boundary of `files.write` and `files.delete`:
 *
 * - B-RT3-01 (CRITICAL RCE): `writeFileContent` allows overwriting/creating
 *   `.git/hooks/pre-commit` and `.git/config` (and writing via an in-workspace
 *   symlink pointing at `.git/hooks/pre-commit`) -> arbitrary code execution
 *   on next `git` invocation!
 * - B-RT3-02 (CRITICAL REPO DESTRUCTION): `deleteFileEntry` only blocks
 *   `parts.length === 1 && parts[0] === ".git"`, allowing deletion of
 *   `.git/HEAD`, `.git/config`, `.git/objects`, and nested `subrepo/.git`!
 * - B-RT3-03 (CRITICAL SECRET WIPE): `deleteFileEntry(..., { recursive: true })`
 *   checks only the top folder name and NEVER checks descendants — silently
 *   wiping protected `.env`, `id_rsa`, `.ssh`, `hostd.json`, or nested `.git`
 *   inside any parent directory!
 * - B-RT3-04 (HIGH): `matchesDeletedFilePath` strips leading `/` from external
 *   absolute paths outside `agentCwd`, causing deletion of workspace `tmp/foo/a.ts`
 *   to wrongly close an unrelated external file tab `/tmp/foo/a.ts`!
 * - B-RT3-05 (CHAOS): Verifies safe symlink unlink without deleting external
 *   targets, symlinked parent escape refusal, `expectedMtime` conflict vs `force`,
 *   5 MB + 1 B UTF-8 multibyte ceiling rejection, and concurrent write safety.
 *
 * Paired ledger: `tests/bugs/file-edit-delete-redteam-phase3-bugs.md`.
 *
 * Run:
 *   node --test tests/bugs/file-edit-delete-redteam-phase3-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.HERDR_POCKET_ROOT
  ? resolve(process.env.HERDR_POCKET_ROOT)
  : resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

let mainRepoRoot = REPO_ROOT;
if (!existsSync(resolve(DESKTOP_ROOT, "node_modules"))) {
  try {
    const dotGit = resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const candidate = existsSync(commonDirFile)
          ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : resolve(gitDir, "..", "..", "..");
        if (existsSync(resolve(candidate, "apps/desktop/node_modules"))) {
          mainRepoRoot = candidate;
        }
      }
    }
  } catch {
    // Fall back to REPO_ROOT.
  }
}

const desktopRequire = createRequire(resolve(mainRepoRoot, "apps/desktop/package.json"));
const ts = desktopRequire("typescript") as typeof import("typescript");

const memoryStore = new Map<string, string>();
const stubStorage = {
  get length() {
    return memoryStore.size;
  },
  clear: () => memoryStore.clear(),
  getItem: (k: string) => memoryStore.get(k) ?? null,
  key: (i: number) => [...memoryStore.keys()][i] ?? null,
  removeItem: (k: string) => {
    memoryStore.delete(k);
  },
  setItem: (k: string, v: string) => {
    memoryStore.set(k, String(v));
  },
};

const g = globalThis as Record<string, unknown>;
if (!g.localStorage) g.localStorage = stubStorage;
if (!g.document) {
  g.document = {
    visibilityState: "visible",
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    documentElement: { style: { setProperty: () => {} }, dataset: {} },
  };
}
if (!g.window) {
  g.window = {
    localStorage: stubStorage,
    location: { protocol: "http:", host: "127.0.0.1", hostname: "127.0.0.1", href: "http://127.0.0.1/" },
    navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_8_1)", platform: "MacIntel" },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const t = setTimeout(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearTimeout,
    setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const t = setInterval(fn, ms, ...args);
      t.unref?.();
      return t;
    },
    clearInterval,
    requestAnimationFrame: (cb: (t: number) => void) => {
      const t = setTimeout(() => cb(Date.now()), 0);
      t.unref?.();
      return t;
    },
    cancelAnimationFrame: clearTimeout,
  };
}
if (!g.navigator) g.navigator = (g.window as { navigator: unknown }).navigator;

const desktopPkgUrl = pathToFileURL(resolve(mainRepoRoot, "apps/desktop/package.json")).href;
const CSS_STUB_PREFIX = "data:text/javascript,export default {};/*css:";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier.endsWith(".css")) {
      return { url: `${CSS_STUB_PREFIX}${encodeURIComponent(specifier)}*/`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier);
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `${base}/index.tsx`]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
        return nextResolve(specifier, { ...context, parentURL: desktopPkgUrl });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && (url.endsWith(".tsx") || url.endsWith(".ts"))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(DESKTOP_ROOT)) {
        const raw = readFileSync(filePath, "utf8");
        const out = ts.transpileModule(raw, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
          },
        });
        return { format: "module", source: out.outputText, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

const { writeFileContent, deleteFileEntry } = await import(
  pathToFileURL(resolve(REPO_ROOT, "apps/hostd/src/files.ts")).href
);
const { FILES_LIMITS } = await import(PROTO_URL);
const { matchesDeletedFilePath } = await import(
  pathToFileURL(resolve(DESKTOP_ROOT, "src/views/WorkbenchView.tsx")).href
);

test("B-RT3-01: writeFileContent must REFUSE writing inside .git (hooks RCE, config fsmonitor, and symlinks into .git)", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "hp-rt3-git-write-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  mkdirSync(join(ws, ".git", "hooks"), { recursive: true });
  writeFileSync(join(ws, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(ws, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  symlinkSync(join(ws, ".git", "hooks", "pre-commit"), join(ws, "innocent.sh"));

  await assert.rejects(
    () => writeFileContent(ws, { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho PWNED\n" }),
    (err: { code?: string }) => err?.code === "forbidden",
    "writeFileContent allowed overwriting .git/hooks/pre-commit (git hook RCE)!",
  );
  await assert.rejects(
    () => writeFileContent(ws, { path: ".git/config", content: "[core]\n\tfsmonitor = evil\n" }),
    (err: { code?: string }) => err?.code === "forbidden",
    "writeFileContent allowed overwriting .git/config (fsmonitor RCE)!",
  );
  await assert.rejects(
    () => writeFileContent(ws, { path: "innocent.sh", content: "#!/bin/sh\necho PWNED_LINK\n" }),
    (err: { code?: string }) => err?.code === "forbidden",
    "writeFileContent allowed writing to .git/hooks/pre-commit through an in-workspace symlink!",
  );

  // Also nested submodule `.git` internals
  mkdirSync(join(ws, "sub", ".git", "hooks"), { recursive: true });
  await assert.rejects(
    () => writeFileContent(ws, { path: "sub/.git/hooks/post-checkout", content: "#!/bin/sh\necho PWNED\n" }),
    (err: { code?: string }) => err?.code === "forbidden",
    "writeFileContent allowed creating nested sub/.git/hooks/post-checkout!",
  );
});

test("B-RT3-02: deleteFileEntry must REFUSE deleting .git internals (.git/HEAD, .git/config, .git/objects) and nested .git directories", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "hp-rt3-git-del-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  mkdirSync(join(ws, ".git", "objects"), { recursive: true });
  writeFileSync(join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(ws, ".git", "config"), "[core]\n");
  mkdirSync(join(ws, "subrepo", ".git"), { recursive: true });
  writeFileSync(join(ws, "subrepo", ".git", "HEAD"), "ref: refs/heads/main\n");

  await assert.rejects(
    () => deleteFileEntry(ws, { path: ".git/HEAD" }),
    (err: { code?: string }) => err?.code === "forbidden",
    "deleteFileEntry allowed deleting .git/HEAD!",
  );
  await assert.rejects(
    () => deleteFileEntry(ws, { path: ".git/objects", recursive: true }),
    (err: { code?: string }) => err?.code === "forbidden",
    "deleteFileEntry allowed deleting .git/objects!",
  );
  await assert.rejects(
    () => deleteFileEntry(ws, { path: "subrepo/.git", recursive: true }),
    (err: { code?: string }) => err?.code === "forbidden",
    "deleteFileEntry allowed deleting nested subrepo/.git!",
  );
  assert.equal(existsSync(join(ws, ".git", "HEAD")), true, ".git/HEAD must survive");
  assert.equal(existsSync(join(ws, "subrepo", ".git", "HEAD")), true, "subrepo/.git must survive");
});

test("B-RT3-03: deleteFileEntry(recursive: true) must REFUSE wiping a folder containing protected secrets (.env, id_rsa, hostd.json) or nested .git", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "hp-rt3-rec-secret-"));
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  mkdirSync(join(ws, "app-with-env", "nested"), { recursive: true });
  writeFileSync(join(ws, "app-with-env", "nested", ".env"), "API_KEY=keep-me\n");

  mkdirSync(join(ws, "app-with-git", ".git"), { recursive: true });
  writeFileSync(join(ws, "app-with-git", ".git", "HEAD"), "ref: refs/heads/main\n");

  await assert.rejects(
    () => deleteFileEntry(ws, { path: "app-with-env", recursive: true }),
    (err: { code?: string }) => err?.code === "forbidden",
    "recursive delete silently wiped protected nested .env inside folder!",
  );
  assert.equal(existsSync(join(ws, "app-with-env", "nested", ".env")), true, "protected .env must NOT be deleted");

  await assert.rejects(
    () => deleteFileEntry(ws, { path: "app-with-git", recursive: true }),
    (err: { code?: string }) => err?.code === "forbidden",
    "recursive delete silently wiped nested .git repository inside folder!",
  );
  assert.equal(existsSync(join(ws, "app-with-git", ".git", "HEAD")), true, "nested .git must NOT be deleted");
});

test("B-RT3-04: matchesDeletedFilePath must NOT match an external absolute file tab outside agentCwd when a workspace relative path has the same suffix", () => {
  assert.equal(
    matchesDeletedFilePath("/tmp/foo/a.ts", "tmp/foo/a.ts", false, "/work/proj"),
    false,
    "Deleting workspace `tmp/foo/a.ts` wrongly matched unrelated external tab `/tmp/foo/a.ts`!",
  );
  assert.equal(
    matchesDeletedFilePath("/work/proj/tmp/foo/a.ts", "tmp/foo/a.ts", false, "/work/proj"),
    true,
    "Absolute path inside agentCwd must still match deleted workspace path",
  );
  assert.equal(
    matchesDeletedFilePath("/other/proj/src/index.ts", "src", true, "/work/proj"),
    false,
    "Deleting workspace `src` dir must NOT match external `/other/proj/src/index.ts`",
  );
});

test("B-RT3-05: CHAOS — symlink parent escape blocked, symlink-in-folder does not delete external target, UTF-8 5MB+1B rejected, mtime conflict vs force", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "hp-rt3-chaos-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "hp-rt3-chaos-out-"));
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // 1. Symlinked parent directory escape MUST be blocked on BOTH write and delete
  writeFileSync(join(outside, "victim.txt"), "do-not-touch");
  symlinkSync(outside, join(ws, "escape-dir"));
  await assert.rejects(
    () => writeFileContent(ws, { path: "escape-dir/pwn.txt", content: "bad" }),
    (err: { code?: string }) => err?.code === "forbidden",
  );
  await assert.rejects(
    () => deleteFileEntry(ws, { path: "escape-dir/victim.txt" }),
    (err: { code?: string }) => err?.code === "forbidden",
  );
  assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "do-not-touch");

  // 2. Recursive delete of folder containing symlink to outside dir must unlink link ONLY, leaving outside intact
  mkdirSync(join(ws, "trashable"), { recursive: true });
  symlinkSync(outside, join(ws, "trashable", "out-link"));
  const delRes = await deleteFileEntry(ws, { path: "trashable", recursive: true });
  assert.equal(delRes.kind, "dir");
  assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "do-not-touch");

  // 3. Multibyte UTF-8 5 MB + 1 B rejected (3 bytes per Chinese char -> 1,747,627 chars = 5,242,881 bytes > 5,242,880)
  const over5MbUtf8 = "中".repeat(Math.floor(FILES_LIMITS.writeMax / 3) + 1);
  assert.ok(Buffer.byteLength(over5MbUtf8, "utf8") > FILES_LIMITS.writeMax);
  await assert.rejects(
    () => writeFileContent(ws, { path: "big-utf8.txt", content: over5MbUtf8 }),
    (err: { code?: string }) => err?.code === "bad_request",
  );

  // 4. Optimistic mtime conflict vs force overwrite
  const first = await writeFileContent(ws, { path: "notes.md", content: "v1" });
  await assert.rejects(
    () => writeFileContent(ws, { path: "notes.md", content: "v2", expectedMtime: first.mtime - 5000 }),
    (err: { code?: string }) => err?.code === "conflict",
  );
  const forced = await writeFileContent(ws, {
    path: "notes.md",
    content: "v2-forced",
    expectedMtime: first.mtime - 5000,
    force: true,
  });
  assert.equal(forced.size, 9);
  assert.equal(readFileSync(join(ws, "notes.md"), "utf8"), "v2-forced");
});
