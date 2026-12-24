import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  analyzeShellCommandForTrust,
  ensureAntigravityProjectTrust,
  ensureWorkspaceTrust,
  ensureWorkspaceTrustForCommand,
  prepareShellCommandTrust,
} from "../src/codexTrust.ts";
import {
  ANTIGRAVITY_DEFAULT_APP_DATA_NAME,
  ANTIGRAVITY_DEFAULT_GEMINI_SUBDIR,
  ANTIGRAVITY_SETTINGS_FILENAME,
  resolveAntigravitySettingsPath,
} from "../src/antigravityTrust.ts";
import { normalizeTrustHarness } from "../src/workspaceTrust.ts";
import { HcAdapter } from "../src/hc.ts";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";

interface AgyFixture {
  root: string;
  home: string;
  settingsPath: string;
  mainRepo: string;
  worktree: string;
  worktreeSubdir: string;
  cleanup: () => Promise<void>;
}

async function createAgyFixture(prefix = "hp-agy-trust-"): Promise<AgyFixture> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const settingsPath = join(
    home,
    ANTIGRAVITY_DEFAULT_GEMINI_SUBDIR,
    ANTIGRAVITY_DEFAULT_APP_DATA_NAME,
    ANTIGRAVITY_SETTINGS_FILENAME,
  );
  const mainRepo = join(root, "repos", "demo-repo");
  const mainGitWorktreeDir = join(mainRepo, ".git", "worktrees", "wt-alpha");
  const worktree = join(root, "worktrees", "wt-alpha");
  const worktreeSubdir = join(worktree, "packages", "core");

  await mkdir(home, { recursive: true });
  await mkdir(mainGitWorktreeDir, { recursive: true });
  await mkdir(worktreeSubdir, { recursive: true });
  await writeFile(join(mainGitWorktreeDir, "commondir"), "../..\n", "utf8");
  await writeFile(join(worktree, ".git"), `gitdir: ${mainGitWorktreeDir}\n`, "utf8");

  return {
    root,
    home,
    settingsPath,
    mainRepo,
    worktree,
    worktreeSubdir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test("normalizeTrustHarness recognizes agy, antigravity, and antigravity-cli aliases", () => {
  assert.equal(normalizeTrustHarness("agy"), "antigravity");
  assert.equal(normalizeTrustHarness("antigravity"), "antigravity");
  assert.equal(normalizeTrustHarness("antigravity-cli"), "antigravity");
  assert.equal(normalizeTrustHarness("/usr/local/bin/agy"), "antigravity");
  assert.equal(normalizeTrustHarness("AGY"), "antigravity");
});

test("ensureAntigravityProjectTrust creates fresh settings.json (0600) and resolves linked Git worktree + symlink realpath", async () => {
  const f = await createAgyFixture();
  try {
    const symlinkedWorktree = join(f.root, "wt-link");
    await symlink(f.worktree, symlinkedWorktree);

    const res = await ensureAntigravityProjectTrust(symlinkedWorktree, {
      homeDir: f.home,
      antigravityAppDataDir: "",
    });
    assert.deepEqual(res, { harness: "antigravity", status: "updated" });

    const st = await lstat(f.settingsPath);
    if (process.platform !== "win32") {
      assert.equal(st.mode & 0o777, 0o600, "fresh settings.json must have 0600 permissions");
    }

    const parsed = JSON.parse(await readFile(f.settingsPath, "utf8")) as { trustedWorkspaces?: unknown };
    assert.ok(Array.isArray(parsed.trustedWorkspaces));
    const list = parsed.trustedWorkspaces as string[];

    const realWt = realpathSync.native(f.worktree);
    const realMain = realpathSync.native(f.mainRepo);
    assert.ok(list.includes(resolve(symlinkedWorktree)), "logical symlink path must be trusted");
    assert.ok(list.includes(realWt), "physical realpath(cwd) must be trusted");
    assert.ok(list.includes(realMain), "linked Git worktree main repo root must be trusted");

    // Repeated call is strictly idempotent and returns status="trusted" without duplicates.
    const countBefore = list.length;
    const res2 = await ensureAntigravityProjectTrust(symlinkedWorktree, {
      homeDir: f.home,
      antigravityAppDataDir: "",
    });
    assert.deepEqual(res2, { harness: "antigravity", status: "trusted" });
    const parsed2 = JSON.parse(await readFile(f.settingsPath, "utf8")) as { trustedWorkspaces: string[] };
    assert.equal(parsed2.trustedWorkspaces.length, countBefore);
  } finally {
    await f.cleanup();
  }
});

test("ensureAntigravityProjectTrust preserves 100% of existing settings keys and existing trustedWorkspaces entries", async () => {
  const f = await createAgyFixture();
  try {
    await mkdir(join(f.home, ".gemini", "antigravity-cli"), { recursive: true });
    const existing = {
      model: "gemini-2.5-pro",
      permissions: { allow: ["Read", "Edit"], deny: ["Bash(rm -rf *)"] },
      statusLine: { enabled: true, format: "compact" },
      title: "Custom Workspace",
      toolPermission: "ask",
      nested: { keep: [1, "two", { three: true }] },
      trustedWorkspaces: ["/workspace/already-trusted", `${realpathSync.native(f.mainRepo)}/`],
    };
    await writeFile(f.settingsPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });

    const res = await ensureWorkspaceTrust(f.worktreeSubdir, "agy", {
      antigravitySettingsPath: f.settingsPath,
    });
    assert.deepEqual(res, { harness: "antigravity", status: "updated" });

    const after = JSON.parse(await readFile(f.settingsPath, "utf8")) as Record<string, unknown>;
    assert.equal(after.model, existing.model);
    assert.deepEqual(after.permissions, existing.permissions);
    assert.deepEqual(after.statusLine, existing.statusLine);
    assert.equal(after.title, existing.title);
    assert.equal(after.toolPermission, existing.toolPermission);
    assert.deepEqual(after.nested, existing.nested);

    const trusted = after.trustedWorkspaces as string[];
    assert.equal(trusted[0], "/workspace/already-trusted");
    assert.equal(trusted[1], `${realpathSync.native(f.mainRepo)}/`);
    assert.ok(trusted.includes(realpathSync.native(f.worktreeSubdir)));
    assert.ok(trusted.includes(realpathSync.native(f.worktree)));
    // Normalized mainRepo was already present with a trailing slash -> must NOT duplicate!
    const mainMatches = trusted.filter((p) => resolve(p) === realpathSync.native(f.mainRepo));
    assert.equal(mainMatches.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("ensureAntigravityProjectTrust handles 8-way Promise.all concurrent launches + cross-process race with 0 corruption", async () => {
  const f = await createAgyFixture();
  try {
    await mkdir(join(f.home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      f.settingsPath,
      `${JSON.stringify({ model: "keep-concurrent", toolPermission: "auto" }, null, 2)}\n`,
      { mode: 0o600 },
    );

    const dirs: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const dir = join(f.root, `concurrent-wt-${i}`);
      await mkdir(dir, { recursive: true });
      dirs.push(dir);
    }

    const results = await Promise.all(
      dirs.map((dir) =>
        ensureAntigravityProjectTrust(dir, {
          antigravitySettingsPath: f.settingsPath,
          includeGitRoot: false,
        }),
      ),
    );
    for (const r of results) {
      assert.equal(r.harness, "antigravity");
      assert.ok(r.status === "updated" || r.status === "trusted", `unexpected status: ${r.status}`);
    }

    const parsed = JSON.parse(await readFile(f.settingsPath, "utf8")) as {
      model: string;
      toolPermission: string;
      trustedWorkspaces: string[];
    };
    assert.equal(parsed.model, "keep-concurrent");
    assert.equal(parsed.toolPermission, "auto");
    for (const dir of dirs) {
      const real = realpathSync.native(dir);
      assert.ok(
        parsed.trustedWorkspaces.includes(dir) || parsed.trustedWorkspaces.includes(real),
        `missing concurrent path ${dir}`,
      );
    }

    // Also test 2 separate OS processes racing on the same settings.json via file lock.
    const procDirs = [join(f.root, "proc-wt-a"), join(f.root, "proc-wt-b")];
    await Promise.all(procDirs.map((d) => mkdir(d, { recursive: true })));
    const moduleUrl = new URL("../src/codexTrust.ts", import.meta.url).href;
    const spawnWorker = (dir: string) =>
      new Promise<void>((resPromise, rejPromise) => {
        const script = `
          import { ensureWorkspaceTrust } from ${JSON.stringify(moduleUrl)};
          const r = await ensureWorkspaceTrust(${JSON.stringify(dir)}, "agy", {
            antigravitySettingsPath: ${JSON.stringify(f.settingsPath)},
            includeGitRoot: false,
          });
          if (r.status !== "updated" && r.status !== "trusted") process.exit(2);
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
        let stderr = "";
        child.stderr.on("data", (c) => { stderr += String(c); });
        child.on("error", rejPromise);
        child.on("close", (code) => {
          if (code === 0) resPromise();
          else rejPromise(new Error(`worker exit ${code}: ${stderr}`));
        });
      });

    await Promise.all(procDirs.map(spawnWorker));
    const afterProcs = JSON.parse(await readFile(f.settingsPath, "utf8")) as { trustedWorkspaces: string[] };
    for (const d of procDirs) {
      const real = realpathSync.native(d);
      assert.ok(
        afterProcs.trustedWorkspaces.includes(d) || afterProcs.trustedWorkspaces.includes(real),
        `missing cross-process path ${d}`,
      );
    }
  } finally {
    await f.cleanup();
  }
});

test("ensureAntigravityProjectTrust fails safe (status=unavailable) on symlinks, malformed JSON, non-object JSON, non-array trustedWorkspaces, and unsafe overrides", async () => {
  const f = await createAgyFixture();
  try {
    const dir = join(f.root, "safe-target");
    await mkdir(dir, { recursive: true });

    // 1. Symlinked settings.json must NEVER be followed or overwritten.
    const realSecret = join(f.root, "outside-settings.json");
    const secretContent = '{"keep":true}\n';
    await writeFile(realSecret, secretContent, "utf8");
    const symSettings = join(f.root, "sym-settings.json");
    await symlink(realSecret, symSettings);
    const symRes = await ensureAntigravityProjectTrust(dir, { antigravitySettingsPath: symSettings });
    assert.deepEqual(symRes, { harness: "antigravity", status: "unavailable" });
    assert.equal(await readFile(realSecret, "utf8"), secretContent);
    assert.ok((await lstat(symSettings)).isSymbolicLink());

    // 2. Malformed JSON must remain untouched.
    const brokenPath = join(f.root, "broken-settings.json");
    const brokenRaw = "{ not valid json\n";
    await writeFile(brokenPath, brokenRaw, "utf8");
    const brokenRes = await ensureAntigravityProjectTrust(dir, { antigravitySettingsPath: brokenPath });
    assert.deepEqual(brokenRes, { harness: "antigravity", status: "unavailable" });
    assert.equal(await readFile(brokenPath, "utf8"), brokenRaw);

    // 3. Non-object JSON roots (array, string, null, number) must remain untouched.
    for (const [idx, raw] of ["[]\n", '"text"\n', "null\n", "42\n"].entries()) {
      const p = join(f.root, `non-obj-${idx}.json`);
      await writeFile(p, raw, "utf8");
      const r = await ensureAntigravityProjectTrust(dir, { antigravitySettingsPath: p });
      assert.deepEqual(r, { harness: "antigravity", status: "unavailable" });
      assert.equal(await readFile(p, "utf8"), raw);
    }

    // 4. Non-array or non-string trustedWorkspaces must remain untouched.
    for (const [idx, obj] of [
      { model: "x", trustedWorkspaces: {} },
      { model: "x", trustedWorkspaces: "/workspace/a" },
      { model: "x", trustedWorkspaces: true },
      { model: "x", trustedWorkspaces: null },
      { model: "x", trustedWorkspaces: [123, "/workspace/a"] },
    ].entries()) {
      const p = join(f.root, `bad-tw-${idx}.json`);
      const raw = `${JSON.stringify(obj, null, 2)}\n`;
      await writeFile(p, raw, "utf8");
      const r = await ensureAntigravityProjectTrust(dir, { antigravitySettingsPath: p });
      assert.deepEqual(r, { harness: "antigravity", status: "unavailable" });
      assert.equal(await readFile(p, "utf8"), raw);
    }

    // 5. Read-only settings.json must fail safe on POSIX.
    if (process.platform !== "win32") {
      const roPath = join(f.root, "ro-settings.json");
      const roRaw = '{"model":"ro"}\n';
      await writeFile(roPath, roRaw, { mode: 0o444 });
      try {
        const roRes = await ensureAntigravityProjectTrust(dir, { antigravitySettingsPath: roPath });
        assert.deepEqual(roRes, { harness: "antigravity", status: "unavailable" });
        assert.equal(await readFile(roPath, "utf8"), roRaw);
      } finally {
        await chmod(roPath, 0o600);
      }
    }

    // 6. Unsafe overrides (relative AGY_APP_DATA_DIR, path traversal in appDataDir) fail safe.
    assert.equal(
      resolveAntigravitySettingsPath({ homeDir: f.home }, { HOME: f.home, AGY_APP_DATA_DIR: "relative/bad" }),
      null,
    );
    assert.equal(
      resolveAntigravitySettingsPath({ homeDir: f.home, antigravityAppDataDir: "../../escape" }),
      null,
    );
    const traversalRes = await ensureAntigravityProjectTrust(dir, {
      homeDir: f.home,
      antigravityAppDataDir: "../../escape",
    });
    assert.deepEqual(traversalRes, { harness: "antigravity", status: "unavailable" });
  } finally {
    await f.cleanup();
  }
});

test("analyzeShellCommandForTrust detects agy, antigravity, FOO=1 agy, wrappers, npx, AGY_APP_DATA_DIR, --gemini-dir and --app-data-dir", () => {
  const baseCwd = resolve("/workspace/base");
  const homeDir = resolve("/workspace/home");

  const simple = analyzeShellCommandForTrust("cd /workspace/wt-1 && agy 'fix tests'", baseCwd, { homeDir });
  assert.equal(simple.finalCwd, resolve("/workspace/wt-1"));
  assert.deepEqual(
    simple.launches.map((l) => [l.harness, l.cwd]),
    [["antigravity", resolve("/workspace/wt-1")]],
  );

  const variants = analyzeShellCommandForTrust(
    [
      `FOO=1 agy --add-dir /workspace/extra-a`,
      `antigravity`,
      `npx -y antigravity-cli`,
      `AGY_APP_DATA_DIR=/workspace/env-agy env caffeinate -i agy`,
      `(cd /workspace/wt-2 && agy --app-data-dir /workspace/cli-agy)`,
      `bash -lc 'cd /workspace/wt-3 && agy --gemini-dir /workspace/custom-gem --app-data-dir profile-b'`,
    ].join(" && "),
    baseCwd,
    { homeDir },
  );
  assert.deepEqual(
    variants.launches.map((l) => [
      l.harness,
      l.cwd,
      l.env.AGY_APP_DATA_DIR ?? null,
      l.antigravityAppDataDir ?? null,
      l.antigravityGeminiDir ?? null,
    ]),
    [
      ["antigravity", baseCwd, null, null, null],
      ["antigravity", resolve("/workspace/extra-a"), null, null, null],
      ["antigravity", baseCwd, "/workspace/env-agy", null, null],
      ["antigravity", resolve("/workspace/wt-2"), resolve("/workspace/cli-agy"), resolve("/workspace/cli-agy"), null],
      ["antigravity", resolve("/workspace/wt-3"), "profile-b", "profile-b", resolve("/workspace/custom-gem")],
    ],
  );

  const probes = analyzeShellCommandForTrust("agy --version && antigravity --help && command -v agy", baseCwd, {
    homeDir,
  });
  assert.deepEqual(probes.launches, []);
});

test("prepareShellCommandTrust and ensureWorkspaceTrustForCommand seed Antigravity settings across default, AGY_APP_DATA_DIR, --gemini-dir and --app-data-dir", async () => {
  const f = await createAgyFixture();
  try {
    const extraDir = join(f.root, "extra-dir");
    const envAppData = join(f.root, "env-app-data");
    const cliGeminiDir = join(f.root, "cli-gemini");
    const cliAbsAppData = join(f.root, "cli-abs-app-data");
    await mkdir(extraDir, { recursive: true });

    // 1. Default via prepareShellCommandTrust (`cd <worktree> && FOO=1 agy`)
    const plan1 = await prepareShellCommandTrust(`cd "${f.worktree}" && FOO=1 agy 'start'`, f.home, {
      homeDir: f.home,
      env: { HOME: f.home },
    });
    assert.equal(plan1.launches.length, 1);
    const defaultParsed = JSON.parse(await readFile(f.settingsPath, "utf8")) as { trustedWorkspaces: string[] };
    assert.ok(defaultParsed.trustedWorkspaces.includes(realpathSync.native(f.worktree)));
    assert.ok(defaultParsed.trustedWorkspaces.includes(realpathSync.native(f.mainRepo)));

    // 2. AGY_APP_DATA_DIR override via shell command
    await prepareShellCommandTrust(`AGY_APP_DATA_DIR="${envAppData}" cd "${f.worktree}"; AGY_APP_DATA_DIR="${envAppData}" agy`, f.home, {
      homeDir: f.home,
      env: { HOME: f.home },
    });
    const envParsed = JSON.parse(await readFile(join(envAppData, "settings.json"), "utf8")) as {
      trustedWorkspaces: string[];
    };
    assert.ok(envParsed.trustedWorkspaces.includes(realpathSync.native(f.worktree)));

    // 3. --gemini-dir + relative --app-data-dir via ensureWorkspaceTrustForCommand (+ --add-dir)
    const cmdRes = await ensureWorkspaceTrustForCommand(
      f.worktree,
      ["agy", "--gemini-dir", cliGeminiDir, "--app-data-dir", "custom-agy", "--add-dir", extraDir],
      { HOME: f.home, AGY_APP_DATA_DIR: envAppData },
    );
    assert.equal(cmdRes.length, 2);
    assert.ok(cmdRes.every((r) => r.harness === "antigravity" && (r.status === "updated" || r.status === "trusted")));
    const gemParsed = JSON.parse(
      await readFile(join(cliGeminiDir, "custom-agy", "settings.json"), "utf8"),
    ) as { trustedWorkspaces: string[] };
    assert.ok(gemParsed.trustedWorkspaces.includes(realpathSync.native(f.worktree)));
    assert.ok(gemParsed.trustedWorkspaces.includes(realpathSync.native(extraDir)));

    // 4. Absolute --app-data-dir via shell command overrides AGY_APP_DATA_DIR
    await prepareShellCommandTrust(
      `cd "${f.worktree}" && agy --app-data-dir "${cliAbsAppData}"`,
      f.home,
      { homeDir: f.home, env: { HOME: f.home, AGY_APP_DATA_DIR: envAppData } },
    );
    const absParsed = JSON.parse(await readFile(join(cliAbsAppData, "settings.json"), "utf8")) as {
      trustedWorkspaces: string[];
    };
    assert.ok(absParsed.trustedWorkspaces.includes(realpathSync.native(f.worktree)));
  } finally {
    await f.cleanup();
  }
});

test("HcAdapter.spawnTerminal and HerdrApp.create pre-trust Antigravity (agy) folders before spawning", async () => {
  const f = await createAgyFixture();
  const prevAppData = process.env.AGY_APP_DATA_DIR;
  const appDataDir = join(f.root, "spawn-app-data");
  process.env.AGY_APP_DATA_DIR = appDataDir;
  try {
    const adapter = new HcAdapter(join(f.root, "missing-hc"));
    let spawnCount = 0;
    Object.assign(adapter, {
      oneShot: async (method: string) => {
        assert.equal(method, "terminal.run");
        spawnCount += 1;
        const parsed = JSON.parse(await readFile(join(appDataDir, "settings.json"), "utf8")) as {
          trustedWorkspaces: string[];
        };
        assert.ok(parsed.trustedWorkspaces.includes(realpathSync.native(f.worktree)));
        assert.ok(parsed.trustedWorkspaces.includes(realpathSync.native(f.mainRepo)));
        return { result: { address: `t${spawnCount}` } };
      },
    });

    await adapter.spawnTerminal(["agy"], f.worktree, {
      AGY_APP_DATA_DIR: appDataDir,
      HOME: f.home,
    });
    assert.equal(spawnCount, 1);

    const createDir = join(f.root, "create-agy-wt");
    await mkdir(createDir, { recursive: true });
    const app = new HerdrApp(join(f.root, "missing-app"));
    await assert.rejects(() => app.create({ launcher: "antigravity", folder: createDir }), NoDesktopApp);
    const afterCreate = JSON.parse(await readFile(join(appDataDir, "settings.json"), "utf8")) as {
      trustedWorkspaces: string[];
    };
    assert.ok(afterCreate.trustedWorkspaces.includes(realpathSync.native(createDir)));
  } finally {
    if (prevAppData === undefined) delete process.env.AGY_APP_DATA_DIR;
    else process.env.AGY_APP_DATA_DIR = prevAppData;
    await f.cleanup();
  }
});

test("ensureWorkspaceTrustForCommand rejects relative AGY_APP_DATA_DIR with unavailable and 0 disk writes", async () => {
  const f = await createAgyFixture();
  try {
    const res = await ensureWorkspaceTrustForCommand(
      f.worktree,
      ["agy", "start"],
      { HOME: f.home, AGY_APP_DATA_DIR: "relative/bad-env" },
    );
    assert.deepEqual(res, [{ harness: "antigravity", status: "unavailable" }]);
    assert.equal(existsSync(f.settingsPath), false, "default settings.json must not be created");
    assert.equal(
      existsSync(join(f.home, ".gemini", "relative", "bad-env", "settings.json")),
      false,
      "relative AGY_APP_DATA_DIR must never be joined under ~/.gemini",
    );
    assert.equal(
      existsSync(join(f.worktree, "relative", "bad-env", "settings.json")),
      false,
      "relative AGY_APP_DATA_DIR must never write under cwd",
    );
  } finally {
    await f.cleanup();
  }
});

test("prepareShellCommandTrust rejects relative AGY_APP_DATA_DIR (inline env & inherited env) with 0 disk writes", async () => {
  const f = await createAgyFixture();
  try {
    // 1. Inline relative AGY_APP_DATA_DIR in shell command
    await prepareShellCommandTrust(`cd "${f.worktree}" && AGY_APP_DATA_DIR=relative/inline-bad agy`, f.home, {
      homeDir: f.home,
      env: { HOME: f.home },
    });
    assert.equal(existsSync(f.settingsPath), false);
    assert.equal(existsSync(join(f.home, ".gemini", "relative", "inline-bad", "settings.json")), false);

    // 2. Inherited relative AGY_APP_DATA_DIR in options.env
    await prepareShellCommandTrust(`cd "${f.worktree}" && agy`, f.home, {
      homeDir: f.home,
      env: { HOME: f.home, AGY_APP_DATA_DIR: "relative/inherited-bad" },
    });
    assert.equal(existsSync(f.settingsPath), false);
    assert.equal(existsSync(join(f.home, ".gemini", "relative", "inherited-bad", "settings.json")), false);
  } finally {
    await f.cleanup();
  }
});
