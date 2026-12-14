import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { SERVICES } from "@herdr-pocket/update";
import { serviceIsOwner } from "../src/hostdWatchdog.ts";

const unix = process.platform === "darwin" || process.platform === "linux";
const cli = (root: string) => join(root, "current/apps/hostd/src/cli.ts");
const launch = (entry: string) =>
  `state = running\npid = 101\narguments = {\n/bin/node\n${entry}\nrun\n}\nproperties = keepalive`;
const systemd = (entry: string) =>
  `MainPID=101\nActiveState=active\nRestart=always\nExecStart={ argv[]=/bin/node ${entry} run ; }`;

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "watch-alias-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "real"),
    alias = join(home, "alias"),
    other = join(home, "other");
  for (const dir of [root, other]) mkdirSync(dir);
  symlinkSync(root, alias, "dir");
  // Two installations may share the same physical release today, but switch independently tomorrow.
  const release = join(home, "releases/1.0.0");
  mkdirSync(join(release, "apps/hostd/src"), { recursive: true });
  writeFileSync(join(release, "apps/hostd/src/cli.ts"), "");
  for (const dir of [root, other]) symlinkSync(release, join(dir, "current"), "dir");
  return { home, root, alias, other };
}

test(
  "supervisor accepts only an alias of the installation root and keeps the literal current entry",
  { skip: !unix },
  (t) => {
    const { root, alias, other } = fixture(t);
    for (const [platform, report] of [
      ["darwin", launch],
      ["linux", systemd],
    ] as const) {
      const owned = (path: string, pid = 101) => serviceIsOwner(platform, report(path), cli(root), pid);
      for (const path of [
        cli(alias),
        join(alias, "current/apps/hostd/bin/hrp"),
        join(alias, "current/apps/hostd/bin/herdr-pocket"),
      ]) {
        assert.equal(owned(path), true, platform);
        assert.equal(owned(path, 102), false);
      }
      assert.equal(serviceIsOwner(platform, report(cli(root)), cli(alias), 101), true);
      assert.equal(owned(cli(other)), false);
      assert.equal(owned(realpathSync(cli(root))), false);
      assert.equal(owned(cli(root) + ".old"), false);
      assert.equal(owned(cli(alias).replace("/current/", "/previous/")), false);
    }
    unlinkSync(alias);
    symlinkSync(other, alias, "dir");
    assert.equal(serviceIsOwner("darwin", launch(cli(alias)), cli(root), 101), false);
  },
);

test(
  "the service file and live manager must independently resolve to this same install",
  { skip: !unix },
  async (t) => {
    const { home, root, alias, other } = fixture(t);
    const mac = process.platform === "darwin";
    const file = mac
      ? join(home, "Library/LaunchAgents", `${SERVICES.hostLaunchd}.plist`)
      : join(home, "systemd/user", SERVICES.hostSystemd);
    mkdirSync(dirname(file), { recursive: true });
    const command = join(home, mac ? "launchctl" : "systemctl");
    writeFileSync(command, '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_STATE"\n', { mode: 0o700 });
    const script = `import {supervised} from ${JSON.stringify(
      new URL("../src/hostdWatchdog.ts", import.meta.url).href,
    )}; console.log(await supervised(process.env.ROOT,101));`;
    for (const [config, live, expected] of [
      [alias, alias, true],
      [root, alias, true],
      [alias, root, true],
      [other, alias, false],
      [alias, other, false],
    ] as const) {
      writeFileSync(
        file,
        mac
          ? `<array><string>/bin/node</string><string>${cli(config)}</string><string>run</string></array>`
          : `ExecStart=/bin/node --no-warnings ${cli(config)} run`,
      );
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
        env: {
          HOME: home,
          XDG_CONFIG_HOME: home,
          HERDR_POCKET_HOME: home,
          PATH: home,
          ROOT: root,
          FIXTURE_STATE: (mac ? launch : systemd)(cli(live)),
        },
      });
      assert.equal(stdout.trim(), String(expected));
    }
  },
);
