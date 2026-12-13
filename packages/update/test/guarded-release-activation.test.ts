import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { linkTarget, rollback, setLink, update } from "../src/index.ts";

const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
function install() {
  const root = mkdtempSync(join(tmpdir(), "guarded-release-"));
  const copy = (dir: string, version: string) => {
    mkdirSync(join(dir, "apps/hostd/src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "apps/hostd/src/cli.ts"), `console.log(${JSON.stringify(version)})`);
  };
  for (const version of ["1.0.0", "1.1.0"]) copy(join(root, "releases", version), version);
  copy(join(root, "candidate"), "1.2.0");
  const from = join(root, "bundle.tar.gz");
  execFileSync(tar, ["-czf", from, "-C", root, "candidate"]);
  setLink(root, "current", "releases/1.1.0");
  setLink(root, "previous", "releases/1.0.0");
  const options = { layout: { root }, service: "host" as const, restart: false, log() {} };
  return { root, from, options, links: () => [linkTarget(root, "current"), linkTarget(root, "previous")] };
}

test("a rejected watchdog handoff leaves both live links intact and no exclusive lock", async (t) => {
  const { root, from, options, links } = install();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    update({
      ...options,
      from,
      beforeActivate: async (plan) => {
        assert.equal(plan.current, "releases/1.1.0");
        assert.equal(plan.next, "releases/1.2.0");
        assert.equal(plan.to, "1.2.0");
        assert.ok(existsSync(join(root, ".update.lock")));
        throw new Error("watchdog unavailable");
      },
    }),
    /watchdog unavailable/,
  );
  assert.deepEqual(links(), ["releases/1.1.0", "releases/1.0.0"]);
  assert.equal(existsSync(join(root, ".update.lock")), false);
  assert.equal(existsSync(join(root, "releases/1.2.0")), false);
});

test("rollback validates both exact release links and operation identity under the update lock", (t) => {
  const { root, options, links } = install();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [current, previous] = links() as [string, string];
  for (const stale of [
    { current: "releases/1.1.0+other", previous },
    { current, previous: "releases/1.0.0+other" },
    { current, previous },
  ]) {
    assert.throws(
      () =>
        rollback({
          ...options,
          expected: {
            ...stale,
            owned: () => {
              assert.ok(existsSync(join(root, ".update.lock")));
              return false;
            },
          },
        }),
      /superseded/,
    );
    assert.deepEqual(links(), [current, previous]);
  }
  rollback({ ...options, expected: { current, previous, owned: () => true } });
  assert.deepEqual(links(), [previous, current]);
});

test("a managed updater cannot switch the live copy if its source changed during preparation", async (t) => {
  const { root, from, options, links } = install();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    update({
      ...options,
      from,
      beforeActivate: async () => {
        setLink(root, "current", "releases/1.0.0");
      },
    }),
    /superseded/,
  );
  assert.deepEqual(links(), ["releases/1.0.0", "releases/1.0.0"]);
});

test("a watcher lost between preparation and commit cannot change either live link", async (t) => {
  const { root, from, options, links } = install();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    update({
      ...options,
      from,
      beforeActivate: async () => () => {
        assert.deepEqual(links(), ["releases/1.1.0", "releases/1.1.0"]);
        throw new Error("watcher disappeared");
      },
    }),
    /watcher disappeared/,
  );
  assert.deepEqual(links(), ["releases/1.1.0", "releases/1.0.0"]);
  assert.equal(existsSync(join(root, "releases/1.2.0")), false);
});

test("guarded activation refuses an unsigned remote --from before opening the network", async (t) => {
  const { root, options } = install();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    update({ ...options, from: "https://pocket.example.com/no-sums.tar.gz", beforeActivate: async () => {} }),
    /checksum/,
  );
});
