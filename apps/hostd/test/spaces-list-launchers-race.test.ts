import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { NoDesktopApp } from "../src/create.ts";
import { Host } from "../src/host.ts";

const discovered = [{ id: "claude", label: "Claude Code", takesTask: true }];
function fixture() {
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" },
    readOnly: true,
    log() {},
  });
  host.app.spaces = async () => [];
  const list = () => host["handlers"]["spaces.list"]({}, "local");
  const probe = (list: Promise<typeof discovered>) => { host["launchersCache"] = { at: Date.now(), list }; };
  return { host, list, probe };
}

test("read-only spaces.list includes resolved launchers even on synchronous space fallback", async () => {
  const { host, list, probe } = fixture();
  host["appSpacesReads"].get = () => { throw new NoDesktopApp(); };
  probe(Promise.resolve(discovered));
  const result = await list();
  assert.equal(result.canCreate, false);
  assert.equal(result.standalone, true);
  assert.deepEqual(result.launchers, discovered);
});

test("a fast probe settling alongside a cached space read is visible on the first response", async () => {
  const { host, list, probe } = fixture();
  host["appSpacesReads"].get = () => Promise.resolve([]);
  probe(Promise.resolve().then(() => discovered));
  assert.deepEqual((await list()).launchers, discovered);
});

test("pending cold and refresh probes never block reads or let a stale result replace the snapshot", async () => {
  const { list, probe } = fixture();
  let finishCold!: (options: typeof discovered) => void;
  let finishRefresh!: (options: typeof discovered) => void;
  const readWhilePending = async () => {
    const result = await Promise.race([list(), setImmediate().then(() => null)]);
    assert.ok(result, "spaces.list must complete before discovery is released");
    return result.launchers;
  };
  probe(new Promise(resolve => { finishCold = resolve; }));
  assert.deepEqual((await readWhilePending()).map(l => l.id), ["shell"]);
  finishCold(discovered);
  assert.deepEqual((await list()).launchers, discovered);
  probe(new Promise(resolve => { finishRefresh = resolve; }));
  assert.deepEqual(await readWhilePending(), discovered);
  const newer = [{ id: "kimi", label: "Kimi Code", takesTask: false }];
  probe(Promise.resolve(newer));
  assert.deepEqual((await list()).launchers, newer);
  finishRefresh([]);
  assert.deepEqual((await list()).launchers, newer);
});
