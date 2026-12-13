import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { readClientConfig } from "@herdr-pocket/update";
import { Host } from "../src/host.ts";
import { configCommand } from "../src/configcmd.ts";
import { ensureExperimentalHrpCollabSkill, installHrpSkill, renderHrpSkillBundle, skillTargetPath } from "../src/hrpSkill.ts";

const root = mkdtempSync(join(tmpdir(), "hrp-interrupted-settings-"));
after(() => rmSync(root, { recursive: true, force: true }));
const good = JSON.stringify({ plugins: { aiBrowser: true, computerUse: true }, experimental: { hrpAutoCollab: false } });
const interrupted = ["", " \n\t", "\uFEFF  ", "{", '{"plugins":{"aiBrowser":"invalid"}}'];

function fixture() {
  const homeDir = mkdtempSync(join(root, "profile-"));
  process.env.HERDR_POCKET_HOME = process.env.HRP_SKILL_HOME = homeDir;
  const configPath = join(homeDir, "config.json");
  function replace(text: string) {
    writeFileSync(`${configPath}.tmp`, text);
    renameSync(`${configPath}.tmp`, configPath);
  }
  replace(good);
  mkdirSync(join(homeDir, ".claude"));
  installHrpSkill({ homeDir, harness: "agents", configPath });
  const path = skillTargetPath("agents", homeDir);
  const claude = skillTargetPath("claude", homeDir);
  const current = () => readFileSync(path, "utf8");
  const original = current();
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "test", deviceId: "host", name: "fixture" },
    autoStartUniflo: false,
    log() {},
  });
  const unchanged = () => {
    assert.equal(existsSync(claude), false, "do not enable auto-provisioning on an incomplete file");
    assert.equal(current(), original, "do not rewrite the last good index");
  };
  return { host, homeDir, configPath, replace, unchanged, current, claude };
}

for (const [i, text] of interrupted.entries()) {
  test(`poll and cold startup preserve the last good skill through interrupted write ${i}`, () => {
    const f = fixture();
    f.replace(text);
    if (!text.trim()) {
      const cfg = readClientConfig(f.configPath);
      assert.deepEqual(cfg.raw, {});
      assert.equal(cfg.broken, undefined);
    }
    f.host.checkSettings();
    f.unchanged();
    const cold = join(f.homeDir, "cold");
    assert.equal(ensureExperimentalHrpCollabSkill({ homeDir: cold, configPath: f.configPath }).updatedCount, 0);
    f.replace(good);
    f.host.checkSettings();
    f.unchanged();
    f.replace(text);
    f.host.checkSettings();
    f.replace("{}");
    f.host.checkSettings();
    assert.ok(existsSync(f.claude), "explicit {} still provisions the default harnesses");
    assert.equal(f.current(), renderHrpSkillBundle({ configPath: f.configPath }).skillMd);
  });

  test(`CLI config edit ignores interrupted write ${i} even before the next host poll`, async () => {
    const f = fixture();
    const editor = join(f.homeDir, "editor.cjs");
    writeFileSync(editor, `require('node:fs').writeFileSync(process.argv[2], ${JSON.stringify(text)});`);
    const saved = process.env.VISUAL;
    process.env.VISUAL = `"${process.execPath}" "${editor}"`;
    try {
      await configCommand(["edit"]);
      assert.equal(readFileSync(f.configPath, "utf8"), text);
      f.unchanged();
      f.host.checkSettings();
      f.unchanged();
      f.replace(good);
      f.host.checkSettings();
      f.unchanged();
    } finally {
      if (saved === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = saved;
    }
  });
}

for (const enabled of [false, true]) {
  test(`a valid config after a missing file refreshes defaults and honors auto-collaboration ${enabled}`, () => {
    const f = fixture();
    rmSync(f.configPath);
    f.host.checkSettings();
    f.unchanged();
    f.replace(enabled ? "{}" : JSON.stringify({ experimental: { hrpAutoCollab: false } }));
    f.host.checkSettings();
    assert.equal(existsSync(f.claude), enabled);
    assert.equal(f.current(), renderHrpSkillBundle({ configPath: f.configPath }).skillMd);
  });
}
