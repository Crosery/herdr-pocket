import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, beforeEach, test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { clientConfigStore } from "../src/lib/config.ts";
import { liveStore } from "../src/lib/store.ts";
import { localHostIdStore } from "../src/lib/fonts.ts";

const entry = new URL("../src/lib/hostUpgrade.ts", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === entry && specifier === "./relay") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const rpcCall=(...args)=>globalThis.testUpgradeRpc(...args)",
      };
    }
    return next(specifier, context);
  },
});
const {
  maybeAutoUpgradeLocalHost: attempt,
  resetLocalHostCoUpgradeDedup: reset,
  hostUpgradeStore,
  dismissHostUpgrade,
  startHostdUpgrade,
} = await import(entry);
hook.deregister();

const baseConfig = clientConfigStore.get();
const local = { id: "local", name: "test", kind: "host", version: "1.0.0", online: true };
const granted = { version: local.version, tools: { guard: { autoInstall: true, staged: {}, deferred: [] } } };
const writes: unknown[] = [];
let reads: number;
let info: () => Promise<unknown>;
function policy(autoInstall: boolean, autoCheck = true) {
  const cfg = baseConfig.config;
  clientConfigStore.set({
    ...baseConfig,
    loaded: true,
    config: { ...cfg, update: { ...cfg.update, autoInstall, autoCheck } },
  });
}
function device(overrides: object = {}) {
  liveStore.set((s) => ({ ...s, devices: { local: { ...local, ...overrides } } }));
}
beforeEach(() => {
  reset();
  policy(true);
  globalThis.window = { __TAURI_INTERNALS__: {}, __POCKET_APP_VERSION__: "2.0.0" };
  device();
  localHostIdStore.set("local");
  info = async () => granted;
  reads = 0;
  writes.length = 0;
  globalThis.testUpgradeRpc = async (hostId, method, params) => {
    assert.equal(hostId, local.id);
    if (method === "host.info") {
      reads++;
      return info();
    }
    assert.equal(method, "tools.update");
    writes.push(params);
    return {
      jobId: "job",
      targets: ["hostd"],
      running: false,
      completed: [{ id: "hostd", ok: false, status: "failed", message: "fixture" }],
    };
  };
});
afterEach(() => {
  reset();
  dismissHostUpgrade(local.id);
  delete globalThis.testUpgradeRpc;
  delete globalThis.window;
  clientConfigStore.set(baseConfig);
});

test("local co-upgrade requires a loaded, valid, opt-in config before any RPC", async () => {
  const enabled = clientConfigStore.get();
  for (const state of [
    { ...enabled, loaded: false },
    { ...baseConfig, loaded: true },
    { ...enabled, error: "unreadable" },
    { ...enabled, problems: [{ level: "error", key: "update", message: "invalid" }] },
  ]) {
    clientConfigStore.set(state);
    assert.equal(attempt(), false);
  }
  policy(false);
  assert.equal(attempt(), false);
  policy(true, false);
  assert.equal(attempt(), false);
  await turn();
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);
});

test("missing, denied or failed host proof never falls back to legacy update", async () => {
  for (const result of [
    {},
    { tools: {} },
    { tools: { guard: { autoInstall: false } } },
    { tools: { guard: { autoInstall: "true" } } },
    null,
  ]) {
    reset();
    info = async () => {
      if (!result) throw new Error("offline");
      return result;
    };
    attempt();
    await turn();
    assert.deepEqual(writes, []);
    assert.equal(hostUpgradeStore.get().byHost.local, undefined);
  }
  assert.equal(reads, 5);
});

for (const [event, change] of Object.entries({
  revoke: () => policy(false),
  switch: () => localHostIdStore.set("remote"),
  offline: () => device({ online: false }),
  caughtUp: () => device({ version: "2.0.0" }),
  newTarget: () => {
    window.__POCKET_APP_VERSION__ = "3.0.0";
  },
  reset: () => reset(),
})) {
  test(`a delayed host proof cannot survive ${event}`, async () => {
    const proof = Promise.withResolvers();
    info = () => proof.promise;
    attempt();
    assert.equal(reads, 1);
    change();
    proof.resolve(granted);
    await turn();
    assert.deepEqual(writes, []);
  });
}

test("old connection cannot authorize or clear another probe, and duplicate snapshots share one write", async () => {
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  info = () => first.promise;
  for (let i = 0; i < 1024; i++) attempt();
  assert.equal(reads, 1);
  reset();
  info = () => next.promise;
  attempt();
  first.resolve(granted);
  await turn();
  assert.deepEqual(writes, []);
  for (let i = 0; i < 1024; i++) attempt();
  assert.equal(reads, 2);
  next.resolve(granted);
  await turn();
  for (let i = 0; i < 1024; i++) attempt();
  await turn();
  assert.equal(reads, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].mode, "automatic");
  assert.deepEqual(writes[0].targets, ["hostd"]);
  assert.equal(hostUpgradeStore.get().byHost.local.phase, "failed");
});

test("manual single-host actions stay available when automatic installation is off", async () => {
  policy(false);
  await startHostdUpgrade(local.id, local.name);
  assert.equal(reads, 0);
  assert.equal(writes.length, 1);
  assert.equal("mode" in writes[0], false);
  assert.deepEqual(writes[0].targets, ["hostd"]);
});
