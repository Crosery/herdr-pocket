/**
 * Permanent P0 Relay End-to-End Regression Suite (Layer 3A):
 * In-Chat Inline Connector Setup Card + AES-256-GCM Vault Direct Save +
 * Deterministic Event-Driven Auto-Detection (`connector.ready`, zero polling) +
 * Dynamic `toolRegistry` Unlock + Idempotent `TurnMailbox` Auto-Resume.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  CONNECTOR_SETUP_TOOL_NAME,
  type AssistantItem,
  type Device,
  type PairResponse,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { resolveDynamicConnectorToolDefs } from "../src/assistant/connectorSetupFlow.ts";
import type { ConnectorProbeFn } from "../src/assistant/connectorTest.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import {
  CORE_TOOL_BUDGET_CAP,
  buildBuiltinTools,
  selectToolsForTurn,
} from "../src/assistant/toolRegistry.ts";
import { Relay } from "../src/server.ts";

function textReply(t: string): LlmResult {
  return { content: [{ type: "text", text: t }], stopReason: "end_turn", model: "test" };
}

function toolCall(name: string, input: Record<string, unknown>, id: string): LlmResult {
  return { content: [{ type: "tool_use", id, name, input }], stopReason: "tool_use", model: "test" };
}

async function waitFor(pred: () => boolean, timeoutMs = 6_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function createHarness(
  t: TestContext,
  opts: {
    onLlm: (req: LlmRequest) => LlmResult | Promise<LlmResult>;
    probe: ConnectorProbeFn;
  },
) {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-connector-card-"));
  const admin = randomBytes(20).toString("hex");
  const seenLlmRequests: LlmRequest[] = [];
  const llm: Llm = async (req) => {
    seenLlmRequests.push(req);
    return await opts.onLlm(req);
  };
  const relay = new Relay({
    dbPath: join(dir, "relay.db"),
    adminToken: admin,
    llm,
    sideLlm: async () => textReply("{}"),
    connectorProbe: opts.probe,
    assistantConfirm: "never",
    log() {},
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${port}`;
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const s of sockets) s.terminate();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function api(path: string, token?: string, body?: unknown) {
    const res = await fetch(base + path, {
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  async function pair(kind: Device["kind"], name: string) {
    const { code } = (await api("/v1/pair/codes", admin, { kind })).json;
    const r = await api("/v1/pair", undefined, { kind, code, name });
    assert.equal(r.status, 200);
    return r.json as unknown as PairResponse;
  }

  async function connectViewer(who: PairResponse) {
    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws`, {
      headers: { Authorization: `Bearer ${who.token}` },
    });
    sockets.push(ws);
    ws.on("message", (buf) => {
      frames.push(JSON.parse(buf.toString()) as ServerFrame);
    });
    await waitFor(() => frames.some((f) => f.type === "snapshot"), 4_000, "viewer snapshot");
    return { ws, frames };
  }

  return { relay, admin, api, pair, connectViewer, seenLlmRequests };
}

describe("P0 Relay Layer 3A: Inline Connector Setup Card + AES-256-GCM Vault + Deterministic Auto-Resume", () => {
  test("selectToolsForTurn keeps dynamic connector tools locked until connector.ready unlocks them while preserving core budget", () => {
    const stubComputerAct = { name: "computer_act", description: "stub", input_schema: { type: "object", properties: {} } };
    const builtins = buildBuiltinTools(stubComputerAct);
    assert.ok(builtins.some((t) => t.name === CONNECTOR_SETUP_TOOL_NAME));

    const allWithDynamic = [
      ...builtins,
      ...resolveDynamicConnectorToolDefs(new Set(["connector.github_api", "connector.calendar_sync"])),
    ];
    const beforeUnlock = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "帮我查一下 GitHub Issue",
      unlockedConnectorTools: new Set(),
    });
    assert.equal(beforeUnlock.some((t) => t.name === "connector.github_api"), false);
    assert.equal(beforeUnlock.some((t) => t.name === CONNECTOR_SETUP_TOOL_NAME), true);

    const casualBefore = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "你好",
      unlockedConnectorTools: new Set(),
    });
    assert.ok(casualBefore.length <= CORE_TOOL_BUDGET_CAP);
    assert.equal(casualBefore.some((t) => t.name === "connector.github_api"), false);

    const afterUnlock = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "你好",
      unlockedConnectorTools: new Set(["connector.github_api"]),
    });
    assert.equal(afterUnlock.some((t) => t.name === "connector.github_api"), true);
  });

  test("full closed loop: auth gate -> request_setup -> vault AES-256-GCM seal -> multi-viewer sync -> tool unlock -> single TurnMailbox auto-resume", async (t) => {
    const SECRET_TOKEN = "vault-token-must-never-leak-998811";
    let phase = 0;
    let resumeTurnCount = 0;
    let sawGithubToolBeforeConnect = false;
    let sawGithubToolOnResume = false;
    let invokedGithubTool = false;

    const { relay, api, pair, connectViewer, seenLlmRequests } = await createHarness(t, {
      probe: async (req) => {
        if (req.kind === "github" && req.secrets?.token === SECRET_TOKEN) {
          return { ok: true, message: "GitHub 只读连通性校验通过", testedAt: Date.now() };
        }
        return { ok: false, message: "令牌无效", testedAt: Date.now() };
      },
      onLlm: (req) => {
        const toolNames = new Set((req.tools ?? []).map((x) => x.name));
        const lastMsg = req.messages[req.messages.length - 1];
        const hasToolResult =
          Array.isArray(lastMsg?.content) && lastMsg.content.some((b) => b.type === "tool_result");

        if (phase === 0) {
          sawGithubToolBeforeConnect = toolNames.has("connector.github_api");
          assert.equal(toolNames.has(CONNECTOR_SETUP_TOOL_NAME), true);
          phase = 1;
          return toolCall(
            CONNECTOR_SETUP_TOOL_NAME,
            {
              connectorKind: "github",
              reason: "需要访问你的 GitHub 仓库 Issue 列表",
              resumeTask: "帮我查一下 GitHub 上最新未关闭的 Issue",
            },
            "tc_setup_1",
          );
        }
        if (phase === 1 && hasToolResult) {
          phase = 2;
          return textReply("我在对话里放好了 GitHub 接入卡片，填好令牌后我会自动继续帮你查。");
        }
        if (phase === 2) {
          resumeTurnCount += 1;
          sawGithubToolOnResume = toolNames.has("connector.github_api");
          phase = 3;
          return toolCall("connector.github_api", { action: "list_issues", repo: "demo/app", state: "open" }, "tc_gh_1");
        }
        if (phase === 3 && hasToolResult) {
          invokedGithubTool = true;
          phase = 4;
          return textReply("已通过刚接入的 GitHub 连接拉取完成，当前最新未关闭 Issue 已整理好。");
        }
        return textReply("收到");
      },
    });

    const desktop = await pair("viewer", "Desktop-Mac");
    const mobile = await pair("viewer", "Mobile-Phone");
    const host = await pair("host", "Worker-Host");
    const desktopWs = await connectViewer(desktop);
    const mobileWs = await connectViewer(mobile);

    // 1. Auth boundary: unauthenticated, bad token, and host device must get 401
    for (const badToken of [undefined, "invalid-token", host.token]) {
      const denied = await api("/v1/assistant/connectors/setup-card", badToken, {
        setupId: "csetup_denied",
        values: {},
        secrets: { token: SECRET_TOKEN },
      });
      assert.equal(denied.status, 401);
    }

    // 2. User asks for GitHub issues -> assistant emits inline setup card
    const sent = await api("/v1/assistant/messages", desktop.token, {
      text: "帮我查一下 GitHub 上最新未关闭的 Issue",
    });
    assert.equal(sent.status, 200);

    await waitFor(
      () => desktopWs.frames.some((f) => f.type === "assistant_item" && f.item.connectorSetupCard?.status === "pending"),
      5_000,
      "pending setup card broadcast to desktop",
    );
    await waitFor(
      () => mobileWs.frames.some((f) => f.type === "assistant_item" && f.item.connectorSetupCard?.status === "pending"),
      5_000,
      "pending setup card broadcast to mobile",
    );
    await waitFor(() => phase === 2 && !relay.assistant.state().busy, 5_000, "initial assistant reply settled");

    assert.equal(sawGithubToolBeforeConnect, false, "connector.github_api must stay locked before setup");
    const cardItem = relay.assistant.state().items.find((it) => it.connectorSetupCard?.connectorKind === "github");
    assert.ok(cardItem?.connectorSetupCard);
    const setupId = cardItem.connectorSetupCard.setupId;

    // 3. Submit inline card credentials -> AES-256-GCM seal + probe + connector.ready + auto-resume!
    const submitRes = await api("/v1/assistant/connectors/setup-card", desktop.token, {
      setupId,
      values: { endpoint: "https://api.github.com" },
      secrets: { token: SECRET_TOKEN },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.ok, true);
    assert.equal(submitRes.json.status, "connected");
    assert.equal(submitRes.json.resumed, true);
    assert.equal(JSON.stringify(submitRes.json).includes(SECRET_TOKEN), false, "HTTP response must never echo plaintext secret");

    // 4. Verify AES-256-GCM vault sealed on disk and raw SQLite setting holds ciphertext only
    const connectorId = (submitRes.json.connector as { id: string }).id;
    const openedVault = relay.config.openGenericConnectorSecret(connectorId);
    assert.equal(openedVault?.kind, "github");
    assert.equal(openedVault?.secrets.token, SECRET_TOKEN);
    const rawSetting = relay.store.getSetting<Record<string, { sealed: { iv: string; tag: string; data: string } }>>(
      "assistant.connectorVaultSecrets",
    );
    assert.ok(rawSetting?.[connectorId]?.sealed?.iv && rawSetting[connectorId]?.sealed?.tag);
    assert.equal(JSON.stringify(rawSetting).includes(SECRET_TOKEN), false, "SQLite setting must hold AES-256-GCM ciphertext only");

    // 5. Verify both Desktop & Mobile received real-time `connected` card + `connector_ready` + `assistant_event`
    await waitFor(
      () =>
        desktopWs.frames.some((f) => f.type === "connector_ready" && f.event.setupIds.includes(setupId)) &&
        mobileWs.frames.some((f) => f.type === "assistant_event" && f.event.setupIds.includes(setupId)) &&
        mobileWs.frames.some((f) => f.type === "assistant_item" && f.item.connectorSetupCard?.setupId === setupId && f.item.connectorSetupCard.status === "connected"),
      5_000,
      "multi-device connector_ready and connected card sync",
    );

    // 6. Verify automatic TurnMailbox resume ran ONCE with `connector.github_api` unlocked & executed!
    await waitFor(() => phase === 4 && invokedGithubTool, 5_000, "auto-resumed assistant turn completed");
    assert.equal(sawGithubToolOnResume, true, "connector.github_api must be dynamically unlocked immediately on resume");
    assert.equal(resumeTurnCount, 1);

    // 7. Hard security leak audit across thread items, config view, WS frames, and all LLM prompts
    const threadDump = JSON.stringify((await api("/v1/assistant", desktop.token)).json);
    const configDump = JSON.stringify((await api("/v1/assistant/config", desktop.token)).json);
    const wsDump = JSON.stringify([...desktopWs.frames, ...mobileWs.frames]);
    const llmDump = JSON.stringify(seenLlmRequests);
    for (const [label, dump] of [
      ["GET /v1/assistant", threadDump],
      ["GET /v1/assistant/config", configDump],
      ["WS frames", wsDump],
      ["LLM prompts", llmDump],
    ] as const) {
      assert.equal(dump.includes(SECRET_TOKEN), false, `${label} must NEVER contain plaintext secret`);
    }
  });

  test("cross-device Settings save deterministically triggers connector.ready, updates inline chat card, and resumes once", async (t) => {
    let resumeCalls = 0;
    let sawCalendarSyncOnResume = false;
    let turnIndex = 0;

    const { relay, api, pair, connectViewer } = await createHarness(t, {
      probe: async () => ({ ok: true, message: "ok", testedAt: Date.now() }),
      onLlm: (req) => {
        const lastMsg = req.messages[req.messages.length - 1];
        const hasToolResult =
          Array.isArray(lastMsg?.content) && lastMsg.content.some((b) => b.type === "tool_result");
        if (turnIndex === 0) {
          turnIndex = 1;
          return toolCall(
            CONNECTOR_SETUP_TOOL_NAME,
            {
              connectorKind: "calendar",
              reason: "需要接入外部日历以同步明天会议",
              resumeTask: "把明天的外部日历会议同步进来",
            },
            "tc_cal_setup",
          );
        }
        if (turnIndex === 1 && hasToolResult) {
          turnIndex = 2;
          return textReply("已在对话中放出外部日历接入卡，也可以在任意设备设置页接入。");
        }
        resumeCalls += 1;
        sawCalendarSyncOnResume = (req.tools ?? []).some((x) => x.name === "connector.calendar_sync");
        return textReply("已检测到你在另一台设备接好了外部日历，明天的会议已为你同步完成。");
      },
    });

    const devA = await pair("viewer", "Desktop-A");
    const devB = await pair("viewer", "Mobile-B");
    const wsA = await connectViewer(devA);

    await api("/v1/assistant/messages", devA.token, { text: "把明天的外部日历会议同步进来" });
    await waitFor(
      () => turnIndex === 2 && !relay.assistant.state().busy,
      5_000,
      "calendar setup card emitted",
    );
    const pendingCard = relay.assistant.state().items.find((i) => i.connectorSetupCard?.connectorKind === "calendar")?.connectorSetupCard;
    assert.ok(pendingCard && pendingCard.status === "pending");

    // Device B configures the calendar connector via Settings (`POST /v1/assistant/config`), NOT the inline card!
    const cfgBefore = (await api("/v1/assistant/config", devB.token)).json;
    const saved = await api("/v1/assistant/config", devB.token, {
      rev: cfgBefore.rev,
      connectors: [
        {
          id: "conn_cal_settings_1",
          kind: "calendar",
          label: "工作外部日历",
          enabled: true,
          endpoint: "https://cal.example.com/dav/",
          lastTestOk: true,
          lastTestedAt: Date.now(),
        },
      ],
    });
    assert.equal(saved.status, 200);

    // Deterministic connector.ready updates Device A's inline card & resumes once!
    await waitFor(
      () =>
        wsA.frames.some(
          (f) =>
            f.type === "assistant_item" &&
            f.item.connectorSetupCard?.setupId === pendingCard.setupId &&
            f.item.connectorSetupCard.status === "connected" &&
            f.item.connectorSetupCard.configuredVia === "other_device",
        ) && resumeCalls === 1,
      5_000,
      "cross-device settings save triggers connector.ready and resume",
    );
    assert.equal(sawCalendarSyncOnResume, true);
    assert.equal(resumeCalls, 1);
  });

  test("failed connectivity check keeps card failed/editable without resuming or leaking secret, then retry + concurrent submits resume exactly once", async (t) => {
    const BAD_KEY = "bad-api-secret-must-never-leak-111";
    const GOOD_KEY = "good-api-secret-must-never-leak-222";
    let resumeCount = 0;

    const { relay, api, pair } = await createHarness(t, {
      probe: async (req) => {
        if (req.secrets?.apiKey === GOOD_KEY) {
          return { ok: true, message: "接口鉴权校验通过", testedAt: Date.now() };
        }
        // Deliberately echo secret in probe error to verify Relay redacts it!
        return { ok: false, message: `鉴权失败，密钥 ${req.secrets?.apiKey ?? ""} 无效`, testedAt: Date.now() };
      },
      onLlm: () => {
        resumeCount += 1;
        return textReply("自定义接口已就绪，已帮你查回最新结果。");
      },
    });

    const viewer = await pair("viewer", "Desktop-Retry");
    const issued = relay.connectorSetupFlow.requestSetup({
      connectorKind: "custom_api",
      reason: "需要连接内部监控接口",
      resumeTask: "拉取监控接口今日统计",
    });
    assert.ok(issued.setupId && issued.card?.status === "pending");

    // 1. Failing attempt -> status=failed, zero resume, zero secret leak
    const failed = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: issued.setupId,
      values: { endpoint: "https://api.example.com/v1" },
      secrets: { apiKey: BAD_KEY },
    });
    assert.equal(failed.status, 400);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.status, "failed");
    assert.equal(JSON.stringify(failed.json).includes(BAD_KEY), false, "failed response must redact secret");
    assert.equal(resumeCount, 0, "failed probe must NOT trigger TurnMailbox resume");
    const failedItem = relay.assistant.findItemById(issued.item!.id);
    assert.equal(failedItem?.connectorSetupCard?.status, "failed");

    // 2. Concurrent retry burst (6 parallel requests + manual duplicate emit) -> resumes EXACTLY ONCE!
    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        api("/v1/assistant/connectors/setup-card", viewer.token, {
          setupId: issued.setupId,
          values: { endpoint: "https://api.example.com/v1" },
          secrets: { apiKey: GOOD_KEY },
        }),
      ),
    );
    const okResponses = burst.filter((r) => r.status === 200 && r.json.ok === true);
    assert.ok(okResponses.length >= 1, "at least one request in concurrent burst must succeed");
    assert.equal(JSON.stringify(burst).includes(GOOD_KEY), false, "no concurrent response may leak secret");

    // Redundant explicit connector.ready emission must remain 100% idempotent per setupId!
    const conn = relay.config.effective().connectors.find((c) => c.kind === "custom_api")!;
    relay.connectorSetupFlow.emitConnectorReady({ connector: conn, configuredVia: "inline_card", targetSetupId: issued.setupId });

    await waitFor(() => resumeCount === 1 && !relay.assistant.state().busy, 5_000, "single idempotent resume turn");
    // Wait briefly to guarantee no duplicate second resume executes
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(resumeCount, 1, "concurrent submits and duplicate connector.ready must wake TurnMailbox exactly once");
  });
});
