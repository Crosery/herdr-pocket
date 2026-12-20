import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import {
  ActionChainValidationError,
  validateAndNormalizeActionChainParams,
  type AssistantItem,
  type Device,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import {
  buildAcpSystemWithRelayToolProtocol,
  createAcpBackedLlm,
  formatAcpRoundPrompt,
} from "../src/assistant/acpLlmBridge.ts";
import { DEFAULT_PLUGINS, executePluginTool } from "../src/assistant/plugins.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";
import type { Llm, ToolDef } from "../src/assistant/llm.ts";

type LlmResponse = Awaited<ReturnType<Llm>>;

/** Hard upper bound (ms) required by spec for stop/steer cancellation response. */
const STOP_SLA_MS = 1_000;

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000, intervalMs = 15): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function connectHostWs(
  port: number,
  token: string,
  onRpc: (method: string, params: Record<string, unknown>, id: string, ws: WebSocket) => void,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (msg.type === "rpc" && typeof msg.id === "string" && typeof msg.method === "string") {
        onRpc(msg.method, (msg.params as Record<string, unknown>) ?? {}, msg.id, ws);
      }
    });
    ws.once("open", () => {
      ws.send(JSON.stringify({ type: "hello", version: 1, platform: "darwin", sources: ["hc"] }));
      resolve(ws);
    });
    ws.once("error", reject);
  });
}

function makeDirectHost(
  hostDev: Device,
  rpcHandler: <M extends RpcMethod>(deviceId: string, method: M, params: RpcParams<M>) => Promise<RpcResult<M>>,
  frames: ServerFrame[],
): AssistantHost {
  return {
    devices: () => [hostDev],
    agents: () => [],
    call: rpcHandler,
    toViewers: (frame) => frames.push(frame),
    log: () => {},
  };
}

