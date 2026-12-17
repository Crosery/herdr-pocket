import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { parseAcpStructuredToolCalls, formatAcpRoundPrompt } from "../src/assistant/acpLlmBridge.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";
import { assertProperty, gen, makeGen } from "../../../tests/_pbt.ts";

const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1_000;

describe("ACP no-custom-model mode supports natural goal & cross-host tool turns without custom HTTP LLM", () => {
  test("executes cross-host browser_act and /goal turns through ACP tool loop when no custom HTTP LLM is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-goal-tool-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    let clock = 1_766_000_000_000;
    let asst: Assistant | undefined;
    try {
      const macbook: Device = {
        id: "host-macbook",
        name: "Crosery 的 MacBook",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: clock,
      };
      const homeMac: Device = {
        id: "host-home-mac",
        name: "家里的 Mac",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: clock,
      };

      const acpCalls: Array<RpcParams<"acp.prompt">> = [];
      const browserCalls: Array<{ deviceId: string; params: unknown }> = [];

      asst = new Assistant({
        store,
        workspace,
        now: () => clock,
        executionMode: "acp",
        acp: {
          deviceId: "host-macbook",
          harness: "claude",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        // Crucially: NO custom HTTP `llm` configured at all (zero API key out-of-the-box ACP mode)!
        host: {
          devices: () => [macbook, homeMac],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(deviceId: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "acp.prompt") {
              const p = params as RpcParams<"acp.prompt">;
              acpCalls.push(p);
              if (acpCalls.length === 1) {
                return {
                  ok: true,
                  text: JSON.stringify({
                    tool_calls: [
                      {
                        name: "browser_act",
                        input: { device: "家里的 Mac", op: "open", url: "https://x.com" },
                      },
                    ],
                  }),
                  usedHarness: "claude",
                  steps: [],
                } as RpcResult<M>;
              }
              return {
                ok: true,
                text: "已在家里的 Mac 浏览器打开推特首页。",
                usedHarness: "claude",
                steps: [],
              } as RpcResult<M>;
            }
            if (method === "browser.act") {
              browserCalls.push({ deviceId, params });
              return { ok: true, spaceId: "default", url: "https://x.com", title: "X" } as unknown as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      assert.equal(asst.state().ready, true);
      asst.updateSettings({ plugins: { browser: true } }, "MacBook");

      // Multi-step natural browser request activates foreground goalLedger (`!goalLedger` becomes false)
      // and previously bypassed ACP, failing with "你的消息收到了，但这次模型没能给出答复。" because `!this.llm` threw!
      asst.say("帮我操控家里的Mac浏览器打开 https://x.com 然后看看标题并告诉我", { id: "v1", name: "MacBook" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(browserCalls.length, 1, "ACP tool loop must execute browser.act on target remote host '家里的 Mac'");
      assert.equal(browserCalls[0]!.deviceId, "host-home-mac");

      // Also verify clock-skew safety (+1y jump) on subsequent ACP turn
      clock += ONE_YEAR_MS;
      asst.say("现在情况如何？", { id: "v1", name: "MacBook" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const items = asst.state().items.filter((i) => i.role === "assistant");
      assert.ok(items.length >= 2, "must produce assistant replies across both turns");
      for (const item of items) {
        assert.notEqual(
          item.text,
          "你的消息收到了，但这次模型没能给出答复。",
          "ACP mode must never fail with empty model reply when goalLedger or tool calls run without HTTP LLM",
        );
        assert.notEqual(item.error, true);
      }
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT: parseAcpStructuredToolCalls never accepts undeclared tools and preserves valid envelopes across 300 formats", () => {
    const allowed = new Set(["browser_act", "list_devices", "read_agent", "set_reminder"]);
    const allTools = ["browser_act", "list_devices", "read_agent", "set_reminder", "rm_rf_root", "unknown_tool", ""];
    const envelopeGen = makeGen((rng) => {
      const count = rng.int(1, 4);
      const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
      for (let i = 0; i < count; i++) {
        calls.push({
          name: rng.pick(allTools),
          input: {
            device: rng.pick(["家里的 Mac", "Crosery 的 MacBook", ""]),
            op: rng.pick(["open", "snapshot", "batch"]),
            step: rng.int(-1000, 1000),
          },
        });
      }
      const mode = rng.pick(["raw", "fenced", "prefixed"] as const);
      const prefix = mode === "prefixed" ? "我先帮你查一下远端设备状态。\n" : "";
      const jsonStr = JSON.stringify({ tool_calls: calls });
      const rawText =
        mode === "fenced"
          ? `${prefix}\`\`\`json\n${jsonStr}\n\`\`\``
          : `${prefix}${jsonStr}`;
      return { value: { calls, rawText, mode }, children: () => [] };
    });

    assertProperty(envelopeGen, ({ calls, rawText }) => {
      const parsed = parseAcpStructuredToolCalls(rawText, allowed, "pbt");
      const expectedNames = calls.map((c) => c.name.trim()).filter((n) => allowed.has(n));
      assert.deepEqual(
        parsed.calls.map((c) => c.name),
        expectedNames,
      );
      for (const c of parsed.calls) {
        assert.ok(allowed.has(c.name), `must never allow undeclared tool ${c.name}`);
      }
      if (expectedNames.length > 0) {
        assert.ok(!parsed.cleanText.includes('"tool_calls"'), "raw JSON envelope must not leak into cleanText");
      }
      const prompt = formatAcpRoundPrompt([{ role: "user", content: "测试" }], 0, "auto");
      assert.equal(prompt, "测试");
    }, { name: "acp-tool-call-envelope-safety", runs: 300 });
  });
});
