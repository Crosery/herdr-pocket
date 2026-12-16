import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentProgram } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import {
  AgentSessionRestorer,
  buildFallbackResumeArgv,
  type PersistedAgentEntry,
  type SessionRestorerDeps,
} from "../src/sessionRestore.ts";

function makeRestorer(
  t: { after: (fn: () => void) => void },
  opts: {
    savedBootId: string;
    currentBootId: string;
    entry: PersistedAgentEntry;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-dormant-exit-guard-"));
  const statePath = join(dir, "restore.json");
  const now = Date.now();
  writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      bootBucket: 10,
      bootId: opts.savedBootId,
      updatedAt: now,
      entries: { [opts.entry.address]: opts.entry },
    }),
  );
  const terms = new Map<string, HcTerminal>();
  const deps: SessionRestorerDeps = {
    statePath,
    now: () => now,
    bootBucket: () => (opts.savedBootId === opts.currentBootId ? 10 : 50),
    bootId: () => opts.currentBootId,
    getTerminals: () => terms,
    collectAgents: () => [],
    refreshLiveTerminals: async () => {},
    listAllTerminals: async () => [],
    setKeep: async () => {},
    sendToTerminal: async () => assert.fail("projection must never launch"),
    respawnTerminal: async () => assert.fail("projection must never respawn"),
    snapshotTerminalTail: async () => "",
    installedLaunchers: async () => ["claude"],
    unifloResume: async () => null,
    log() {},
  };
  const restorer = new AgentSessionRestorer(deps);
  t.after(() => {
    restorer.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { restorer, dir, now };
}

function baseEntry(overrides: Partial<PersistedAgentEntry> = {}): PersistedAgentEntry {
  const entry: PersistedAgentEntry = {
    address: "t_exit_1",
    createdMs: 1_700_000_000_000,
    lastSeenAt: Date.now(),
    shellPid: 41000,
    shellBootKey: "boot-same",
    keep: true,
    where: "Dev / Main",
    title: "Worker 1",
    cwd: "/tmp/ws",
    lastStatus: "idle",
    harness: "claude-code",
    sessionId: "sess-live-kill9",
    sessionKey: "claude:sess-live-kill9",
    ...overrides,
  };
  entry.cachedResumeArgv = buildFallbackResumeArgv(entry) ?? undefined;
  return entry;
}

test("same-boot kill -9 or /exit back to same shell PID keeps exitedToShell and never projects dormant", (t) => {
  const entry = baseEntry({ shellPid: 41000, shellBootKey: "boot-same" });
  const { restorer } = makeRestorer(t, { savedBootId: "boot-same", currentBootId: "boot-same", entry });
  const term: HcTerminal = {
    address: entry.address,
    cwd: entry.cwd,
    argv: ["zsh"],
    pid: 41000,
    foreground: { name: "zsh", argv: ["zsh"], pid: 41000, cwd: entry.cwd },
    status: null,
    created_ms: entry.createdMs,
    keep: true,
  };
  const names = {
    spaces: new Map([["sp1", "Dev"]]),
    tabs: new Map([["tb1", "Main"]]),
    terminals: new Map([[entry.address, { spaceId: "sp1", spaceName: "Dev", tabId: "tb1", tabName: "Main", app: "claude-code", name: "Worker 1" }]]),
  };
  const rawAgent = HcAdapter.toAgent(term, "dev1", names);
  const projected = restorer.projectDormant(rawAgent, term);

  assert.equal(projected.dormant, undefined);
  assert.equal(projected.exitedToShell, true);
  assert.equal(projected.sessionKey, undefined);
  assert.equal(agentProgram(projected), "shell");
});

test("crashed bare shell without outer shell pid is never projected as unwakeable dormant session", (t) => {
  const entry = baseEntry({ shellPid: undefined, shellBootKey: "boot-same" });
  const { restorer } = makeRestorer(t, { savedBootId: "boot-same", currentBootId: "boot-same", entry });
  const term: HcTerminal = {
    address: entry.address,
    cwd: entry.cwd,
    argv: ["zsh"],
    foreground: { name: "zsh", argv: ["zsh"], pid: 41999, cwd: entry.cwd },
    status: null,
    created_ms: entry.createdMs,
    keep: true,
  };
  const names = {
    spaces: new Map([["sp1", "Dev"]]),
    tabs: new Map([["tb1", "Main"]]),
    terminals: new Map([[entry.address, { spaceId: "sp1", spaceName: "Dev", tabId: "tb1", tabName: "Main", app: "claude-code", name: "Worker 1" }]]),
  };
  const rawAgent = HcAdapter.toAgent(term, "dev1", names);
  const projected = restorer.projectDormant(rawAgent, term);

  assert.equal(projected.dormant, undefined);
  assert.equal(projected.exitedToShell, true);
  assert.equal(projected.sessionKey, undefined);
  assert.equal(agentProgram(projected), "shell");
});

test("exitedToShellAt prevents dormant resurrection even after OS reboot", (t) => {
  const entry = baseEntry({ shellPid: 41000, shellBootKey: "boot-old", exitedToShellAt: Date.now() - 1000 });
  const { restorer } = makeRestorer(t, { savedBootId: "boot-old", currentBootId: "boot-new", entry });
  const term: HcTerminal = {
    address: entry.address,
    cwd: entry.cwd,
    argv: ["zsh"],
    pid: 92000,
    foreground: { name: "zsh", argv: ["zsh"], pid: 92000, cwd: entry.cwd },
    status: null,
    created_ms: entry.createdMs,
    keep: true,
  };
  const rawAgent = HcAdapter.toAgent(term, "dev1");
  const projected = restorer.projectDormant(rawAgent, term);

  assert.equal(projected.dormant, undefined);
  assert.equal(projected.isShell, true);
  assert.equal(projected.sessionKey, undefined);
});

test("mid-boot hc server restart with a new outer shell PID still projects sleeping dormant session", (t) => {
  const entry = baseEntry({ shellPid: 41000, shellBootKey: "boot-same" });
  const { restorer } = makeRestorer(t, { savedBootId: "boot-same", currentBootId: "boot-same", entry });
  const term: HcTerminal = {
    address: entry.address,
    cwd: entry.cwd,
    argv: ["zsh"],
    pid: 88000,
    foreground: { name: "zsh", argv: ["zsh"], pid: 88000, cwd: entry.cwd },
    status: null,
    created_ms: entry.createdMs,
    keep: true,
  };
  const rawAgent = HcAdapter.toAgent(term, "dev1");
  const projected = restorer.projectDormant(rawAgent, term);

  assert.equal(projected.dormant, true);
  assert.equal(projected.dormantReason, "sleeping");
  assert.equal(projected.sessionKey, "claude:sess-live-kill9");
});

test("OS reboot with a live outer shell PID still projects reboot dormant session", (t) => {
  const entry = baseEntry({ shellPid: 41000, shellBootKey: "boot-old" });
  const { restorer } = makeRestorer(t, { savedBootId: "boot-old", currentBootId: "boot-new", entry });
  const term: HcTerminal = {
    address: entry.address,
    cwd: entry.cwd,
    argv: ["zsh"],
    pid: 92000,
    foreground: { name: "zsh", argv: ["zsh"], pid: 92000, cwd: entry.cwd },
    status: null,
    created_ms: entry.createdMs,
    keep: true,
  };
  const rawAgent = HcAdapter.toAgent(term, "dev1");
  const projected = restorer.projectDormant(rawAgent, term);

  assert.equal(projected.dormant, true);
  assert.equal(projected.dormantReason, "reboot");
  assert.equal(projected.sessionKey, "claude:sess-live-kill9");
});
