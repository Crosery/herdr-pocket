import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, test } from "node:test";
import {
  AcpAssistantRunner,
  resolveAcpEffortConfigValue,
} from "../src/acpAssistantRunner.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

describe("OMP ACP soul projection (--no-rules --no-context-files --system-prompt), effort clamping, and live streaming", () => {
  test("omp spawns with --no-rules --no-context-files --system-prompt <system> before acp and does not duplicate system into session/prompt user blocks", async () => {
    const spawnedCalls: Array<{ command: string; args: string[] }> = [];

    const fakeOmpScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      const argv = process.argv.slice(1);
      const sysIdx = argv.indexOf("--system-prompt");
      const cliSystem = sysIdx >= 0 ? argv[sysIdx + 1] : "";
      const setCalls = [];
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          // Match real omp v19.7.0: systemPrompt is NOT advertised in sessionCapabilities!
          send({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { list: {}, fork: {}, resume: {}, close: {} },
              },
              agentInfo: { name: "omp", version: "19.7.0" },
            },
          });
          return;
        }
        if (msg.method === "session/new") {
          send({
            id: msg.id,
            result: {
              sessionId: "omp-sess-soul-1",
              configOptions: [
                {
                  id: "model",
                  category: "model",
                  name: "Model",
                  currentValue: "google-ai-ultra/gemini-4-neon",
                  options: [
                    { value: "google-ai-ultra/gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
                    { value: "google-ai-ultra/gemini-4-neon", name: "Gemini 4 Neon" },
                  ],
                },
                {
                  id: "thinking",
                  category: "thought_level",
                  name: "Thinking",
                  currentValue: "high",
                  options: [
                    { value: "off", name: "Off" },
                    { value: "auto", name: "Auto" },
                    { value: "low", name: "low" },
                    { value: "medium", name: "medium" },
                    { value: "high", name: "high" },
                    { value: "xhigh", name: "xhigh" },
                  ],
                },
              ],
            },
          });
          return;
        }
        if (msg.method === "session/set_config_option") {
          setCalls.push({ configId: msg.params.configId, value: msg.params.value });
          // Reject any effort value outside advertised omp thinking options
          if (msg.params.configId === "thinking" && !["off", "auto", "low", "medium", "high", "xhigh"].includes(msg.params.value)) {
            send({ id: msg.id, error: { code: -32602, message: "Invalid thinking option: " + msg.params.value } });
            return;
          }
          send({ id: msg.id, result: {} });
          return;
        }
        if (msg.method === "session/prompt") {
          const blocks = msg.params.prompt || [];
          const turnMeta = msg.params._meta || {};
          send({
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              _meta: turnMeta,
              update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "正在用小羊的语气整理回复…" } },
            },
          });
          send({
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              _meta: turnMeta,
              update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", title: "读取项目状态", status: "in_progress" },
            },
          });
          send({
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              _meta: turnMeta,
              update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", kind: "read", title: "读取项目状态", status: "completed" },
            },
          });
          const summary = JSON.stringify({
            blockCount: blocks.length,
            cliSystemHasXiaoyang: cliSystem.includes("你是小羊"),
            hasNoRules: argv.includes("--no-rules"),
            hasNoContextFiles: argv.includes("--no-context-files"),
            setCalls,
          });
          send({
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              _meta: turnMeta,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } },
            },
          });
          send({ id: msg.id, result: { stopReason: "end_turn" } });
          return;
        }
        if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
          return;
        }
        send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
      });
    `;

    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "omp", label: "OMP", command: "omp", args: ["acp"] }],
      spawn: (_cmd, args, options) => {
        spawnedCalls.push({ command: _cmd, args: [...args] });
        return spawn(process.execPath, ["-e", fakeOmpScript, "--", ...args], options);
      },
    });

    const reasoningChunks: string[] = [];
    const deltaChunks: string[] = [];
    const toolEvents: Array<{ id: string; status?: string; title?: string }> = [];

    try {
      const res = await runner.runPromptWithFallback({
        sessionKey: "assistant:main",
        harness: "omp",
        model: "google-ai-ultra/gemini-4-hydrogen",
        effort: "persistent",
        system: "你是小羊，温和自然，绝不套用冷冰冰的终端审计模板。",
        prompt: "帮我看看今天有什么安排",
        onReasoning: (t) => reasoningChunks.push(t),
        onDelta: (t) => deltaChunks.push(t),
        onToolStep: (s) => toolEvents.push({ id: s.toolCallId, status: s.status, title: s.title }),
      });

      assert.equal(res.ok, true, `expected res.ok=true, got ${JSON.stringify(res)}`);
      assert.equal(spawnedCalls.length, 1);
      const firstArgs = spawnedCalls[0]!.args;
      assert.ok(firstArgs.includes("--no-rules"), "omp must launch with --no-rules so ~/.agents/AGENTS.md does not hijack小羊 persona");
      assert.ok(firstArgs.includes("--no-context-files"), "omp must launch with --no-context-files");
      const sysFlagIdx = firstArgs.indexOf("--system-prompt");
      const acpSubcmdIdx = firstArgs.lastIndexOf("acp");
      assert.ok(sysFlagIdx >= 0 && sysFlagIdx < acpSubcmdIdx, "--system-prompt must precede the 'acp' subcommand");

      const parsedReply = JSON.parse(res.text) as {
        blockCount: number;
        cliSystemHasXiaoyang: boolean;
        hasNoRules: boolean;
        hasNoContextFiles: boolean;
        setCalls: Array<{ configId: string; value: string }>;
      };
      assert.equal(parsedReply.cliSystemHasXiaoyang, true);
      assert.equal(parsedReply.hasNoRules, true);
      assert.equal(parsedReply.hasNoContextFiles, true);
      assert.equal(
        parsedReply.blockCount,
        1,
        "When --system-prompt is injected via omp CLI flag, session/prompt must NOT duplicate request.system as a user text block",
      );
      assert.deepEqual(parsedReply.setCalls, [
        { configId: "model", value: "google-ai-ultra/gemini-4-hydrogen" },
        { configId: "thinking", value: "xhigh" },
      ]);

      assert.ok(reasoningChunks.join("").includes("小羊的语气"));
      assert.equal(toolEvents.length, 2);
      assert.equal(toolEvents[0]?.status, "in_progress");
      assert.equal(toolEvents[1]?.status, "completed");
      assert.ok(deltaChunks.length >= 1);
    } finally {
      await runner.close();
    }
  });

  test("PBT: resolveAcpEffortConfigValue clamps arbitrary requested effort strings onto valid advertised configOptions across 300 runs", () => {
    const optionPools = [
      ["off", "auto", "low", "medium", "high", "xhigh"],
      ["low", "medium", "high"],
      ["minimal", "low", "medium", "high", "max"],
      ["none", "low", "high", "ultra"],
      [],
    ] as const;
    const requestedPool = [
      "",
      "default",
      "auto",
      "off",
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent",
    ] as const;

    const effortGen = makeGen((rng) => {
      const advertised = rng.pick(optionPools);
      const requested = rng.pick(requestedPool);
      return { value: { advertised, requested }, children: () => [] };
    });

    assertProperty(
      effortGen,
      ({ advertised, requested }) => {
        const optionObj =
          advertised.length > 0
            ? {
                id: "thinking",
                category: "thought_level",
                options: advertised.map((v) => ({ value: v, name: v })),
              }
            : undefined;
        const resolved = resolveAcpEffortConfigValue(optionObj, requested);
        if (!requested || requested === "default") {
          if ((advertised as readonly string[]).includes("auto")) {
            assert.equal(resolved, "auto");
          } else {
            assert.equal(resolved, undefined);
          }
          return;
        }
        if (advertised.length > 0) {
          assert.ok(
            resolved !== undefined && (advertised as readonly string[]).includes(resolved),
            `resolved effort "${String(resolved)}" for requested="${requested}" must belong to advertised [${advertised.join(",")}]`,
          );
        }
      },
      { name: "acp-effort-config-clamping", runs: 300 },
    );
  });
});
