import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  ACP_HARNESSES,
  ACP_IDENTICAL_TOOL_LOOP_LIMIT,
  AcpAssistantRunner,
  type AcpHarnessConfig,
} from "../src/acpAssistantRunner.ts";

/**
 * Fake ACP peer speaking JSON-RPC 2.0 over stdio.
 * Controlled via `process.env.FAKE_PEER_SCENARIO` and records every received RPC + argv + permission reply.
 */
const FAKE_ACP_PEER_JS = String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const scenario = process.env.FAKE_PEER_SCENARIO || "echo";
const logPath = process.env.FAKE_PEER_LOG || "";
const sessionId = "sess-" + Math.random().toString(36).slice(2, 8);
let promptCount = 0;

function appendLog(entry) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
}

// Log exact argv and system-prompt-file contents on launch
const sysIdx = process.argv.indexOf("--system-prompt-file");
let sysFileContent = null;
let sysFilePath = null;
if (sysIdx >= 0 && process.argv[sysIdx + 1]) {
  sysFilePath = process.argv[sysIdx + 1];
  try { sysFileContent = fs.readFileSync(sysFilePath, "utf8"); } catch {}
}
appendLog({
  event: "spawn",
  argv: process.argv.slice(2),
  sysFilePath,
  sysFileContent,
});

