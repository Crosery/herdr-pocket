import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  clearPortProbeCacheForTest,
  computeLsofCooldownMs,
  defaultListListeners,
  defaultListProcessParents,
  defaultProbeHttp,
  getLsofCooldownStateForTest,
  getPortProbeCacheSizeForTest,
  isDetachedOrphanLineage,
  isLoopbackHost,
  isLsofInCooldown,
  isScratchTempDir,
  listLinuxProcCwds,
  listLinuxProcEnvMarkers,
  listLinuxProcListeners,
  NON_HTTP_PORTS,
  parseDarwinNetstatListeners,
  parseLsofListeners,
  parseProcEnviron,
  parseProcNetTcp,
  parsePsEnvMarkers,
  parsePsEtimeSeconds,
  parsePsProcesses,
  PROBE_CACHE_MAX_ENTRIES,
  recordLsofSuccess,
  recordLsofTimeout,
  resetPortScannerCooldownForTest,
  scanAgentListeningPorts,
  stopAgentListeningPort,
  validateAndParseLsofListenersExit1,
  validateLsofCwdsExit1,
  type PortTerminalRef,
  type ProcessInfo,
  type RawListener,
} from "../src/ports.ts";

function makeAgent(id: string, cwd: string, overrides: Partial<Agent> = {}): Agent {
  return {
    key: `h1/hc:${id}`,
    deviceId: "h1",
    source: "hc",
    localId: id,
    harness: "antigravity",
    title: `Agent ${id}`,
    where: id,
    cwd,
    status: "working",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

beforeEach(() => {
  clearPortProbeCacheForTest();
  resetPortScannerCooldownForTest();
});

describe("Tier 2: Environment Marker Provenance & Foreign-Terminal Hard Veto", () => {
  test("vetoes foreign-terminal :4173 栖枝 across every external terminal/IDE marker even in same verified repo", async () => {
    const repo = "/work/qizhi-app";
    const agent = makeAgent("t1", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 1000, cwd: repo, tty: "ttys005" }],
    ]);

    const foreignCases: Array<[number, number, Record<string, string>]> = [
      [5001, 4173, { ITERM_SESSION_ID: "w0t0p0:abc" }],
      [5002, 4174, { TERM_SESSION_ID: "apple-term-1" }],
      [5003, 4175, { VSCODE_PID: "9100" }],
      [5004, 4176, { VSCODE_IPC_HOOK_CLI: "/tmp/vscode-ipc.sock" }],
      [5005, 4177, { KITTY_WINDOW_ID: "7" }],
      [5006, 4178, { WEZTERM_PANE: "3" }],
      [5007, 4179, { ALACRITTY_SOCKET: "/tmp/alacritty.sock" }],
      [5008, 4180, { GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app/Contents/Resources/ghostty" }],
      [5009, 4181, { ORCA_PTY_ID: "pty-99" }],
      [5010, 4182, { ORCA_WORKSPACE_ID: "ws-42" }],
      [5011, 4183, { __CFBundleIdentifier: "com.apple.Terminal" }],
      [5012, 4184, { __CFBundleIdentifier: "com.todesktop.230313mzl4w4u92" }], // Cursor
      [5013, 4185, { HC_TERMINAL_ID: "t-closed-dead" }], // Closed Herdr terminal!
    ];

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh", pgid: 1000, tty: "ttys005" }],
      ...foreignCases.map(([pid]): [number, ProcessInfo] => [pid, { ppid: 1, name: "node", tty: "??" }]),
    ]);
    const listeners: RawListener[] = foreignCases.map(([pid, port]) => ({
      pid,
      processName: "node",
      host: "127.0.0.1",
      port,
    }));
    const envMap = new Map<number, Record<string, string>>(
      foreignCases.map(([pid, _port, env]) => [pid, env]),
    );
    const cwdMap = new Map<number, string>(foreignCases.map(([pid]) => [pid, repo]));

    const mapped = await scanAgentListeningPorts([agent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessEnvMarkers: async () => envMap,
      listProcessCwds: async () => cwdMap,
      isProjectRoot: (d) => d === repo,
      hasGitDir: (d) => d === repo,
      probeHttp: async () => ({ protocol: "http", title: "栖枝" }),
    });

    assert.equal(mapped.get(agent.key), undefined, "none of the foreign or dead-Herdr servers may leak onto the live agent");
  });

  test("attributes reparented sub-PTY dev servers 1:1 via HC_TERMINAL_ID / HERDR_TERMINAL / HC_TERMINAL / HERDR_PANE without setting source=cwd", async () => {
    const repo = "/work/herdr-pocket";
    const a1 = makeAgent("t1hm", repo);
    const a2 = makeAgent("t2cb", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1hm", { address: "t1hm", pid: 1000, cwd: repo, tty: "ttys005" }],
      ["t2cb", { address: "t2cb", pid: 2000, cwd: repo, tty: "ttys006" }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh", pgid: 1000, tty: "ttys005" }],
      [2000, { ppid: 1, name: "zsh", pgid: 2000, tty: "ttys006" }],
      [20770, { ppid: 1, name: "bash", tty: "ttys030" }],
      [20794, { ppid: 20770, name: "node", tty: "ttys030" }], // reparented sub-PTY carrying HC_TERMINAL_ID=t1hm
      [20795, { ppid: 1, name: "python3", tty: "??" }], // HERDR_TERMINAL=t1hm + inherited Ghostty bundle id
      [20796, { ppid: 1, name: "node", tty: "??" }], // HC_TERMINAL=t2cb
      [20797, { ppid: 1, name: "node", tty: "??" }], // HERDR_PANE=t2cb
    ]);
    const listeners: RawListener[] = [
      { pid: 20794, processName: "node", host: "127.0.0.1", port: 14327 },
      { pid: 20795, processName: "python3", host: "127.0.0.1", port: 14328 },
      { pid: 20796, processName: "node", host: "127.0.0.1", port: 14329 },
      { pid: 20797, processName: "node", host: "127.0.0.1", port: 14330 },
    ];
    const envMap = new Map<number, Record<string, string>>([
      [20794, { HC_TERMINAL_ID: "t1hm", __CFBundleIdentifier: "dev.example.herdrpocket.desktop" }],
      [20795, { HERDR_TERMINAL: "t1hm", __CFBundleIdentifier: "com.mitchellh.ghostty" }],
      [20796, { HC_TERMINAL: "t2cb" }],
      [20797, { HERDR_PANE: "t2cb" }],
    ]);

    const mapped = await scanAgentListeningPorts([a1, a2], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessEnvMarkers: async () => envMap,
      probeHttp: async () => ({ protocol: "http", title: "Dev" }),
    });

    const p1 = mapped.get(a1.key) ?? [];
    const p2 = mapped.get(a2.key) ?? [];
    assert.deepEqual(
      p1.map((p) => p.port),
      [14327, 14328],
    );
    assert.deepEqual(
      p2.map((p) => p.port),
      [14329, 14330],
    );
    for (const p of [...p1, ...p2]) {
      assert.equal("source" in p, false, "direct env-provenance match must omit optional source field");
    }
  });

  test("parsePsEnvMarkers and parseProcEnviron extract ONLY allowlisted keys and drop all secrets", () => {
    const psOut = [
      " 20794 /usr/bin/node vite OPENAI_API_KEY=sk-secret-123 AWS_SECRET_ACCESS_KEY=aws-secret HC_TERMINAL_ID=t1hm ORCA_PTY_ID=p9 __CFBundleIdentifier=com.apple.Terminal",
      " 20795 /usr/bin/node app GITHUB_TOKEN=ghp_12345 DATABASE_URL=postgres://user:pass@localhost/db ITERM_SESSION_ID=w0t0p0:xyz",
    ].join("\n");
    const parsed = parsePsEnvMarkers(psOut, new Set([20794, 20795]));
    assert.deepEqual(parsed.get(20794), {
      HC_TERMINAL_ID: "t1hm",
      ORCA_PTY_ID: "p9",
      __CFBundleIdentifier: "com.apple.Terminal",
    });
    assert.deepEqual(parsed.get(20795), {
      ITERM_SESSION_ID: "w0t0p0:xyz",
    });
    const serialized = JSON.stringify([...parsed.entries()]);
    assert.equal(serialized.includes("sk-secret"), false);
    assert.equal(serialized.includes("aws-secret"), false);
    assert.equal(serialized.includes("ghp_12345"), false);
    assert.equal(serialized.includes("postgres://"), false);

    const procEnv = parseProcEnviron(
      Buffer.from("SECRET_TOKEN=nope\0HC_TERMINAL_ID=t9\0GHOSTTY_RESOURCES_DIR=/opt/ghostty\0ANTHROPIC_API_KEY=secret\0"),
    );
    assert.deepEqual(procEnv, {
      HC_TERMINAL_ID: "t9",
      GHOSTTY_RESOURCES_DIR: "/opt/ghostty",
    });
  });
});

