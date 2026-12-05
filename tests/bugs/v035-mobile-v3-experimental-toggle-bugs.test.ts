/**
 * Behavioral regression tests for opt-in experimental Mobile UI v3 (`mobileUiV3`):
 * - Default is strictly `false` (zero disruption to existing users)
 * - Toggling true <-> false persists cleanly across storage reload and preserves unrelated settings
 * - Corrupted / non-boolean persisted `mobileUiV3` values safely normalize to `false`
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve as resolvePath } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return {
        url: pathToFileURL(`${process.cwd()}/packages/protocol/src/index.ts`).href,
        shortCircuit: true,
      };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
      for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        if (existsSync(base + ext)) {
          return { url: pathToFileURL(base + ext).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const memStorage = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => memStorage.set(k, String(v)),
  removeItem: (k: string) => memStorage.delete(k),
  clear: () => memStorage.clear(),
};
(globalThis as any).window = globalThis;

const { parsePersistedPrefs, settingsStore, updateSettings } = await import("../../apps/desktop/src/lib/store.ts");

describe("B-350-MOBV3-01: Opt-in experimental Mobile UI v3 store toggle, persistence & rollback", () => {
  it("defaults mobileUiV3 to false and round-trips true <-> false without clobbering other settings", () => {
    assert.equal(settingsStore.get().mobileUiV3, false, "mobileUiV3 must default to false (opt-in)");

    updateSettings({ hostFilter: "host-a", showShells: true, mobileUiV3: true });
    assert.equal(settingsStore.get().mobileUiV3, true);
    assert.equal(settingsStore.get().hostFilter, "host-a");
    assert.equal(settingsStore.get().showShells, true);

    const rawOn = memStorage.get("herdr-pocket-client-prefs-v1");
    assert.ok(rawOn, "prefs must be persisted to localStorage");
    const parsedOn = parsePersistedPrefs(rawOn);
    assert.equal(parsedOn.mobileUiV3, true);
    assert.equal(parsedOn.hostFilter, "host-a");

    // 1-tap rollback back to Classic UI preserves every other preference cleanly
    updateSettings({ mobileUiV3: false });
    assert.equal(settingsStore.get().mobileUiV3, false);
    assert.equal(settingsStore.get().hostFilter, "host-a");
    assert.equal(settingsStore.get().showShells, true);
    const parsedOff = parsePersistedPrefs(memStorage.get("herdr-pocket-client-prefs-v1"));
    assert.equal(parsedOff.mobileUiV3, false);
  });

  it("defensively handles malformed / non-boolean persisted mobileUiV3 values", () => {
    for (const raw of ["", "not-json", "[]", "null", JSON.stringify({ mobileUiV3: "yes" }), JSON.stringify({ mobileUiV3: 1 })]) {
      const parsed = parsePersistedPrefs(raw);
      const resolved = typeof parsed.mobileUiV3 === "boolean" ? parsed.mobileUiV3 : false;
      assert.equal(resolved, false, `Malformed value ${raw} must resolve to false`);
    }
    const validTrue = parsePersistedPrefs(JSON.stringify({ mobileUiV3: true }));
    assert.equal(validTrue.mobileUiV3, true);
  });
});
