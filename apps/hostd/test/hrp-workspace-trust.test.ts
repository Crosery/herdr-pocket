import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  analyzeShellCommandForTrust,
  ensureCodexProjectTrust,
  ensureWorkspaceTrust,
  ensureWorkspaceTrustForCommand,
  prepareShellCommandTrust,
} from "../src/codexTrust.ts";
import { Host } from "../src/host.ts";
import { HcAdapter } from "../src/hc.ts";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";

interface TempFixture {
  root: string;
  home: string;
  codexHome: string;
  claudeConfigDir: string;
  geminiTrustedPath: string;
  mainRepo: string;
  worktree: string;
  worktreeSubdir: string;
  cleanup: () => Promise<void>;
}

async function createWorktreeFixture(prefix = "hp-ws-trust-"): Promise<TempFixture> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const claudeConfigDir = join(home, ".claude-cfg");
  const geminiTrustedPath = join(home, ".gemini", "trustedFolders.json");
  const mainRepo = join(root, "repos", "party-os");
  const mainGitWorktreeDir = join(mainRepo, ".git", "worktrees", "partyos-motion-dev1");
  const worktree = join(root, "worktrees", "partyos-motion-dev1");
  const worktreeSubdir = join(worktree, "crates", "motion");

  await mkdir(home, { recursive: true });
  await mkdir(mainGitWorktreeDir, { recursive: true });
  await mkdir(worktreeSubdir, { recursive: true });

  // Standard Git worktree metadata layout:
  // worktree/.git -> gitdir: <mainRepo>/.git/worktrees/<name>
  // <mainRepo>/.git/worktrees/<name>/commondir -> ../..
  await writeFile(join(mainGitWorktreeDir, "commondir"), "../..\n", "utf8");
  await writeFile(join(worktree, ".git"), `gitdir: ${mainGitWorktreeDir}\n`, "utf8");

  return {
    root,
    home,
    codexHome,
    claudeConfigDir,
    geminiTrustedPath,
    mainRepo,
    worktree,
    worktreeSubdir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function tomlHeader(path: string): string {
  return `[projects.${JSON.stringify(path)}]`;
}

// ---------------------------------------------------------------------------
// 1. Codex Git Worktree -> Main Repository Root Trust
// ---------------------------------------------------------------------------

test("Codex trust resolves git worktree .git gitdir + commondir to main repo root", async () => {
  const f = await createWorktreeFixture();
  try {
    const res = await ensureCodexProjectTrust(f.worktree, { codexHome: f.codexHome });
    assert.equal(res.status, "updated");

    const text = await readFile(join(f.codexHome, "config.toml"), "utf8");
    const realWorktree = realpathSync.native(f.worktree);
    const realMainRepo = realpathSync.native(f.mainRepo);

    assert.ok(text.includes(tomlHeader(f.worktree)) || text.includes(tomlHeader(realWorktree)), "worktree path must be trusted");
    assert.ok(
      text.includes(tomlHeader(f.mainRepo)) || text.includes(tomlHeader(realMainRepo)),
      `main repo root must also be trusted for git worktree; got:\n${text}`,
    );

    // Subdirectory inside worktree resolves both worktree root and main repo root cleanly.
    const subRes = await ensureCodexProjectTrust(f.worktreeSubdir, { codexHome: f.codexHome });
    assert.ok(subRes.status === "updated" || subRes.status === "trusted");
  } finally {
    await f.cleanup();
  }
});

test("Codex trust respects explicit untrusted main repository root when launched inside worktree", async () => {
  const f = await createWorktreeFixture();
  try {
    await mkdir(f.codexHome, { recursive: true });
    const configPath = join(f.codexHome, "config.toml");
    const realMain = realpathSync.native(f.mainRepo);
    const original = `${tomlHeader(realMain)}\ntrust_level = "untrusted"\n`;
    await writeFile(configPath, original, "utf8");

    const res = await ensureCodexProjectTrust(f.worktree, { codexHome: f.codexHome });
    assert.equal(res.status, "untrusted");
    assert.equal(await readFile(configPath, "utf8"), original);
  } finally {
    await f.cleanup();
  }
});

test("Codex trust resolves relative gitdir worktree pointer cleanly", async () => {
  const f = await createWorktreeFixture();
  try {
    const relWorktree = join(f.root, "worktrees", "rel-wt");
    await mkdir(relWorktree, { recursive: true });
    const relGitDir = "../../repos/party-os/.git/worktrees/partyos-motion-dev1";
    await writeFile(join(relWorktree, ".git"), `gitdir: ${relGitDir}\n`, "utf8");

    const res = await ensureCodexProjectTrust(relWorktree, { codexHome: f.codexHome });
    assert.equal(res.status, "updated");
    const text = await readFile(join(f.codexHome, "config.toml"), "utf8");
    const realMain = realpathSync.native(f.mainRepo);
    assert.ok(
      text.includes(tomlHeader(f.mainRepo)) || text.includes(tomlHeader(realMain)),
      `relative gitdir worktree must trust main repo root:\n${text}`,
    );
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Claude Code Workspace Trust (~/.claude.json / $CLAUDE_CONFIG_DIR/.claude.json)
// ---------------------------------------------------------------------------

test("Claude trust updates hasTrustDialogAccepted=true while preserving all unrelated state", async () => {
  const f = await createWorktreeFixture();
  try {
    await mkdir(f.claudeConfigDir, { recursive: true });
    const claudeFile = join(f.claudeConfigDir, ".claude.json");
    const realWt = realpathSync.native(f.worktree);
    const initial = {
      numStartups: 42,
      oauthAccount: { accountUuid: "keep-secret-uuid" },
      projects: {
        [realWt]: {
          allowedTools: ["Read", "Edit"],
          hasTrustDialogAccepted: false,
          lastCost: 1.23,
        },
        "/unrelated/project": {
          hasTrustDialogAccepted: false,
          mcpServers: { demo: { command: "echo" } },
        },
      },
    };
    await writeFile(claudeFile, JSON.stringify(initial, null, 2) + "\n", { mode: 0o600 });

    const res = await ensureWorkspaceTrust(f.worktree, "claude", {
      homeDir: f.home,
      claudeConfigDir: f.claudeConfigDir,
    });
    assert.equal(res.harness, "claude");
    assert.equal(res.status, "updated");

    const parsed = JSON.parse(await readFile(claudeFile, "utf8"));
    assert.equal(parsed.numStartups, 42);
    assert.deepEqual(parsed.oauthAccount, { accountUuid: "keep-secret-uuid" });
    assert.equal(parsed.projects[realWt].hasTrustDialogAccepted, true);
    assert.deepEqual(parsed.projects[realWt].allowedTools, ["Read", "Edit"]);
    assert.equal(parsed.projects[realWt].lastCost, 1.23);
    assert.equal(parsed.projects["/unrelated/project"].hasTrustDialogAccepted, false);
    const realMain = realpathSync.native(f.mainRepo);
    assert.equal(parsed.projects[realMain].hasTrustDialogAccepted, true);
    if (process.platform !== "win32") {
      assert.equal((await lstat(claudeFile)).mode & 0o777, 0o600);
    }

    // Idempotent second call must not rewrite the file.
    const before = await lstat(claudeFile, { bigint: true });
    const res2 = await ensureWorkspaceTrust(f.worktree, "claude", {
      homeDir: f.home,
      claudeConfigDir: f.claudeConfigDir,
    });
    assert.equal(res2.status, "trusted");
    const after = await lstat(claudeFile, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
  } finally {
    await f.cleanup();
  }
});

test("Claude trust refuses to overwrite corrupt JSON, non-object projects, or symlinked config", async () => {
  const f = await createWorktreeFixture();
  try {
    await mkdir(f.claudeConfigDir, { recursive: true });
    const claudeFile = join(f.claudeConfigDir, ".claude.json");

    for (const bad of ["{ broken json", "[]", JSON.stringify({ projects: "not-an-object" })]) {
      await writeFile(claudeFile, bad, "utf8");
      const res = await ensureWorkspaceTrust(f.worktree, "claude", {
        homeDir: f.home,
        claudeConfigDir: f.claudeConfigDir,
      });
      assert.equal(res.status, "unavailable");
      assert.equal(await readFile(claudeFile, "utf8"), bad);
    }

    // Symlink target must never be overwritten.
    const victim = join(f.root, "victim.json");
    await writeFile(victim, '{"untouched":true}\n', "utf8");
    await rm(claudeFile, { force: true });
    await symlink(victim, claudeFile);
    const symRes = await ensureWorkspaceTrust(f.worktree, "claude", {
      homeDir: f.home,
      claudeConfigDir: f.claudeConfigDir,
    });
    assert.equal(symRes.status, "unavailable");
    assert.equal(await readFile(victim, "utf8"), '{"untouched":true}\n');
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. Gemini CLI Workspace Trust (~/.gemini/trustedFolders.json)
// ---------------------------------------------------------------------------

test("Gemini trust seeds TRUST_FOLDER, honors ancestor trust, and preserves explicit DO_NOT_TRUST", async () => {
  const f = await createWorktreeFixture();
  try {
    const res = await ensureWorkspaceTrust(f.worktree, "gemini", {
      homeDir: f.home,
      geminiTrustedFoldersPath: f.geminiTrustedPath,
    });
    assert.equal(res.harness, "gemini");
    assert.equal(res.status, "updated");

    const parsed = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
    const realWt = realpathSync.native(f.worktree);
    assert.equal(parsed[realWt], "TRUST_FOLDER");

    // Ancestor TRUST_FOLDER covers child directory without writing again.
    const childDir = join(f.worktree, "nested", "deep");
    await mkdir(childDir, { recursive: true });
    const before = await lstat(f.geminiTrustedPath, { bigint: true });
    const childRes = await ensureWorkspaceTrust(childDir, "gemini", {
      homeDir: f.home,
      geminiTrustedFoldersPath: f.geminiTrustedPath,
    });
    assert.equal(childRes.status, "trusted");
    const after = await lstat(f.geminiTrustedPath, { bigint: true });
    assert.equal(after.ino, before.ino);

    // Explicit DO_NOT_TRUST on a more specific subdir must be preserved.
    const blockedDir = join(f.worktree, "secret-untrusted");
    await mkdir(blockedDir, { recursive: true });
    const realBlocked = realpathSync.native(blockedDir);
    const withDeny = { ...parsed, [realBlocked]: "DO_NOT_TRUST" };
    await writeFile(f.geminiTrustedPath, JSON.stringify(withDeny, null, 2) + "\n", "utf8");
    const denyRes = await ensureWorkspaceTrust(blockedDir, "gemini", {
      homeDir: f.home,
      geminiTrustedFoldersPath: f.geminiTrustedPath,
    });
    assert.equal(denyRes.status, "untrusted");
    const afterDeny = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
    assert.equal(afterDeny[realBlocked], "DO_NOT_TRUST");
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Shell Command Analyzer (Exact HRP `agents send --raw` launch patterns)
// ---------------------------------------------------------------------------

test("analyzeShellCommandForTrust parses cd + export + codex/claude/gemini, wrappers, subshells, vars, and flags", () => {
  const baseCwd = resolve("/Users/dev/base");
  const homeDir = resolve("/Users/dev");

  // Exact t560 failure pattern from live session.
  const t560 = analyzeShellCommandForTrust(
    `cd /Users/dev/worktrees/partyos-motion-dev1 && export CARGO_TARGET_DIR=/tmp/target && codex 'implement motion'`,
    baseCwd,
    { homeDir },
  );
  assert.equal(t560.finalCwd, resolve("/Users/dev/worktrees/partyos-motion-dev1"));
  assert.deepEqual(
    t560.launches.map((l) => [l.harness, l.cwd]),
    [["codex", resolve("/Users/dev/worktrees/partyos-motion-dev1")]],
  );

  // Quoted paths with spaces + ~ expansion + shell variable assignment.
  const quoted = analyzeShellCommandForTrust(
    `WT="~/my projects/wt 1"; cd "$WT" && CLAUDE_CONFIG_DIR=/tmp/c-cfg claude --add-dir "/tmp/extra dir" "fix bug"`,
    baseCwd,
    { homeDir },
  );
  assert.equal(quoted.finalCwd, resolve(homeDir, "my projects/wt 1"));
  assert.deepEqual(
    quoted.launches.map((l) => [l.harness, l.cwd, l.env.CLAUDE_CONFIG_DIR]),
    [
      ["claude", resolve(homeDir, "my projects/wt 1"), "/tmp/c-cfg"],
      ["claude", resolve("/tmp/extra dir"), "/tmp/c-cfg"],
    ],
  );

  // Subshell restores outer cwd, inline CODEX_HOME + -C override, wrappers, nested bash -lc, npx.
  const complex = analyzeShellCommandForTrust(
    [
      `(cd /tmp/sub-a && CODEX_HOME=/tmp/ch env caffeinate -i codex -C /tmp/override-c "go")`,
      `bash -lc 'cd /tmp/nested-g && gemini --include-directories /tmp/inc1,/tmp/inc2'`,
      `npx -y @anthropic-ai/claude-code`,
    ].join(" && "),
    baseCwd,
    { homeDir },
  );
  assert.equal(complex.finalCwd, baseCwd);
  assert.deepEqual(
    complex.launches.map((l) => [l.harness, l.cwd, l.env.CODEX_HOME ?? null]),
    [
      ["codex", resolve("/tmp/override-c"), "/tmp/ch"],
      ["gemini", resolve("/tmp/nested-g"), null],
      ["gemini", resolve("/tmp/inc1"), null],
      ["gemini", resolve("/tmp/inc2"), null],
      ["claude", baseCwd, null],
    ],
  );

  // Version/help probes & non-launch commands must produce zero launches.
  const probes = analyzeShellCommandForTrust(
    `codex --version && claude --help && command -v gemini && echo "cd /x && codex"`,
    baseCwd,
    { homeDir },
  );
  assert.deepEqual(probes.launches, []);
});

test("prepareShellCommandTrust seeds trust configs for shell commands targeting worktrees", async () => {
  const f = await createWorktreeFixture();
  try {
    const cmd = `cd "${f.worktree}" && export CARGO_TARGET_DIR=/tmp/t && codex 'run'`;
    const plan = await prepareShellCommandTrust(cmd, f.home, {
      homeDir: f.home,
      env: {
        CODEX_HOME: f.codexHome,
        CLAUDE_CONFIG_DIR: f.claudeConfigDir,
        GEMINI_CLI_TRUSTED_FOLDERS_PATH: f.geminiTrustedPath,
      },
    });
    assert.equal(plan.launches.length, 1);
    const toml = await readFile(join(f.codexHome, "config.toml"), "utf8");
    const realMain = realpathSync.native(f.mainRepo);
    const realWt = realpathSync.native(f.worktree);
    assert.ok(toml.includes(tomlHeader(realWt)));
    assert.ok(toml.includes(tomlHeader(realMain)));
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Host terminal.send (shell branch) + HcAdapter.spawnTerminal integration
// ---------------------------------------------------------------------------

test("Host terminal.send pre-trusts worktree + main repo BEFORE hc.sendShell runs (one-shot and two-step cd)", async () => {
  const f = await createWorktreeFixture();
  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevGemini = process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH;
  process.env.CODEX_HOME = f.codexHome;
  process.env.CLAUDE_CONFIG_DIR = f.claudeConfigDir;
  process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = f.geminiTrustedPath;
  try {
    const events: string[] = [];
    const shellAgent = {
      key: "dev1/hc:t560",
      deviceId: "dev1",
      source: "hc" as const,
      localId: "t560",
      harness: "zsh",
      isShell: true,
      exitedToShell: false,
      status: "idle" as const,
      cwd: f.home,
    };
    const terminals = new Map<string, { address: string; cwd: string }>([
      ["t560", { address: "t560", cwd: f.home }],
    ]);

    const host = new Host({
      config: { deviceId: "dev1", name: "dev1", token: "tok", server: "ws://127.0.0.1:1" },
      log: () => {},
    });
    const h = host as any;
    h.writable = () => {};
    h.resolve = () => shellAgent;
    h.sessionRestorer = { preferExplicitInput: () => {}, stop: () => {} };
    h.waking = new Set();
    h.uniflo = { getSessionCausalWatermark: () => null, stop: () => {} };
    h.lastSendAtByAgent = new Map();
    h.portal = { observeSubmittedCommand: () => {}, stop: () => {} };
    h.bumpForegroundGen = () => {};
    h.note = () => {};
    h.enqueueSerializedTask = async (_a: unknown, _t: string, fn: () => Promise<unknown>) => fn();
    h.hc = {
      terminals,
      list: async () => [],
      stop: () => {},
      sendShell: async (_addr: string, text: string, enter = true) => {
        if (!enter) {
          events.push(`draft:${text}`);
          return;
        }
        // Verify trust files ALREADY exist on disk at the exact instant sendShell is invoked!
        if (text.includes("codex")) {
          const toml = await readFile(join(f.codexHome, "config.toml"), "utf8");
          assert.ok(toml.includes(tomlHeader(realpathSync.native(f.worktree))), "codex worktree must be trusted BEFORE sendShell");
          assert.ok(toml.includes(tomlHeader(realpathSync.native(f.mainRepo))), "codex main repo must be trusted BEFORE sendShell");
          events.push("codex_sent_after_trust");
        } else if (text.includes("claude")) {
          const parsed = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
          assert.equal(parsed.projects[realpathSync.native(f.worktree)]?.hasTrustDialogAccepted, true);
          events.push("claude_sent_after_trust");
        } else if (text.includes("gemini")) {
          const parsed = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
          assert.equal(parsed[realpathSync.native(f.worktree)], "TRUST_FOLDER");
          events.push("gemini_sent_after_trust");
        } else {
          events.push(`shell:${text}`);
        }
      },
    };
    const sendHandler = h.handlers["terminal.send"] as (p: any, from: string) => Promise<any>;

    // A. Draft-only (enter: false) must NOT mutate trust files prematurely.
    await sendHandler({ agent: shellAgent.key, text: `cd "${f.worktree}" && codex 'draft'`, enter: false }, "local");
    await assert.rejects(() => lstat(join(f.codexHome, "config.toml")));
    assert.ok(events.some((e) => e.startsWith("draft:")));

    // B. One-shot `cd <worktree> && codex ...`
    await sendHandler({ agent: shellAgent.key, text: `cd "${f.worktree}" && export FOO=1 && codex 'go'` }, "local");
    assert.ok(events.includes("codex_sent_after_trust"));

    // C. Two-step: `cd <worktree>` then `claude 'go'` (even when hc.terminals cwd hasn't polled yet!)
    const wt2 = join(f.root, "worktrees", "two-step-wt");
    await mkdir(wt2, { recursive: true });
    await sendHandler({ agent: shellAgent.key, text: `cd "${wt2}"` }, "local");
    h.hc.sendShell = async (_addr: string, text: string) => {
      if (text.includes("claude")) {
        const parsed = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
        assert.equal(
          parsed.projects[realpathSync.native(wt2)]?.hasTrustDialogAccepted,
          true,
          "two-step cd then claude must pre-trust the directory tracked from step 1",
        );
        events.push("two_step_claude_trusted");
      } else if (text.includes("gemini")) {
        const parsed = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
        assert.equal(parsed[realpathSync.native(wt2)], "TRUST_FOLDER");
        events.push("two_step_gemini_trusted");
      }
    };
    await sendHandler({ agent: shellAgent.key, text: "claude 'run task'" }, "local");
    await sendHandler({ agent: shellAgent.key, text: "gemini" }, "local");
    assert.ok(events.includes("two_step_claude_trusted"));
    assert.ok(events.includes("two_step_gemini_trusted"));
    host.stop();
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevGemini === undefined) delete process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH;
    else process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = prevGemini;
    await f.cleanup();
  }
});

test("HcAdapter.spawnTerminal and HerdrApp.create pre-trust Claude and Gemini folders before spawning", async () => {
  const f = await createWorktreeFixture();
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevGemini = process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH;
  process.env.CLAUDE_CONFIG_DIR = f.claudeConfigDir;
  process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = f.geminiTrustedPath;
  try {
    const adapter = new HcAdapter(join(f.root, "missing-hc"));
    let spawnCount = 0;
    Object.assign(adapter, {
      oneShot: async (method: string) => {
        assert.equal(method, "terminal.run");
        spawnCount += 1;
        if (spawnCount === 1) {
          const parsed = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
          assert.equal(parsed.projects[realpathSync.native(f.worktree)]?.hasTrustDialogAccepted, true);
        } else {
          const parsed = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
          assert.equal(parsed[realpathSync.native(f.worktree)], "TRUST_FOLDER");
        }
        return { result: { address: `t${spawnCount}` } };
      },
    });

    await adapter.spawnTerminal(["claude"], f.worktree, {
      CLAUDE_CONFIG_DIR: f.claudeConfigDir,
      HOME: f.home,
    });
    await adapter.spawnTerminal(["gemini"], f.worktree, {
      GEMINI_CLI_TRUSTED_FOLDERS_PATH: f.geminiTrustedPath,
      HOME: f.home,
    });
    assert.equal(spawnCount, 2);

    // HerdrApp.create must also pre-trust Claude and Gemini before invoking the desktop binary.
    const appDir = join(f.root, "app-create-wt");
    await mkdir(appDir, { recursive: true });
    const app = new HerdrApp(join(f.root, "missing-app"));
    await assert.rejects(() => app.create({ launcher: "claude", folder: appDir }), NoDesktopApp);
    await assert.rejects(() => app.create({ launcher: "gemini", folder: appDir }), NoDesktopApp);
    const claudeCfg = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
    const geminiCfg = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
    assert.equal(claudeCfg.projects[realpathSync.native(appDir)]?.hasTrustDialogAccepted, true);
    assert.equal(geminiCfg[realpathSync.native(appDir)], "TRUST_FOLDER");
  } finally {
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevGemini === undefined) delete process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH;
    else process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH = prevGemini;
    await f.cleanup();
  }
});

test("ensureWorkspaceTrustForCommand handles codex -C, claude --add-dir, and gemini --include-directories", async () => {
  const f = await createWorktreeFixture();
  try {
    const extraDir = join(f.root, "extra-dir");
    await mkdir(extraDir, { recursive: true });

    await ensureWorkspaceTrustForCommand(f.home, ["codex", "-C", f.worktree, "hi"], {
      CODEX_HOME: f.codexHome,
      HOME: f.home,
    });
    const toml = await readFile(join(f.codexHome, "config.toml"), "utf8");
    assert.ok(toml.includes(tomlHeader(realpathSync.native(f.worktree))));
    assert.ok(toml.includes(tomlHeader(realpathSync.native(f.mainRepo))));

    await ensureWorkspaceTrustForCommand(f.worktree, ["claude", "--add-dir", extraDir], {
      CLAUDE_CONFIG_DIR: f.claudeConfigDir,
      HOME: f.home,
    });
    const claudeCfg = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
    assert.equal(claudeCfg.projects[realpathSync.native(f.worktree)]?.hasTrustDialogAccepted, true);
    assert.equal(claudeCfg.projects[realpathSync.native(extraDir)]?.hasTrustDialogAccepted, true);

    await ensureWorkspaceTrustForCommand(f.worktree, ["gemini", `--include-directories=${extraDir}`], {
      GEMINI_CLI_TRUSTED_FOLDERS_PATH: f.geminiTrustedPath,
      HOME: f.home,
    });
    const geminiCfg = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
    assert.equal(geminiCfg[realpathSync.native(f.worktree)], "TRUST_FOLDER");
    assert.equal(geminiCfg[realpathSync.native(extraDir)], "TRUST_FOLDER");
  } finally {
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Destructive Concurrency & Multi-Process Storm Stress Tests
// ---------------------------------------------------------------------------

test("20-pane concurrent storm preserves every worktree across Codex, Claude, and Gemini with zero debris", async () => {
  const f = await createWorktreeFixture("hp-ws-storm-");
  try {
    const dirs: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const wt = join(f.root, "worktrees", `swarm-worker-${i}`);
      await mkdir(wt, { recursive: true });
      dirs.push(wt);
    }

    const tasks = dirs.flatMap((dir) => [
      ensureWorkspaceTrust(dir, "codex", { homeDir: f.home, codexHome: f.codexHome }),
      ensureWorkspaceTrust(dir, "claude", { homeDir: f.home, claudeConfigDir: f.claudeConfigDir }),
      ensureWorkspaceTrust(dir, "gemini", { homeDir: f.home, geminiTrustedFoldersPath: f.geminiTrustedPath }),
    ]);
    const results = await Promise.all(tasks);
    assert.equal(results.length, 60);
    for (const r of results) {
      assert.ok(r.status === "updated" || r.status === "trusted", `unexpected status ${JSON.stringify(r)}`);
    }

    const toml = await readFile(join(f.codexHome, "config.toml"), "utf8");
    const claudeCfg = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
    const geminiCfg = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));

    for (const dir of dirs) {
      const real = realpathSync.native(dir);
      assert.ok(toml.includes(tomlHeader(real)), `missing codex entry for ${real}`);
      assert.equal(claudeCfg.projects[real]?.hasTrustDialogAccepted, true, `missing claude entry for ${real}`);
      assert.equal(geminiCfg[real], "TRUST_FOLDER", `missing gemini entry for ${real}`);
    }

    // Verify zero leftover .tmp or .project-lock entries in all config directories.
    for (const dir of [f.codexHome, f.claudeConfigDir, join(f.home, ".gemini")]) {
      const entries = await readdir(dir);
      const residue = entries.filter((e) => e.endsWith(".tmp") || e.endsWith(".project-lock"));
      assert.deepEqual(residue, [], `unexpected residue in ${dir}: ${residue.join(", ")}`);
    }
  } finally {
    await f.cleanup();
  }
});

test("real git init + git worktree add trusts BOTH worktree root and main repo root for Codex, Claude, and Gemini", async () => {
  const root = mkdtempSync(join(tmpdir(), "hp-ws-realgit-"));
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const claudeConfigDir = join(home, ".claude-cfg");
  const geminiTrustedPath = join(home, ".gemini", "trustedFolders.json");
  const repo = join(root, "main-repo");
  const wt = join(root, "worktrees", "wt-alpha");
  try {
    await mkdir(home, { recursive: true });
    await mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-alpha", wt], { cwd: repo });

    const cmd = `cd "${wt}" && codex "hi" && claude "hi" && gemini`;
    await prepareShellCommandTrust(cmd, home, {
      homeDir: home,
      env: {
        HOME: home,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeConfigDir,
        GEMINI_CLI_TRUSTED_FOLDERS_PATH: geminiTrustedPath,
      },
    });

    const realWt = realpathSync.native(wt);
    const realRepo = realpathSync.native(repo);

    const toml = await readFile(join(codexHome, "config.toml"), "utf8");
    assert.ok(toml.includes(tomlHeader(realWt)), "real git worktree must be in Codex config.toml");
    assert.ok(toml.includes(tomlHeader(realRepo)), "real git worktree main repo must be in Codex config.toml");

    const claudeCfg = JSON.parse(await readFile(join(claudeConfigDir, ".claude.json"), "utf8"));
    assert.equal(claudeCfg.projects[realWt]?.hasTrustDialogAccepted, true);
    assert.equal(claudeCfg.projects[realRepo]?.hasTrustDialogAccepted, true);

    const geminiCfg = JSON.parse(await readFile(geminiTrustedPath, "utf8"));
    assert.equal(geminiCfg[realWt], "TRUST_FOLDER");
    assert.equal(geminiCfg[realRepo], "TRUST_FOLDER");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("multi-process concurrent writers never corrupt ~/.claude.json or trustedFolders.json", async () => {
  const f = await createWorktreeFixture("hp-ws-mp-");
  try {
    const dirs = await Promise.all(
      Array.from({ length: 4 }, async (_, idx) => {
        const d = join(f.root, `proc-wt-${idx}`);
        await mkdir(d, { recursive: true });
        return d;
      }),
    );

    const moduleUrl = new URL("../src/codexTrust.ts", import.meta.url).href;
    const workerCode = `
      import { ensureWorkspaceTrust } from ${JSON.stringify(moduleUrl)};
      const [dir, homeDir, claudeConfigDir, geminiTrustedPath] = process.argv.slice(1);
      const r1 = await ensureWorkspaceTrust(dir, "claude", { homeDir, claudeConfigDir });
      const r2 = await ensureWorkspaceTrust(dir, "gemini", { homeDir, geminiTrustedPath });
      if ((r1.status !== "updated" && r1.status !== "trusted") || (r2.status !== "updated" && r2.status !== "trusted")) {
        process.exit(1);
      }
    `;

    await Promise.all(
      dirs.map(
        (dir) =>
          new Promise<void>((resolvePromise, rejectPromise) => {
            const child = spawn(
              process.execPath,
              ["--input-type=module", "-e", workerCode, dir, f.home, f.claudeConfigDir, f.geminiTrustedPath],
              { stdio: ["ignore", "pipe", "pipe"] },
            );
            let stderr = "";
            child.stderr.on("data", (chunk) => {
              stderr += String(chunk);
            });
            child.on("exit", (code) => {
              if (code === 0) resolvePromise();
              else rejectPromise(new Error(`worker exited ${code}: ${stderr}`));
            });
          }),
      ),
    );

    const claudeCfg = JSON.parse(await readFile(join(f.claudeConfigDir, ".claude.json"), "utf8"));
    const geminiCfg = JSON.parse(await readFile(f.geminiTrustedPath, "utf8"));
    for (const d of dirs) {
      const real = realpathSync.native(d);
      assert.equal(claudeCfg.projects[real]?.hasTrustDialogAccepted, true);
      assert.equal(geminiCfg[real], "TRUST_FOLDER");
    }
  } finally {
    await f.cleanup();
  }
});