describe("Tier 3 & Pre-filter: Controlling TTY / PGID Lineage, Foreign-TTY Hard Veto, & Truncated Names", () => {
  test("attributes matching TTY/PGID 1:1 and hard-vetoes foreign TTY even when env is scrubbed", async () => {
    const repo = "/work/demo";
    const agent = makeAgent("t1", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 1000, cwd: repo }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh", pgid: 1000, tty: "ttys012" }],
      [4001, { ppid: 1, name: "node", pgid: 4001, tty: "ttys012" }], // same TTY -> Tier 3 match
      [4002, { ppid: 1, name: "python3", pgid: 1000, tty: "??" }], // same PGID -> Tier 3 match
      [4003, { ppid: 1, name: "node", pgid: 4003, tty: "ttys099" }], // foreign TTY -> HARD VETO
    ]);
    const listeners: RawListener[] = [
      { pid: 4001, processName: "node", host: "127.0.0.1", port: 3001 },
      { pid: 4002, processName: "python3", host: "127.0.0.1", port: 3002 },
      { pid: 4003, processName: "node", host: "127.0.0.1", port: 4173 },
    ];

    const mapped = await scanAgentListeningPorts([agent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessCwds: async () => new Map([[4003, repo]]),
      isProjectRoot: (d) => d === repo,
      hasGitDir: (d) => d === repo,
      probeHttp: async () => ({ protocol: "http", title: "App" }),
    });

    const entries = mapped.get(agent.key) ?? [];
    assert.deepEqual(
      entries.map((e) => e.port),
      [3001, 3002],
    );
    assert.equal(entries.some((e) => e.port === 4173), false, "foreign controlling TTY must veto CWD fallback");
    for (const e of entries) {
      assert.equal("source" in e, false);
    }
  });

  test("excludes truncated lsof process names via full ps comm & foreign GUI app ancestors", async () => {
    const repo = "/work/demo";
    const agent = makeAgent("t1", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 1000, cwd: repo }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [6001, { ppid: 1000, name: "ControlCenter", commPath: "/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter" }],
      [6002, { ppid: 1000, name: "Antigravity", commPath: "/usr/local/bin/antigravity" }],
      [6003, { ppid: 1, name: "Cursor", commPath: "/Applications/Cursor.app/Contents/MacOS/Cursor" }],
      [6004, { ppid: 6003, name: "node" }], // child of Cursor -> foreign app ancestor veto
      [6005, { ppid: 1, name: "Orca", commPath: "/Applications/Orca.app/Contents/MacOS/Orca" }],
      [6006, { ppid: 6005, name: "vite" }], // child of Orca -> foreign app ancestor veto
    ]);
    const listeners: RawListener[] = [
      { pid: 6001, processName: "ControlCe", host: "127.0.0.1", port: 5000 },
      { pid: 6002, processName: "Antigravi", host: "127.0.0.1", port: 5001 },
      { pid: 6004, processName: "node", host: "127.0.0.1", port: 4173 },
      { pid: 6006, processName: "vite", host: "127.0.0.1", port: 4174 },
    ];

    const mapped = await scanAgentListeningPorts([agent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessCwds: async () => new Map([[6004, repo], [6006, repo]]),
      isProjectRoot: (d) => d === repo,
      hasGitDir: (d) => d === repo,
      probeHttp: async () => ({ protocol: "http" }),
    });

    assert.equal(mapped.get(agent.key), undefined);
  });
});

