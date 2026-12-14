import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { scanAgentListeningPorts, stopAgentListeningPort, type PortScannerDeps, type PortTerminalRef } from "../src/ports.ts";

const now = 1_750_000_123_000;
const repo = "/fixture/project";
function fixture(paths: string[], ages = [10]) {
  const agents: Agent[] = paths.map((cwd, i) => ({
    key: `host/hc:t${i}`, deviceId: "host", source: "hc", localId: `t${i}`, harness: "codex",
    status: "idle", isShell: false, updatedAt: now, cwd,
  }));
  const terms = new Map<string, PortTerminalRef>(agents.map(a => [a.localId, {
    address: a.localId, cwd: a.cwd, created_ms: now - 30_000,
  }]));
  const calls: number[][] = [];
  const dirs = new Map(ages.map((_, i) => [500 + i, repo]));
  const deps: PortScannerDeps = {
    platform: "darwin", selfPid: 99999, now: () => now,
    listProcessParents: async () => new Map(ages.map((age, i) => [500 + i, { name: "node", ppid: 1, etimeSeconds: age }])),
    listListeners: async () => ages.map((_, i) => ({ pid: 500 + i, processName: "node", host: "localhost", port: 9000 + i })),
    listProcessCwds: async pids => {
      calls.push([...pids]);
      return new Map(pids.flatMap(pid => dirs.has(pid) ? [[pid, dirs.get(pid)!] as const] : []));
    },
    isProjectRoot: dir => dir === repo || dir.startsWith(`${repo}/`),
    hasGitDir: dir => dir === repo,
    realpath: dir => dir === "/fixture/alias" ? repo : dir,
    probeHttp: async () => ({ protocol: "tcp" }),
  };
  const scan = () => scanAgentListeningPorts(agents, terms, deps);
  return { agents, terms, calls, dirs, deps, scan };
}

test("CWD probes skip orphan processes too old for any terminal, unverified roots and ambiguous aliases", async () => {
  const mixed = fixture([repo, "/fixture/alias", `${repo}/young`], [36]);
  delete mixed.terms.get("t0")!.created_ms;
  for (const f of [fixture([repo], [36, 86_400, 31_536_000]), fixture(["/fixture/plain"]), fixture([repo, "/fixture/alias"]), mixed]) {
    assert.equal((await f.scan()).size, 0);
    assert.deepEqual(f.calls, []);
  }
});

test("CWD probes preserve the 5s start boundary and unknown ages, and never widen a deeper ambiguous attribution", async () => {
  const f = fixture([repo, `${repo}/sub`, `${repo}/sub`], [36, 35, 34, Number.NaN, -1]);
  f.dirs.set(502, `${repo}/sub/server`);
  const ports = (await f.scan()).get(f.agents[0]!.key);
  assert.deepEqual(ports?.map(p => p.pid), [501, 503, 504]);
  assert.deepEqual(f.calls, [[501, 502, 503, 504]]);
  delete f.terms.get("t0")!.created_ms;
  assert.deepEqual((await f.scan()).get(f.agents[0]!.key)?.map(p => p.pid), [500, 501, 503, 504]);
});

test("CWD is read afresh across concurrent rechecks, PID reuse, missing tools and stop requests", async () => {
  const f = fixture([repo]);
  const first = f.agents[0]!;
  let signalStart!: () => void;
  const start = new Promise<void>(resolve => { signalStart = resolve; });
  let complete!: (dirs: Map<number, string>) => void;
  const late = new Promise<Map<number, string>>(resolve => { complete = resolve; });
  const original = f.deps.listProcessCwds!;
  f.deps.listProcessCwds = () => { signalStart(); return late; };
  const previous = f.scan();
  await start;
  f.deps.listProcessCwds = original;
  f.dirs.set(500, "/fixture/unrelated");
  assert.equal((await f.scan()).size, 0);
  complete(new Map([[500, repo]]));
  assert.equal((await previous).get(first.key)?.[0]?.pid, 500);
  assert.equal((await f.scan()).size, 0);
  f.dirs.set(500, repo);
  assert.equal((await f.scan()).get(first.key)?.[0]?.pid, 500);
  f.dirs.clear();
  const stopped: number[] = [];
  await assert.rejects(stopAgentListeningPort(first, 500, 9000, f.terms, { ...f.deps, killPid: pid => stopped.push(pid) }));
  assert.deepEqual(stopped, []);
  f.dirs.set(500, repo);
  f.terms.get("t0")!.foreground = { cwd: "/fixture/plain" };
  assert.equal((await f.scan()).size, 0);
  assert.equal(f.calls.length, 4);
});
