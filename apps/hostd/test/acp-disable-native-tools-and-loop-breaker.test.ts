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
  HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION,
  shouldIsolateNativeToolsForHarness,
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
    if (scenario === "lark_cli_permission") {
      const approved = result && result.outcome && result.outcome.optionId === "allow-once-id";
      write({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: approved ? "lark-cli-ok" : "lark-cli-denied" },
          },
        },
      });
      write({ id: pendingPromptId, result: { stopReason: "end_turn" } });
      pendingPromptId = null;
      return;
    }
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
    if (scenario === "bash_true_loop_then_ok_on_restart") {
      // Simulates a single-harness user who hit a transient tool_loop on launch #1,
      // then succeeds cleanly on the very next turn (launch #2) without 5m cooldown ban!
      const stateFile = logPath + ".restart-count";
      let launches = 0;
      try { launches = Number(fs.readFileSync(stateFile, "utf8")) || 0; } catch {}
      launches += 1;
      fs.writeFileSync(stateFile, String(launches), "utf8");
      if (launches === 1) {
        write({
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-transient-noop",
              kind: "execute",
              title: "bash",
              rawInput: { command: "true" },
              status: "in_progress",
            },
          },
        });
        return;
      }
      write({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered-ok:" + launches } },
        },
      });
      write({ id, result: { stopReason: "end_turn" } });
      return;
    }
    if (scenario === "lark_cli_permission") {
      pendingPromptId = id;
      pendingPermCount = 0;
      write({
        id: "perm-lark-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "tc-lark-1", kind: "execute", title: "bash", rawInput: { command: "lark-cli im messages list" } },
          options: [
            { optionId: "allow-once-id", kind: "allow_once", name: "Allow once" },
            { optionId: "reject-once-id", kind: "reject_once", name: "Reject once" },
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
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
      } catch {
        // Windows CI can transiently retain a temp-dir handle immediately after child termination
      }
    },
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

    const buddyHarnesses: AcpHarnessConfig[] = ACP_HARNESSES.filter(
      (h) => h.id === "workbuddy" || h.id === "codebuddy",
    );
    const runner = new AcpAssistantRunner({
      harnesses: buddyHarnesses,
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "*": "echo" }),
    });
    t.after(async () => {
      await runner.close();
      ws.cleanup();
    });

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

    let policyCallbackCount = 0;
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "workbuddy", label: "WorkBuddy", command: "codebuddy", args: ["--acp"], requiresHomeSubdir: ".workbuddy" }],
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "*": "stray_permissions_then_answer" }),
    });
    t.after(async () => {
      await runner.close();
      ws.cleanup();
    });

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
      t.after(async () => {
        await runner.close();
        ws.cleanup();
      });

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

  test("P0 #1: non-isolated harnesses (claude/codex/omp/antigravity) NEVER lose native tools (lark-cli/gh/git) even if disableNativeTools=true, while loop breaker remains active", async (t) => {
    assert.deepEqual([...HARNESSES_REQUIRING_NATIVE_TOOL_ISOLATION].sort(), ["codebuddy", "workbuddy"]);
    assert.equal(shouldIsolateNativeToolsForHarness("workbuddy", true), true);
    assert.equal(shouldIsolateNativeToolsForHarness("codebuddy", true), true);
    assert.equal(shouldIsolateNativeToolsForHarness("claude", true), false);
    assert.equal(shouldIsolateNativeToolsForHarness("codex", true), false);
    assert.equal(shouldIsolateNativeToolsForHarness("omp", true), false);

    const ws = makeTempPeerWorkspace("hp-acp-preserve-native-");

    let policyCalls = 0;
    const runner = new AcpAssistantRunner({
      harnesses: [
        { id: "claude", label: "Claude Code", command: "claude-native", args: ["--acp"] },
        { id: "workbuddy", label: "WorkBuddy", command: "wb-loop", args: ["--acp"] },
      ],
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, {
        "claude-native": "lark_cli_permission",
        "wb-loop": "bash_true_loop",
      }),
    });
    t.after(async () => {
      await runner.close();
      ws.cleanup();
    });

    // 1. Direct Claude turn with disableNativeTools=true STILL invokes onPermissionRequest so lark-cli works!
    const directRes = await runner.runPromptWithFallback({
      sessionKey: "s-claude-lark",
      harness: "claude",
      cwd: ws.dir,
      prompt: "帮我查飞书消息",
      permissionMode: "auto",
      disableNativeTools: true,
      onPermissionRequest: () => {
        policyCalls += 1;
        return { outcome: "selected", optionId: "allow-once-id" };
      },
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.text, "lark-cli-ok");
    assert.equal(policyCalls, 1, "Claude Code must invoke onPermissionRequest (acpToolPolicy) instead of hard-denying native tools");

    // 2. WorkBuddy failing over to fallback Claude MUST also let Claude run onPermissionRequest!
    const fallbackRes = await runner.runPromptWithFallback({
      sessionKey: "s-wb-to-claude",
      harness: "workbuddy",
      cwd: ws.dir,
      prompt: "查飞书群聊",
      permissionMode: "auto",
      disableNativeTools: true,
      fallbacks: [{ harness: "claude" }],
      onPermissionRequest: () => {
        policyCalls += 1;
        return { outcome: "selected", optionId: "allow-once-id" };
      },
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.usedHarness, "claude");
    assert.equal(fallbackRes.text, "lark-cli-ok");
    assert.equal(policyCalls, 2, "Fallback from workbuddy to claude must preserve claude's onPermissionRequest");

    // 3. Universal loop breaker STILL protects Claude if it hits bash("true")!
    const wsLoop = makeTempPeerWorkspace("hp-acp-claude-loop-");
    const loopRunner = new AcpAssistantRunner({
      harnesses: [{ id: "claude", label: "Claude Code", command: "claude-loop", args: ["--acp"] }],
      env: { ...process.env, HOME: wsLoop.homeDir },
      spawn: makeSpawnForScenario(wsLoop.peerScript, wsLoop.logPath, { "claude-loop": "bash_true_loop" }),
    });
    t.after(async () => {
      await loopRunner.close();
      wsLoop.cleanup();
    });
    const claudeLoop = await loopRunner.runPromptWithFallback({
      sessionKey: "s-claude-loop",
      harness: "claude",
      cwd: wsLoop.dir,
      prompt: "test loop",
      disableNativeTools: false,
      fallbackToRelayModel: true,
    });
    assert.equal(claudeLoop.ok, false);
    assert.equal(claudeLoop.reason, "tool_loop", "Universal runaway loop breaker must remain active on non-isolated harnesses");
  });

  test("P1 #9A: non-omp/buddy harness lacking sessionCapabilities.systemPrompt deduplicates 20KB static system prompt across same-session turns, re-sends on change or restart", async (t) => {
    const ws = makeTempPeerWorkspace("hp-acp-sys-dedup-");

    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "claude", label: "Claude Code", command: "claude-echo", args: ["--acp"] }],
      env: { ...process.env, HOME: ws.homeDir },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "*": "echo" }),
    });
    t.after(async () => {
      await runner.close();
      ws.cleanup();
    });

    const sysV1 = "FULL_20KB_SYSTEM_V1_" + "S".repeat(20_000);
    const sysV2 = "FULL_20KB_SYSTEM_V2_" + "T".repeat(20_000);

    // Turn 1: sends full 20KB sysV1
    const t1 = await runner.runPromptWithFallback({ sessionKey: "s-dedup", harness: "claude", cwd: ws.dir, system: sysV1, prompt: "p1" });
    assert.equal(t1.ok, true);
    // Turn 2 & Turn 3: same session, same sysV1 -> sends concise reminder instead of 20KB system prompt
    const t2 = await runner.runPromptWithFallback({ sessionKey: "s-dedup", harness: "claude", cwd: ws.dir, system: sysV1, prompt: "p2" });
    assert.equal(t2.ok, true);
    const t3 = await runner.runPromptWithFallback({ sessionKey: "s-dedup", harness: "claude", cwd: ws.dir, system: sysV1, prompt: "p3" });
    assert.equal(t3.ok, true);
    // Turn 4: system prompt changed to sysV2 -> sends full sysV2 once
    const t4 = await runner.runPromptWithFallback({ sessionKey: "s-dedup", harness: "claude", cwd: ws.dir, system: sysV2, prompt: "p4" });
    assert.equal(t4.ok, true);
    // Turn 5: same sysV2 -> deduplicated again!
    const t5 = await runner.runPromptWithFallback({ sessionKey: "s-dedup", harness: "claude", cwd: ws.dir, system: sysV2, prompt: "p5" });
    assert.equal(t5.ok, true);

    const logs = ws.readLog();
    assert.equal(logs.filter((e) => e.event === "spawn").length, 1, "All 5 turns must stay on one live session");
    const prompts = logs.filter((e) => e.event === "prompt");
    assert.equal(prompts.length, 5);

    const blockText = (idx: number) => ((prompts[idx]!.blocks as Array<{ text?: string }>) ?? []).map((b) => b.text ?? "").join("\n");
    assert.ok(blockText(0).includes("FULL_20KB_SYSTEM_V1_"), "Turn 1 must send full static system prompt");
    assert.ok(!blockText(1).includes("FULL_20KB_SYSTEM_V1_"), "Turn 2 must NOT re-send 20KB static system prompt");
    assert.ok(blockText(1).length < 500, `Turn 2 prompt should be concise, got ${blockText(1).length} chars`);
    assert.ok(!blockText(2).includes("FULL_20KB_SYSTEM_V1_"), "Turn 3 must NOT re-send 20KB static system prompt");
    assert.ok(blockText(3).includes("FULL_20KB_SYSTEM_V2_"), "Turn 4 must send updated system prompt when hash changes");
    assert.ok(!blockText(4).includes("FULL_20KB_SYSTEM_V2_"), "Turn 5 must deduplicate updated system prompt");
  });

  test("P1 #9B: tool_loop aborts cleanly WITHOUT imposing a 5-minute harness cooldown on single-harness users", async (t) => {
    const ws = makeTempPeerWorkspace("hp-acp-no-loop-cooldown-");

    let fakeNow = 1_700_000_000_000;
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "workbuddy", label: "WorkBuddy", command: "wb-recover", args: ["--acp"] }],
      env: { ...process.env, HOME: ws.homeDir },
      now: () => fakeNow,
      limits: { cooldownMs: 5 * 60_000 },
      spawn: makeSpawnForScenario(ws.peerScript, ws.logPath, { "wb-recover": "bash_true_loop_then_ok_on_restart" }),
    });
    t.after(async () => {
      await runner.close();
      ws.cleanup();
    });

    // Turn 1 hits transient tool_loop -> fails cleanly without recording a 5-minute cooldownUntil!
    const r1 = await runner.runPromptWithFallback({
      sessionKey: "s-single",
      harness: "workbuddy",
      cwd: ws.dir,
      prompt: "turn-1",
      disableNativeTools: true,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, "tool_loop");
    assert.equal(r1.attempted[0]?.cooldownUntil, undefined, "tool_loop MUST NOT set a 5-minute harness cooldown");

    // Turn 2 only 100ms later (well inside 5m cooldown window) -> immediately spawns fresh clean session and succeeds!
    fakeNow += 100;
    const r2 = await runner.runPromptWithFallback({
      sessionKey: "s-single",
      harness: "workbuddy",
      cwd: ws.dir,
      prompt: "turn-2",
      disableNativeTools: true,
    });
    assert.equal(r2.ok, true, `Single-harness user must not be locked out after tool_loop: ${JSON.stringify(r2)}`);
    assert.equal(r2.text, "recovered-ok:2");
  });
});
