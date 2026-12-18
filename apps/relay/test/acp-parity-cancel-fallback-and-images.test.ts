import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS,
  formatAcpProbeStatus,
  type Device,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@herdr-pocket/protocol";
import {
  createAcpBackedLlm,
  extractAcpPromptImages,
} from "../src/assistant/acpLlmBridge.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const hostDevice: Device = {
  id: "host-1",
  name: "MacBook Pro",
  kind: "host",
  online: true,
  createdAt: 1,
  lastSeenAt: 1,
};

describe("ACP relay parity: acp.cancel wiring, explicit fallbackToRelayModel, permission surfacing, image blocks & probe status", () => {
  test("aborting req.signal sends acp.cancel immediately, stops waiting promptly, and NEVER falls back to cloud LLM", async () => {
    const cancelledCalls: Array<{ deviceId: string; sessionKey: string }> = [];
    let fallbackInvoked = false;
    const ac = new AbortController();

    const llm = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 30_000,
      getAcpConfig: () => ({ harness: "claude", fallbackToModel: true }),
      resolveHostDevice: () => hostDevice,
      callAcpPrompt: async () => {
        // Simulate a hung CLI turn that would otherwise stall for 30s
        await delay(10_000);
        return { ok: true, text: "too-late" };
      },
      callAcpCancel: async (deviceId, params) => {
        cancelledCalls.push({ deviceId, sessionKey: params.sessionKey });
        return { ok: true };
      },
      fallbackLlm: async () => {
        fallbackInvoked = true;
        return { model: "cloud", stopReason: "end_turn", content: [{ type: "text", text: "cloud" }] };
      },
    });

    const t0 = Date.now();
    const pending = llm({
      system: "sys",
      messages: [{ role: "user", content: "long running task" }],
      tools: [],
      signal: ac.signal,
    });
    await delay(25);
    ac.abort();

    await assert.rejects(() => pending, /cancelled/i);
    assert.ok(Date.now() - t0 < 2_000, "abort must stop waiting immediately instead of hanging on acp.prompt");
    assert.deepEqual(cancelledCalls, [{ deviceId: "host-1", sessionKey: "assistant:main" }]);
    assert.equal(fallbackInvoked, false, "user abort/cancel must NEVER fall back to cloud LLM");
  });

  test("honors fallbackToModel=false on rpc params and never silently falls back when fallbackToModelMode=false", async () => {
    const seenFallbackFlags: Array<boolean | undefined> = [];
    const recordFallbackFlag = (v: boolean | undefined) => {
      seenFallbackFlags.push(v);
    };
    let fallbackInvoked = false;

    const llmNoFallback = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "omp", fallbackToModel: false }),
      resolveHostDevice: () => hostDevice,
      callAcpPrompt: async (_deviceId, params) => {
        recordFallbackFlag(params.fallbackToRelayModel);
        return {
          ok: false,
          text: "",
          reason: "permission_required",
          permission: { toolCallId: "t1", title: "Write /etc/hosts", kind: "edit" },
          fallbackToModelMode: false,
          error: "permission_required",
        };
      },
      fallbackLlm: async () => {
        fallbackInvoked = true;
        return { model: "cloud", stopReason: "end_turn", content: [{ type: "text", text: "cloud" }] };
      },
    });

    await assert.rejects(
      () =>
        llmNoFallback({
          system: "sys",
          messages: [{ role: "user", content: "edit hosts" }],
          tools: [],
        }),
      /Write \/etc\/hosts|permission_required/i,
    );
    assert.deepEqual(seenFallbackFlags, [false]);
    assert.equal(fallbackInvoked, false);

    // Even when cfg.fallbackToModel=true, a non-retryable failure (fallbackToModelMode=false) MUST NOT silently fall back!
    const llmNonRetryable = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "omp", fallbackToModel: true }),
      resolveHostDevice: () => hostDevice,
      callAcpPrompt: async (_deviceId, params) => {
        recordFallbackFlag(params.fallbackToRelayModel);
        return {
          ok: false,
          text: "",
          reason: "permission_required",
          permission: { toolCallId: "t2", title: "Delete file", kind: "delete" },
          fallbackToModelMode: false,
          error: "permission_required",
        };
      },
      fallbackLlm: async () => {
        fallbackInvoked = true;
        return { model: "cloud", stopReason: "end_turn", content: [{ type: "text", text: "cloud" }] };
      },
    });

    await assert.rejects(
      () =>
        llmNonRetryable({
          system: "sys",
          messages: [{ role: "user", content: "delete" }],
          tools: [],
        }),
      /Delete file|permission_required/i,
    );
    assert.deepEqual(seenFallbackFlags, [false, true]);
    assert.equal(fallbackInvoked, false, "non-retryable permission_required must NOT silently fall back to cloud model");

    // Regression: protocol_error / harness_unavailable / output_limit with fallbackToModelMode=false
    // must NEVER be caught by the RPC transport catch block and silently replayed on cloud LLM.
    for (const nonRetryableReason of ["protocol_error", "harness_unavailable", "output_limit"]) {
      let fallbackCalls = 0;
      const llmExplicitNoFallback = createAcpBackedLlm({
        sessionKey: "assistant:main",
        timeoutMs: 5_000,
        getAcpConfig: () => ({ harness: "claude", fallbackToModel: true }),
        resolveHostDevice: () => hostDevice,
        callAcpPrompt: async () => ({
          ok: false,
          text: "",
          reason: nonRetryableReason,
          error: nonRetryableReason === "protocol_error" ? "failed after side effect" : nonRetryableReason,
          fallbackToModelMode: false,
        }),
        fallbackLlm: async () => {
          fallbackCalls += 1;
          return { model: "cloud", stopReason: "end_turn", content: [{ type: "text", text: "cloud" }] };
        },
      });
      await assert.rejects(() =>
        llmExplicitNoFallback({
          system: "sys",
          messages: [{ role: "user", content: "run once" }],
          tools: [],
        }),
      );
      assert.equal(
        fallbackCalls,
        0,
        `fallbackToModelMode=false with reason=${nonRetryableReason} must NEVER silently replay on cloud LLM`,
      );
    }
  });

  test("forwards real validated image blocks in acp.prompt params instead of only text stubs", async () => {
    const validPng = Buffer.from("real-png-data").toString("base64");
    let receivedImages: RpcParams<"acp.prompt">["images"];

    const llm = createAcpBackedLlm({
      sessionKey: "assistant:vision",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "codex", fallbackToModel: false }),
      resolveHostDevice: () => hostDevice,
      callAcpPrompt: async (_deviceId, params) => {
        receivedImages = params.images;
        return { ok: true, text: "I see the screenshot" };
      },
    });

    const out = await llm({
      system: "sys",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this error" },
            { type: "image", mimeType: "image/png", data: validPng },
          ],
        },
      ],
      tools: [],
    });

    assert.equal(out.stopReason, "end_turn");
    assert.deepEqual(receivedImages, [{ mimeType: "image/png", data: validPng }]);

    // Reject invalid mimeType and oversized data cleanly
    const filtered = extractAcpPromptImages(
      [
        {
          role: "user",
          content: [
            { type: "image", mimeType: "text/html", data: validPng },
            { type: "image", mimeType: "image/jpeg", data: "aGVsbG8=" },
          ],
        },
      ],
      0,
    );
    assert.deepEqual(filtered, [{ mimeType: "image/jpeg", data: "aGVsbG8=" }]);
  });

  test("formatAcpProbeStatus never labels timeout, cancelled, auth_required, or error as 未安装", () => {
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "timeout" }).isMissing, false);
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "timeout" }).label, "探测超时");

    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "cancelled" }).isMissing, false);
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "cancelled" }).label, "探测已取消");

    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "error" }).isMissing, false);
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "error" }).label, "检测异常");

    assert.equal(formatAcpProbeStatus({ available: false, probed: true, authRequired: true }).isMissing, false);
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, authRequired: true }).label, "需先在终端登录");

    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "missing_binary" }).isMissing, true);
    assert.equal(formatAcpProbeStatus({ available: false, probed: true, probeStatus: "missing_binary" }).label, "未安装");
  });

  test("discoverZeroStateAcpConfig uses aligned timeout >= 18s (not 6s)", async () => {
    assert.ok(
      ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS >= 18_000,
      `ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS must accommodate cold host discovery, got ${ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS}`,
    );
    const dir = mkdtempSync(join(tmpdir(), "hp-zero-timeout-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    let observedTimeoutMs: number | undefined;
    let asst: Assistant | undefined;
    try {
      asst = new Assistant({
        store,
        workspace,
        executionMode: "model",
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(
            _deviceId: string,
            method: M,
            _params: RpcParams<M>,
            timeoutMs?: number,
          ): Promise<RpcResult<M>> => {
            if (method === "acp.harnesses") {
              observedTimeoutMs = timeoutMs;
              return { harnesses: [] } as unknown as RpcResult<M>;
            }
            throw new Error(`unexpected ${method}`);
          },
        },
      });
      asst.say("hello", { id: "v1", name: "Mac" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(observedTimeoutMs, ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS);
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