describe("Tier 4: Strictly Fenced Orphan-Daemon CWD Fallback", () => {
  test("isDetachedOrphanLineage permits pid->1 and same-binary master/worker, and rejects shells/IDEs/cross-binary/cycles", () => {
    const procs = new Map<number, ProcessInfo>([
      [10, { ppid: 1, name: "node", tty: "??" }],
      [11, { ppid: 1, name: "nginx", tty: "??" }],
      [12, { ppid: 11, name: "nginx", tty: "??" }], // same-binary master/worker
      [20, { ppid: 1, name: "zsh", tty: "??" }],
      [21, { ppid: 20, name: "node", tty: "??" }], // live shell parent
      [30, { ppid: 1, name: "node", tty: "??" }],
      [31, { ppid: 30, name: "vite", tty: "??" }], // cross-binary node parent
      [40, { ppid: 1, name: "Electron", tty: "??" }],
      [41, { ppid: 40, name: "node", tty: "??" }], // Electron parent
      [50, { ppid: 1, name: "tmux", tty: "??" }],
      [51, { ppid: 50, name: "python3", tty: "??" }], // tmux parent
      [60, { ppid: 1, name: "node", tty: "ttys009" }], // real TTY
      [70, { ppid: 71, name: "nginx", tty: "??" }],
      [71, { ppid: 70, name: "nginx", tty: "??" }], // cycle
      [80, { ppid: 9999, name: "nginx", tty: "??" }], // missing parent
    ]);

    assert.equal(isDetachedOrphanLineage(10, "node", procs), true);
    assert.equal(isDetachedOrphanLineage(11, "nginx", procs), true);
    assert.equal(isDetachedOrphanLineage(12, "nginx", procs), true);

    assert.equal(isDetachedOrphanLineage(21, "node", procs), false, "live shell parent must be rejected");
    assert.equal(isDetachedOrphanLineage(31, "vite", procs), false, "cross-binary node parent must be rejected");
    assert.equal(isDetachedOrphanLineage(41, "node", procs), false, "Electron parent must be rejected");
    assert.equal(isDetachedOrphanLineage(51, "python3", procs), false, "tmux parent must be rejected");
    assert.equal(isDetachedOrphanLineage(60, "node", procs), false, "real TTY must be rejected");
    assert.equal(isDetachedOrphanLineage(70, "nginx", procs), false, "ppid cycle must be rejected");
    assert.equal(isDetachedOrphanLineage(80, "nginx", procs), false, "missing parent must fail closed");
    assert.equal(isDetachedOrphanLineage(999, "node", procs), false, "unknown pid must fail closed");
  });

  test("rejects /private/tmp/test_analy and non-project scratch dirs even on exact CWD match", async () => {
    assert.equal(isScratchTempDir("/private/tmp/test_analy", () => false), true);
    assert.equal(isScratchTempDir("/tmp/test_analy", () => false), true);
    assert.equal(isScratchTempDir("/var/folders/ab/cd/T/scratch", () => false), true);
    assert.equal(isScratchTempDir("/Users/demo/work_file/tmp", () => false), true);
    assert.equal(isScratchTempDir("/Users/demo/work_file/tmp/sub", () => false), true);
    assert.equal(isScratchTempDir("/work/tmp-project", () => false), false, "real project named tmp-project is not scratch");
    assert.equal(isScratchTempDir("/private/tmp/git-repo", () => true), false, "explicit .git dir under /tmp is allowed");

    const scratchAgent = makeAgent("t-scratch", "/private/tmp/test_analy");
    const nonProjectAgent = makeAgent("t-plain", "/work/plain-dir");
    const terminals = new Map<string, PortTerminalRef>([
      ["t-scratch", { address: "t-scratch", pid: 1000, cwd: "/private/tmp/test_analy" }],
      ["t-plain", { address: "t-plain", pid: 1001, cwd: "/work/plain-dir" }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [1001, { ppid: 1, name: "zsh" }],
      [7001, { ppid: 1, name: "node", tty: "??" }],
      [7002, { ppid: 1, name: "node", tty: "??" }],
    ]);
    const listeners: RawListener[] = [
      { pid: 7001, processName: "node", host: "127.0.0.1", port: 4173 },
      { pid: 7002, processName: "node", host: "127.0.0.1", port: 4174 },
    ];

    const mapped = await scanAgentListeningPorts([scratchAgent, nonProjectAgent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessCwds: async () =>
        new Map([
          [7001, "/private/tmp/test_analy"],
          [7002, "/work/plain-dir"],
        ]),
      // Even if package.json existed in /private/tmp/test_analy (isProjectRoot=true) without .git, scratch gate rejects it!
      isProjectRoot: (d) => d === "/private/tmp/test_analy",
      hasGitDir: () => false,
      probeHttp: async () => ({ protocol: "http", title: "栖枝" }),
    });

    assert.equal(mapped.get(scratchAgent.key), undefined, "/private/tmp/test_analy without .git must NEVER attach :4173 栖枝");
    assert.equal(mapped.get(nonProjectAgent.key), undefined, "exact CWD match without isProjectRoot must NEVER attach");
  });

  test("canonicalizes /tmp vs /private/tmp symlinks via realpath and tags detached match with source=cwd", async () => {
    const base = mkdtempSync(join(tmpdir(), "hp-ports-sym-"));
    try {
      const realRepo = join(base, "real-repo");
      const linkRepo = join(base, "link-repo");
      mkdirSync(join(realRepo, ".git"), { recursive: true });
      symlinkSync(realRepo, linkRepo);

      const agent = makeAgent("t1", linkRepo);
      const terminals = new Map<string, PortTerminalRef>([
        ["t1", { address: "t1", pid: 1000, cwd: linkRepo }],
      ]);
      const procs = new Map<number, ProcessInfo>([
        [1000, { ppid: 1, name: "zsh" }],
        [7100, { ppid: 1, name: "node", tty: "??" }],
      ]);

      const mapped = await scanAgentListeningPorts([agent], terminals, {
        selfPid: 99999,
        listProcessParents: async () => procs,
        listListeners: async () => [{ pid: 7100, processName: "node", host: "127.0.0.1", port: 5173 }],
        listProcessCwds: async () => new Map([[7100, realRepo]]),
        probeHttp: async () => ({ protocol: "http", title: "Symlink App" }),
      });

      const entries = mapped.get(agent.key) ?? [];
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.port, 5173);
      assert.equal(entries[0]!.source, "cwd");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }

    // Also verify injected deps.realpath for /tmp -> /private/tmp mapping cleanly across OSes
    const a2 = makeAgent("t2", "/tmp/my-git-app");
    const t2 = new Map<string, PortTerminalRef>([
      ["t2", { address: "t2", pid: 2000, cwd: "/tmp/my-git-app" }],
    ]);
    const mapped2 = await scanAgentListeningPorts([a2], t2, {
      selfPid: 99999,
      listProcessParents: async () =>
        new Map([
          [2000, { ppid: 1, name: "zsh" }],
          [7200, { ppid: 1, name: "nginx", tty: "??" }],
        ]),
      listListeners: async () => [{ pid: 7200, processName: "nginx", host: "127.0.0.1", port: 8080 }],
      listProcessCwds: async () => new Map([[7200, "/private/tmp/my-git-app"]]),
      realpath: (d) => (d.startsWith("/tmp/") ? `/private${d}` : d),
      isProjectRoot: (d) => d === "/private/tmp/my-git-app",
      hasGitDir: (d) => d === "/private/tmp/my-git-app",
      probeHttp: async () => ({ protocol: "http", title: "Nginx" }),
    });
    assert.equal(mapped2.get(a2.key)?.[0]?.port, 8080);
    assert.equal(mapped2.get(a2.key)?.[0]?.source, "cwd");
  });

  test("zero multi-agent fanout when 2+ agents share the exact same deepest project CWD", async () => {
    const repo = "/work/shared-repo";
    const a1 = makeAgent("t1", repo);
    const a2 = makeAgent("t2", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 1000, cwd: repo }],
      ["t2", { address: "t2", pid: 2000, cwd: repo }],
    ]);
    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [2000, { ppid: 1, name: "zsh" }],
      [8001, { ppid: 1, name: "nginx", tty: "??" }], // ambiguous orphan in shared repo -> ZERO fanout
      [8002, { ppid: 1000, name: "vite" }], // direct child of a1 -> MUST still match a1!
    ]);

    const mapped = await scanAgentListeningPorts([a1, a2], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => [
        { pid: 8001, processName: "nginx", host: "127.0.0.1", port: 8080 },
        { pid: 8002, processName: "vite", host: "127.0.0.1", port: 5173 },
      ],
      listProcessCwds: async () => new Map([[8001, repo]]),
      isProjectRoot: (d) => d === repo,
      hasGitDir: (d) => d === repo,
      probeHttp: async () => ({ protocol: "http" }),
    });

    assert.deepEqual(
      (mapped.get(a1.key) ?? []).map((p) => p.port),
      [5173],
    );
    assert.equal(mapped.get(a2.key), undefined, "ambiguous orphan daemon must not broadcast to both agents");

    // Deepest sub-workspace wins unambiguously (owners.length === 1)
    const rootAgent = makeAgent("t-root", "/work/monorepo");
    const webAgent = makeAgent("t-web", "/work/monorepo/apps/web");
    const deepTerms = new Map<string, PortTerminalRef>([
      ["t-root", { address: "t-root", pid: 3000, cwd: "/work/monorepo" }],
      ["t-web", { address: "t-web", pid: 3001, cwd: "/work/monorepo/apps/web" }],
    ]);
    const deepMapped = await scanAgentListeningPorts([rootAgent, webAgent], deepTerms, {
      selfPid: 99999,
      listProcessParents: async () =>
        new Map([
          [3000, { ppid: 1, name: "zsh" }],
          [3001, { ppid: 1, name: "zsh" }],
          [8500, { ppid: 1, name: "node", tty: "??" }],
        ]),
      listListeners: async () => [{ pid: 8500, processName: "node", host: "127.0.0.1", port: 5174 }],
      listProcessCwds: async () => new Map([[8500, "/work/monorepo/apps/web"]]),
      isProjectRoot: (d) => d === "/work/monorepo" || d === "/work/monorepo/apps/web",
      hasGitDir: (d) => d === "/work/monorepo",
      probeHttp: async () => ({ protocol: "http", title: "Web Subapp" }),
    });
    assert.equal(deepMapped.get(rootAgent.key), undefined);
    assert.equal(deepMapped.get(webAgent.key)?.[0]?.port, 5174);
    assert.equal(deepMapped.get(webAgent.key)?.[0]?.source, "cwd");
  });

  test("start-time guard rejects pre-existing daemons started >5s before terminal creation and accepts newer ones", async () => {
    const repo = "/work/timed-repo";
    const now = 1_750_000_100_000;
    const termCreatedMs = now - 30_000; // terminal created 30s ago
    const agent = makeAgent("t1", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["t1", { address: "t1", pid: 1000, cwd: repo, created_ms: termCreatedMs }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [9001, { ppid: 1, name: "node", tty: "??", etimeSeconds: 36 }], // started 6s BEFORE terminal -> REJECT
      [9002, { ppid: 1, name: "node", tty: "??", etimeSeconds: 34 }], // started 4s before (within 5s grace) -> ALLOW
      [9003, { ppid: 1, name: "node", tty: "??", etimeSeconds: 10 }], // started 20s AFTER terminal -> ALLOW
    ]);

    const mapped = await scanAgentListeningPorts([agent], terminals, {
      selfPid: 99999,
      now: () => now,
      listProcessParents: async () => procs,
      listListeners: async () => [
        { pid: 9001, processName: "node", host: "127.0.0.1", port: 4001 },
        { pid: 9002, processName: "node", host: "127.0.0.1", port: 4002 },
        { pid: 9003, processName: "node", host: "127.0.0.1", port: 4003 },
      ],
      listProcessCwds: async () =>
        new Map([
          [9001, repo],
          [9002, repo],
          [9003, repo],
        ]),
      isProjectRoot: (d) => d === repo,
      hasGitDir: (d) => d === repo,
      probeHttp: async () => ({ protocol: "http" }),
    });

    assert.deepEqual(
      (mapped.get(agent.key) ?? []).map((p) => p.port),
      [4002, 4003],
    );
  });
});

