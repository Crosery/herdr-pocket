import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent } from "@herdr-pocket/protocol";
import {
  clearPortProbeCacheForTest,
  computeLsofCooldownMs,
  defaultProbeHttp,
  getPortProbeCacheSizeForTest,
  isScratchTempDir,
  NON_HTTP_PORTS,
  parseDarwinNetstatListeners,
  parseLsofListeners,
  parseProcNetTcp,
  PROBE_CACHE_MAX_ENTRIES,
  scanAgentListeningPorts,
  stopAgentListeningPort,
  validateLsofCwdsExit1,
  type PortTerminalRef,
  type ProcessInfo,
} from "../../apps/hostd/src/ports.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function readRepo(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

describe("B-330-C1: Exact PixPin_2026-12-05_21-28-19.png repro & 4-tier hard vetoes", () => {
  test("external :4173 栖枝 never leaks onto /private/tmp/test_analy or any live agent across foreign env/TTY/shell", async () => {
    clearPortProbeCacheForTest();
    const scratchAgent: Agent = {
      key: "mac1/hc:t-analy",
      deviceId: "mac1",
      source: "hc",
      localId: "t-analy",
      harness: "antigravity",
      title: "test_analy",
      cwd: "/private/tmp/test_analy",
      status: "idle",
      isShell: false,
      updatedAt: 1_750_000_000_000,
    };
    const projectAgent: Agent = {
      key: "mac1/hc:t-proj",
      deviceId: "mac1",
      source: "hc",
      localId: "t-proj",
      harness: "antigravity",
      title: "qizhi",
      cwd: "/work/qizhi",
      status: "idle",
      isShell: false,
      updatedAt: 1_750_000_000_000,
    };
    const terminals = new Map<string, PortTerminalRef>([
      ["t-analy", { address: "t-analy", pid: 1100, cwd: "/private/tmp/test_analy", tty: "ttys001", created_ms: 1_750_000_000_000 }],
      ["t-proj", { address: "t-proj", pid: 1200, cwd: "/work/qizhi", tty: "ttys002", created_ms: 1_750_000_000_000 }],
    ]);

    const procs = new Map<number, ProcessInfo>([
      [1100, { ppid: 1, name: "zsh", pgid: 1100, tty: "ttys001" }],
      [1200, { ppid: 1, name: "zsh", pgid: 1200, tty: "ttys002" }],
      // Case 1: Detached process in /private/tmp/test_analy (scratch dir, no .git)
      [41731, { ppid: 1, name: "node", tty: "??", etimeSeconds: 5 }],
      // Case 2: External Ghostty/iTerm2 dev server in /work/qizhi
      [41732, { ppid: 1, name: "node", tty: "ttys088", etimeSeconds: 5 }],
      // Case 3: Dead Herdr terminal server in /work/qizhi
      [41733, { ppid: 1, name: "node", tty: "??", etimeSeconds: 5 }],
      // Case 4: Pre-existing orphan daemon in /work/qizhi started 10 min before terminal
      [41734, { ppid: 1, name: "node", tty: "??", etimeSeconds: 600 }],
      // Case 5: True live Herdr sub-PTY server belonging to t-proj via HC_TERMINAL_ID
      [41735, { ppid: 1, name: "node", tty: "ttys030", etimeSeconds: 3 }],
    ]);

    const mapped = await scanAgentListeningPorts([scratchAgent, projectAgent], terminals, {
      selfPid: 99999,
      now: () => 1_750_000_010_000,
      listProcessParents: async () => procs,
      listListeners: async () => [
        { pid: 41731, processName: "node", host: "127.0.0.1", port: 4173 },
        { pid: 41732, processName: "node", host: "127.0.0.1", port: 4174 },
        { pid: 41733, processName: "node", host: "127.0.0.1", port: 4175 },
        { pid: 41734, processName: "node", host: "127.0.0.1", port: 4176 },
        { pid: 41735, processName: "node", host: "127.0.0.1", port: 5173 },
      ],
      listProcessEnvMarkers: async () =>
        new Map([
          [41732, { GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app/Contents/Resources/ghostty" }],
          [41733, { HC_TERMINAL_ID: "t-old-closed" }],
          [41735, { HC_TERMINAL_ID: "t-proj" }],
        ]),
      listProcessCwds: async () =>
        new Map([
          [41731, "/private/tmp/test_analy"],
          [41732, "/work/qizhi"],
          [41733, "/work/qizhi"],
          [41734, "/work/qizhi"],
        ]),
      isProjectRoot: (d) => d === "/work/qizhi" || d === "/private/tmp/test_analy",
      hasGitDir: (d) => d === "/work/qizhi",
      probeHttp: async (_h, port) => ({ protocol: "http", title: port === 5173 ? "Real Project" : "栖枝" }),
    });

    assert.equal(mapped.get(scratchAgent.key), undefined, "/private/tmp/test_analy MUST NOT show :4173 栖枝");
    assert.deepEqual(
      (mapped.get(projectAgent.key) ?? []).map((p) => p.port),
      [5173],
      "only the proven HC_TERMINAL_ID=t-proj server may attach to t-proj",
    );
    assert.equal("source" in mapped.get(projectAgent.key)![0]!, false);
  });

  test("stopAgentListeningPort honors allAgents cross-agent isolation so Agent A cannot stop Agent B's port", async () => {
    clearPortProbeCacheForTest();
    const a: Agent = {
      key: "m1/hc:ta",
      deviceId: "m1",
      source: "hc",
      localId: "ta",
      harness: "claude-code",
      cwd: "/work/shared",
      status: "idle",
      isShell: false,
      updatedAt: 1,
    };
    const b: Agent = { ...a, key: "m1/hc:tb", localId: "tb" };
    const terms = new Map<string, PortTerminalRef>([
      ["ta", { address: "ta", pid: 100, cwd: "/work/shared" }],
      ["tb", { address: "tb", pid: 200, cwd: "/work/shared" }],
    ]);
    let killed = 0;
    await assert.rejects(
      stopAgentListeningPort(a, 201, 4173, terms, {
        selfPid: 99999,
        allAgents: [a, b],
        listProcessParents: async () =>
          new Map([
            [100, { ppid: 1, name: "zsh" }],
            [200, { ppid: 1, name: "zsh" }],
            [201, { ppid: 200, name: "node" }],
          ]),
        listListeners: async () => [{ pid: 201, processName: "node", host: "127.0.0.1", port: 4173 }],
        listProcessCwds: async () => new Map([[201, "/work/shared"]]),
        isProjectRoot: (d) => d === "/work/shared",
        hasGitDir: (d) => d === "/work/shared",
        probeHttp: async () => ({ protocol: "http" }),
        killPid: () => {
          killed += 1;
        },
      }),
      /不属于当前会话/,
    );
    assert.equal(killed, 0);
  });
});

describe("B-330-C2: host.ts full-roster scanning, dead-agent pruning, CWD sig, and trailing refresh queue", () => {
  test("host.ts wires allAgents, prunes agentPortsByKey, tracks foreground.cwd, and queues trailing refreshes", () => {
    const hostSrc = readRepo("apps/hostd/src/host.ts");
    assert.match(hostSrc, /private portsRefreshQueued\s*=\s*false;/);
    assert.match(hostSrc, /this\.agentPortsByKey\.size[\s\S]{0,2500}this\.agentPortsByKey\.delete\(k\)/);
    assert.match(hostSrc, /terminalPidSig\(\)[\s\S]{0,250}t\.foreground\?\.cwd/);
    assert.match(hostSrc, /if \(this\.portsInFlight\)\s*\{\s*this\.portsRefreshQueued\s*=\s*true;\s*return;\s*\}/);
    assert.match(hostSrc, /stopAgentListeningPort\(a,\s*p\.pid,\s*p\.port,\s*this\.hc\.terminals,\s*\{[\s\S]{0,120}allAgents/);
    assert.match(hostSrc, /scanAgentListeningPorts\(allAgents,\s*this\.hc\.terminals,\s*\{\s*excludedPorts\s*\}\)/);
    assert.equal(
      /scanAgentListeningPorts\(\[a\]/.test(hostSrc),
      false,
      "host.ts must never fall back to single-agent scanAgentListeningPorts([a], ...)",
    );
  });
});

describe("B-330-C3: Protocol optional source & Desktop popover cwd badge guardrails", () => {
  test("AgentListeningPort declares optional source?:'cwd' and desktop popovers render subtle 项目进程 tag safely", () => {
    const proto = readRepo("packages/protocol/src/index.ts");
    assert.match(proto, /export interface AgentListeningPort\s*\{[\s\S]*?source\?:\s*"cwd";[\s\S]*?\}/);

    for (const file of [
      "apps/desktop/src/components/AgentPortsPopover.tsx",
      "apps/desktop/src/components/InstanceRuntimePopover.tsx",
    ]) {
      const src = readRepo(file);
      assert.match(src, /p\.source === "cwd"/, `${file} must check optional p.source === "cwd"`);
      assert.match(src, /项目进程/, `${file} must render subtle 项目进程 badge for cwd-sourced daemons`);
      assert.equal(/#fff|#000|#ffffff|#000000/i.test(src), false, `${file} must use CSS tokens, no hardcoded #fff/#000`);
    }
  });
});

describe("B-330-C4: Orca-grade OS scanners, non-blocking lsof, circuit breaker, & safe probing", () => {
  test("ports.ts implements non-blocking macOS lsof, darwin netstat fallback, Linux /proc fast path, and safe probing", async () => {
    const portsSrc = readRepo("apps/hostd/src/ports.ts");
    assert.match(portsSrc, /"-O",\s*"-b",\s*"-w"/, "macOS lsof must pass non-blocking -O -b -w flags");
    assert.match(portsSrc, /"-F",\s*"pcnd"/, "macOS lsof must request socketId via -F pcnd");
    assert.match(portsSrc, /"-alnv",\s*"-p",\s*"tcp"/, "darwin fallback must support netstat -alnv -p tcp");
    assert.match(portsSrc, /"-aln",\s*"-p",\s*"tcp"/, "darwin fallback must support netstat -aln -p tcp");

    assert.equal(isScratchTempDir("/private/tmp/test_analy", () => false), true);
    assert.equal(computeLsofCooldownMs(1), 30_000);
    assert.equal(computeLsofCooldownMs(5), 300_000);
    assert.equal(PROBE_CACHE_MAX_ENTRIES, 256);
    assert.equal(parseLsofListeners("p10\ncnode\nf5\nd0xabc\nn*:3000\n")[0]?.socketId, "0xabc");
    assert.equal(parseDarwinNetstatListeners("tcp4 0 0 127.0.0.1.3000 *.* LISTEN\n")[0]?.port, 3000);
    assert.equal(
      parseProcNetTcp("0: 0100007F:0BB8 00000000:0000 0A 0:0 0:0 0 1000 0 12345\n", false)[0]?.port,
      3000,
    );
    assert.equal(validateLsofCwdsExit1("p5\nfcwd\nn/work/app\n", new Set([5]))?.get(5), "/work/app");
    assert.ok(NON_HTTP_PORTS.has(5432) && NON_HTTP_PORTS.has(6379) && NON_HTTP_PORTS.has(50051));
    assert.deepEqual(await defaultProbeHttp("127.0.0.1", 6379), { protocol: "tcp" });
    assert.ok(getPortProbeCacheSizeForTest() <= PROBE_CACHE_MAX_ENTRIES);
  });
});
