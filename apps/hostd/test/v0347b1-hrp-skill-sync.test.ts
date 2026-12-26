import assert from "node:assert/strict";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { Host } from "../src/host.ts";
import {
  ensureExperimentalHrpCollabSkill, installHrpSkill, installHrpSkillForDetectedHarnesses, renderHrpSkillBundle,
  skillTargetPath, syncHrpSkill, uninstallHrpSkill, uninstallManagedHrpSkills,
} from "../src/hrpSkill.ts";

function fixture(t: TestContext) {
  const homeDir = mkdtempSync(join(tmpdir(), "hrp-atomic-"));
  process.env.HERDR_POCKET_HOME = process.env.HRP_SKILL_HOME = homeDir;
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const configPath = join(homeDir, "config.json");
  const configure = (enabled: boolean) => writeFileSync(configPath, JSON.stringify({ plugins: { aiBrowser: enabled } }));
  configure(false);
  const skill = skillTargetPath("agents", homeDir);
  const dir = dirname(skill);
  const plugin = join(dir, "reference", "plugin-browser.md");
  const install = { homeDir, configPath, harness: "agents" };
  return { homeDir, install, dir, skill, plugin, configure };
}

test("all skill writers and uninstallers preserve handwritten indexes and private references", t => {
  const { install, dir, skill, plugin } = fixture(t);
  mkdirSync(join(dir, "reference"), { recursive: true });
  const local = "# Custom skill\n";
  writeFileSync(skill, local);
  writeFileSync(plugin, local);
  for (const operation of [installHrpSkill, syncHrpSkill, installHrpSkillForDetectedHarnesses, ensureExperimentalHrpCollabSkill, uninstallHrpSkill, uninstallManagedHrpSkills]) {
    operation(install);
    for (const path of [skill, plugin]) assert.equal(readFileSync(path, "utf8"), local, operation.name);
  }
});

test("an edited generated index, edited reference or substituted symlink never becomes auto-owned again", t => {
  const { homeDir, install, skill, plugin, configure } = fixture(t);
  installHrpSkill(install);
  appendFileSync(skill, "\nPrivate routing.\n");
  const custom = readFileSync(skill, "utf8");
  configure(true);
  ensureExperimentalHrpCollabSkill(install);
  assert.equal(readFileSync(skill, "utf8"), custom);
  writeFileSync(skill, renderHrpSkillBundle(install).skillMd);
  writeFileSync(plugin, "# My local notes");
  configure(false);
  ensureExperimentalHrpCollabSkill(install);
  assert.equal(readFileSync(plugin, "utf8"), "# My local notes");
  const redirected = join(homeDir, "redirected");
  mkdirSync(redirected);
  mkdirSync(join(homeDir, ".codex"));
  symlinkSync(redirected, join(homeDir, ".codex", "skills"), process.platform === "win32" ? "junction" : "dir");
  ensureExperimentalHrpCollabSkill(install);
  assert.deepEqual(readdirSync(redirected), []);
});

test("obsolete plugin slots are not automatic delete targets; explicit sync preserves unverified legacy contents", t => {
  const { install, dir } = fixture(t);
  installHrpSkill(install);
  const slot = join(dir, "reference", "plugin-retired.md");
  const note = "# Legacy plugin: private notes";
  writeFileSync(slot, note);
  ensureExperimentalHrpCollabSkill(install);
  assert.equal(readFileSync(slot, "utf8"), note);
  syncHrpSkill(install);
  assert.ok(existsSync(slot + ".previous"));
  assert.equal(readFileSync(slot + ".previous", "utf8"), note);
  writeFileSync(slot, note + " (later)");
  syncHrpSkill(install);
  uninstallManagedHrpSkills(install);
  assert.equal(readFileSync(slot + ".previous", "utf8"), note);
  assert.equal(readFileSync(slot, "utf8"), note + " (later)");
});

test("sync replaces only changed files atomically; an open reader retains the previous generation", t => {
  const { homeDir, install, dir, skill, plugin, configure } = fixture(t);
  installHrpSkill(install);
  const earlier = join(homeDir, "previous-index");
  linkSync(skill, earlier);
  const v1 = readFileSync(earlier, "utf8");
  const unchangedRef = join(dir, "reference", "platform.md");
  const initialInode = statSync(unchangedRef).ino;
  configure(true);
  const changed = ensureExperimentalHrpCollabSkill(install);
  assert.equal(changed.updatedCount, 1);
  assert.equal(readFileSync(earlier, "utf8"), v1);
  assert.notEqual(readFileSync(skill, "utf8"), v1);
  assert.equal(readFileSync(plugin, "utf8"), renderHrpSkillBundle(install).references["reference/plugin-browser.md"]);
  assert.equal(statSync(unchangedRef).ino, initialInode);
  const nextInode = statSync(skill).ino;
  assert.equal(ensureExperimentalHrpCollabSkill(install).updatedCount, 0);
  assert.equal(statSync(skill).ino, nextInode);
  assert.deepEqual(readdirSync(dir).sort(), ["SKILL.md", "reference"]);
});

test("a read-only host never writes skills when an external editor changes the collaboration preference", t => {
  const { install, skill } = fixture(t);
  const config = { deviceId: "local", name: "fixture", token: "fixture", server: "https://pocket.example.com" };
  writeFileSync(install.configPath, JSON.stringify({ experimental: { hrpAutoCollab: false } }));
  const host = new Host({ config, readOnly: true, autoStartUniflo: false, log() {} });
  t.after(() => host.stop());
  writeFileSync(install.configPath, "{}");
  host.checkSettings();
  assert.equal(existsSync(skill), false);
});
