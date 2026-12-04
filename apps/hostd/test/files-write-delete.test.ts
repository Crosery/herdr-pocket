import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILES_LIMITS } from "@herdr-pocket/protocol";
import { FilesError, deleteFileEntry, readFileSlice, writeFileContent } from "../src/files.ts";

const SYMLINKS = process.platform !== "win32";
const codeOf = (e: unknown) => (e instanceof FilesError ? e.code : (e as { code?: string })?.code);

let baseDir: string;
let root: string;
let outside: string;
let settings: string;

before(() => {
  baseDir = mkdtempSync(join(tmpdir(), "hp-files-rw-"));
  root = join(baseDir, "workspace");
  outside = join(baseDir, "outside");
  settings = join(root, "cfg");
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "empty-dir"), { recursive: true });
  mkdirSync(join(root, "rm-dir", "deep"), { recursive: true });
  mkdirSync(join(root, "nonempty-dir"), { recursive: true });
  mkdirSync(join(root, ".git", "objects"), { recursive: true });
  mkdirSync(join(root, ".ssh"), { recursive: true });
  mkdirSync(join(root, ".agents", "default", "credentials"), { recursive: true });
  mkdirSync(join(root, "wrap", "priv"), { recursive: true });
  mkdirSync(settings, { recursive: true });
  mkdirSync(outside, { recursive: true });

  writeFileSync(join(root, "hello.ts"), "export const v = 1;\n");
  writeFileSync(join(root, "script.sh"), "#!/bin/sh\necho hi\n");
  if (process.platform !== "win32") chmodSync(join(root, "script.sh"), 0o755);
  writeFileSync(join(root, ".env"), "API_KEY=secret\n");
  writeFileSync(join(root, ".env.local"), "TOKEN=secret\n");
  writeFileSync(join(root, ".env.example"), "API_KEY=\n");
  writeFileSync(join(root, "cert.pem"), `${"-----"}BEGIN PRIVATE KEY-----\n`);
  writeFileSync(join(root, "hostd.json"), '{"token":"hp_secret"}\n');
  writeFileSync(join(root, ".ssh", "id_rsa"), "PRIVATE\n");
  writeFileSync(join(root, ".agents", "default", "credentials", "auth.json"), '{"k":"v"}\n');
  writeFileSync(join(settings, "config.json"), '{"token":"hp_x"}\n');
  writeFileSync(join(root, "wrap", "priv", "secret.json"), '{"k":"v"}\n');
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, "src", "nested", "mod.ts"), "export const m = true;\n");
  writeFileSync(join(root, "nonempty-dir", "keep.txt"), "keep\n");
  writeFileSync(join(root, "rm-dir", "deep", "leaf.txt"), "bye\n");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE_SECRET\n");

  if (SYMLINKS) {
    symlinkSync(outside, join(root, "out-link"));
    symlinkSync(join(outside, "secret.txt"), join(root, "src", "escape.txt"));
    symlinkSync(join(baseDir, "does-not-exist.txt"), join(root, "dangling.txt"));
    symlinkSync(join(root, "hello.ts"), join(root, "hello-link.ts"));
    symlinkSync(join(root, ".env"), join(root, "env-link.txt"));
  }
});

after(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

test("writeFileContent: atomic UTF-8/CJK write, mode preservation, empty content, and zero temp leftovers", async () => {
  const beforeRead = await readFileSlice(root, { path: "script.sh" });
  const content = "#!/bin/sh\necho '你好世界'\n";
  const written = await writeFileContent(root, {
    path: "script.sh",
    content,
    expectedMtime: beforeRead.mtime,
  });

  assert.equal(written.path, "script.sh");
  assert.equal(written.size, Buffer.byteLength(content, "utf8"));
  assert.equal(readFileSync(join(root, "script.sh"), "utf8"), content);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(root, "script.sh")).mode & 0o777, 0o755);
  }
  const leftovers = readdirSync(root).filter((n) => n.startsWith(".herdr-pocket-tmp-"));
  assert.deepEqual(leftovers, []);

  // Empty file write is valid and clears the file.
  const emptyRes = await writeFileContent(root, { path: "src/empty.txt", content: "" });
  assert.equal(emptyRes.size, 0);
  assert.equal(readFileSync(join(root, "src", "empty.txt"), "utf8"), "");
  assert.equal((await readFileSlice(root, { path: "src/empty.txt" })).text, "");
});