describe("Orca-grade OS Scanners, Circuit Breaker, & Safe HTTP Probing", () => {
  test("parses lsof -F pcnd with socketId, validates exit-1 partial stdout for listeners and CWDs", () => {
    const lsofPcnd = [
      "p4200",
      "cnode",
      "f18",
      "d0x26d24ba70fb3fdbf",
      "n*:5173",
      "f19",
      "d0x969849ac893aad69",
      "n[::1]:5173",
      "f20",
      "d0x1111222233334444",
      "n127.0.0.1:8080",
    ].join("\n");
    const parsed = parseLsofListeners(lsofPcnd);
    assert.deepEqual(parsed, [
      { pid: 4200, processName: "node", host: "127.0.0.1", port: 5173, socketId: "0x26d24ba70fb3fdbf" },
      { pid: 4200, processName: "node", host: "127.0.0.1", port: 8080, socketId: "0x1111222233334444" },
    ]);

    assert.equal(validateAndParseLsofListenersExit1(lsofPcnd)?.length, 2);
    assert.equal(validateAndParseLsofListenersExit1("lsof: WARNING: can't stat()"), null);

    const cwdPartial = "p500\nfcwd\nn/work/app\np501\nfcwd\nn/work/my\\x20app\n";
    const validatedCwds = validateLsofCwdsExit1(cwdPartial, new Set([500, 501, 502]));
    assert.deepEqual(
      validatedCwds,
      new Map([
        [500, "/work/app"],
        [501, "/work/my app"],
      ]),
    );
    assert.equal(validateLsofCwdsExit1(cwdPartial, new Set([500])), null, "unexpected PID outside requested set must fail validation");
    assert.equal(validateLsofCwdsExit1("p500\nf9\nn/work/app\n", new Set([500])), null, "non-cwd fd must fail validation");
    assert.equal(validateLsofCwdsExit1("garbled error output", new Set([500])), null);
  });

  test("parses macOS netstat -alnv -p tcp and -aln -p tcp outputs cleanly", () => {
    const alnv = [
      "Active Internet connections (including servers)",
      "Proto Recv-Q Send-Q  Local Address                                 Foreign Address                               (state)          rxbytes      txbytes  rhiwat  shiwat    pid   epid state  options           gencnt    flags",
      "tcp4       0      0  127.0.0.1.3080                                *.*                                           LISTEN                 0            0  131072  131072  61331      0 00100 00000106 0000000007625491 00000001",
      "tcp6       0      0  *.5173                                        *.*                                           LISTEN                 0            0  131072  131072  61332      0 00100 00000106 0000000007625492 00000001",
      "tcp4       0      0  127.0.0.1.54408                               127.0.0.1.8931                                ESTABLISHED         3472         1156  406784  146988   7210      0 00102 00000100 0000000007628b25 00000081",
    ].join("\n");
    const procs = new Map<number, ProcessInfo>([
      [61331, { ppid: 1, name: "node" }],
      [61332, { ppid: 1, name: "vite" }],
    ]);
    assert.deepEqual(parseDarwinNetstatListeners(alnv, procs), [
      { pid: 61331, processName: "node", host: "127.0.0.1", port: 3080, socketId: "0000000007625491" },
      { pid: 61332, processName: "vite", host: "127.0.0.1", port: 5173, socketId: "0000000007625492" },
    ]);

    const aln = [
      "Active Internet connections (including servers)",
      "Proto Recv-Q Send-Q  Local Address                                 Foreign Address                               (state)",
      "tcp4       0      0  127.0.0.1.4173                                *.*                                           LISTEN",
      "tcp6       0      0  ::1.8080                                      *.*                                           LISTEN",
      "tcp4       0      0  192.0.2.36.443                                198.51.100.4.55555                            ESTABLISHED",
    ].join("\n");
    assert.deepEqual(parseDarwinNetstatListeners(aln), [
      { pid: 0, processName: "proc", host: "127.0.0.1", port: 4173 },
      { pid: 0, processName: "proc", host: "127.0.0.1", port: 8080 },
    ]);
  });

  test("lsof timeout circuit breaker backs off exponentially 30s -> 300s and resets on success", () => {
    assert.equal(computeLsofCooldownMs(0), 0);
    assert.equal(computeLsofCooldownMs(1), 30_000);
    assert.equal(computeLsofCooldownMs(2), 60_000);
    assert.equal(computeLsofCooldownMs(3), 120_000);
    assert.equal(computeLsofCooldownMs(4), 240_000);
    assert.equal(computeLsofCooldownMs(5), 300_000);
    assert.equal(computeLsofCooldownMs(9), 300_000);

    const t0 = 1_000_000;
    assert.equal(isLsofInCooldown(t0), false);
    assert.equal(recordLsofTimeout(t0), 30_000);
    assert.equal(isLsofInCooldown(t0 + 29_999), true);
    assert.equal(isLsofInCooldown(t0 + 30_000), false);
    assert.equal(recordLsofTimeout(t0 + 30_000), 60_000);
    assert.equal(getLsofCooldownStateForTest().consecutiveTimeouts, 2);
    recordLsofSuccess();
    assert.equal(getLsofCooldownStateForTest().consecutiveTimeouts, 0);
    assert.equal(isLsofInCooldown(t0 + 30_001), false);
  });

  test("parses ps 6-column metadata & etime formats cleanly", () => {
    assert.equal(parsePsEtimeSeconds("00:05"), 5);
    assert.equal(parsePsEtimeSeconds("12:34"), 754);
    assert.equal(parsePsEtimeSeconds("01:02:03"), 3723);
    assert.equal(parsePsEtimeSeconds("06-08:56:00"), 6 * 86400 + 8 * 3600 + 56 * 60);
    assert.equal(parsePsEtimeSeconds("invalid"), undefined);

    const psOut = [
      " 1000     1  1000 ttys012      00:42 /bin/zsh",
      " 2000  1000  2000 ??       01-02:03:04 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ].join("\n");
    const parsed = parsePsProcesses(psOut);
    assert.deepEqual(parsed.get(1000), {
      ppid: 1,
      name: "zsh",
      pgid: 1000,
      tty: "ttys012",
      etimeSeconds: 42,
      commPath: "/bin/zsh",
    });
    assert.deepEqual(parsed.get(2000), {
      ppid: 1000,
      name: "Google Chrome",
      pgid: 2000,
      tty: "??",
      etimeSeconds: 86400 + 7384,
      commPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
  });

  test("Linux /proc/net/tcp{,6} + /proc/<pid>/{fd,comm,cwd,environ} fast path parses end-to-end", async () => {
    const tcp4 = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 99001 1 0000000000000000 100 0 0 10 0",
      "   1: 00000000:1F90 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 99002 1 0000000000000000 100 0 0 10 0",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 99003 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    assert.deepEqual(parseProcNetTcp(tcp4, false), [{ host: "127.0.0.1", port: 5173, inode: "99001" }]);
    assert.deepEqual(parseProcNetTcp(tcp6, true), [{ host: "127.0.0.1", port: 3000, inode: "99003" }]);

    const fakeProc = mkdtempSync(join(tmpdir(), "hp-fake-proc-"));
    try {
      mkdirSync(join(fakeProc, "net"), { recursive: true });
      writeFileSync(join(fakeProc, "net", "tcp"), tcp4);
      writeFileSync(join(fakeProc, "net", "tcp6"), tcp6);

      mkdirSync(join(fakeProc, "4321", "fd"), { recursive: true });
      writeFileSync(join(fakeProc, "4321", "comm"), "vite-dev\n");
      writeFileSync(join(fakeProc, "4321", "environ"), "API_KEY=secret\0HC_TERMINAL_ID=t1\0");
      symlinkSync("socket:[99001]", join(fakeProc, "4321", "fd", "21"));
      symlinkSync("socket:[99003]", join(fakeProc, "4321", "fd", "22"));
      symlinkSync("/work/linux-repo", join(fakeProc, "4321", "cwd"));

      const listeners = await listLinuxProcListeners(fakeProc);
      assert.deepEqual(listeners, [
        { pid: 4321, processName: "vite-dev", host: "127.0.0.1", port: 5173, socketId: "99001" },
        { pid: 4321, processName: "vite-dev", host: "127.0.0.1", port: 3000, socketId: "99003" },
      ]);
      assert.deepEqual(await listLinuxProcCwds([4321], fakeProc), new Map([[4321, "/work/linux-repo"]]));
      assert.deepEqual(
        await listLinuxProcEnvMarkers([4321], fakeProc),
        new Map([[4321, { HC_TERMINAL_ID: "t1" }]]),
      );
    } finally {
      rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  test("DB/RPC non-HTTP ports & non-loopback hosts are NEVER probed; same-origin redirect works & cross-origin redirect is blocked", async () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("192.0.2.36"), false);
    assert.equal(isLoopbackHost("198.51.100.5"), false);

    // Verify NON_HTTP_PORTS skip probeHttp completely during scan
    const probedPorts: number[] = [];
    const agent = makeAgent("t1", "/work/app");
    const terminals = new Map<string, PortTerminalRef>([["t1", { address: "t1", pid: 1000 }]]);
    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [1001, { ppid: 1000, name: "node" }],
    ]);
    const dbListeners: RawListener[] = [...NON_HTTP_PORTS].map((port) => ({
      pid: 1001,
      processName: "node",
      host: "127.0.0.1",
      port,
    }));
    dbListeners.push({ pid: 1001, processName: "node", host: "192.0.2.36", port: 8081 });
    dbListeners.push({ pid: 1001, processName: "node", host: "127.0.0.1", port: 5173 });

    const mapped = await scanAgentListeningPorts([agent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => dbListeners,
      probeHttp: async (_h, port) => {
        probedPorts.push(port);
        return { protocol: "http", title: "Vite" };
      },
    });
    assert.deepEqual(probedPorts, [5173], "only loopback non-DB port 5173 should be HTTP probed");
    const entries = mapped.get(agent.key) ?? [];
    for (const dbPort of NON_HTTP_PORTS) {
      assert.equal(entries.find((e) => e.port === dbPort)?.protocol, "tcp");
    }
    assert.equal(entries.find((e) => e.port === 8081)?.protocol, "tcp");

    // Live local HTTP servers testing same-origin redirect vs cross-origin SSRF redirect
    let targetHits = 0;
    const victimServer = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<title>SHOULD NOT BE HIT</title>");
    });
    await new Promise<void>((r) => victimServer.listen(0, "127.0.0.1", () => r()));
    const victimPort = (victimServer.address() as { port: number }).port;

    let sawConnectionClose = false;
    const redirectServer = http.createServer((req, res) => {
      if ((req.headers.connection || "").toLowerCase().includes("close")) sawConnectionClose = true;
      if (req.url === "/") {
        res.writeHead(302, { location: "/step2" });
        res.end();
      } else if (req.url === "/step2") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><head><title>Safe Same-Origin</title></head></html>");
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => redirectServer.listen(0, "127.0.0.1", () => r()));
    const redirectPort = (redirectServer.address() as { port: number }).port;

    const ssrfServer = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${victimPort}/secret` });
      res.end();
    });
    await new Promise<void>((r) => ssrfServer.listen(0, "127.0.0.1", () => r()));
    const ssrfPort = (ssrfServer.address() as { port: number }).port;

    let loopHits = 0;
    const loopServer = http.createServer((_req, res) => {
      loopHits += 1;
      res.writeHead(302, { location: `/hop-${loopHits}` });
      res.end();
    });
    await new Promise<void>((r) => loopServer.listen(0, "127.0.0.1", () => r()));
    const loopPort = (loopServer.address() as { port: number }).port;

    try {
      assert.deepEqual(await defaultProbeHttp("127.0.0.1", 5432), { protocol: "tcp" });
      assert.deepEqual(await defaultProbeHttp("192.0.2.36", redirectPort), { protocol: "tcp" });

      const sameOrigin = await defaultProbeHttp("127.0.0.1", redirectPort);
      assert.deepEqual(sameOrigin, { protocol: "http", title: "Safe Same-Origin" });
      assert.equal(sawConnectionClose, true, "HTTP probe must send Connection: close");

      const crossOrigin = await defaultProbeHttp("127.0.0.1", ssrfPort);
      assert.deepEqual(crossOrigin, { protocol: "http" });
      assert.equal(targetHits, 0, "cross-origin/cross-port redirect MUST NOT be followed");

      const cappedLoop = await defaultProbeHttp("127.0.0.1", loopPort);
      assert.deepEqual(cappedLoop, { protocol: "http" });
      assert.equal(loopHits, 4, "redirect loop must stop strictly after initial request + 3 hops");
    } finally {
      victimServer.close();
      redirectServer.close();
      ssrfServer.close();
      loopServer.close();
    }
  });

  test("live OS smoke test parses current process metadata and non-blocking listeners safely", async () => {
    const procs = await defaultListProcessParents(process.platform);
    const self = procs.get(process.pid);
    assert.ok(self, "defaultListProcessParents must locate current test process");
    assert.ok(self.ppid >= 0);
    if (process.platform !== "win32") {
      assert.ok(typeof self.etimeSeconds === "number" && self.etimeSeconds >= 0);
    }
    const listeners = await defaultListListeners(process.platform, procs);
    assert.ok(Array.isArray(listeners));
  });
});

describe("Stop-Port Multi-Agent Safety Veto & 1000-Listener Chaos Stress Test", () => {
  test("stopAgentListeningPort refuses to kill sibling agent's server when allAgents is supplied", async () => {
    const repo = "/work/shared-repo";
    const agentA = makeAgent("tA", repo);
    const agentB = makeAgent("tB", repo);
    const terminals = new Map<string, PortTerminalRef>([
      ["tA", { address: "tA", pid: 1000, cwd: repo }],
      ["tB", { address: "tB", pid: 2000, cwd: repo }],
    ]);
    const procs = new Map<number, ProcessInfo>([
      [1000, { ppid: 1, name: "zsh" }],
      [2000, { ppid: 1, name: "zsh" }],
      [2001, { ppid: 2000, name: "node" }], // Agent B's direct child!
      [3001, { ppid: 1, name: "nginx", tty: "??" }], // Shared-CWD ambiguous orphan
    ]);
    const listeners: RawListener[] = [
      { pid: 2001, processName: "node", host: "127.0.0.1", port: 4173 },
      { pid: 3001, processName: "nginx", host: "127.0.0.1", port: 8080 },
    ];
    const killed: number[] = [];
    const deps = {
      selfPid: 99999,
      allAgents: [agentA, agentB],
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessCwds: async () =>
        new Map([
          [2001, repo],
          [3001, repo],
        ]),
      isProjectRoot: (d: string) => d === repo,
      hasGitDir: (d: string) => d === repo,
      probeHttp: async () => ({ protocol: "http" as const }),
      killPid: (pid: number) => {
        killed.push(pid);
      },
    };

    await assert.rejects(
      stopAgentListeningPort(agentA, 2001, 4173, terminals, deps),
      /不属于当前会话/,
      "Agent A must NEVER kill Agent B's process",
    );
    await assert.rejects(
      stopAgentListeningPort(agentA, 3001, 8080, terminals, deps),
      /不属于当前会话/,
      "Agent A must NEVER kill ambiguous multi-agent CWD daemon",
    );
    await assert.rejects(
      stopAgentListeningPort(agentA, 99999, 4173, terminals, deps),
      /不属于当前会话/,
      "must NEVER kill selfPid",
    );
    assert.deepEqual(killed, []);

    // Agent B CAN stop its own child process cleanly
    const remaining = await stopAgentListeningPort(agentB, 2001, 4173, terminals, deps);
    assert.deepEqual(killed, [2001]);
    assert.deepEqual(remaining, []);
  });

  test("1000-listener chaos storm stays fast (<500ms), zero leaks, bounded probeCache <= 256, and invalidates on socketId change", async () => {
    const agents: Agent[] = [];
    const terminals = new Map<string, PortTerminalRef>();
    const procs = new Map<number, ProcessInfo>();
    const listeners: RawListener[] = [];
    const envMap = new Map<number, Record<string, string>>();
    const cwdMap = new Map<number, string>();

    for (let i = 0; i < 20; i += 1) {
      const id = `t${i}`;
      const repo = `/work/repo-${i}`;
      const shellPid = 10_000 + i;
      agents.push(makeAgent(id, repo));
      terminals.set(id, { address: id, pid: shellPid, cwd: repo, tty: `ttys${String(i).padStart(3, "0")}` });
      procs.set(shellPid, { ppid: 1, name: "zsh", pgid: shellPid, tty: `ttys${String(i).padStart(3, "0")}` });
    }

    // 400 legitimate direct children across the 20 agents
    for (let i = 0; i < 400; i += 1) {
      const ownerIdx = i % 20;
      const pid = 20_000 + i;
      procs.set(pid, { ppid: 10_000 + ownerIdx, name: "node" });
      listeners.push({
        pid,
        processName: "node",
        host: "127.0.0.1",
        port: 10_000 + i,
        socketId: `0xsock${i}`,
      });
    }

    // 600 adversarial listeners: foreign terminals, dead Herdr markers, foreign TTYs, scratch dirs, live shells, cyclic ppids
    for (let i = 0; i < 600; i += 1) {
      const pid = 30_000 + i;
      const repo = `/work/repo-${i % 20}`;
      const mode = i % 6;
      if (mode === 0) {
        procs.set(pid, { ppid: 1, name: "node", tty: "??" });
        envMap.set(pid, { ITERM_SESSION_ID: `foreign-${i}` });
        cwdMap.set(pid, repo);
      } else if (mode === 1) {
        procs.set(pid, { ppid: 1, name: "node", tty: "??" });
        envMap.set(pid, { HC_TERMINAL_ID: `dead-term-${i}` });
        cwdMap.set(pid, repo);
      } else if (mode === 2) {
        procs.set(pid, { ppid: 1, name: "node", tty: `ttys9${i % 90}` });
        cwdMap.set(pid, repo);
      } else if (mode === 3) {
        procs.set(pid, { ppid: 1, name: "node", tty: "??" });
        cwdMap.set(pid, "/private/tmp/test_analy");
      } else if (mode === 4) {
        const fakeShell = 40_000 + i;
        procs.set(fakeShell, { ppid: 1, name: "zsh", tty: "??" });
        procs.set(pid, { ppid: fakeShell, name: "node", tty: "??" });
        cwdMap.set(pid, repo);
      } else {
        // Cycle
        procs.set(pid, { ppid: pid, name: "nginx", tty: "??" });
        cwdMap.set(pid, repo);
      }
      listeners.push({
        pid,
        processName: "node",
        host: "127.0.0.1",
        port: 20_000 + i,
        socketId: `0xadv${i}`,
      });
    }

    const t0 = performance.now();
    let probeCount = 0;
    const mapped = await scanAgentListeningPorts(agents, terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessEnvMarkers: async () => envMap,
      listProcessCwds: async () => cwdMap,
      isProjectRoot: (d) => d.startsWith("/work/repo-"),
      hasGitDir: (d) => d.startsWith("/work/repo-"),
      probeHttp: async (_h, port) => {
        probeCount += 1;
        return { protocol: "http", title: `App ${port}` };
      },
    });
    const elapsedMs = performance.now() - t0;

    let totalAttributed = 0;
    for (const list of mapped.values()) {
      totalAttributed += list.length;
      for (const entry of list) {
        assert.ok(entry.port >= 10_000 && entry.port < 10_400, `unexpected adversarial port leaked: ${entry.port}`);
      }
    }
    assert.equal(totalAttributed, 400, "exact 400 legitimate listeners attributed, 0 of 600 adversarial listeners leaked");
    assert.equal(probeCount, 400);
    assert.ok(
      getPortProbeCacheSizeForTest() <= PROBE_CACHE_MAX_ENTRIES,
      `probeCache size ${getPortProbeCacheSizeForTest()} must never exceed ${PROBE_CACHE_MAX_ENTRIES}`,
    );
    assert.ok(elapsedMs < 500, `1000-listener scan should finish in <500ms, took ${elapsedMs.toFixed(1)}ms`);

    // Verify socketId change invalidates probeCache & dead PIDs are pruned
    const singleAgent = agents[0]!;
    const singleTerminals = new Map([[singleAgent.localId, terminals.get(singleAgent.localId)!]]);
    let titleVersion = 1;
    const first = await scanAgentListeningPorts([singleAgent], singleTerminals, {
      selfPid: 99999,
      listProcessParents: async () => new Map([[10_000, { ppid: 1, name: "zsh" }], [20_000, { ppid: 10_000, name: "node" }]]),
      listListeners: async () => [{ pid: 20_000, processName: "node", host: "127.0.0.1", port: 10_000, socketId: "0xgen-A" }],
      probeHttp: async () => ({ protocol: "http", title: `V${titleVersion}` }),
    });
    assert.equal(first.get(singleAgent.key)?.[0]?.title, "V1");
    assert.equal(getPortProbeCacheSizeForTest(), 1, "vanished PIDs must be pruned from probeCache");

    titleVersion = 2;
    const second = await scanAgentListeningPorts([singleAgent], singleTerminals, {
      selfPid: 99999,
      listProcessParents: async () => new Map([[10_000, { ppid: 1, name: "zsh" }], [20_000, { ppid: 10_000, name: "node" }]]),
      listListeners: async () => [{ pid: 20_000, processName: "node", host: "127.0.0.1", port: 10_000, socketId: "0xgen-B" }],
      probeHttp: async () => ({ protocol: "http", title: `V${titleVersion}` }),
    });
    assert.equal(second.get(singleAgent.key)?.[0]?.title, "V2", "new socketId on reused PID+port must bypass stale probeCache");
  });
});
