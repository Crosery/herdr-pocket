import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "pocket-skill-discovery-"));
const home = join(root, "skills");
process.env.HERDR_POCKET_HOME = root;
process.env.HRP_SKILL_HOME = home;
const configPath = join(root, "config.json");
const { Host } = await import("../src/host.ts");
const { renderHrpSkillBundle, installHrpSkill, skillTargetPath } = await import("../src/hrpSkill.ts");
after(() => rmSync(root, { recursive: true, force: true }));

function configure(aiBrowser: boolean, computerUse: boolean, hrpAutoCollab: boolean, level = "info") {
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      plugins: { aiBrowser, computerUse },
      experimental: { hrpAutoCollab },
      logging: { level },
    }),
  );
}
function metadata(text: string) {
  const match = /^---\nname: atma\ndescription: ([^\n]+)\n---\n/.exec(text);
  assert.ok(match);
  return match[1]!;
}
function host() {
  return new Host({
    config: { server: "http://127.0.0.1:9", token: "fixture", deviceId: "d", name: "test" },
    autoStartUniflo: false,
    log() {},
  });
}

test("one stable model-facing description routes page actions, native UI, Android and peer work across all settings", () => {
  const entries = new Set<string>();
  for (const ai of [true, false])
    for (const cu of [true, false])
      for (const collab of [true, false]) {
        configure(ai, cu, collab);
        const bundle = renderHrpSkillBundle({ configPath });
        entries.add(metadata(bundle.skillMd));
        assert.ok(bundle.lines <= 40);
        assert.equal(bundle.indexedPlugins.find((p) => p.id === "ai-browser")?.enabled, ai);
        assert.equal(bundle.indexedPlugins.find((p) => p.id === "computer-use")?.enabled, cu);
      }
  assert.equal(entries.size, 1);
  const [entry] = [...entries];
  assert.match(entry!, /AI Browser.*web/i);
  assert.match(entry!, /OpenCU.*native.*Android/i);
  assert.match(entry!, /cross-(?:session|pane)/i);
  assert.match(entry!, /Do NOT trigger for general coding/);
  assert.ok(entry!.length <= 320);
  assert.doesNotMatch(entry!, /\b(?:disabled|version|timestamp)\b|https?:\/\//);
});

test("out-of-band plugin changes refresh installed routing without installing opted-out harnesses or rewriting on unrelated settings", () => {
  configure(false, false, false);
  mkdirSync(join(home, ".claude"), { recursive: true });
  installHrpSkill({ homeDir: home, harness: "agents", configPath });
  const path = skillTargetPath("agents", home);
  const before = readFileSync(path, "utf8");
  const h = host();
  configure(true, true, false);
  h.checkSettings();
  const after = readFileSync(path, "utf8");
  assert.equal(metadata(before), metadata(after));
  assert.equal(after, renderHrpSkillBundle({ configPath }).skillMd);
  assert.equal(existsSync(skillTargetPath("claude", home)), false);
  utimesSync(path, 1, 1);
  const stamp = statSync(path).mtimeMs;
  configure(true, true, false, "debug");
  for (let i = 0; i < 1024; i++) h.checkSettings();
  assert.equal(statSync(path).mtimeMs, stamp);
});

test("a deliberate auto-collaboration opt-in provisions detected harnesses and keeps plugin references in sync", () => {
  configure(true, true, false);
  mkdirSync(join(home, ".dsh"), { recursive: true });
  const h = host();
  configure(true, true, true);
  h.checkSettings();
  const extra = join(home, ".dsh", "skills", "atma", "SKILL.md");
  assert.ok(existsSync(extra));
  const entry = metadata(readFileSync(extra, "utf8"));
  configure(false, true, true);
  h.checkSettings();
  const expected = renderHrpSkillBundle({ configPath });
  assert.equal(readFileSync(extra, "utf8"), expected.skillMd);
  assert.equal(metadata(expected.skillMd), entry);
  assert.equal(
    readFileSync(join(home, ".dsh", "skills", "atma", "reference", "plugin-browser.md"), "utf8"),
    expected.references["reference/plugin-browser.md"],
  );
});

test("plugin changes leave user-authored files alone and an unreadable target cannot block later managed targets", () => {
  const other = join(root, "isolated");
  const path = skillTargetPath("agents", other);
  const handwritten = skillTargetPath("claude", other);
  const managed = skillTargetPath("codex", other);
  process.env.HRP_SKILL_HOME = other;
  try {
    configure(false, false, false);
    mkdirSync(path, { recursive: true });
    mkdirSync(join(other, ".claude", "skills", "atma"), { recursive: true });
    writeFileSync(handwritten, "# Custom local skill");
    installHrpSkill({ homeDir: other, harness: "codex", configPath });
    const h = host();
    configure(true, true, false);
    h.checkSettings();
    assert.equal(readFileSync(handwritten, "utf8"), "# Custom local skill");
    assert.equal(readFileSync(managed, "utf8"), renderHrpSkillBundle({ configPath }).skillMd);
    assert.ok(statSync(path).isDirectory());
  } finally {
    process.env.HRP_SKILL_HOME = home;
  }
});

test("startup and opt-in preserve unrelated skills and isolate inaccessible targets across all harnesses", async () => {
  const { ensureExperimentalHrpCollabSkill } = await import("../src/hrpSkill.ts");
  const homeDir = join(root, "auto");
  const custom = "# Local workflow\nSee # atma — Dynamic Index Skill for more details.\n";
  const customDir = join(homeDir, ".agents", "skills", "atma");
  const extra = join(homeDir, ".dsh", "skills", "atma");
  for (const dir of [customDir, extra]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), custom);
  }
  mkdirSync(skillTargetPath("claude", homeDir), { recursive: true });
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  mkdirSync(join(homeDir, ".omp"), { recursive: true });
  configure(true, true, true);
  const result = ensureExperimentalHrpCollabSkill({ homeDir, configPath });
  assert.deepEqual(result.installedTargets.sort(), ["codex", "omp"]);
  assert.equal(result.updatedCount, 2);
  for (const dir of [customDir, extra]) {
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), custom);
    assert.equal(existsSync(join(dir, "reference")), false);
  }
  assert.equal(ensureExperimentalHrpCollabSkill({ homeDir, configPath }).updatedCount, 0);
});

test("a partially written config does not authorize installation or hide a subsequent return to plugin defaults", async () => {
  const { ensureExperimentalHrpCollabSkill } = await import("../src/hrpSkill.ts");
  const other = join(root, "recover");
  process.env.HRP_SKILL_HOME = other;
  try {
    configure(true, true, false);
    installHrpSkill({ homeDir: other, harness: "agents", configPath });
    const original = readFileSync(skillTargetPath("agents", other), "utf8");
    const h = host();
    writeFileSync(configPath, "{");
    h.checkSettings();
    assert.equal(readFileSync(skillTargetPath("agents", other), "utf8"), original);
    const cold = join(root, "invalid-on-start");
    assert.equal(ensureExperimentalHrpCollabSkill({ homeDir: cold, configPath }).updatedCount, 0);
    assert.equal(existsSync(cold), false);
    configure(false, false, false);
    h.checkSettings();
    assert.equal(readFileSync(skillTargetPath("agents", other), "utf8"), renderHrpSkillBundle({ configPath }).skillMd);
  } finally {
    process.env.HRP_SKILL_HOME = home;
  }
});
