import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectGitEvidence } from "../src/projectGitEvidence.ts";
import { importPathAccess } from "../src/workspaceImportPaths.ts";

test("Git status uses Git's own null path, independent of Node's platform device name", async t => {
  const base = await realpath(await mkdtemp(join(os.tmpdir(), "project-git-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "work tree");
  await mkdir(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, stdio: "pipe" });
  git("init", "-q");
  await writeFile(join(root, "report.txt"), "draft");
  const paths = await importPathAccess({ privateDirs: [], filesDir: base });
  // Make an OS-specific name observable even on Unix, where os.devNull normally
  // coincides with Git's portable sentinel. Neither the global config nor any
  // hooks in the caller's environment should participate in this background read.
  const device = join(base, "native-null");
  await writeFile(device, "[not a git configuration\n");
  assert.throws(() => git("config", "--file", device, "--list"));
  const saved = Object.getOwnPropertyDescriptor(os, "devNull")!;
  try {
    Object.defineProperty(os, "devNull", { ...saved, value: device });
    syncBuiltinESMExports();
    const evidence = await projectGitEvidence(root, paths, new AbortController().signal);
    assert.deepEqual(evidence, { state: "checked", staged: 0, unstaged: 1, conflicts: 0 });
  } finally {
    Object.defineProperty(os, "devNull", saved);
    syncBuiltinESMExports();
  }
});