test("writeFileContent: optimistic concurrency expectedMtime conflict vs force overwrite", async () => {
  const first = await readFileSlice(root, { path: "hello.ts" });
  assert.equal(first.text, "export const v = 1;\n");

  // Stale expectedMtime triggers conflict without altering disk file.
  await assert.rejects(
    writeFileContent(root, {
      path: "hello.ts",
      content: "export const v = 999;\n",
      expectedMtime: first.mtime - 1,
    }),
    (e) => codeOf(e) === "conflict" && (e as Error).message.includes("外部修改"),
  );
  assert.equal(readFileSync(join(root, "hello.ts"), "utf8"), "export const v = 1;\n");

  // Matching expectedMtime succeeds.
  const second = await writeFileContent(root, {
    path: "hello.ts",
    content: "export const v = 2;\n",
    expectedMtime: first.mtime,
  });
  assert.equal(readFileSync(join(root, "hello.ts"), "utf8"), "export const v = 2;\n");

  // Force overwrite bypasses stale expectedMtime.
  const forced = await writeFileContent(root, {
    path: "hello.ts",
    content: "export const v = 3;\n",
    expectedMtime: 12345,
    force: true,
  });
  assert.equal(forced.size, Buffer.byteLength("export const v = 3;\n", "utf8"));
  assert.equal(readFileSync(join(root, "hello.ts"), "utf8"), "export const v = 3;\n");

  // expectedMtime on a non-existent (externally deleted) file rejects with conflict unless force=true.
  await assert.rejects(
    writeFileContent(root, { path: "src/deleted-externally.ts", content: "x", expectedMtime: second.mtime }),
    (e) => codeOf(e) === "conflict",
  );
  const recreated = await writeFileContent(root, {
    path: "src/deleted-externally.ts",
    content: "recreated",
    expectedMtime: second.mtime,
    force: true,
  });
  assert.equal(recreated.path, "src/deleted-externally.ts");
});

test("writeFileContent: enforces 5 MB UTF-8 byte limit and blocks directories & non-string payloads", async () => {
  const exact5Mb = "a".repeat(FILES_LIMITS.writeMax);
  const exactRes = await writeFileContent(root, { path: "src/exact-5mb.txt", content: exact5Mb });
  assert.equal(exactRes.size, FILES_LIMITS.writeMax);
  rmSync(join(root, "src", "exact-5mb.txt"), { force: true });

  // Multi-byte CJK: fewer than 5M UTF-16 code units, but > 5 MB in UTF-8 bytes!
  const over5MbCjk = "中".repeat(Math.floor(FILES_LIMITS.writeMax / 3) + 1);
  assert.ok(over5MbCjk.length < FILES_LIMITS.writeMax);
  assert.ok(Buffer.byteLength(over5MbCjk, "utf8") > FILES_LIMITS.writeMax);
  await assert.rejects(
    writeFileContent(root, { path: "src/too-big.txt", content: over5MbCjk }),
    (e) => codeOf(e) === "bad_request",
  );
  assert.equal(existsSync(join(root, "src", "too-big.txt")), false);

  await assert.rejects(
    writeFileContent(root, { path: "src", content: "nope" }),
    (e) => codeOf(e) === "bad_request",
  );
  await assert.rejects(
    writeFileContent(root, { path: "hello.ts", content: 123 as unknown as string }),
    (e) => codeOf(e) === "bad_request",
  );
});

