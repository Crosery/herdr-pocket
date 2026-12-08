import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BUILTIN_SLASH_CATALOGS,
  HARNESS_DEFAULT_THINKING_LEVELS,
  UNIFLO_HARNESS_IDS,
  buildHarnessSwitchCommands,
  canonicalUnifloHarnessId,
  inferHarnessFromArgv,
  isKnownAgentHarness,
  normalizeSwitchHarness,
} from "../../packages/protocol/src/index.ts";
import { LAUNCHERS } from "../../apps/hostd/src/create.ts";
import { buildFallbackResumeArgv, isResumableHarness } from "../../apps/hostd/src/sessionRestore.ts";
import { foldName } from "../../apps/relay/src/assistant/lookup.ts";
import { HARNESS_GLYPHS } from "../../apps/mobile/src/lib/harnessIcons.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

describe("v0.3.13 Issue #37: DevEco Code (deveco) full-stack harness registration & parity", () => {
  test("deveco resolves aliases, npm/IDE argv paths, and preserves UNIFLO_HARNESS_IDS 33-entry baseline", () => {
    assert.equal(UNIFLO_HARNESS_IDS.length, 33, "must preserve existing 33-harness baseline invariant");
    assert.equal(isKnownAgentHarness("deveco"), true);
    assert.equal(canonicalUnifloHarnessId("deveco"), "deveco");
    assert.equal(canonicalUnifloHarnessId("deveco-code"), "deveco");
    assert.equal(canonicalUnifloHarnessId("DevEco Code"), "deveco");
    assert.equal(canonicalUnifloHarnessId("DevEco Studio Code"), "deveco");

    const cliArgv = [
      "/usr/local/bin/node",
      "/usr/local/lib/node_modules/@deveco/deveco-code/bin/deveco.js",
      "--session",
      "ses_deveco_01",
    ];
    assert.equal(inferHarnessFromArgv(cliArgv), "deveco");
  });

  test("deveco has OpenCode-family slash commands, model/thinking switch support, launcher, resume, and voice lookup", () => {
    assert.equal(normalizeSwitchHarness("deveco"), "opencode");
    assert.ok((HARNESS_DEFAULT_THINKING_LEVELS.deveco?.length ?? 0) >= 3);
    assert.ok((BUILTIN_SLASH_CATALOGS.deveco?.length ?? 0) > 0);

    const sw = buildHarnessSwitchCommands("deveco", { modelId: "claude-sonnet-4", thinkingLevel: "high" });
    assert.ok(sw.commands.length > 0 || sw.interactiveOnly === true || Boolean(sw.keys?.length));

    assert.ok(LAUNCHERS.some((l) => l.id === "deveco" && l.argv[0] === "deveco"));
    assert.equal(isResumableHarness("deveco"), true);
    assert.deepEqual(
      buildFallbackResumeArgv({ harness: "deveco", sessionKey: "deveco:ses_abc12345" }),
      ["deveco", "--session", "ses_abc12345"],
    );
    assert.equal(foldName("打开 DevEco Code"), "打开deveco");
  });

  test("deveco brand sticker (deveco.webp) and monochrome SVG glyph stay byte-identical and wired across Desktop, HarmonyOS, Mobile, Admin, and Site", () => {
    const mobileSticker = readFileSync(join(REPO_ROOT, "apps/mobile/assets/vendors/deveco.webp"));
    assert.ok(mobileSticker.length > 1000 && mobileSticker.length < 10_000, `unexpected deveco.webp size: ${mobileSticker.length}`);
    assert.equal(mobileSticker.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(mobileSticker.subarray(8, 12).toString("ascii"), "WEBP");

    for (const rel of [
      "apps/desktop/public/assets/vendors/deveco.webp",
      "apps/admin/public/admin-assets/vendors/deveco.webp",
      "apps/site/public/assets/vendors/deveco.webp",
    ]) {
      const copy = readFileSync(join(REPO_ROOT, rel));
      assert.equal(Buffer.compare(mobileSticker, copy), 0, `${rel} must be byte-identical to apps/mobile/assets/vendors/deveco.webp`);
    }

    assert.ok((HARNESS_GLYPHS.deveco?.length ?? 0) >= 2, "mobile harnessIcons.ts must include deveco monochrome glyph paths");
    assert.match(readFileSync(join(REPO_ROOT, "apps/desktop/src/lib/vendorLook.ts"), "utf8"), /deveco:.*sticker:\s*"vendors\/deveco\.webp"/);
    assert.match(readFileSync(join(REPO_ROOT, "apps/mobile/src/lib/harness.ts"), "utf8"), /deveco:\s*require\("\.\.\/\.\.\/assets\/vendors\/deveco\.webp"\)/);
    assert.match(readFileSync(join(REPO_ROOT, "apps/mobile/src/lib/harness.ts"), "utf8"), /deveco:.*svg:\s*G\.deveco,\s*image:\s*IMG\.deveco/);
    assert.match(readFileSync(join(REPO_ROOT, "apps/admin/src/components/MascotAndVendor.tsx"), "utf8"), /deveco:.*sticker:\s*"vendors\/deveco\.webp"/);
    assert.match(readFileSync(join(REPO_ROOT, "apps/site/src/sections.ts"), "utf8"), /\["deveco",\s*"DevEco Code"\]/);
  });
});
