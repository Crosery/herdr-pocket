import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rollback, setLink } from "../src/index.ts";

test("a live installer cannot lose its update lock on a clock jump; a dead owner does not strand a watchdog", (t) => {
  const root = mkdtempSync(join(tmpdir(), "owner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const ver of ["1.0.0", "1.1.0"]) {
    mkdirSync(join(root, "releases", ver), { recursive: true });
    writeFileSync(join(root, "releases", ver, "package.json"), JSON.stringify({ version: ver }));
  }
  setLink(root, "current", "releases/1.1.0");
  setLink(root, "previous", "releases/1.0.0");
  const dir = join(root, ".update.lock");
  const options = { layout: { root }, restart: false, service: "host" as const, log() {} };
  mkdirSync(dir);
  writeFileSync(join(dir, `owner-${process.pid}-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`), "");
  utimesSync(dir, new Date(0), new Date(0));
  assert.throws(() => rollback(options), /another update is running/);
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
  writeFileSync(join(dir, "owner-2147483647-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"), "");
  assert.equal(rollback(options).to, "1.0.0");
});