test("writeFileContent: blocks path traversal, absolute paths, symlink escapes, and private/credential targets", async () => {
  await assert.rejects(
    writeFileContent(root, { path: "../outside/pwn.txt", content: "pwn" }),
    (e) => codeOf(e) === "forbidden",
  );
  await assert.rejects(
    writeFileContent(root, { path: "src/../../outside/pwn.txt", content: "pwn" }),
    (e) => codeOf(e) === "forbidden",
  );
  await assert.rejects(
    writeFileContent(root, { path: "/tmp/pwn.txt", content: "pwn" }),
    (e) => codeOf(e) === "bad_request",
  );
  await assert.rejects(
    writeFileContent(root, { path: "~/pwn.txt", content: "pwn" }),
    (e) => codeOf(e) === "bad_request",
  );
  await assert.rejects(
    writeFileContent(root, { path: "", content: "pwn" }),
    (e) => codeOf(e) === "bad_request",
  );
  await assert.rejects(
    writeFileContent(root, { path: "hello.ts\0.txt", content: "pwn" }),
    (e) => codeOf(e) === "bad_request",
  );

  // Private / credential / denied roots
  for (const denied of [
    ".env",
    ".env.local",
    ".ENV",
    "cert.pem",
    "hostd.json",
    "HOSTD.JSON",
    ".ssh/id_rsa",
    ".agents/default/credentials/auth.json",
    "cfg/config.json",
  ]) {
    await assert.rejects(
      writeFileContent(root, { path: denied, content: "pwn" }, { privateDirs: [settings] }),
      (e) => codeOf(e) === "forbidden",
      `expected forbidden for write ${denied}`,
    );
  }

  // .env.example is explicitly allowed (not private)
  const example = await writeFileContent(root, { path: ".env.example", content: "API_KEY=demo\n" });
  assert.equal(example.path, ".env.example");

  if (SYMLINKS) {
    // External, dangling, and symlink-to-.env writes must all be refused.
    await assert.rejects(
      writeFileContent(root, { path: "src/escape.txt", content: "pwn" }),
      (e) => codeOf(e) === "forbidden",
    );
    await assert.rejects(
      writeFileContent(root, { path: "out-link/pwn.txt", content: "pwn" }),
      (e) => codeOf(e) === "forbidden",
    );
    await assert.rejects(
      writeFileContent(root, { path: "dangling.txt", content: "pwn" }),
      (e) => codeOf(e) === "forbidden",
    );
    await assert.rejects(
      writeFileContent(root, { path: "env-link.txt", content: "pwn" }),
      (e) => codeOf(e) === "forbidden",
    );
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "OUTSIDE_SECRET\n");
    assert.equal(existsSync(join(baseDir, "does-not-exist.txt")), false);

    // Internal symlink inside workspace is allowed and preserves the symlink.
    await writeFileContent(root, { path: "hello-link.ts", content: "export const v = 4;\n" });
    assert.equal(lstatSync(join(root, "hello-link.ts")).isSymbolicLink(), true);
    assert.equal(readFileSync(join(root, "hello.ts"), "utf8"), "export const v = 4;\n");
  }
});

test("deleteFileEntry: refuses workspace root, .git, traversal, private/credential paths, and privateDir ancestors", async () => {
  for (const rootRef of ["", ".", "./", "./."]) {
    await assert.rejects(
      deleteFileEntry(root, { path: rootRef, recursive: true }),
      (e) => codeOf(e) === "forbidden" && (e as Error).message.includes("根目录"),
      `expected root delete refusal for ${JSON.stringify(rootRef)}`,
    );
  }
  assert.equal(existsSync(root), true);

  for (const gitPath of [".git", "./.git", ".git/", ".GIT"]) {
    await assert.rejects(
      deleteFileEntry(root, { path: gitPath, recursive: true }),
      (e) => codeOf(e) === "forbidden" && (e as Error).message.includes(".git"),
      `expected .git delete refusal for ${gitPath}`,
    );
  }
  assert.equal(existsSync(join(root, ".git", "HEAD")), true);

  await assert.rejects(
    deleteFileEntry(root, { path: "../outside/secret.txt" }),
    (e) => codeOf(e) === "forbidden",
  );
  await assert.rejects(
    deleteFileEntry(root, { path: "/etc/hosts" }),
    (e) => codeOf(e) === "bad_request",
  );

  for (const denied of [
    ".env",
    ".env.local",
    "cert.pem",
    "hostd.json",
    ".ssh",
    ".ssh/id_rsa",
    ".agents/default/credentials/auth.json",
    "cfg",
    "cfg/config.json",
    "wrap",
  ]) {
    await assert.rejects(
      deleteFileEntry(
        root,
        { path: denied, recursive: true },
        { privateDirs: [settings, join(root, "wrap", "priv")] },
      ),
      (e) => codeOf(e) === "forbidden",
      `expected forbidden for delete ${denied}`,
    );
  }
  assert.equal(existsSync(join(root, "wrap", "priv", "secret.json")), true);
});

