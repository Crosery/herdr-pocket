import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

describe("Zero-state Assistant out-of-the-box local ACP auto-discovery", () => {
  test("wiped zero-state (executionMode=model, zero API keys) discovers online host ACP harness and answers out-of-the-box", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-zero-state-acp-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    const clock = 1_766_100_000_000;
    let asst: Assistant | undefined;
    try {
      const macbook: Device = {
        id: "host-zero",
        name: "Crosery 的 MacBook",
        kind: "host",
        online: true,
        createdAt: 1,
        lastSeenAt: clock,
      };
      let harnessesProbed = 0;
      const usedHarnesses: string[] = [];

      asst = new Assistant({
        store,
        workspace,
        now: () => clock,
        executionMode: "model",
        host: {
          devices: () => [macbook],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_deviceId: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "acp.harnesses") {
              harnessesProbed += 1;
              return {
                harnesses: [
                  { id: "omp", label: "Oh My Pi", command: "omp", args: [], available: false, supportsModelSelect: false, supportsSessionResume: false },
                  { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true },
                  { id: "codex", label: "Codex", command: "codex", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true },
                ],
              } as unknown as RpcResult<M>;
            }
            if (method === "acp.prompt") {
              const p = params as RpcParams<"acp.prompt">;
              usedHarnesses.push(p.harness);
              return {
                ok: true,
                text: "零状态免密钥直连回复成功。",
                usedHarness: p.harness,
                steps: [],
              } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      asst.say("你好，帮我看看今天有什么安排", { id: "v1", name: "MacBook" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      assert.equal(harnessesProbed, 1, "zero-state assistant must probe acp.harnesses on paired online host");
      assert.deepEqual(usedHarnesses, ["claude"], "must auto-select first available local harness (claude)");
      const replies = asst.state().items.filter((i) => i.role === "assistant");
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.error, undefined);
      assert.match(replies[0]!.text, /零状态免密钥直连回复成功/);
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
