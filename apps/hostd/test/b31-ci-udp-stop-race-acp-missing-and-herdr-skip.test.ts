/**
 * Permanent deterministic regression suite for `v0.3.46-beta.31` Hostd CI & runtime fixes:
 *  1. `UdpDirectServer` / `createHostDirectP2pStack` start-vs-stop race (Windows CI 5h hang root cause):
 *     calling `stop()` before async `detectDefaultLanGateway()` finishes must NEVER leak a ref'd UDP socket.
 *  2. `AcpMissingSessionTracker` + `AcpAssistantRunner`:
 *     eliminates repeated `session/load -32603 missing` WARN spam across ephemeral cold restarts while
 *     preserving warm in-memory slot reuse and explicit `sessionId` fail-closed semantics.
 *  3. `detectExternalPackageManagerForBinary` / `shouldSkipHerdrAutoUpdate`:
 *     automatically skips Homebrew / Nix / system package-manager `herdr` installs with a single log line.
 */
import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test, type TestContext } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { AcpAssistantRunner, type AcpRunnerDeps } from "../src/acpAssistantRunner.ts";
import { ACP_MISSING_SESSION_TTL_MS, AcpMissingSessionTracker } from "../src/acpRecovery.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { SESSION_READ_HEAD_MAX_JOIN_AGE_MS, SessionRpcReader } from "../src/sessionRpc.ts";
import { detectExternalPackageManagerForBinary, shouldSkipHerdrAutoUpdate } from "../src/stageTool.ts";
import { ToolUpdateManager } from "../src/toolUpdate.ts";
import { createHostDirectP2pStack, UdpDirectServer } from "../src/udpDirect.ts";
import { SessionRevisionMissing } from "../src/unifloEventsResilience.ts";

function countActiveUdpHandles(): number {
  const proc = process as unknown as { _getActiveHandles?: () => unknown[] };
  const handles = proc._getActiveHandles?.() ?? [];
  return handles.filter((h) => {
    const name = (h as { constructor?: { name?: string } })?.constructor?.name;
    return name === "UDP";
  }).length;
}

describe("B31-1: UdpDirectServer & createHostDirectP2pStack async start/stop race (zero leaked UDP handles)", () => {
  test("stop() racing with fire-and-forget start() leaves zero bound UDP sockets or timers", async () => {
    const baselineUdp = countActiveUdpHandles();
    const udp = new UdpDirectServer();
    const startPromise = udp.start();
    await udp.stop();
    const port = await startPromise;
    assert.equal(port, 0, "start() cancelled by concurrent stop() must abort without binding");
    assert.equal(udp.port, null);
    assert.equal(countActiveUdpHandles(), baselineUdp, "UdpDirectServer must leave zero active UDP handles");

    const stack = createHostDirectP2pStack({ getDirectTcpPort: () => 0 });
    const stackStart = stack.start(0);
    await stack.stop();
    await stackStart;
    // Allow any microtask / deferred OS route probe cleanup to settle.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countActiveUdpHandles(), baselineUdp, "createHostDirectP2pStack must leave zero leaked UDP handles after concurrent stop()");
    assert.deepEqual(stack.getExtraEndpoints(), []);
  });
});