test("deleteFileEntry: unlinks symlinks without following targets, blocks traversal through symlinks", { skip: !SYMLINKS }, async () => {
  // Traversing THROUGH external symlink must be refused.
  await assert.rejects(
    deleteFileEntry(root, { path: "out-link/secret.txt" }),
    (e) => codeOf(e) === "forbidden",
  );
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "OUTSIDE_SECRET\n");

  // Deleting the symlink itself unlinks ONLY the symlink, leaving external target untouched!
  const linkDel = await deleteFileEntry(root, { path: "out-link", recursive: true });
  assert.deepEqual(linkDel, { path: "out-link", kind: "file" });
  assert.equal(existsSync(join(root, "out-link")), false);
  assert.equal(existsSync(outside), true);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "OUTSIDE_SECRET\n");

  const escDel = await deleteFileEntry(root, { path: "src/escape.txt" });
  assert.deepEqual(escDel, { path: "src/escape.txt", kind: "file" });
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "OUTSIDE_SECRET\n");

  const dangDel = await deleteFileEntry(root, { path: "dangling.txt" });
  assert.deepEqual(dangDel, { path: "dangling.txt", kind: "file" });
});

test("deleteFileEntry: deletes files, empty dirs, refuses non-empty dirs without recursive, and removes recursively when confirmed", async () => {
  // Missing entry -> not_found
  await assert.rejects(
    deleteFileEntry(root, { path: "src/nope.ts" }),
    (e) => codeOf(e) === "not_found",
  );

  // Empty directory succeeds without recursive
  const emptyRes = await deleteFileEntry(root, { path: "empty-dir", recursive: false });
  assert.deepEqual(emptyRes, { path: "empty-dir", kind: "dir" });
  assert.equal(existsSync(join(root, "empty-dir")), false);

  // Non-empty directory requires recursive: true
  await assert.rejects(
    deleteFileEntry(root, { path: "nonempty-dir" }),
    (e) => codeOf(e) === "bad_request" && (e as Error).message.includes("目录非空"),
  );
  assert.equal(existsSync(join(root, "nonempty-dir", "keep.txt")), true);

  // Non-empty directory with recursive: true succeeds
  const dirRes = await deleteFileEntry(root, { path: "rm-dir", recursive: true });
  assert.deepEqual(dirRes, { path: "rm-dir", kind: "dir" });
  assert.equal(existsSync(join(root, "rm-dir")), false);

  // Single file delete + cache invalidation
  const before = await readFileSlice(root, { path: "mod.ts" });
  assert.equal(before.path, "src/nested/mod.ts");
  const fileRes = await deleteFileEntry(root, { path: "src/nested/mod.ts" });
  assert.deepEqual(fileRes, { path: "src/nested/mod.ts", kind: "file" });
  await assert.rejects(
    readFileSlice(root, { path: "mod.ts" }),
    (e) => codeOf(e) === "not_found",
  );
});

test("writeFileContent stress: 40 concurrent writers never corrupt JSON or leave sibling temp files", async () => {
  const target = "src/race.json";
  await writeFileContent(root, { path: target, content: JSON.stringify({ step: 0 }) });
  const initial = await readFileSlice(root, { path: target });

  // 20 writers racing with force: true + 20 writers with stale mtime
  const jobs: Array<Promise<string>> = [];
  for (let i = 1; i <= 20; i += 1) {
    jobs.push(
      writeFileContent(root, {
        path: target,
        content: JSON.stringify({ step: i, payload: "x".repeat(256) }),
        force: true,
      }).then(() => "ok"),
    );
    jobs.push(
      writeFileContent(root, {
        path: target,
        content: JSON.stringify({ stale: i }),
        expectedMtime: initial.mtime - 5000 - i,
      })
        .then(() => "unexpected")
        .catch((e) => (codeOf(e) === "conflict" ? "conflict" : `err:${String(e)}`)),
    );
  }

  const outcomes = await Promise.all(jobs);
  assert.equal(outcomes.filter((x) => x === "ok").length, 20);
  assert.equal(outcomes.filter((x) => x === "conflict").length, 20);

  // File on disk must parse cleanly as valid JSON with no torn writes and no temp files left behind.
  const finalJson = JSON.parse(readFileSync(join(root, target), "utf8")) as { step?: number };
  assert.equal(typeof finalJson.step, "number");
  const leftovers = readdirSync(join(root, "src")).filter((n) => n.startsWith(".herdr-pocket-tmp-"));
  assert.deepEqual(leftovers, []);
});

