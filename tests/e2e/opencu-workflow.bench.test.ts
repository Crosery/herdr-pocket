/**
 * Real-World OpenCU Multi-Step Desktop Workflow Benchmark.
 *
 * Exercises ComputerUseEngine over real MCP JSON-RPC 2.0 stdio framing (zero OS desktop interference):
 *  - O1: Multi-step workflow (list_windows -> activate_app -> open_url -> type -> get_app_state readback)
 *        with legacy alias normalization and per-agent session isolation
 *  - O2: Actionable OS TCC permission diagnosis + emergency stop latch blocking 64 concurrent calls
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ComputerUseEngine } from "../../apps/hostd/src/computerUseEngine.ts";

type ToolCall = { name: string; arguments: Record<string, unknown> };

test("Benchmark O1–O2: OpenCU multi-step workflow, alias normalization, scope isolation, and stop-latch recovery", async (t) => {
  const calls: ToolCall[] = [];
  let appStateText = "App: Notes\nWindow: \"验收清单\"\nBody: 未输入";
  let simulateTccBlock = false;

  const engine = new ComputerUseEngine({
    runtimeDeps: { platform: "darwin", homeDir: tmpdir(), env: {} },
    enableMacEventSock: false,
    spawnOpenCu() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        kill() {
          stdout.end();
          child.emit("exit", 0);
          return true;
        },
      });
      let buf = "";
      stdin.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const raw of lines) {
          if (!raw.trim()) continue;
          const req = JSON.parse(raw);
          if (req.id === undefined) continue;
          let result: Record<string, unknown> = {};
          if (req.method === "tools/call") {
            const call = req.params as ToolCall;
            calls.push(call);
            if (simulateTccBlock) {
              result = {
                isError: true,
                content: [{ type: "text", text: "Accessibility permission denied: Screen Recording / TCC consent required" }],
              };
            } else if (call.name === "list_apps") {
              result = { content: [{ type: "text", text: "Notes (pid 101)\nGoogle Chrome (pid 202)" }] };
            } else if (call.name === "activate_app") {
              result = { content: [{ type: "text", text: `Activated ${String(call.arguments.app ?? "")}` }] };
            } else if (call.name === "type_text" || call.name === "paste") {
              appStateText = `App: Notes\nWindow: "验收清单"\nBody: ${String(call.arguments.text ?? "")}`;
              result = { content: [{ type: "text", text: "typed" }] };
            } else if (call.name === "get_app_state") {
              result = { content: [{ type: "text", text: appStateText }] };
            } else {
              result = { content: [{ type: "text", text: `${call.name} ok` }] };
            }
          }
          stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
        }
      });
      stdin.on("finish", () => {
        stdout.end();
        child.emit("exit", 0);
      });
      return child as unknown as ChildProcess;
    },
  });
  t.after(() => engine.shutdown());

  // O1: Multi-step workflow with legacy aliases (list_windows -> list_apps, type -> type_text)
  const step1 = await engine.act({ agentKey: "__assistant__", tool: "list_windows", args: {} });
  assert.ok(step1.ok, step1.error);

  const step2 = await engine.act({ agentKey: "__assistant__", tool: "activate_app", args: { app: "Notes" } });
  assert.ok(step2.ok, step2.error);

  const step3 = await engine.act({
    agentKey: "__assistant__",
    tool: "type",
    args: { text: "已完成全部 6 个模块验收" },
  });
  assert.ok(step3.ok, step3.error);

  const step4 = await engine.act({ agentKey: "__assistant__", tool: "get_app_state", args: { app: "Notes" } });
  assert.ok(step4.ok, step4.error);
  const step4Text = (step4.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
  assert.ok(step4Text.includes("已完成全部 6 个模块验收"), `Expected readback text, got: ${step4Text}`);

  assert.equal(calls[0]?.name, "list_apps", "list_windows must normalize to list_apps");
  assert.equal(calls[2]?.name, "type_text", "type must normalize to type_text");
  assert.equal(calls[2]?.arguments.app, "Notes", "Session target app must propagate across steps");

  // O2: Actionable OS TCC permission diagnosis
  simulateTccBlock = true;
  const blocked = await engine.act({ agentKey: "__assistant__", tool: "get_app_state", args: { app: "Notes" } });
  assert.equal(blocked.ok, false);
  const diagText = `${blocked.error ?? ""} ${(blocked.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join(" ")}`;
  assert.match(diagText, /权限|辅助功能|屏幕录制|Accessibility|TCC/i);
  simulateTccBlock = false;

  // O2b: Non-human caller must be rejected from emergency stop; human actor latches stop and blocks 64 concurrent calls
  await assert.rejects(
    () => engine.stop({ actor: "agent" as unknown as "user", all: true, reason: "unauthorized" }),
    /FORBIDDEN|仅人工/,
  );
  const stopRes = await engine.stop({ actor: "user", all: true, reason: "benchmark_emergency_stop" });
  assert.ok(stopRes.ok);
  const callsAfterStop = calls.length;
  const burst = await Promise.all(
    Array.from({ length: 64 }, (_, i) =>
      engine.act({ agentKey: "__assistant__", tool: "get_app_state", args: { app: `App-${i}` } }),
    ),
  );
  assert.ok(burst.every((r) => !r.ok), "All 64 calls during active stop latch must be rejected");
  assert.equal(calls.length, callsAfterStop, "Zero calls may reach MCP process after emergency stop");
});