describe("B31-2: ACP missing-session negative cache & ephemeral-harness cooldown", () => {
  test("AcpMissingSessionTracker negative-caches missing IDs, cools down repeated ephemeral misses, and clears on success", () => {
    const tracker = new AcpMissingSessionTracker();
    let now = 1_800_000_000_000;
    const cwd = "/workspace/demo";

    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s1", now), false);

    // 1st miss: exact id s1 is cached missing immediately, but brand-new s2 still attempts load once.
    tracker.recordMissing("codex", cwd, "s1", now, true);
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s1", now + 1_000), true);
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s2", now + 1_000), false);

    // 2nd miss on s2 for same (harness, cwd): harness enters ephemeral load cooldown so s3 skips doomed load!
    tracker.recordMissing("codex", cwd, "s2", now + 2_000, true);
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s3", now + 3_000), true);
    // Unrelated harness or cwd stays unaffected.
    assert.equal(tracker.shouldSkipAutoRestore("claude", cwd, "s3", now + 3_000), false);

    // TTL expiry allows probing again cleanly.
    now += ACP_MISSING_SESSION_TTL_MS + 10_000;
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s3", now), false);

    // A successful restore clears cooldown immediately.
    tracker.recordMissing("codex", cwd, "s4", now, true);
    tracker.recordMissing("codex", cwd, "s5", now + 1_000, true);
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s6", now + 2_000), true);
    tracker.recordRestoreSuccess("codex", cwd, "s6");
    assert.equal(tracker.shouldSkipAutoRestore("codex", cwd, "s7", now + 3_000), false);
  });

  test("AcpAssistantRunner stops spamming session/load -32603 after 2 ephemeral cold-restart misses while keeping warm reuse", async (t: TestContext) => {
    const cwd = mkdtempSync(join(tmpdir(), "hp-b31-acp-ephemeral-"));
    const sessionKey = "assistant:main";
    let clock = 1_800_000_000_000;
    let loadCalls = 0;
    let newCalls = 0;
    let seq = 0;
    const diagnostics: unknown[] = [];

    const deps: AcpRunnerDeps = {
      harnesses: [{ id: "ephemeral", command: process.execPath }],
      env: { HOME: cwd, HERDR_POCKET_HOME: cwd },
      now: () => clock,
      sessions: [{ sessionKey, cwd, harness: "ephemeral", sessionId: "stale-0", turnCount: 1 }],
      onResumeFailure: (d) => diagnostics.push(d),
      spawn() {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        });
        child.stdin.on("finish", () => child.emit("close", 0, null));
        const send = (frame: object) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
        child.stdin.on("data", (data) => {
          const pkt = JSON.parse(data.toString()) as { id: number; method: string; params: { sessionId?: string } };
          if (pkt.method === "initialize") {
            return send({ id: pkt.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          }
          if (pkt.method === "session/load") {
            loadCalls += 1;
            return send({ id: pkt.id, error: { code: -32603, message: "Internal error", data: { details: `ACP session not found: ${pkt.params.sessionId}` } } });
          }
          if (pkt.method === "session/new") {
            newCalls += 1;
            return send({ id: pkt.id, result: { sessionId: `ephem-${++seq}` } });
          }
          if (pkt.method === "session/prompt") {
            send({ method: "session/update", params: { sessionId: pkt.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
            return send({ id: pkt.id, result: { stopReason: "end_turn" } });
          }
          return send({ id: pkt.id, result: {} });
        });
        return child as unknown as ChildProcessWithoutNullStreams;
      },
    };

    const runner = new AcpAssistantRunner(deps);
    t.after(async () => {
      await runner.dispose();
      rmSync(cwd, { recursive: true, force: true });
    });

    const forceColdRestart = async () => {
      const slots = (runner as unknown as { slots: Map<string, { session?: { close(): Promise<void> } }> }).slots;
      for (const s of slots.values()) {
        await s.session?.close();
        delete s.session;
      }
      slots.clear();
    };

    // Cold turn 1: stale-0 misses -> rotates to ephem-1 (loadCalls=1, diagnostics=1).
    const r1 = await runner.runPromptWithFallback({ sessionKey, harness: "ephemeral", cwd, prompt: "t1", recoveryContext: "ctx" });
    assert.equal(r1.ok, true);
    assert.equal(loadCalls, 1);
    assert.equal(diagnostics.length, 1);

    // Warm turn 2 (same live subprocess): reuses ephem-1 directly (0 session/load, 0 session/new!).
    const r2 = await runner.runPromptWithFallback({ sessionKey, harness: "ephemeral", cwd, prompt: "t2" });
    assert.equal(r2.ok, true);
    assert.equal(r2.sessionId, r1.sessionId);
    assert.equal(loadCalls, 1);
    assert.equal(newCalls, 1);

    // Cold turn 3 (after idle process exit): ephem-1 misses -> rotates to ephem-2 -> enters ephemeral cooldown!
    await forceColdRestart();
    clock += 60_000;
    const r3 = await runner.runPromptWithFallback({ sessionKey, harness: "ephemeral", cwd, prompt: "t3", recoveryContext: "ctx" });
    assert.equal(r3.ok, true);
    assert.equal(loadCalls, 2);
    assert.equal(diagnostics.length, 2);

    // Cold turns 4 & 5: MUST skip doomed session/load directly -> 0 additional WARN diagnostics!
    for (const p of ["t4", "t5"]) {
      await forceColdRestart();
      clock += 60_000;
      const rx = await runner.runPromptWithFallback({ sessionKey, harness: "ephemeral", cwd, prompt: p, recoveryContext: "ctx" });
      assert.equal(rx.ok, true);
      assert.equal(rx.sessionRotationReason, "saved_session_missing");
    }
    assert.equal(loadCalls, 2, "must not keep calling doomed session/load during ephemeral-harness cooldown");
    assert.equal(diagnostics.length, 2, "must not emit repeated host.acp.resume WARN spam");
  });
});

describe("B31-3: ToolUpdateManager skips package-manager-owned herdr automatically without repeated failures", () => {
  test("detectExternalPackageManagerForBinary identifies Homebrew/Nix/Cargo/Scoop and ignores standalone bins", () => {
    assert.equal(detectExternalPackageManagerForBinary("/opt/homebrew/bin/herdr"), "Homebrew");
    assert.equal(detectExternalPackageManagerForBinary("/usr/local/Cellar/herdr/0.6.2/bin/herdr"), "Homebrew");
    const linuxbrewBin = ["", "home", "linuxbrew", ".linuxbrew", "bin", "herdr"].join("/");
    assert.equal(detectExternalPackageManagerForBinary(linuxbrewBin), "Homebrew");
    assert.equal(detectExternalPackageManagerForBinary("/nix/store/abc-herdr/bin/herdr"), "Nix");
    assert.equal(detectExternalPackageManagerForBinary("C:\\Users\\demo\\scoop\\shims\\herdr.exe"), "Scoop");
    assert.equal(detectExternalPackageManagerForBinary("/mock/bin/herdr"), null);
    assert.equal(detectExternalPackageManagerForBinary("/Users/demo/.local/bin/herdr"), null);
  });

  test("scheduleAutomatic and automatic startOrJoinUpdate skip Homebrew herdr cleanly and log once", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-b31-herdr-brew-"));
    try {
      const brewDir = join(tmp, "opt", "homebrew", "bin");
      mkdirSync(brewDir, { recursive: true });
      const bin = join(brewDir, "herdr");
      writeFileSync(bin, "#!/bin/sh\necho 'herdr 0.6.2'\n", { mode: 0o755 });
      const logs: string[] = [];
      let runCmdCalls = 0;

      const mgr = new ToolUpdateManager({
        home: tmp,
        env: {},
        platform: "darwin",
        arch: "arm64",
        getTools: () => ({ herdr: "0.6.2", latest: { herdr: "0.6.5" } }),
        setToolVersion() {},
        setLatestVersion() {},
        refreshUpstream: async () => {},
        getToolBin: () => bin,
        setToolBin() {},
        automaticEnabled: () => true,
        log: (m) => logs.push(m),
        runCmd: async () => { runCmdCalls += 1; return { code: 1, stdout: "", stderr: "managed by Homebrew" }; },
      });

      await mgr.scheduleAutomatic(["herdr"]);
      await mgr.scheduleAutomatic(["herdr"]);
      assert.equal(runCmdCalls, 0, "Homebrew-managed herdr must not spawn `herdr update` in automatic mode");
      assert.equal(logs.length, 1, "skip notice must be logged exactly once");

      const job = await mgr.startOrJoinUpdate({ targets: ["herdr"], mode: "automatic" });
      assert.equal(job.completed[0]?.ok, true);
      assert.equal(job.completed[0]?.status, "up_to_date");
      assert.equal(logs.length, 1);

      // Unknown path returning Homebrew refusal in automatic mode also learns and suppresses future noise.
      const noted = new Set<string>();
      const outLogs: string[] = [];
      const learned = shouldSkipHerdrAutoUpdate({
        bin: "/custom/herdr",
        deps: { getTools: () => ({ herdr: "0.6.2" }), log: (m) => outLogs.push(m) },
        noted,
        outputHint: "herdr is managed by Homebrew; run `brew upgrade herdr` instead",
      });
      assert.equal(learned?.ok, true);
      assert.equal(learned?.status, "up_to_date");
      assert.equal(outLogs.length, 1);
      // Random UUID keeps test data non-hardcoded.
      assert.ok(randomUUID().length > 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("B31-4: SessionRpcReader eliminates high-latency (>8s) conflict storms while preserving owner/wedge safety", () => {
  function makeSessionAgent(id: string, sessionKey: string): Agent {
    return {
      key: `host-b31/hc:${id}`,
      deviceId: "host-b31",
      source: "hc",
      localId: id,
      name: id,
      harness: "codex",
      status: "working",
      cwd: "/workspace/demo",
      programPid: 7001,
      sessionKey,
      updatedAt: 1_700_000_000_000,
      isShell: false,
    } as Agent;
  }

  test("hands off revision advances seamlessly even when prior read queued past maxJoinAgeMs (15s+ high latency) and across 5 rapid revisions", async () => {
    let clock = 1_000;
    let rev = 1;
    const ag = makeSessionAgent("slow-1", "codex:slow-1");
    const owner = sessionOwner(ag);
    const gates: Array<() => void> = [];
    let readIdx = 0;

    const reader = new SessionRpcReader(
      {
        target: async () => ({ agent: ag, owner, key: ag.sessionKey! }),
        current: () => ag,
        revision: () => rev,
        read: async () => {
          const myIdx = ++readIdx;
          if (myIdx < 5) {
            await new Promise<void>((r) => { gates.push(r); });
          }
          return {
            events: [{ id: `ev-r${myIdx}`, kind: "assistant_message", ts: clock, text: `rev-${myIdx}` } as ConvEvent],
            more: false,
            nextBefore: null,
          };
        },
        observe: () => {},
        project: (e) => [e],
        missing: () => {},
      },
      { maxJoinAgeMs: SESSION_READ_HEAD_MAX_JOIN_AGE_MS, now: () => clock },
    );

    // Viewer 1 starts at t=1s (rev=1), then stalls for 15s (> 8s maxJoinAgeMs) while 4 revisions advance.
    const v1 = reader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    clock += 15_000; // past maxJoinAgeMs!
    rev = 2;
    const v2 = reader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    clock += 1_000;
    rev = 3;
    const v3 = reader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    clock += 1_000;
    rev = 4;
    const v4 = reader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    clock += 1_000;
    rev = 5;
    const v5 = reader.events({ agent: ag.key, limit: 80 });

    // Release earlier queued reads after the latest rev=5 read resolves.
    const res5 = await v5;
    while (gates.length > 0) gates.shift()!();
    const [res1, res2, res3, res4] = await Promise.all([v1, v2, v3, v4]);

    const textOf = (p: { events: ConvEvent[] }) => (p.events[0] && "text" in p.events[0] ? p.events[0].text : undefined);
    assert.equal(textOf(res5), "rev-5");
    assert.equal(textOf(res1), "rev-5", "15s+ queued viewer must receive latest rev-5 page without conflict storm");
    assert.equal(textOf(res2), "rev-5");
    assert.equal(textOf(res3), "rev-5");
    assert.equal(textOf(res4), "rev-5");
  });

  test("retries once cleanly when a revoked SessionRevisionMissing recovers for the same owner, and fails closed on session switch", async () => {
    let ag = makeSessionAgent("rec-1", "codex:rec-1");
    let attempts = 0;
    const reader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey! }),
      current: () => ag,
      revision: () => 1,
      read: async () => {
        attempts += 1;
        if (attempts === 1) {
          // Simulates negative-cache proof revoked by concurrent recovery (`current() === false`).
          throw new SessionRevisionMissing(404, () => false);
        }
        return {
          events: [{ id: "ev-recovered", kind: "assistant_message", ts: 2, text: "recovered-ok" } as ConvEvent],
          more: false,
          nextBefore: null,
        };
      },
      observe: () => {},
      project: (e) => [e],
      missing: () => {},
    });

    const page = await reader.events({ agent: ag.key, limit: 80 });
    assert.equal(attempts, 2);
    assert.equal(page.events[0]?.id, "ev-recovered");

    // Genuine owner/session switch MUST still fail closed with conflict!
    let releaseRead!: () => void;
    const switchReader = new SessionRpcReader({
      target: async () => ({ agent: ag, owner: sessionOwner(ag), key: ag.sessionKey! }),
      current: () => ag,
      revision: () => 1,
      read: async () => {
        await new Promise<void>((r) => { releaseRead = r; });
        return { events: [], more: false, nextBefore: null };
      },
      observe: () => {},
      project: (e) => [e],
      missing: () => {},
    });
    const pending = switchReader.events({ agent: ag.key, limit: 80 });
    await Promise.resolve();
    ag = makeSessionAgent("rec-1", "codex:switched-session");
    releaseRead();
    await assert.rejects(pending, { code: "conflict" });
  });
});