function write(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

let pendingPromptId = null;
let pendingPermCount = 0;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params, result } = msg;

  // Response to our session/request_permission call
  if (id !== undefined && !method && result !== undefined) {
    appendLog({ event: "permission_reply", id, result });
    if (scenario === "stray_permissions_then_answer") {
      pendingPermCount += 1;
      if (pendingPermCount === 1) {
        // Send a second stray permission (Bash without reject_once option)
        write({
          id: "perm-2",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tc-bash-1", kind: "execute", title: "bash", rawInput: { command: "ls" } },
            options: [{ optionId: "allow-once-id", kind: "allow_once", name: "Allow once" }],
          },
        });
        return;
      }
      // After both stray native permissions are denied, model answers cleanly with Relay JSON
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: '{"tool_calls":[{"name":"browser_act","input":{"op":"snapshot"}}]}' },
          },
        },
      });
      write({ id: pendingPromptId, result: { stopReason: "end_turn" } });
      pendingPromptId = null;
      return;
    }
    if (scenario === "stray_permission_loop") {
      pendingPermCount += 1;
      // Keep requesting the exact same stray permission to verify loop breaker fires!
      if (pendingPermCount < 5) {
        write({
          id: "perm-loop-" + pendingPermCount,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tc-perm-" + pendingPermCount, kind: "search", title: "grep", rawInput: { pattern: "run_action_chain" } },
            options: [
              { optionId: "allow-once", kind: "allow_once", name: "Allow" },
              { optionId: "reject-once", kind: "reject_once", name: "Reject" },
            ],
          },
        });
      }
      return;
    }
    return;
  }

  if (method === "initialize") {
    write({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-buddy", version: "1.0.0" },
        agentCapabilities: { sessionCapabilities: {} },
      },
    });
    return;
  }
  if (method === "session/new") {
    write({ id, result: { sessionId, models: { currentModelId: "deepseek-v4.1-flash", availableModels: [] } } });
    return;
  }
  if (method === "session/cancel") {
    appendLog({ event: "session_cancel", sessionId: params && params.sessionId });
    return;
  }
  if (method === "session/prompt") {
    promptCount += 1;
    appendLog({ event: "prompt", count: promptCount, blocks: params && params.prompt });
    if (scenario === "echo") {
      write({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + promptCount } },
        },
      });
      write({ id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario === "stray_permissions_then_answer") {
      pendingPromptId = id;
      pendingPermCount = 0;
      // First stray permission: a "safeTool" Read inside workspace (would have been auto-allowed if disableNativeTools weren't enforced!)
      write({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-read-1", kind: "read", title: "Read", rawInput: { path: "README.md" } },
          options: [
            { optionId: "allow-once-id", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-once-id", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
      return;
    }
    if (scenario === "stray_permission_loop") {
      pendingPromptId = id;
      pendingPermCount = 0;
      write({
        id: "perm-loop-0",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-perm-0", kind: "search", title: "grep", rawInput: { pattern: "run_action_chain" } },
          options: [
            { optionId: "allow-once", kind: "allow_once", name: "Allow" },
            { optionId: "reject-once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      return;
    }
    if (scenario === "bash_true_loop" || scenario === "bash_colon_loop") {
      const cmd = scenario === "bash_colon_loop" ? " : " : "true";
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-noop-1",
            kind: "execute",
            title: "bash",
            rawInput: { command: cmd },
            status: "in_progress",
          },
        },
      });
      // Intentionally hang after emitting bash("true") to verify circuit breaker fires immediately!
      return;
    }
    if (scenario === "identical_3x_loop") {
      for (let i = 1; i <= 3; i += 1) {
        write({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-dup-" + i,
              kind: "execute",
              title: "bash",
              rawInput: { command: 'grep -rl "run_action_chain" /' },
              status: "in_progress",
            },
          },
        });
      }
      return;
    }
    if (scenario === "single_call_many_updates_ok") {
      // One real tool call with 5 progress updates + 2 identical calls separated by a different call -> MUST NOT false-positive!
      for (let u = 1; u <= 5; u += 1) {
        write({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: u === 1 ? "tool_call" : "tool_call_update",
              toolCallId: "tc-single-1",
              kind: "execute",
              title: "bash",
              rawInput: { command: "git status" },
              status: u === 5 ? "completed" : "in_progress",
            },
          },
        });
      }
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-single-2",
            kind: "execute",
            title: "bash",
            rawInput: { command: "git status" },
            status: "completed",
          },
        },
      });
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-other-3",
            kind: "read",
            title: "read",
            rawInput: { path: "package.json" },
            status: "completed",
          },
        },
      });
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-single-4",
            kind: "execute",
            title: "bash",
            rawInput: { command: "git status" },
            status: "completed",
          },
        },
      });
      write({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all-clear" } },
        },
      });
      write({ id, result: { stopReason: "end_turn" } });
      return;
    }
  }
  if (id !== undefined) {
    write({ id, error: { code: -32601, message: "Method not found" } });
  }
});
`;

function makeTempPeerWorkspace(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const peerScript = join(dir, "fake-peer.cjs");
  const logPath = join(dir, "peer.jsonl");
  const homeDir = join(dir, "home");
  mkdirSync(join(homeDir, ".workbuddy"), { recursive: true });
  writeFileSync(peerScript, FAKE_ACP_PEER_JS, "utf8");
  return {
    dir,
    peerScript,
    logPath,
    homeDir,
    readLog: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeSpawnForScenario(peerScript: string, logPath: string, scenarioByHarness: Record<string, string>) {
  return (command: string, args: string[], options: Parameters<typeof spawn>[2]): ChildProcessWithoutNullStreams => {
    const scenario = scenarioByHarness[command] ?? scenarioByHarness["*"] ?? "echo";
    return spawn(process.execPath, [peerScript, ...args], {
      ...options,
      env: {
        ...options?.env,
        FAKE_PEER_SCENARIO: scenario,
        FAKE_PEER_LOG: logPath,
      },
    }) as ChildProcessWithoutNullStreams;
  };
}

describe("Hostd ACP disableNativeTools (--tools \"\", --system-prompt-file, permission denial) & tool-loop circuit breaker", () => {
  test("workbuddy & codebuddy pass --tools \"\" and --system-prompt-file when disableNativeTools=true, restart cleanly on toggle, and avoid re-stuffing system prompt", async (t) => {
    const ws = makeTempPeerWorkspace("hp-acp-buddy-args-");
    t.after(() => ws.cleanup());

    const buddyHarnesses: AcpHarnessConfig[] = ACP_HARNESSES.filter(
      (h) => h.id === "workbuddy" || h.id === "codebuddy",
    );
    const runner = new AcpAssistantRunner({
      harnesses: buddyHarnesses,
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "*": "echo" }),
    });
    t.after(() => runner.close());

    const staticSystem = "STATIC_SYSTEM_PROMPT_20KB_GUARD_" + "X".repeat(256);

    // 1. WorkBuddy with disableNativeTools=true
    const r1 = await runner.runPromptWithFallback({
      sessionKey: "s-wb",
      harness: "workbuddy",
      cwd: ws.dir,
      system: staticSystem,
      prompt: "round-1",
      disableNativeTools: true,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.text, "ok:1");

    // 2. Second round on same session reuses process and MUST NOT re-stuff staticSystem into prompt blocks!
    const r2 = await runner.runPromptWithFallback({
      sessionKey: "s-wb",
      harness: "workbuddy",
      cwd: ws.dir,
      system: staticSystem,
      prompt: "round-2",
      disableNativeTools: true,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.text, "ok:2");

    let logs = ws.readLog();
    const spawns1 = logs.filter((e) => e.event === "spawn");
    assert.equal(spawns1.length, 1, "Same disableNativeTools + same system must reuse warm session");
    const argv1 = spawns1[0]!.argv as string[];
    const toolsFlagIdx = argv1.indexOf("--tools");
    assert.ok(toolsFlagIdx >= 0, `Expected --tools flag in argv: ${JSON.stringify(argv1)}`);
    assert.equal(argv1[toolsFlagIdx + 1], "", "Expected empty string value right after --tools");
    assert.ok(argv1.includes("--system-prompt-file"), `Expected --system-prompt-file in argv: ${JSON.stringify(argv1)}`);
    assert.equal(spawns1[0]!.sysFileContent, staticSystem);
    const firstSysFilePath = spawns1[0]!.sysFilePath as string;

    const prompts = logs.filter((e) => e.event === "prompt");
    assert.equal(prompts.length, 2);
    for (const p of prompts) {
      const blocks = p.blocks as Array<{ text?: string }>;
      assert.equal(
        blocks.some((b) => (b.text ?? "").includes("STATIC_SYSTEM_PROMPT_20KB_GUARD_")),
        false,
        "System prompt delivered via --system-prompt-file must NOT be re-stuffed into session/prompt blocks",
      );
    }

    // 3. Toggle disableNativeTools -> false MUST restart session WITHOUT --tools "" and clean up old temp dir
    const r3 = await runner.runPromptWithFallback({
      sessionKey: "s-wb",
      harness: "workbuddy",
      cwd: ws.dir,
      system: staticSystem,
      prompt: "round-3-native-enabled",
      disableNativeTools: false,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.text, "ok:1", "Session must have restarted fresh after disableNativeTools toggle");

    logs = ws.readLog();
    const spawns2 = logs.filter((e) => e.event === "spawn");
    assert.equal(spawns2.length, 2);
    const argv2 = spawns2[1]!.argv as string[];
    assert.equal(argv2.includes("--tools"), false, "disableNativeTools=false must NOT pass --tools \"\"");
    assert.equal(existsSync(dirname(firstSysFilePath)), false, "Closed session temp system-prompt dir must be cleaned up");

    // 4. CodeBuddy with disableNativeTools=true also passes --tools ""
    const r4 = await runner.runPromptWithFallback({
      sessionKey: "s-cb",
      harness: "codebuddy",
      cwd: ws.dir,
      system: staticSystem,
      prompt: "cb-round-1",
      disableNativeTools: true,
    });
    assert.equal(r4.ok, true);
    logs = ws.readLog();
    const cbSpawn = logs.filter((e) => e.event === "spawn")[2]!;
    const cbArgv = cbSpawn.argv as string[];
    assert.equal(cbArgv[cbArgv.indexOf("--tools") + 1], "");
  });

  test("disableNativeTools=true immediately denies stray native tool permission prompts (Read/Bash) WITHOUT calling onPermissionRequest", async (t) => {
    const ws = makeTempPeerWorkspace("hp-acp-deny-perm-");
    t.after(() => ws.cleanup());

    let policyCallbackCount = 0;
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "workbuddy", label: "WorkBuddy", command: "codebuddy", args: ["--acp"], requiresHomeSubdir: ".workbuddy" }],
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "*": "stray_permissions_then_answer" }),
    });
    t.after(() => runner.close());

    const res = await runner.runPromptWithFallback({
      sessionKey: "s-deny",
      harness: "workbuddy",
      cwd: ws.dir,
      prompt: "帮我截图",
      permissionMode: "full",
      disableNativeTools: true,
      onPermissionRequest: () => {
        policyCallbackCount += 1;
        return { outcome: "selected", optionId: "allow-once-id" };
      },
    });

    assert.equal(res.ok, true);
    assert.match(res.text, /browser_act/);
    assert.equal(policyCallbackCount, 0, "onPermissionRequest MUST NEVER be invoked when disableNativeTools=true");

    const permReplies = ws.readLog().filter((e) => e.event === "permission_reply");
    assert.equal(permReplies.length, 2);
    assert.deepEqual(permReplies[0]!.result, {
      outcome: { outcome: "selected", optionId: "reject-once-id" },
    });
    assert.deepEqual(permReplies[1]!.result, {
      outcome: { outcome: "cancelled" },
    });
  });

  test("circuit breaker immediately cancels bash(\"true\"), bash(\":\"), 3x identical tool loops, and stray permission loops as retryable tool_loop (with zero false positives on normal updates)", async (t) => {
    assert.equal(ACP_IDENTICAL_TOOL_LOOP_LIMIT, 3);

    const runLoopCase = async (scenario: string, fallbackOk: boolean) => {
      const ws = makeTempPeerWorkspace(`hp-acp-loop-${scenario}-`);
      t.after(() => ws.cleanup());

      const runner = new AcpAssistantRunner({
        harnesses: [
          { id: "workbuddy", label: "WorkBuddy", command: "primary-loop", args: ["--acp"] },
          { id: "omp", label: "OMP", command: "fallback-healthy", args: ["acp"] },
        ],
        env: { ...process.env, HOME: ws.homeDir },
        spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, {
          "primary-loop": scenario,
          "fallback-healthy": "echo",
        }),
      });
      t.after(() => runner.close());

      const t0 = Date.now();
      const res = await runner.runPromptWithFallback({
        sessionKey: `s-${scenario}`,
        harness: "workbuddy",
        cwd: ws.dir,
        prompt: "执行测试",
        disableNativeTools: true,
        ...(fallbackOk ? { fallbacks: [{ harness: "omp" }] } : { fallbackToRelayModel: true }),
      });
      const elapsed = Date.now() - t0;
      const logs = ws.readLog();
      return { res, elapsed, logs };
    };

    // 1. bash("true") -> immediate session/cancel + retryable failover to healthy fallback
    const trueRes = await runLoopCase("bash_true_loop", true);
    assert.ok(trueRes.elapsed < 3_000, `bash("true") must break immediately, took ${trueRes.elapsed}ms`);
    assert.equal(trueRes.res.ok, true);
    assert.equal(trueRes.res.usedHarness, "omp");
    assert.equal(trueRes.res.fellBack, true);
    assert.equal(trueRes.res.fallbackReason, "tool_loop");
    assert.equal(trueRes.logs.some((e) => e.event === "session_cancel"), true);

    // 2. bash(":") without fallback -> exhausts cleanly with reason="tool_loop" & fallbackToModelMode=true
    const colonRes = await runLoopCase("bash_colon_loop", false);
    assert.equal(colonRes.res.ok, false);
    assert.equal(colonRes.res.reason, "tool_loop");
    assert.equal(colonRes.res.fallbackToModelMode, true);
    assert.equal(colonRes.logs.some((e) => e.event === "session_cancel"), true);

    // 3. 3x identical grep -rl "run_action_chain" loop -> breaks cleanly with tool_loop
    const dupRes = await runLoopCase("identical_3x_loop", false);
    assert.equal(dupRes.res.ok, false);
    assert.equal(dupRes.res.reason, "tool_loop");
    assert.equal(dupRes.res.fallbackToModelMode, true);
    assert.equal(dupRes.logs.some((e) => e.event === "session_cancel"), true);

    // 4. 3x identical stray permission loop -> breaks cleanly with tool_loop
    const permLoopRes = await runLoopCase("stray_permission_loop", false);
    assert.equal(permLoopRes.res.ok, false);
    assert.equal(permLoopRes.res.reason, "tool_loop");
    assert.equal(permLoopRes.logs.some((e) => e.event === "session_cancel"), true);

    // 5. Negative check: 5 streaming updates on 1 toolCallId + non-3x calls MUST succeed with 0 false positives
    const okRes = await runLoopCase("single_call_many_updates_ok", false);
    assert.equal(okRes.res.ok, true);
    assert.equal(okRes.res.text, "all-clear");
    assert.equal(okRes.logs.some((e) => e.event === "session_cancel"), false);
  });
});
