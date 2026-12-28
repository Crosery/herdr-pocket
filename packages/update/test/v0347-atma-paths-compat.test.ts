import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { IS_WINDOWS, configDir, stateDir } from "../src/paths.ts";

describe("T-017 Atmamis path compatibility & zero-migration-loss guards", () => {
  test("returns legacy default paths when no env vars are set", () => {
    assert.equal(configDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.config/herdr-pocket");
    assert.equal(configDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Roaming\\herdr-pocket");
    assert.equal(stateDir({}, false, "/workspace/demo-user"), "/workspace/demo-user/.local/state/herdr-pocket");
    assert.equal(stateDir({}, true, "C:\\Users\\demo"), "C:\\Users\\demo\\AppData\\Local\\herdr-pocket");
  });

  test("HERDR_POCKET_HOME and HERDR_POCKET_STATE always take priority over ATMA_* and ATMAMIS_* aliases", () => {
    const env = {
      HERDR_POCKET_HOME: "/explicit/herdr-home",
      ATMA_HOME: "/explicit/atma-home",
      ATMAMIS_HOME: "/explicit/atmamis-home",
      HERDR_POCKET_STATE: "/explicit/herdr-state",
      ATMA_STATE: "/explicit/atma-state",
      ATMAMIS_STATE: "/explicit/atmamis-state",
    };
    assert.equal(configDir(env, false, "/workspace/demo-user"), "/explicit/herdr-home");
    assert.equal(configDir(env, true, "C:\\Users\\demo"), "/explicit/herdr-home");
    assert.equal(stateDir(env, false, "/workspace/demo-user"), "/explicit/herdr-state");
    assert.equal(stateDir(env, true, "C:\\Users\\demo"), "/explicit/herdr-state");
  });

  test("uses ATMA_HOME / ATMAMIS_HOME when legacy dir has no existing hostd.json or config.json", () => {
    const emptyHome = mkdtempSync(join(tmpdir(), "atma-paths-empty-"));
    try {
      const atmaTarget = join(emptyHome, "custom-atma");
      const atmamisTarget = join(emptyHome, "custom-atmamis");
      const atmaState = join(emptyHome, "custom-atma-state");
      const atmamisState = join(emptyHome, "custom-atmamis-state");

      // ATMA_HOME wins over ATMAMIS_HOME
      assert.equal(
        configDir({ ATMA_HOME: atmaTarget, ATMAMIS_HOME: atmamisTarget }, IS_WINDOWS, emptyHome),
        atmaTarget,
      );
      // Whitespace-only ATMA_HOME falls through to ATMAMIS_HOME
      assert.equal(
        configDir({ ATMA_HOME: "   ", ATMAMIS_HOME: atmamisTarget }, IS_WINDOWS, emptyHome),
        atmamisTarget,
      );
      // Even an empty legacy folder without hostd.json / config.json does not block explicit ATMA_HOME
      const legacyEmptyDir = IS_WINDOWS
        ? join(emptyHome, "AppData", "Roaming", "herdr-pocket")
        : join(emptyHome, ".config", "herdr-pocket");
      mkdirSync(legacyEmptyDir, { recursive: true });
      assert.equal(configDir({ ATMA_HOME: atmaTarget }, IS_WINDOWS, emptyHome), atmaTarget);

      // State dir aliases work when legacy state dir does not exist
      assert.equal(
        stateDir({ ATMA_STATE: atmaState, ATMAMIS_STATE: atmamisState }, IS_WINDOWS, emptyHome),
        atmaState,
      );
      assert.equal(
        stateDir({ ATMA_STATE: "", ATMAMIS_STATE: atmamisState }, IS_WINDOWS, emptyHome),
        atmamisState,
      );
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  test("protects existing legacy hostd.json or config.json against accidental ATMA_HOME override", () => {
    for (const markerFile of ["hostd.json", "config.json"] as const) {
      const homeWithLegacy = mkdtempSync(join(tmpdir(), `atma-paths-legacy-${markerFile}-`));
      try {
        const legacyCfgDir = IS_WINDOWS
          ? join(homeWithLegacy, "AppData", "Roaming", "herdr-pocket")
          : join(homeWithLegacy, ".config", "herdr-pocket");
        mkdirSync(legacyCfgDir, { recursive: true });
        writeFileSync(join(legacyCfgDir, markerFile), "{}\n", "utf8");

        const proposedAtma = join(homeWithLegacy, "new-atma-home");
        // Existing user setting ATMA_HOME or ATMAMIS_HOME keeps legacy dir to prevent credential/config loss
        assert.equal(
          configDir({ ATMA_HOME: proposedAtma }, IS_WINDOWS, homeWithLegacy),
          legacyCfgDir,
          `legacy ${markerFile} must preserve legacy configDir even when ATMA_HOME is set`,
        );
        assert.equal(
          configDir({ ATMAMIS_HOME: proposedAtma }, IS_WINDOWS, homeWithLegacy),
          legacyCfgDir,
          `legacy ${markerFile} must preserve legacy configDir even when ATMAMIS_HOME is set`,
        );

        // Explicit HERDR_POCKET_HOME still overrides everything intentionally
        const explicitOverride = join(homeWithLegacy, "explicit-override");
        assert.equal(
          configDir({ HERDR_POCKET_HOME: explicitOverride, ATMA_HOME: proposedAtma }, IS_WINDOWS, homeWithLegacy),
          explicitOverride,
        );
      } finally {
        rmSync(homeWithLegacy, { recursive: true, force: true });
      }
    }
  });

  test("protects existing legacy stateDir when ATMA_STATE / ATMAMIS_STATE is set", () => {
    const homeWithState = mkdtempSync(join(tmpdir(), "atma-paths-state-"));
    try {
      const legacyStateDir = IS_WINDOWS
        ? join(homeWithState, "AppData", "Local", "herdr-pocket")
        : join(homeWithState, ".local", "state", "herdr-pocket");
      mkdirSync(legacyStateDir, { recursive: true });

      const proposedState = join(homeWithState, "new-atma-state");
      assert.equal(stateDir({ ATMA_STATE: proposedState }, IS_WINDOWS, homeWithState), legacyStateDir);
      assert.equal(stateDir({ ATMAMIS_STATE: proposedState }, IS_WINDOWS, homeWithState), legacyStateDir);
      assert.equal(
        stateDir({ HERDR_POCKET_STATE: proposedState, ATMA_STATE: "/ignored" }, IS_WINDOWS, homeWithState),
        proposedState,
      );
    } finally {
      rmSync(homeWithState, { recursive: true, force: true });
    }
  });
});
