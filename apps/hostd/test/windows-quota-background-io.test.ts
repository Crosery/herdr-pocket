import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { windowsQuotaCliCandidates, WINDOWS_EXECUTABLE_EXTS } from "../src/windowsQuotaCli.ts";

test("background quota probes yield to interactive work and deduplicate cached/path/alias candidates", async () => {
  const first = join("primary", "agy.exe"), other = join("secondary", "agy.cmd");
  const alias = join("alias", "agy.exe");
  const files = new Map([[first, first], [other, other], [alias, first]]);
  const probes = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = windowsQuotaCliCandidates("agy", {
    path: '"primary";alias;secondary', common: ["primary", "secondary"], preferred: other,
    probe: async file => {
      assert.ok(!probes.has(file));
      probes.add(file);
      await gate;
      return files.get(file);
    },
  });
  assert.deepEqual([...probes], [other]);
  release();
  assert.deepEqual(await pending, [other, first]);
});

test("Windows fallback is asynchronous, path is not rescanned, negative cache only suppresses fallback", async () => {
  const bin = join("installer", "gh.exe");
  const visited: string[] = [];
  const opts = { path: "tools", common: [], fallback: ["installer"], probe: async (file: string) => {
    visited.push(file);
    return file === bin ? bin : undefined;
  } };
  assert.deepEqual(await windowsQuotaCliCandidates("gh", opts), [bin]);
  assert.equal(new Set(visited).size, visited.length);
  visited.length = 0;
  assert.deepEqual(await windowsQuotaCliCandidates("gh", { ...opts, skipFallback: true }), []);
  assert.equal(visited.length, WINDOWS_EXECUTABLE_EXTS.length);
  assert.deepEqual(await windowsQuotaCliCandidates("gh", { ...opts, path: "installer", skipFallback: true }), [bin]);
});
