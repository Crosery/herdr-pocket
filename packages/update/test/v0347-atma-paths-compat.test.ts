import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { IS_WINDOWS, configDir, stateDir } from "../src/paths.ts";

describe("T-017/b32 Atmamis path compatibility & non-destructive migration guards", () => {
  test("returns Atmamis default paths when no env vars or legacy dirs exist", () => {
    assert.equal(configDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.config/atmamis");
    assert.equal(configDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Roaming\\atmamis");
    assert.equal(stateDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.local/state/atmamis");
    assert.equal(stateDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Local\\atmamis");
  });

  test("ATMAMIS_* takes priority over ATMA_* and legacy HERDR_POCKET_* aliases", () => {
    const env = {
      HERDR_POCKET_HOME: "/explicit/herdr-home",
      ATMA_HOME: "/explicit/atma-home",
      ATMAMIS_HOME: "/explicit/atmamis-home",
      HERDR_POCKET_STATE: "/explicit/herdr-state",
      ATMA_STATE: "/explicit/atma-state",
      ATMAMIS_STATE: "/explicit/atmamis-state",
    };
    assert.equal(configDir(env, false, "/workspace/demo-user"), "/explicit/atmamis-home");
    assert.equal(configDir(env, true, "C:\\Users\\demo"), "/explicit/atmamis-home");
    assert.equal(stateDir(env, false, "/workspace/demo-user"), "/explicit/atmamis-state");
    assert.equal(stateDir(env, true, "C:\\Users\\demo"), "/explicit/atmamis-state");
  });

  test("honors ATMAMIS_HOME > ATMA_HOME > HERDR_POCKET_HOME and skips whitespace-only overrides", () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "atma-paths-empty-"));
    try {
      const atmaTarget = join(emptyHome, "custom-atma");
      const atmamisTarget = join(emptyHome, "custom-atmamis");
      const legacyTarget = join(emptyHome, "custom-legacy");
      const atmaState = join(emptyHome, "custom-atma-state");
      const atmamisState = join(emptyHome, "custom-atmamis-state");

      // ATMAMIS_HOME wins over ATMA_HOME and HERDR_POCKET_HOME
      assert.equal(
        configDir({ ATMAMIS_HOME: atmamisTarget, ATMA_HOME: atmaTarget, HERDR_POCKET_HOME: legacyTarget }, IS_WINDOWS, emptyHome),
        atmamisTarget,
      );
      // Whitespace-only ATMAMIS_HOME falls through to ATMA_HOME, then HERDR_POCKET_HOME
      assert.equal(
        configDir({ ATMAMIS_HOME: "   ", ATMA_HOME: atmaTarget, HERDR_POCKET_HOME: legacyTarget }, IS_WINDOWS, emptyHome),
        atmaTarget,
      );
      assert.equal(
        configDir({ ATMAMIS_HOME: "", ATMA_HOME: "  ", HERDR_POCKET_HOME: legacyTarget }, IS_WINDOWS, emptyHome),
        legacyTarget,
      );

      // State dir priority: ATMAMIS_STATE > ATMA_STATE > HERDR_POCKET_STATE
      assert.equal(
        stateDir({ ATMAMIS_STATE: atmamisState, ATMA_STATE: atmaState }, IS_WINDOWS, emptyHome),
        atmamisState,
      );
      assert.equal(
        stateDir({ ATMAMIS_STATE: "", ATMA_STATE: atmaState }, IS_WINDOWS, emptyHome),
        atmaState,
      );
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  test("copies existing legacy hostd.json or config.json once to atmamis without deleting legacy dir", () => {
    for (const markerFile of ["hostd.json", "config.json"] as const) {
      const homeWithLegacy = mkdtempSync(join(tmpdir(), `atma-paths-legacy-${markerFile}-`));
      try {
        const legacyCfgDir = IS_WINDOWS
          ? join(homeWithLegacy, "AppData", "Roaming", "herdr-pocket")
          : join(homeWithLegacy, ".config", "herdr-pocket");
        const newCfgDir = IS_WINDOWS
          ? join(homeWithLegacy, "AppData", "Roaming", "atmamis")
          : join(homeWithLegacy, ".config", "atmamis");
        mkdirSync(legacyCfgDir, { recursive: true });
        writeFileSync(join(legacyCfgDir, markerFile), '{"preserved":true}\n', "utf8");

        assert.equal(configDir({}, IS_WINDOWS, homeWithLegacy), newCfgDir);
        assert.equal(readFileSync(join(newCfgDir, markerFile), "utf8"), '{"preserved":true}\n');
        assert.equal(existsSync(join(legacyCfgDir, markerFile)), true, `legacy ${markerFile} must remain untouched`);

        // Explicit ATMAMIS_HOME or HERDR_POCKET_HOME still overrides intentionally
        const explicitOverride = join(homeWithLegacy, "explicit-override");
        assert.equal(
          configDir({ ATMAMIS_HOME: explicitOverride, HERDR_POCKET_HOME: "/ignored" }, IS_WINDOWS, homeWithLegacy),
          explicitOverride,
        );
      } finally {
        rmSync(homeWithLegacy, { recursive: true, force: true });
      }
    }
  });

  test("falls back to existing legacy stateDir without copying when no env override is set", () => {
    const homeWithState = mkdtempSync(join(tmpdir(), "atma-paths-state-"));
    try {
      const legacyStateDir = IS_WINDOWS
        ? join(homeWithState, "AppData", "Local", "herdr-pocket")
        : join(homeWithState, ".local", "state", "herdr-pocket");
      mkdirSync(legacyStateDir, { recursive: true });

      const proposedState = join(homeWithState, "new-atma-state");
      assert.equal(stateDir({}, IS_WINDOWS, homeWithState), legacyStateDir);
      assert.equal(stateDir({ ATMAMIS_STATE: proposedState }, IS_WINDOWS, homeWithState), proposedState);
      assert.equal(stateDir({ HERDR_POCKET_STATE: proposedState }, IS_WINDOWS, homeWithState), proposedState);
    } finally {
      rmSync(homeWithState, { recursive: true, force: true });
    }
  });
});
