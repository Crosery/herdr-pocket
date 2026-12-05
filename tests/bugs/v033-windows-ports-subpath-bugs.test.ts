import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { defaultRealpath, scanAgentListeningPorts, type PortTerminalRef } from "../../apps/hostd/src/ports.ts";

const baseAgent: Agent = {
  key: "h1/hc:win-repo",
  deviceId: "h1",
  localId: "win-repo",
  source: "hc",
  harness: "codex",
  name: "win-repo",
  status: "working",
  cwd: "C:\\work\\demo-repo",
};

describe("B-330-WIN-PORTS-01: Windows backslash subpath matching & non-existent root realpath safety", () => {
  test("scanAgentListeningPorts matches Windows backslash monorepo subpaths and enforces nested .git boundary", async () => {
    const terminals = new Map<string, PortTerminalRef>([
      ["win-repo", { address: "win-repo", pid: 200, cwd: "C:\\work\\demo-repo" }],
    ]);
    const procs = new Map<number, { ppid: number; name: string }>([
      [200, { ppid: 1, name: "pwsh.exe" }],
      [301, { ppid: 1, name: "node.exe" }],
      [302, { ppid: 1, name: "node.exe" }],
      [303, { ppid: 1, name: "node.exe" }],
    ]);
    const listeners = [
      { pid: 301, processName: "node.exe", host: "127.0.0.1", port: 5173 },
      { pid: 302, processName: "node.exe", host: "127.0.0.1", port: 8080 },
      { pid: 303, processName: "node.exe", host: "127.0.0.1", port: 9999 },
    ];
    const cwds = new Map<number, string>([
      [301, "C:\\work\\demo-repo\\apps\\web"],
      [302, "C:\\work\\demo-repo"],
      [303, "C:\\work\\demo-repo\\vendor\\subrepo"],
    ]);

    const mapped = await scanAgentListeningPorts([baseAgent], terminals, {
      selfPid: 99999,
      listProcessParents: async () => procs,
      listListeners: async () => listeners,
      listProcessCwds: async () => cwds,
      realpath: (d) => d,
      isProjectRoot: (d) => d === "C:\\work\\demo-repo",
      hasGitDir: (d) => d === "C:\\work\\demo-repo" || d === "C:\\work\\demo-repo\\vendor\\subrepo",
      probeHttp: async () => ({ protocol: "http" as const }),
    });

    const ports = (mapped.get(baseAgent.key) ?? []).map((p) => p.port);
    assert.deepEqual(ports, [5173, 8080], "must match Windows backslash subpath & exact cwd while blocking nested .git subrepo");
  });

  test("defaultRealpath preserves non-existent POSIX and Windows drive paths without resolving filesystem root", () => {
    assert.equal(defaultRealpath("/nonexistent-hp-root-xyz/demo-repo"), "/nonexistent-hp-root-xyz/demo-repo");
    assert.equal(defaultRealpath("/"), "/");
    assert.equal(defaultRealpath("C:\\"), "C:");
  });
});
