/**
 * Regression Tests for Specialist Bot Retry `clearCooldown`, ACP Failure Observability,
 * and `auth_required` Classification (`#275` / `#276`).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  BOT_ROOMS_API_PREFIX,
  botRoomRetryPath,
  type BotRoomMessage,
  type BotRoomRetryResponse,
  type Device,
  type ProjectBotRecord,
  type RpcParams,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import {
  classifyBotFailureFromReason,
  collabBotModel,
  MODEL_ERRORS,
  modelFailure,
  type CollabBotModels,
} from "../src/assistant/collabBotModelResolver.ts";
import { RuntimeVaultInjector } from "../src/assistant/safetyBoundary.ts";

const sendUrl = (roomId: string) => `${BOT_ROOMS_API_PREFIX}/${roomId}/messages`;

async function connectHostWs(
  wsUrl: string,
  token: string,
  onAcpPrompt: (params: RpcParams<"acp.prompt">) => Record<string, unknown>,
  t: TestContext,
): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Host WS open timeout")), 5_000);
    timer.unref?.();
    ws.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    const frame = JSON.parse(raw.toString("utf8")) as {
      type?: string;
      id?: string;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (frame.type !== "rpc" || !frame.id) return;
    if (frame.method === "acp.prompt") {
      const result = onAcpPrompt(frame.params as unknown as RpcParams<"acp.prompt">);
      ws.send(JSON.stringify({ type: "rpc_result", id: frame.id, result }));
    }
  });
  t.after(
    () =>
      new Promise<void>((done) => {
        if (ws.readyState === WebSocket.CLOSED) return done();
        ws.once("close", () => done());
        ws.close();
      }),
  );
  return ws;
}

describe("B-32 Specialist Bot Retry clearCooldown & ACP Observability", () => {
  it("passes clearCooldown: true on explicit specialist retry (follow_main & pinned acp), clears fg cooldown, and emits sanitized warn log", async (t) => {
    const logs: string[] = [];
    const relay = new Relay({
      dbPath: ":memory:",
      adminToken: randomUUID(),
      releasePollIntervalMs: 0,
      autoSyncUiBundles: false,
      pluginModelSyncIntervalMs: 0,
      log: (msg) => logs.push(msg),
    });
    t.after(() => relay.close());

    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/v1/ws`;
    const viewer = relay.store.createDevice({ name: "Owner", kind: "viewer" });
    const host = relay.store.createDevice({ name: "Mac Studio", kind: "host", platform: "macos" });

    // Configure main assistant in ACP mode with autoFailover disabled (mirrors real incident #275).
    relay.assistant.useModels({
      name: "小羊",
      voice: false,
      executionMode: "acp",
      autoFailover: false,
      acp: {
        harness: "antigravity",
        model: "gemini-helium",
        effort: "xhigh",
        deviceId: host.device.id,
        fallbackToModel: false,
      },
    });

    const fgCooldown = new Set<string>(["fg:antigravity:gemini-helium"]);
    const seenPrompts: Array<{ harness?: string; model?: string; clearCooldown?: boolean }> = [];
    const secretPromptText = "TOP_SECRET_USER_PROMPT_SHOULD_NEVER_ENTER_RELAY_LOGS";

    await connectHostWs(
      wsUrl,
      host.token,
      (params) => {
        seenPrompts.push({
          harness: params.harness,
          model: params.model,
          clearCooldown: params.clearCooldown,
        });
        const key = `fg:${params.harness}:${params.model ?? ""}`;
        if (params.clearCooldown === true) {
          fgCooldown.delete(key);
        }
        if (fgCooldown.has(key)) {
          return { ok: false, text: "", reason: "model_unavailable", error: "model_unavailable" };
        }
        return {
          ok: true,
          text: `已恢复正常回复（${params.harness}/${params.model}）`,
          usedHarness: params.harness,
          usedModel: params.model,
        };
      },
      t,
    );

    const api = async <T = Record<string, unknown>>(
      path: string,
      method = "GET",
      body?: unknown,
      expected = 200,
    ): Promise<T> => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${viewer.token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = (await res.json()) as T;
      assert.equal(res.status, expected, `${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
      return data;
    };

    const runtime = relay.assistant.projectBots;
    const c = runtime.collaboration;

    // 1. Specialist bot in `follow_main` mode hits fg cooldown on first send, then recovers on retry
    const followBot = runtime.createBot({ projectId: "spec-follow", name: "测试", repoPath: "/workspace/spec-follow" });
    const followRoom = c.openDirectRoom(followBot.projectId);

    await api(sendUrl(followRoom.roomId), "POST", { text: secretPromptText, requestId: randomUUID() }, 201);
    await c.bridge.engine.waitForIdle();

    assert.equal(seenPrompts.length, 1);
    assert.equal(seenPrompts[0]!.clearCooldown, undefined, "initial non-retry send must NOT pass clearCooldown");

    const failedMsgs = c.store.listMessages(followRoom.roomId);
    const failedUser = failedMsgs.filter((m) => m.role === "user").at(-1) as BotRoomMessage;
    const failedSys = failedMsgs.at(-1) as BotRoomMessage;
    assert.equal(failedSys.role, "system");
    assert.equal(failedSys.runStatus, "failed");
    assert.ok(failedSys.runId, "failed message must carry runId for explicit retry");

    // Verify Relay recorded a sanitized assistant.acp warn event without leaking user prompt text
    const acpLogs = await api<{ entries: Array<{ level: string; msg: string }> }>("/v1/logs?kind=assistant.acp");
    const warnLog = acpLogs.entries.find(
      (entry) =>
        entry.level === "warn" &&
        entry.msg.includes("ACP prompt failed") &&
        entry.msg.includes("harness=antigravity") &&
        entry.msg.includes("model=gemini-helium") &&
        entry.msg.includes("reason=model_unavailable") &&
        entry.msg.includes("stage=primary"),
    );
    assert.ok(warnLog, `expected sanitized assistant.acp warn event, got:\n${JSON.stringify(acpLogs.entries)}`);
    assert.equal(
      acpLogs.entries.some((entry) => entry.msg.includes(secretPromptText)) ||
        logs.some((line) => line.includes(secretPromptText)),
      false,
      "Relay logs must never contain raw user prompt text",
    );

    // Click Retry -> creates handoff with parentRunId + retryGeneration=1 -> passes clearCooldown: true
    const retryRes = await api<BotRoomRetryResponse>(
      botRoomRetryPath(followRoom.roomId),
      "POST",
      { runId: failedSys.runId, messageId: failedUser.messageId, requestId: randomUUID() },
      202,
    );
    assert.ok(retryRes.runId);
    const retryHandoff = c.store.handoff(retryRes.runId) as { parentRunId?: string; retryGeneration?: number } | undefined;
    assert.equal(retryHandoff?.parentRunId, failedSys.runId);
    assert.equal(retryHandoff?.retryGeneration, 1);
    await c.bridge.engine.waitForIdle();

    assert.equal(seenPrompts.length, 2);
    assert.equal(seenPrompts[1]!.clearCooldown, true, "explicit specialist retry must pass clearCooldown: true");
    const recoveredMsg = c.store.listMessages(followRoom.roomId).at(-1) as BotRoomMessage;
    assert.equal(recoveredMsg.role, "bot");
    assert.match(recoveredMsg.text, /已恢复正常回复/);

    // 2. Specialist bot in explicit pinned `acp` mode also passes clearCooldown: true on retry
    fgCooldown.add("fg:antigravity:gemini-helium");
    const pinnedBot = runtime.createBot({
      projectId: "spec-pinned",
      name: "固定引擎专科",
      repoPath: "/workspace/spec-pinned",
      executionMode: "acp",
      acpDeviceId: host.device.id,
      acpHarness: "antigravity",
      acpModel: "gemini-helium",
    });
    const pinnedRoom = c.openDirectRoom(pinnedBot.projectId);

    await api(sendUrl(pinnedRoom.roomId), "POST", { text: "你好", requestId: randomUUID() }, 201);
    await c.bridge.engine.waitForIdle();
    assert.equal(seenPrompts.at(-1)!.clearCooldown, undefined);

    const pinnedMsgs = c.store.listMessages(pinnedRoom.roomId);
    const pinnedUser = pinnedMsgs.filter((m) => m.role === "user").at(-1) as BotRoomMessage;
    const pinnedFailed = pinnedMsgs.at(-1) as BotRoomMessage;
    assert.equal(pinnedFailed.runStatus, "failed");

    await api<BotRoomRetryResponse>(
      botRoomRetryPath(pinnedRoom.roomId),
      "POST",
      { runId: pinnedFailed.runId, messageId: pinnedUser.messageId, requestId: randomUUID() },
      202,
    );
    await c.bridge.engine.waitForIdle();

    assert.equal(seenPrompts.at(-1)!.clearCooldown, true, "pinned ACP specialist retry must pass clearCooldown: true");
    const pinnedRecovered = c.store.listMessages(pinnedRoom.roomId).at(-1) as BotRoomMessage;
    assert.equal(pinnedRecovered.role, "bot");
    assert.match(pinnedRecovered.text, /已恢复正常回复/);
  });

  it("consumes clearCooldown strictly once on round 0 (never on round 1+ or non-retry) and maps auth_required to MODEL_ERRORS.auth with sanitized warn", async () => {
    const hostDevice: Device = {
      id: "host-unit-1",
      name: "Unit Host",
      kind: "host",
      online: true,
      platform: "macos",
      createdAt: 1,
      lastSeenAt: 1,
    };

    const recordedCalls: Array<RpcParams<"acp.prompt">> = [];
    const events: Array<{ level: "info" | "warn"; msg: string }> = [];
    let nextReply: Record<string, unknown> = {
      ok: true,
      text: "ok",
      usedHarness: "antigravity",
      usedModel: "gemini-helium",
    };

    const deps: CollabBotModels = {
      main: () => ({
        acp: { harness: "antigravity", model: "gemini-helium", deviceId: hostDevice.id, fallbackToModel: false },
        host: hostDevice,
        autoFailover: false,
      }),
      devices: () => [hostDevice],
      vault: new RuntimeVaultInjector(),
      acp: {
        timeoutMs: 10_000,
        callAcpPrompt: async (_id, params) => {
          recordedCalls.push(params);
          return nextReply as never;
        },
        onEvent: (level, msg) => events.push({ level, msg }),
      },
    };

    const makeBot = (executionMode: "follow_main" | "acp"): ProjectBotRecord => ({
      projectId: `bot-${executionMode}`,
      name: `Bot ${executionMode}`,
      repoPath: "/workspace/demo",
      color: "#ff5c93",
      soulSummary: "",
      memorySummary: "",
      secretGrants: [],
      advisorEnabled: false,
      enabled: true,
      executionMode,
      ...(executionMode === "acp"
        ? { acpDeviceId: hostDevice.id, acpHarness: "antigravity", acpModel: "gemini-helium" }
        : {}),
      createdAt: 1,
      updatedAt: 1,
    });

    const req = {
      system: "system",
      messages: [{ role: "user" as const, content: "ping" }],
      tools: [],
    };

    // Retry LLM for both modes: call 1 (round 0) sends clearCooldown=true; call 2 (round 1) does NOT
    for (const mode of ["follow_main", "acp"] as const) {
      recordedCalls.length = 0;
      const retryLlm = collabBotModel(makeBot(mode), deps, `run-retry-${mode}`, undefined, { clearCooldown: true });
      await retryLlm(req);
      await retryLlm(req);
      assert.equal(recordedCalls.length, 2);
      assert.equal(recordedCalls[0]!.clearCooldown, true, `${mode}: round 0 must pass clearCooldown: true`);
      assert.equal(recordedCalls[1]!.clearCooldown, undefined, `${mode}: round 1+ must NOT pass clearCooldown`);

      // Non-retry LLM never sends clearCooldown
      recordedCalls.length = 0;
      const normalLlm = collabBotModel(makeBot(mode), deps, `run-normal-${mode}`);
      await normalLlm(req);
      assert.equal(recordedCalls.length, 1);
      assert.equal(recordedCalls[0]!.clearCooldown, undefined, `${mode}: non-retry must NOT pass clearCooldown`);
    }

    // auth_required maps to MODEL_ERRORS.auth + classifies as "auth" + emits sanitized warn (zero secret/path leak)
    events.length = 0;
    const leakedSecret = "sk-live-super-secret-token-12345";
    nextReply = {
      ok: false,
      text: "",
      reason: "auth_required",
      error: `Bearer ${leakedSecret} rejected at /workspace/private/secret`,
    };
    const authLlm = collabBotModel(makeBot("follow_main"), deps, "run-auth-fail");
    await assert.rejects(
      () => authLlm(req),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, MODEL_ERRORS.auth);
        assert.equal(classifyBotFailureFromReason(err.message).code, "auth");
        return true;
      },
    );

    const warn = events.find((e) => e.level === "warn" && e.msg.includes("ACP prompt failed"));
    assert.ok(warn, `expected warn event, got ${JSON.stringify(events)}`);
    assert.match(warn.msg, /harness=antigravity/);
    assert.match(warn.msg, /model=gemini-helium/);
    assert.match(warn.msg, /reason=auth_required/);
    assert.match(warn.msg, /stage=primary/);
    assert.equal(warn.msg.includes(leakedSecret), false, "warn event must never include secrets");
    assert.equal(warn.msg.includes("/workspace/private"), false, "warn event must never include paths");

    // Direct unit check on modelFailure for raw auth_required string
    assert.equal(modelFailure(new Error("本地智能体 antigravity 尚未登录（auth_required）"), true), MODEL_ERRORS.auth);
  });
});
