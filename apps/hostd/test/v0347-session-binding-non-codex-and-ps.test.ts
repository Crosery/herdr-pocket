import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import { HRP_INSTANCE_ENV, HRP_OWNER_ENV } from "../src/hrpLaunch.ts";
import { defaultListProcessParents, extractInternalHelperToken, type ProcessInfo } from "../src/ports.ts";
import { SessionBindings, isInternalHarnessHelper, selfHintFromEnv } from "../src/sessionBinding.ts";

const deviceId = "local";
const unbound = (e: unknown) =>
  !!e && typeof e === "object" && "code" in e && e.code === "UNBOUND_INSTANCE" && "changed" in e && e.changed === false;

function makeNonCodexAgent(harness: string, localId: string, pid: number, sessionId: string = randomUUID()): Agent {
  return {
    deviceId,
    source: "hc",
    key: `${deviceId}/hc:${localId}`,
    localId,
    cwd: "/workspace/demo",
    harness,
    sessionKey: `${harness}:${sessionId}`,
    programPid: pid,
    status: "idle",
    where: "workspace / main",
    title: "Demo",
    preview: "Ready",
    isShell: false,
    updatedAt: Date.now(),
  };
}

describe("T-024: Non-Codex session binding recovery & high-load ps resilience", () => {
  test("recovers lost in-place launch receipt after hostd restart for antigravity/claude/omp/pi on discovery only", () => {
    for (const harness of ["antigravity", "claude", "omp", "pi"] as const) {
      const generation = randomUUID();
      const ptyPid = 4100;
      const agentPid = 4150;
      const childPid = 4180;
      const a = makeNonCodexAgent(harness, `t-${harness}`, agentPid);
      // In-place launch: PTY argv is bare login shell (no ptyLaunchGeneration)
      const term = {
        address: a.localId,
        argv: ["/bin/zsh", "-il"],
        pid: ptyPid,
        created_ms: 1_700_000_000_000,
        foreground: { pid: agentPid },
      };
      const terminals = new Map([[a.localId, term]]);
      const processes = new Map<number, ProcessInfo>([
        [ptyPid, { ppid: 1, name: "zsh" }],
        [agentPid, { ppid: ptyPid, name: harness === "antigravity" ? "agy" : harness }],
        [childPid, { ppid: agentPid, name: "sh" }],
      ]);
      const hint = {
        ...selfHintFromEnv({
          [HRP_INSTANCE_ENV]: generation,
          [HRP_OWNER_ENV]: String(ptyPid),
          HC_TERMINAL_ID: a.localId,
        }),
        pid: childPid,
      };
      assert.equal(hint.nativeSession, undefined, `${harness} does not have CODEX_THREAD_ID`);

      // Fresh SessionBindings simulates hostd restart losing in-memory launches map
      const bindings = new SessionBindings(16);
      const baseLookup = { deviceId, agents: [a], hint, terminals, processes };

      // 1) Stale write BEFORE discovery MUST still fail closed
      assert.throws(() => bindings.locate({ ...baseLookup, writing: true }), unbound);

      // 2) Discovery (writing: false) with live ancestry + ptyOwner/terminal recovers the receipt
      const found = bindings.locate({ ...baseLookup, writing: false });
      assert.equal(found.key, a.key);

      // 3) Subsequent write now succeeds with live ancestry
      const writer = bindings.locate({ ...baseLookup, writing: true });
      assert.equal(writer.key, a.key);

      // 4) Superseded generation MUST still be rejected even on discovery
      const newer = randomUUID();
      bindings.attach(a.localId, newer, term);
      assert.throws(() => bindings.locate({ ...baseLookup, writing: false }), unbound);
    }
  });

  test("rejects in-place recovery when PTY carries a different wrapper generation, nested harness, SSH, or wrong owner", () => {
    const generation = randomUUID();
    const otherGeneration = randomUUID();
    const ptyPid = 5100;
    const agentPid = 5150;
    const childPid = 5190;
    const a = makeNonCodexAgent("antigravity", "t-guard", agentPid);
    const wrappedArgv = interactiveAgentPtyArgv(["agy"], "darwin", "/bin/zsh", otherGeneration);
    const wrappedTerm = { address: a.localId, argv: wrappedArgv, pid: ptyPid, created_ms: 1_700_000_000_000, foreground: { pid: agentPid } };
    const plainTerm = { address: a.localId, argv: ["/bin/zsh", "-il"], pid: ptyPid, created_ms: 1_700_000_000_000, foreground: { pid: agentPid } };
    const hint = {
      ...selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, [HRP_OWNER_ENV]: String(ptyPid), HC_TERMINAL_ID: a.localId }),
      pid: childPid,
    };
    const liveProcs = new Map<number, ProcessInfo>([
      [ptyPid, { ppid: 1, name: "zsh" }],
      [agentPid, { ppid: ptyPid, name: "agy" }],
      [childPid, { ppid: agentPid, name: "sh" }],
    ]);

    // Different ptyLaunchGeneration in retained PTY argv -> rejected
    const b1 = new SessionBindings(8);
    assert.throws(() => b1.locate({ deviceId, agents: [a], hint, terminals: new Map([[a.localId, wrappedTerm]]), processes: liveProcs, writing: false }), unbound);

    // Nested child harness crossing -> rejected
    const nestedProcs = new Map<number, ProcessInfo>([
      [ptyPid, { ppid: 1, name: "zsh" }],
      [agentPid, { ppid: ptyPid, name: "agy" }],
      [5180, { ppid: agentPid, name: "claude" }],
      [childPid, { ppid: 5180, name: "sh" }],
    ]);
    assert.throws(() => b1.locate({ deviceId, agents: [a], hint, terminals: new Map([[a.localId, plainTerm]]), processes: nestedProcs, writing: false }), unbound);

    // SSH boundary -> rejected
    const sshProcs = new Map<number, ProcessInfo>([
      [ptyPid, { ppid: 1, name: "zsh" }],
      [agentPid, { ppid: ptyPid, name: "agy" }],
      [childPid, { ppid: agentPid, name: "sshd" }],
    ]);
    assert.throws(() => b1.locate({ deviceId, agents: [a], hint, terminals: new Map([[a.localId, plainTerm]]), processes: sshProcs, writing: false }), unbound);

    // Wrong PTY owner -> rejected
    const wrongOwnerHint = { ...hint, ptyOwner: String(ptyPid + 99) };
    assert.throws(() => b1.locate({ deviceId, agents: [a], hint: wrongOwnerHint, terminals: new Map([[a.localId, plainTerm]]), processes: liveProcs, writing: false }), unbound);
  });

  test("rebinds live non-Codex agent on discovery after compact/clear or Uniflo sessionKey rotation while keeping writes fail-closed", () => {
    const generation = randomUUID();
    const ptyPid = 6100;
    const agentPid = 6150;
    const childPid = 6180;
    const initial = makeNonCodexAgent("antigravity", "t5rw", agentPid, "conv-old");
    const term = {
      address: initial.localId,
      argv: interactiveAgentPtyArgv(["agy"], "darwin", "/bin/zsh", generation),
      pid: ptyPid,
      created_ms: 1_700_000_000_000,
      foreground: { pid: agentPid },
    };
    const terminals = new Map([[initial.localId, term]]);
    const processes = new Map<number, ProcessInfo>([
      [ptyPid, { ppid: 1, name: "zsh" }],
      [agentPid, { ppid: ptyPid, name: "agy" }],
      [childPid, { ppid: agentPid, name: "sh" }],
    ]);
    const hint = {
      ...selfHintFromEnv({
        [HRP_INSTANCE_ENV]: generation,
        [HRP_OWNER_ENV]: String(ptyPid),
        HC_TERMINAL_ID: initial.localId,
      }),
      pid: childPid,
    };

    const bindings = new SessionBindings(8);
    bindings.observe([initial], terminals);
    assert.equal(bindings.locate({ deviceId, agents: [initial], hint, terminals, processes, writing: true }).key, initial.key);

    // Case A: Uniflo rotates sessionKey (e.g. compaction / new thread) on the EXACT same live PID + PTY
    const rotated: Agent = { ...initial, sessionKey: "antigravity:conv-new" };
    // Stale write before discovery MUST fail closed
    assert.throws(() => bindings.locate({ deviceId, agents: [rotated], hint, terminals, processes, writing: true }), unbound);
    // Discovery rebinds cleanly
    assert.equal(bindings.locate({ deviceId, agents: [rotated], hint, terminals, processes, writing: false }).sessionKey, "antigravity:conv-new");
    // Write now succeeds
    assert.equal(bindings.locate({ deviceId, agents: [rotated], hint, terminals, processes, writing: true }).sessionKey, "antigravity:conv-new");

    // Case B: sessionClearedAt advances (/clear) even before sessionKey changes
    const cleared: Agent = { ...rotated, sessionClearedAt: Date.now() + 100 };
    assert.throws(() => bindings.locate({ deviceId, agents: [cleared], hint, terminals, processes, writing: true }), unbound);
    assert.equal(bindings.locate({ deviceId, agents: [cleared], hint, terminals, processes, writing: false }).sessionClearedAt, cleared.sessionClearedAt);
    assert.equal(bindings.locate({ deviceId, agents: [cleared], hint, terminals, processes, writing: true }).sessionClearedAt, cleared.sessionClearedAt);

    // Case C: Security boundaries remain 100% locked even on discovery
    const newPidAgent: Agent = { ...cleared, programPid: agentPid + 1 };
    const newPidTerm = { ...term, foreground: { pid: agentPid + 1 } };
    const newPidProcs = new Map<number, ProcessInfo>([
      [ptyPid, { ppid: 1, name: "zsh" }],
      [agentPid + 1, { ppid: ptyPid, name: "agy" }],
      [childPid, { ppid: agentPid + 1, name: "sh" }],
    ]);
    assert.throws(
      () => bindings.locate({ deviceId, agents: [newPidAgent], hint, terminals: new Map([[initial.localId, newPidTerm]]), processes: newPidProcs, writing: false }),
      unbound,
    );

    // Reused PTY (created_ms changed) MUST be rejected even on discovery
    const reusedTerm = { ...term, created_ms: term.created_ms + 1 };
    assert.throws(
      () => bindings.locate({ deviceId, agents: [cleared], hint, terminals: new Map([[initial.localId, reusedTerm]]), processes, writing: false }),
      unbound,
    );
  });

  test("defaultListProcessParents recovers live ancestry via single-PID ps chain when full ps -axo times out under load", async () => {
    const calls: string[][] = [];
    const execFile = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      // Simulate full process-table `ps -axo` timing out under heavy load
      if (args[0] === "-axo") {
        throw Object.assign(new Error("Command timed out"), { killed: true, code: "ETIMEDOUT" });
      }
      // Targeted single-PID queries (`ps -o ... -p <pid>`) remain fast and live
      const pid = args[args.length - 1];
      if (pid === "9003") return { stdout: " 9003 9002 9003 ttys010 00:01 sh\n" };
      if (pid === "9002") return { stdout: " 9002 9001 9002 ttys010 12:00 /opt/homebrew/bin/agy\n" };
      if (pid === "9001") return { stdout: " 9001    1 9001 ttys010 20:00 /bin/zsh\n" };
      return { stdout: "" };
    };

    const procs = await defaultListProcessParents("darwin", { targetPid: 9003, execFile });
    assert.equal(procs.get(9003)?.ppid, 9002);
    assert.equal(procs.get(9002)?.ppid, 9001);
    assert.equal(procs.get(9001)?.ppid, 1);
    assert.ok(calls.some((a) => a[0] === "-axo"));
    assert.ok(calls.some((a) => a.includes("-p") && a.includes("9003")));

    // End-to-end verification: SessionBindings write succeeds with recovered live ancestry
    const generation = randomUUID();
    const a = makeNonCodexAgent("antigravity", "t-ps", 9002);
    const term = {
      address: a.localId,
      argv: interactiveAgentPtyArgv(["agy"], "darwin", "/bin/zsh", generation),
      pid: 9001,
      created_ms: 1_700_000_000_000,
      foreground: { pid: 9002 },
    };
    const bindings = new SessionBindings(8);
    bindings.observe([a], new Map([[a.localId, term]]));
    const hint = {
      ...selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, [HRP_OWNER_ENV]: "9001", HC_TERMINAL_ID: a.localId }),
      pid: 9003,
    };
    assert.equal(bindings.locate({ deviceId, agents: [a], hint, terminals: new Map([[a.localId, term]]), processes: procs, writing: true }).key, a.key);
  });

  test("defaultListProcessParents fails closed (empty map -> UNBOUND_INSTANCE on write) when target PID is dead or unresolvable", async () => {
    const execFile = async (_file: string, args: readonly string[]) => {
      if (args[0] === "-axo") throw new Error("ETIMEDOUT");
      return { stdout: "" };
    };
    const procs = await defaultListProcessParents("darwin", { targetPid: 999999, execFile });
    assert.equal(procs.size, 0);

    const generation = randomUUID();
    const a = makeNonCodexAgent("antigravity", "t-dead", 9002);
    const term = {
      address: a.localId,
      argv: interactiveAgentPtyArgv(["agy"], "darwin", "/bin/zsh", generation),
      pid: 9001,
      created_ms: 1_700_000_000_000,
      foreground: { pid: 9002 },
    };
    const bindings = new SessionBindings(8);
    bindings.observe([a], new Map([[a.localId, term]]));
    const hint = {
      ...selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, [HRP_OWNER_ENV]: "9001", HC_TERMINAL_ID: a.localId }),
      pid: 999999,
    };
    assert.throws(
      () => bindings.locate({ deviceId, agents: [a], hint, terminals: new Map([[a.localId, term]]), processes: procs, writing: true }),
      unbound,
    );
  });

  test("defaultListProcessParents retries full scan once on transient failure without targetPid", async () => {
    let attempts = 0;
    const execFile = async () => {
      attempts++;
      if (attempts === 1) throw new Error("transient ps failure");
      return { stdout: " 1200 1 1200 ttys001 01:00 zsh\n" };
    };
    const procs = await defaultListProcessParents("linux", { execFile });
    assert.equal(attempts, 2);
    assert.equal(procs.get(1200)?.name, "zsh");
  });

  test("Codex internal helpers (app-server, sandbox, exec-server) do not false-trigger nested-agent veto while genuine nested codex/claude stays blocked", async () => {
    // 1) Pure allowlist check on extractInternalHelperToken & isInternalHarnessHelper
    assert.equal(extractInternalHelperToken("/opt/bin/codex app-server --listen stdio"), "app-server");
    assert.equal(extractInternalHelperToken("/opt/bin/codex sandbox -- zsh -c ls"), "sandbox");
    assert.equal(extractInternalHelperToken("/opt/bin/codex exec-server"), "exec-server");
    assert.equal(extractInternalHelperToken("/opt/bin/codex --codex-run-as-apply-patch"), "--codex-run-as-apply-patch");
    // Genuine nested sessions / interactive CLI / secret flags MUST return undefined
    assert.equal(extractInternalHelperToken("/opt/bin/codex exec 'do task'"), undefined);
    assert.equal(extractInternalHelperToken("/opt/bin/codex resume --last"), undefined);
    assert.equal(extractInternalHelperToken("/opt/bin/codex -c token=secret"), undefined);
    assert.equal(extractInternalHelperToken("/opt/bin/claude"), undefined);

    assert.equal(isInternalHarnessHelper({ ppid: 100, name: "codex", helperToken: "app-server" }, "codex"), true);
    assert.equal(isInternalHarnessHelper({ ppid: 100, name: "codex", commPath: "/home/u/.codex/packages/app-server-daemon/releases/0.180.0/bin/codex" }, "codex"), true);
    assert.equal(isInternalHarnessHelper({ ppid: 100, name: "codex", helperToken: "app-server" }, "claude"), false);
    assert.equal(isInternalHarnessHelper({ ppid: 100, name: "codex" }, "codex"), false);
    assert.equal(isInternalHarnessHelper({ ppid: 100, name: "claude" }, "codex"), false);

    // 2) Full end-to-end defaultListProcessParents + SessionBindings.locate with real Codex app-server & sandbox ancestry
    const generation = randomUUID();
    const threadId = randomUUID();
    const codexAgent: Agent = {
      ...makeNonCodexAgent("codex", "t5tw", 27887, threadId),
      sessionKey: `codex:${threadId}`,
    };
    const term = {
      address: codexAgent.localId,
      argv: interactiveAgentPtyArgv(["codex"], "darwin", "/bin/zsh", generation),
      pid: 1898,
      created_ms: 1_700_000_000_000,
      foreground: { pid: 27887 },
    };
    const terminals = new Map([[codexAgent.localId, term]]);
    const bindings = new SessionBindings(8);
    bindings.observe([codexAgent], terminals);

    const execHelperPs = async (_file: string, args: readonly string[]) => {
      if (args[0] === "-axo") {
        return {
          stdout: [
            " 1898    1 1898 ttys062 20:00 /bin/zsh",
            "27887 1898 27887 ttys062 19:00 /opt/vendor/bin/codex",
            "27897 27887 27897 ?? 19:00 /home/demo/.codex/packages/app-server-daemon/releases/0.180.0/bin/codex",
            "27910 27897 27910 ?? 00:05 /opt/vendor/bin/codex",
            "87531 27910 87531 ?? 00:01 /bin/zsh",
          ].join("\n"),
        };
      }
      if (args.includes("pid=,args=")) {
        return {
          stdout: [
            "27887 /opt/vendor/bin/codex resume",
            "27897 /home/demo/.codex/packages/app-server-daemon/releases/0.180.0/bin/codex app-server --listen",
            "27910 /opt/vendor/bin/codex sandbox -- /bin/zsh -c hrp",
          ].join("\n"),
        };
      }
      return { stdout: "" };
    };

    const helperProcs = await defaultListProcessParents("darwin", { targetPid: 87531, execFile: execHelperPs });
    assert.equal(helperProcs.get(27897)?.helperToken, "app-server");
    assert.equal(helperProcs.get(27910)?.helperToken, "sandbox");
    assert.equal(helperProcs.get(27887)?.helperToken, undefined);

    const hint = {
      ...selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, CODEX_THREAD_ID: threadId, HC_TERMINAL_ID: codexAgent.localId }),
      pid: 87531,
    };
    assert.equal(
      bindings.locate({ deviceId, agents: [codexAgent], hint, terminals, processes: helperProcs, writing: true }).key,
      codexAgent.key,
    );

    // 3) True nested `codex exec` or nested `claude` running INSIDE `codex app-server` MUST STILL be rejected!
    for (const nestedProc of [
      { pid: 87500, row: { ppid: 27897, name: "codex", commPath: "/opt/vendor/bin/codex" } as ProcessInfo },
      { pid: 87500, row: { ppid: 27897, name: "claude", commPath: "/opt/bin/claude" } as ProcessInfo },
    ]) {
      const nestedMap = new Map(helperProcs);
      nestedMap.set(nestedProc.pid, nestedProc.row);
      nestedMap.set(87531, { ppid: nestedProc.pid, name: "zsh" });
      assert.throws(
        () => bindings.locate({ deviceId, agents: [codexAgent], hint, terminals, processes: nestedMap, writing: true }),
        unbound,
        `true nested ${nestedProc.row.name} inside codex app-server must remain blocked`,
      );
    }

    // 4) Node/Bun CLI wrapper (`node .../bin/codex`) spawning its direct vendor binary is allowed ONLY for `codex`.
    const vendorBinRow: ProcessInfo = {
      ppid: 27887,
      name: "codex",
      commPath: "/opt/lib/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex",
    };
    assert.equal(isInternalHarnessHelper(vendorBinRow, "codex", { ppid: 1898, name: "node" }, 27887), true);
    assert.equal(isInternalHarnessHelper(vendorBinRow, "claude", { ppid: 1898, name: "node" }, 27887), false);
    assert.equal(isInternalHarnessHelper(vendorBinRow, "codex", { ppid: 1898, name: "codex" }, 27887), false);
  });
});
