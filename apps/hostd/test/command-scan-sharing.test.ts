import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { FS_READ_WIDTH } from "../src/boundedMap.ts";
import { scanAgentSlashCommands } from "../src/slash.ts";

async function skill(root: string, name: string, description: string) {
  const folder = join(root, ".agents", "skills", name);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(join(folder, "SKILL.md"), `---\ndescription: ${description}\n---\n`);
}

test("concurrent workspaces read common skills once, preserving home isolation and project precedence", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "command-sharing-"));
  const home = join(dir, "home"), other = join(dir, "other"), project = join(dir, "project");
  const { open, stat } = fs;
  try {
    const count = FS_READ_WIDTH * 4;
    for (let i = 0; i < count; ++i) await skill(home, `skill${i}`, `shared${i}`);
    await skill(other, "skill0", "other");
    await skill(project, "skill0", "override");
    const isShared = (file: unknown) => String(file).startsWith(home + sep) && String(file).endsWith(`${sep}SKILL.md`);
    let opens = 0, active = 0, peak = 0;
    fs.open = async (...args) => {
      if (isShared(args[0])) opens++;
      return open(...args);
    };
    fs.stat = new Proxy(stat, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        if (!isShared(args[0]) || opens) return result;
        peak = Math.max(peak, ++active);
        return result.finally(() => { --active; });
      },
    });
    syncBuiltinESMExports();
    const scans = Array.from({ length: 64 }, (_, i) =>
      scanAgentSlashCommands("codex", i === 0 ? project : join(dir, `workspace${i}`), home));
    const [groups, separate] = await Promise.all([Promise.all(scans), scanAgentSlashCommands("codex", project + "2", other)]);
    assert.equal(separate[0]?.description, "other");
    for (const [i, commands] of groups.entries()) {
      assert.equal(commands.length, count);
      const first = commands.find(c => c.name === "/skill0");
      assert.equal(first?.source, i === 0 ? "project" : "user");
      assert.equal(first?.description, i === 0 ? "override" : "shared0");
    }
    assert.equal(opens, count, "one open per common file across simultaneous workspace requests");
    assert.equal(peak, FS_READ_WIDTH, "probe folders in bounded batches, without serializing the entire directory");

    // A finished scan must not pin the directory for the next uncached workspace.
    await skill(home, "skill0", "updated");
    const next = await scanAgentSlashCommands("codex", join(dir, "next"), home);
    assert.equal(next.find(c => c.name === "/skill0")?.description, "updated");
    assert.equal(opens, count * 2);
  } finally {
    fs.open = open;
    fs.stat = stat;
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