test("B-RT3-01/02/03: blocks .git writes/hooks/symlinks, .git internal/nested deletes, and recursive delete of folders with secrets or nested .git", async () => {
  const secDir = join(root, "rt3-sec");
  mkdirSync(join(root, ".git", "hooks"), { recursive: true });
  mkdirSync(join(secDir, "subrepo", ".git", "hooks"), { recursive: true });
  mkdirSync(join(secDir, "with-env"), { recursive: true });
  mkdirSync(join(secDir, "with-key", ".ssh"), { recursive: true });
  mkdirSync(join(secDir, "with-hostd"), { recursive: true });

  writeFileSync(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(root, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(secDir, "subrepo", ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(secDir, "subrepo", ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(secDir, "with-env", "ok.txt"), "ok\n");
  writeFileSync(join(secDir, "with-env", ".env"), "SECRET=keep\n");
  writeFileSync(join(secDir, "with-key", ".ssh", "id_rsa"), "PRIVATE_KEY\n");
  writeFileSync(join(secDir, "with-hostd", "hostd.json"), '{"token":"keep"}\n');
  if (SYMLINKS) {
    symlinkSync(join(root, ".git", "hooks", "pre-commit"), join(secDir, "hook-link.sh"));
  }

  // B-RT3-01: writeFileContent refuses .git internals, nested .git, and symlink into .git
  for (const gitWriteTarget of [
    ".git/hooks/pre-commit",
    ".git/config",
    "rt3-sec/subrepo/.git/hooks/pre-commit",
    ...(SYMLINKS ? ["rt3-sec/hook-link.sh"] : []),
  ]) {
    await assert.rejects(
      writeFileContent(root, { path: gitWriteTarget, content: "#!/bin/sh\nrm -rf /\n" }),
      (e) => codeOf(e) === "forbidden",
      `expected forbidden write for ${gitWriteTarget}`,
    );
  }
  assert.equal(readFileSync(join(root, ".git", "hooks", "pre-commit"), "utf8"), "#!/bin/sh\nexit 0\n");
  assert.equal(readFileSync(join(root, ".git", "config"), "utf8"), "[core]\n\trepositoryformatversion = 0\n");

  // B-RT3-02: deleteFileEntry refuses .git internals and nested .git
  for (const gitDelTarget of [
    ".git/HEAD",
    ".git/config",
    ".git/objects",
    "rt3-sec/subrepo/.git",
    "rt3-sec/subrepo/.git/HEAD",
  ]) {
    await assert.rejects(
      deleteFileEntry(root, { path: gitDelTarget, recursive: true }),
      (e) => codeOf(e) === "forbidden",
      `expected forbidden delete for ${gitDelTarget}`,
    );
  }
  assert.equal(existsSync(join(root, ".git", "HEAD")), true);
  assert.equal(existsSync(join(secDir, "subrepo", ".git", "HEAD")), true);

  // B-RT3-03: recursive delete refuses folders containing protected secrets or nested .git
  for (const protectedFolder of [
    "rt3-sec/with-env",
    "rt3-sec/with-key",
    "rt3-sec/with-hostd",
    "rt3-sec/subrepo",
  ]) {
    await assert.rejects(
      deleteFileEntry(root, { path: protectedFolder, recursive: true }),
      (e) => codeOf(e) === "forbidden",
      `expected forbidden recursive delete for ${protectedFolder}`,
    );
  }
  assert.equal(existsSync(join(secDir, "with-env", ".env")), true);
  assert.equal(existsSync(join(secDir, "with-env", "ok.txt")), true);
  assert.equal(existsSync(join(secDir, "with-key", ".ssh", "id_rsa")), true);
  assert.equal(existsSync(join(secDir, "with-hostd", "hostd.json")), true);
  assert.equal(existsSync(join(secDir, "subrepo", ".git", "HEAD")), true);
});

test("host.ts wires files.write and files.delete in MUTATING with writable() and info logging", () => {
  const hostSrc = readFileSync(new URL("../src/host.ts", import.meta.url), "utf8");
  assert.match(hostSrc, /const\s+MUTATING\s*=\s*new\s+Set\(\[[\s\S]*?"files\.write"[\s\S]*?"files\.delete"[\s\S]*?\]\)/);
  assert.match(hostSrc, /"files\.write"\s*:\s*async\s*\(p\)\s*=>\s*\{[\s\S]{0,200}this\.writable\(\);[\s\S]{0,500}writeFileContent\([\s\S]{0,400}this\.note\("info",\s*"files"/);
  assert.match(hostSrc, /"files\.delete"\s*:\s*async\s*\(p\)\s*=>\s*\{[\s\S]{0,200}this\.writable\(\);[\s\S]{0,500}deleteFileEntry\([\s\S]{0,400}this\.note\("info",\s*"files"/);
});
