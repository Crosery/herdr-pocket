import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkTarget, setLink } from "@herdr-pocket/update";
import { armWatchdog, runWatchdog, type RuntimeHealth } from "../src/hostdWatchdog.ts";

const old: RuntimeHealth = {
  ok: true,
  pid: 101,
  version: "1.0.0",
  release: "releases/1.0.0",
  deviceId: "host",
  relayReady: true,
  busy: false,
};
const candidate = { ...old, pid: 102, version: "1.1.0", release: "releases/1.1.0", relayReady: false };
for (const change of [
  "busy",
  "replacement",
  "missing",
  "unowned",
  "wrong-release",
  "wrong-device",
  "recovered",
  "unchanged",
] as const) {
  test(`rollback revalidates foreground after service lookup: ${change}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "rollback-fence-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const state of [old, candidate]) {
      mkdirSync(join(root, state.release), { recursive: true });
      writeFileSync(join(root, state.release, "package.json"), JSON.stringify({ version: state.version }));
    }
    setLink(root, "current", old.release);
    const ticket = await armWatchdog(
      root,
      { current: old.release, next: candidate.release, from: old.version, to: candidate.version },
      old,
      { launch: async (_, ready) => ready() },
    );
    setLink(root, "previous", old.release);
    setLink(root, "current", candidate.release);
    let clock = 0,
      readAfterLookup = 0,
      lookedUp = false,
      live = { ...old };
    const attempts: number[] = [];
    const status = await runWatchdog(root, ticket, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      probe: async () => {
        if (lookedUp) {
          readAfterLookup++;
          if (change === "missing") throw new Error("probe went away");
        }
        return { ...live };
      },
      owned: async (pid) => {
        if (pid === candidate.pid) {
          await Promise.resolve();
          lookedUp = true;
          if (change === "busy") live.busy = true;
          if (change === "replacement") live.pid++;
          if (change === "wrong-device") live.deviceId = "other";
          if (change === "wrong-release") live.release = "releases/1.1.0+other";
          if (change === "recovered") live.relayReady = true;
          return change !== "unowned";
        }
        return true;
      },
      restart: async (startOnly) => {
        if (!startOnly) attempts.push(live.pid);
        live = attempts.length === 1 ? { ...candidate } : { ...old, pid: 105 };
      },
    });
    assert.deepEqual(attempts, change === "unchanged" ? [101, 102] : [101]);
    if (change !== "unowned") assert.ok(readAfterLookup > 0);
    assert.equal(
      status,
      change === "recovered"
        ? "healthy"
        : change === "unchanged"
        ? "rolled_back"
        : change === "busy"
        ? "deferred"
        : "failed",
    );
    assert.equal(linkTarget(root, "current"), change === "recovered" ? candidate.release : old.release);
  });
}
