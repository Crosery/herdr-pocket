import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FILES_LIMITS } from "@herdr-pocket/protocol";
import { FilesError, listFolders } from "../src/files.ts";
import { listDirectoryForPortal } from "../src/portal/p2pFiles.ts";

const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

test("folder picker keeps numeric order and deterministic ties while excluding hidden and private folders", async (t) => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "folder-sort-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = ["part-9", "part-009", "part-10", "caf\u00e9-3", "cafe-2", "\u9879\u76ee-28", "\u9879\u76ee-4"];
  for (const name of [...names, ".hidden", "node_modules", ".ssh"]) mkdirSync(join(root, name));
  const chosen = await listFolders(root);
  const expected = readdirSync(root).filter(name => !name.startsWith(".") && name !== "node_modules");
  expected.sort((a, b) => natural(a, b) || (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(chosen.entries.map(e => e.name), expected);
  assert.equal((await listFolders(root, true)).entries.some(e => e.name === ".ssh"), false);
  await assert.rejects(listFolders(join(root, ".ssh")), (e) => e instanceof FilesError && e.code === "forbidden");
});

test("portal listing preserves directory priority, stable equal names and ordered metadata through truncation", async (t) => {
  const root = await realpath(mkdtempSync(join(tmpdir(), "portal-sort-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["work-10", "work-3", "work-003"]) mkdirSync(join(root, name));
  for (let i = 0; i <= FILES_LIMITS.list; i++) writeFileSync(join(root, `item-${i}`), String(i));
  writeFileSync(join(root, ".env"), "");
  const raw = readdirSync(root, { withFileTypes: true });
  raw.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || natural(a.name, b.name));
  const expected = raw.slice(0, FILES_LIMITS.list).map((dirent) => {
    const path = join(root, dirent.name);
    const info = statSync(path);
    return {
      name: dirent.name, path, kind: dirent.isDirectory() ? "dir" : "file",
      ...(dirent.name === ".env" ? { hidden: true, private: true } : {}),
      ...(dirent.isFile() ? { size: info.size } : {}), mtime: Math.round(info.mtimeMs),
    };
  });
  const options = { dirPath: root, agentCwd: root, hidden: true, filesOpts: {}, highlightName: "item-2" };
  const result = await listDirectoryForPortal(options);
  assert.deepEqual(result.entries, expected);
  assert.equal(result.truncated, true);
  assert.equal(result.highlightName, options.highlightName);
  await assert.rejects(listDirectoryForPortal({ ...options, filesOpts: { privateDirs: [root] } }),
    (e) => e instanceof FilesError && e.code === "forbidden");
});