describe("Personal Assistant stop button, cascade cancellation & mid-turn steer (Relay)", () => {
  test("POST /v1/assistant/stop aborts hung acp.prompt in < 1s, dispatches acp.cancel, clears busy, and never calls cu.stop", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-stop-acp-"));
    const relay = new Relay({ dbPath: join(dir, "relay.db"), log: () => {}, releasePollIntervalMs: 0 });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const host = relay.store.createDevice({ kind: "host", name: "MacMini" });
    const viewer = relay.store.createDevice({ kind: "viewer", name: "Desktop" });
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    let acpPromptReceived = false;

    const hostWs = await connectHostWs(port, host.token, (method, params, id, ws) => {
      rpcLog.push({ method, params });
      if (method === "acp.prompt") {
        acpPromptReceived = true;
        // Intentionally hang forever to simulate stuck DeepSeek / WorkBuddy turn!
        return;
      }
      if (method === "acp.cancel") {
        ws.send(JSON.stringify({ type: "rpc_result", id, result: { ok: true } }));
        return;
      }
      ws.send(JSON.stringify({ type: "rpc_result", id, result: {} }));
    });
    t.after(() => hostWs.close());

    const api = async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${viewer.token}`,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };

    await waitUntil(async () => {
      const devs = await api("/v1/devices");
      const list = Array.isArray(devs.body.devices) ? (devs.body.devices as Device[]) : [];
      return list.some((d) => d.id === host.device.id && d.online);
    });

    // Configure ACP execution mode pointing at our connected host
    const cfgGet = await api("/v1/assistant/config");
    assert.equal(cfgGet.status, 200);
    const cfgSave = await api("/v1/assistant/config", {
      method: "POST",
      body: {
        rev: cfgGet.body.rev,
        executionMode: "acp",
        acp: {
          harness: "workbuddy",
          model: "deepseek-v4.1-flash",
          deviceId: host.device.id,
          fallbackToModel: false,
          permissionMode: "auto",
        },
      },
    });
    assert.equal(cfgSave.status, 200);

    // Send a message that enters hung acp.prompt
    const sent = await api("/v1/assistant/messages", { body: { text: "帮我打开海马云电脑" } });
    assert.equal(sent.status, 200);
    await waitUntil(() => acpPromptReceived);

    const busyState = await api("/v1/assistant");
    assert.equal(busyState.body.busy, true, "Assistant must be busy while acp.prompt is hung");

    // Click Stop -> POST /v1/assistant/stop
    const t0 = Date.now();
    const stopRes = await api("/v1/assistant/stop", { method: "POST", body: {} });
    const stopElapsedMs = Date.now() - t0;
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.body.ok, true);
    assert.equal(stopRes.body.stopped, true);
    assert.ok(stopElapsedMs < STOP_SLA_MS, `Stop endpoint must respond in < ${STOP_SLA_MS}ms, got ${stopElapsedMs}ms`);

    // Wait for acp.cancel RPC to arrive at host
    await waitUntil(() => rpcLog.some((r) => r.method === "acp.cancel"), STOP_SLA_MS);
    const totalCancelMs = Date.now() - t0;
    assert.ok(totalCancelMs < STOP_SLA_MS, `acp.cancel must cascade in < ${STOP_SLA_MS}ms, got ${totalCancelMs}ms`);

    // Must NEVER poison OpenCU with cu.stop
    assert.equal(
      rpcLog.some((r) => r.method === "cu.stop"),
      false,
      "Stopping assistant turn must NEVER invoke cu.stop",
    );

    // Final assistant state must be clean: busy=false, no hung streaming bubble, no error bubble
    await waitUntil(async () => {
      const st = await api("/v1/assistant");
      return st.body.busy === false;
    }, STOP_SLA_MS).catch(() => {});
    const finalState = await api("/v1/assistant");
    assert.equal(finalState.body.busy, false);
    const items = finalState.body.items as AssistantItem[];
    const lastAssistant = [...items].reverse().find((it) => it.role === "assistant");
    assert.ok(lastAssistant, "Stopped turn must settle cleanly with an assistant item");
    assert.equal(lastAssistant.streaming, false);
    assert.equal(lastAssistant.thinkingStreaming, false);
    assert.notEqual(lastAssistant.error, true);
  });

  test("stopActiveTurn aborts hung actionChain.run (< 1s, dispatches actionChain.cancel) and hung cu.act / browser.act (WITHOUT cu.stop)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-stop-tools-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev: Device = {
      id: "host-1",
      name: "WorkMac",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };

    const runScenario = async (toolToInvoke: "run_action_chain" | "computer_act" | "browser_act") => {
      const rpcCalls: Array<{ method: string; params: unknown }> = [];
      const frames: ServerFrame[] = [];
      let toolRpcEntered = false;

      const llm: Llm = async (): Promise<LlmResponse> => {
        if (toolToInvoke === "run_action_chain") {
          return {
            content: [
              {
                type: "tool_use",
                id: "call-ac",
                name: "run_action_chain",
                input: { goal: "点击开始按钮", target: { mode: "desktop", appName: "Finder" } },
              },
            ],
            stopReason: "tool_use",
            model: "test-model",
          };
        }
        if (toolToInvoke === "computer_act") {
          return {
            content: [
              {
                type: "tool_use",
                id: "call-cu",
                name: "computer_act",
                input: { tool: "get_app_state", args: { app: "com.haima.cloudpc" } },
              },
            ],
            stopReason: "tool_use",
            model: "test-model",
          };
        }
        return {
          content: [
            {
              type: "tool_use",
              id: "call-br",
              name: "browser_act",
              input: { op: "open", url: "https://pocket.example.com" },
            },
          ],
          stopReason: "tool_use",
          model: "test-model",
        };
      };

      const asst = new Assistant({
        store,
        workspace,
        llm,
        host: makeDirectHost(
          hostDev,
          async (_deviceId, method, params) => {
            rpcCalls.push({ method, params });
            if (method === "actionChain.run" || method === "cu.act" || method === "browser.act") {
              toolRpcEntered = true;
              // Hang indefinitely until aborted
              return await new Promise<never>(() => {});
            }
            if (method === "actionChain.cancel") {
              return { ok: true, cancelled: 1 } as RpcResult<typeof method>;
            }
            return {} as RpcResult<typeof method>;
          },
          frames,
        ),
      });
      asst.updateSettings(
        {
          plugins: { browser: true },
          actionChainEnabled: true,
        },
        "test",
      );

      try {
        asst.say(`测试中断 ${toolToInvoke}`);
        await waitUntil(() => toolRpcEntered);
        assert.equal(asst.state().busy, true);

        const t0 = Date.now();
        const stopped = asst.stopActiveTurn();
        assert.equal(stopped.stopped, true);

        await waitUntil(() => {
          const st = asst.state();
          const last = [...st.items].reverse().find((it) => it.role === "assistant");
          return st.busy === false && Boolean(last && !last.streaming);
        }, STOP_SLA_MS);
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < STOP_SLA_MS, `${toolToInvoke} stop must settle in < ${STOP_SLA_MS}ms, got ${elapsed}ms`);

        if (toolToInvoke === "run_action_chain") {
          assert.equal(
            rpcCalls.some((c) => c.method === "actionChain.cancel"),
            true,
            "actionChain.cancel RPC must be dispatched when stopping hung run_action_chain",
          );
        }
        assert.equal(
          rpcCalls.some((c) => c.method === "cu.stop"),
          false,
          `${toolToInvoke} stop must NEVER call cu.stop`,
        );
      } finally {
        asst.clear();
        asst.close();
      }
    };

    await runScenario("run_action_chain");
    await runScenario("computer_act");
    await runScenario("browser_act");
  });

  test("mid-turn user message immediately aborts hung foreground turn and executes new instruction (< 1s, never waits in this.chain)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-midturn-steer-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev: Device = {
      id: "host-steer",
      name: "WorkMac",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };

    const rpcCalls: string[] = [];
    const frames: ServerFrame[] = [];
    let cuActHung = false;
    let turn2Completed = false;

    const llm: Llm = async (req): Promise<LlmResponse> => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : "";
      if (text.includes("我让你用AI浏览器去玩")) {
        turn2Completed = true;
        return {
          content: [{ type: "text", text: "好的，已经切到内置 AI 浏览器继续帮你玩。" }],
          stopReason: "end_turn",
          model: "test-model",
        };
      }
      return {
        content: [
          {
            type: "tool_use",
            id: "call-stuck-cu",
            name: "computer_act",
            input: { tool: "get_app_state", args: { app: "com.haima.cloudpc" } },
          },
        ],
        stopReason: "tool_use",
        model: "test-model",
      };
    };

    const asst = new Assistant({
      store,
      workspace,
      llm,
      host: makeDirectHost(
        hostDev,
        async (_deviceId, method) => {
          rpcCalls.push(method);
          if (method === "cu.act") {
            cuActHung = true;
            // Stuck for 2+ minutes in production; never resolves on its own here
            return await new Promise<never>(() => {});
          }
          return {} as RpcResult<typeof method>;
        },
        frames,
      ),
    });
    t.after(() => asst.close());

    // Turn 1 gets stuck in cu.act
    asst.say("打开云游戏客户端");
    await waitUntil(() => cuActHung);
    assert.equal(asst.state().busy, true);

    // User immediately steers mid-turn
    const t0 = Date.now();
    asst.say("我让你用AI浏览器去玩");
    await waitUntil(() => turn2Completed && asst.state().busy === false, STOP_SLA_MS);
    const steerMs = Date.now() - t0;
    assert.ok(steerMs < STOP_SLA_MS, `Mid-turn steer must abort Turn 1 and finish Turn 2 in < ${STOP_SLA_MS}ms, got ${steerMs}ms`);

    assert.equal(rpcCalls.includes("cu.stop"), false, "Mid-turn steer must NEVER call cu.stop");
    const items = asst.state().items;
    const finalReply = [...items].reverse().find((it) => it.role === "assistant");
    assert.ok(finalReply?.text.includes("AI 浏览器"), `Expected Turn 2 reply, got: ${finalReply?.text}`);
    assert.equal(finalReply?.streaming, false);
    assert.notEqual(finalReply?.error, true);
  });

  test("mid-turn user steer over hung acp.prompt cascades acp.cancel and runs Turn 2 immediately (< 1s)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-steer-acp-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev: Device = {
      id: "host-acp-steer",
      name: "WorkMac",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };
    const rpcCalls: string[] = [];
    let promptCalls = 0;
    let firstPromptEntered = false;

    const asst = new Assistant({
      store,
      workspace,
      executionMode: "acp",
      acp: {
        harness: "workbuddy",
        model: "deepseek-v4.1-flash",
        deviceId: hostDev.id,
        fallbackToModel: false,
        permissionMode: "auto",
      },
      host: makeDirectHost(
        hostDev,
        async (_deviceId, method, params) => {
          rpcCalls.push(method);
          if (method === "acp.prompt") {
            promptCalls += 1;
            const p = params as RpcParams<"acp.prompt">;
            if (promptCalls === 1) {
              firstPromptEntered = true;
              return await new Promise<never>(() => {});
            }
            assert.match(p.prompt, /我让你用AI浏览器去玩/);
            return { ok: true, text: "已切到 AI 浏览器开始操作。", usedHarness: "workbuddy", steps: [] } as RpcResult<typeof method>;
          }
          if (method === "acp.cancel") {
            return { ok: true } as RpcResult<typeof method>;
          }
          return {} as RpcResult<typeof method>;
        },
        [],
      ),
    });
    t.after(() => asst.close());

    asst.say("帮我用客户端打开游戏");
    await waitUntil(() => firstPromptEntered);

    const t0 = Date.now();
    asst.say("我让你用AI浏览器去玩");
    await waitUntil(() => promptCalls >= 2 && asst.state().busy === false, STOP_SLA_MS);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < STOP_SLA_MS, `ACP mid-turn steer must finish in < ${STOP_SLA_MS}ms, got ${elapsed}ms`);
    assert.equal(rpcCalls.includes("acp.cancel"), true, "ACP mid-turn steer must dispatch acp.cancel");
    assert.equal(rpcCalls.includes("cu.stop"), false, "ACP mid-turn steer must NEVER dispatch cu.stop");
    const last = [...asst.state().items].reverse().find((it) => it.role === "assistant");
    assert.match(last?.text ?? "", /AI 浏览器/);
  });

  test("askFromChannel wires per-turn AbortController so stopActiveTurn interrupts IM channel turn in < 1s", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-stop-channel-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const hostDev: Device = {
      id: "host-ch",
      name: "WorkMac",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };
    let llmEntered = false;
    let observedSignalAborted = false;
    const llm: Llm = async (req): Promise<LlmResponse> => {
      llmEntered = true;
      return await new Promise<LlmResponse>((_resolve, reject) => {
        req.signal?.addEventListener("abort", () => {
          observedSignalAborted = true;
          reject(new Error("cancelled"));
        });
      });
    };

    const asst = new Assistant({
      store,
      workspace,
      llm,
      host: makeDirectHost(hostDev, async () => ({}) as never, []),
    });
    t.after(() => asst.close());

    const channelPromise = asst.askFromChannel({ channel: "飞书", text: "帮我检查一下进度" });
    await waitUntil(() => llmEntered);

    const t0 = Date.now();
    const res = asst.stopActiveTurn();
    assert.equal(res.stopped, true);
    const reply = await channelPromise;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < STOP_SLA_MS, `askFromChannel must abort in < ${STOP_SLA_MS}ms, got ${elapsed}ms`);
    assert.equal(observedSignalAborted, true, "askFromChannel must forward real AbortSignal to run()/llm");
    assert.equal(asst.state().busy, false);
    assert.match(reply, /已停止/);
  });

  test("ACP bridge sets disableNativeTools=true when Relay owns tools, forbids bash/true/grep, and fixes actionChain target error/copy & OpenCU canvas guidance", async () => {
    const hostDev: Device = {
      id: "host-wb",
      name: "WorkMac",
      kind: "host",
      online: true,
      createdAt: 1,
      lastSeenAt: Date.now(),
    };
    const capturedParams: Array<RpcParams<"acp.prompt">> = [];
    const bridge = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 10_000,
      getAcpConfig: () => ({ harness: "workbuddy", model: "deepseek-v4.1-flash", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async (_devId, params) => {
        capturedParams.push(params);
        return { ok: true, text: "收到。", usedHarness: "workbuddy", steps: [] };
      },
    });

    const sampleTools: ToolDef[] = [
      { name: "browser_act", description: "操控浏览器", input_schema: { type: "object", properties: { op: { type: "string" } }, required: ["op"] } },
    ];
    await bridge({ system: "基础系统提示", messages: [{ role: "user", content: "打开网页" }], tools: sampleTools });
    await bridge({ system: "基础系统提示", messages: [{ role: "user", content: "你好" }], tools: [] });

    assert.equal(capturedParams[0]?.disableNativeTools, true, "Must set disableNativeTools=true when req.tools.length > 0");
    assert.equal(capturedParams[1]?.disableNativeTools, undefined, "Must omit disableNativeTools when req.tools is empty");

    const bridgeSys = buildAcpSystemWithRelayToolProtocol("基础", sampleTools);
    assert.match(bridgeSys, /禁止调用.*(?:Shell|Bash)/i);
    assert.match(bridgeSys, /true/);
    assert.match(bridgeSys, /grep/);

    const roundPrompt = formatAcpRoundPrompt(
      [
        { role: "user", content: "查一下" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "browser_act", input: { op: "snapshot" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
      1,
      "auto",
    );
    assert.match(roundPrompt, /禁止调用内置/);

    // ActionChain invalid target validation error shows exact minimal valid JSON example
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "点击开始",
          target: "海马云电脑" as unknown as { mode: "desktop" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ActionChainValidationError);
        assert.equal(err.field, "target");
        assert.match(err.message, /must be an object/i);
        assert.match(err.message, /"mode"\s*:\s*"desktop"/);
        assert.match(err.message, /"goal"/);
        return true;
      },
    );

    // Outdated copy "设置 › 实验性功能" replaced with "设置 › 扩展"
    await assert.rejects(
      () =>
        executePluginTool(
          "run_action_chain",
          { goal: "测试" },
          {
            plugins: DEFAULT_PLUGINS,
            webhooks: [],
            actionChainEnabled: false,
            resolveDevice: () => "host-1",
            deviceName: () => "Mac",
            callHost: async () => ({}) as never,
            requireConfirm: () => null,
          },
        ),
      (err: unknown) => {
        const msg = (err as Error).message;
        assert.match(msg, /设置 › 扩展/);
        assert.doesNotMatch(msg, /实验性功能/);
        return true;
      },
    );

    // OpenCU GPU/Canvas empty AX tree visual guidance in base.md & assistant.ts
    const basePrompt = readFileSync(new URL("../src/assistant/prompts/base.md", import.meta.url), "utf8");
    assert.match(basePrompt, /Canvas|GPU/);
    assert.match(basePrompt, /includeScreenshot:\s*true/);
    assert.match(basePrompt, /browser_act/);
    const asstSrc = readFileSync(new URL("../src/assistant/assistant.ts", import.meta.url), "utf8");
    assert.match(asstSrc, /GPU\/Canvas.*includeScreenshot:\s*true/s);
  });
});
