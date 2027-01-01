import assert from "node:assert/strict";
import test from "node:test";
import {
  MOBILE_UI_DEFAULT_POLICY_VERSION,
  buildMobileUiTogglePatch,
  resolveMobileUiDefaultPolicy,
  resolveMobileUiLayoutCopy,
  migrateMobileLayoutSettings,
} from "../src/lib/mobileUiDefaultPolicy.ts";

test("an explicit classic lock or stale URL cannot revive the retired phone layout", () => {
  const values = [undefined, false, true];
  for (const savedMobileUiV3 of values) {
    for (const explicitClassicLocked of values) {
      for (const urlOverride of values) {
        for (const policyVersion of [undefined, MOBILE_UI_DEFAULT_POLICY_VERSION - 1, MOBILE_UI_DEFAULT_POLICY_VERSION]) {
          const input = { savedMobileUiV3, explicitClassicLocked, policyVersion, urlOverride };
          const result = resolveMobileUiDefaultPolicy(input);
          assert.equal(result.mobileUiV3, true, JSON.stringify(input));
          assert.equal(result.mobileUiClassicLocked, false, JSON.stringify(input));
          assert.equal(result.mobileUiDefaultPolicyVersion, MOBILE_UI_DEFAULT_POLICY_VERSION);
          assert.equal(result.migratedFromLegacyDefault, savedMobileUiV3 === false || explicitClassicLocked === true);
        }
      }
    }
  }
});

test("old toggle payloads are canonical and have no rollback action", () => {
  const current = buildMobileUiTogglePatch(true);
  assert.deepEqual(buildMobileUiTogglePatch(false), current);
  assert.equal(current.mobileUiV3, true);
  assert.equal(current.mobileUiClassicLocked, false);
  for (const saved of [false, true]) {
    assert.equal(resolveMobileUiLayoutCopy(saved).rollbackActionLabel, "");
  }
});

test("migration is idempotent and drops only the three obsolete layout fields", () => {
  const existing = {
    server: "mock://demo",
    phoneTabOrder: ["devices", "agents", "calendar", "assistant"],
    themeMode: "dark",
    companionId: "xiaoyang-color",
    tutorialStatus: 2,
    pinnedAgentKeys: ["demo/agent"],
  };
  const old = Object.freeze({
    ...existing, mobileUiV3: false, mobileUiClassicLocked: true,
    mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION - 1,
  });
  const next = migrateMobileLayoutSettings(old);
  assert.deepEqual(next, existing);
  assert.deepEqual(migrateMobileLayoutSettings(next), existing);
  assert.deepEqual(migrateMobileLayoutSettings({ ...existing, ...buildMobileUiTogglePatch(true) }), existing);
  assert.equal(old.mobileUiClassicLocked, true);
});

test("legacy bookmarks and More use the same destinations without exposing disabled partners", async () => {
  const { assistantDestination, assistantDestinations } = await import("../src/lib/mobileAssistantDestinations.ts");
  for (const enabled of [false, true]) {
    assert.equal(assistantDestination("calendar", enabled), "/calendar");
    assert.equal(assistantDestination("routines", enabled), "/calendar");
    assert.equal(assistantDestination("today", enabled), assistantDestinations.today.href);
    assert.equal(assistantDestination("teahouse", enabled), enabled ? assistantDestinations.teahouse.href : null);
    for (const segment of ["chat", undefined, "unknown"]) assert.equal(assistantDestination(segment, enabled), null);
  }
});

test("real settings hydration, local patches and subsequent snapshots never persist a retired switch", async () => {
  // Only substitute the phone's native storage. Exercise the actual Zustand persist middleware.
  const moduleName = "node:module";
  const { registerHooks } = await import(moduleName);
  const storageModule = "data:text/javascript," + encodeURIComponent(`
    const store = new Map();
    export default {
      async getItem(key) { return store.get(key) ?? null; },
      async setItem(key, value) { store.set(key, value); },
      async removeItem(key) { store.delete(key); }
    };
  `);
  const hook = registerHooks({
    resolve(name: string, context: { parentURL?: string }, next: (name: string, context: object) => unknown) {
      if (name === "@react-native-async-storage/async-storage") return next(storageModule, context);
      if (name === "@herdr-pocket/protocol") return next(new URL("../../../packages/protocol/src/index.ts", import.meta.url).href, context);
      if (context.parentURL && name.startsWith(".") && !/\.\w+$/.test(name)) {
        return next(new URL(name + ".ts", context.parentURL).href, context);
      }
      return next(name, context);
    },
  });
  try {
    const { useSettings, safeAsyncStorage } = await import("../src/lib/store.ts");
    const { name, version } = useSettings.persist.getOptions();
    assert.ok(name, "settings must declare a persistence key");
    await useSettings.persist.rehydrate();
    const retained = { themeMode: "dark", server: "mock://demo", assistantCustomName: "小羊" };
    const flags = { mobileUiV3: false, mobileUiClassicLocked: true, mobileUiDefaultPolicyVersion: MOBILE_UI_DEFAULT_POLICY_VERSION - 1 };
    await safeAsyncStorage.setItem(name, JSON.stringify({ version, state: { ...flags, ...retained } }));
    await useSettings.persist.rehydrate();
    assert.equal(useSettings.getState().hydrated, true);
    useSettings.getState().set({ ...flags, defaultAgentMode: "terminal" });
    const saved = JSON.parse(String(await safeAsyncStorage.getItem(name))).state;
    for (const snapshot of [useSettings.getState(), saved]) {
      for (const key of Object.keys(flags)) assert.equal(Object.hasOwn(snapshot, key), false, key);
      for (const [key, value] of Object.entries(retained)) assert.equal(snapshot[key], value, key);
      assert.equal(snapshot.defaultAgentMode, "terminal");
    }
  } finally {
    hook.deregister();
  }
});
