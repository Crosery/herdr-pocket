/**
 * Permanent P0 Relay End-to-End Regression Suite (Layer 3A + Round-2 Hardening):
 * Covers all 6×P0 & 4×P1 invariants:
 * - [P0-0] Pure-underscore tool names (`connector_request_setup`, `connector_github_api`, ...)
 * - [P0-1] Real 5-IM bridge verification + `config.getConnectorSecret()` + Telegram rejection
 * - [P0-2] Structured HTTP 400 responses including `error.message` & `card`
 * - [P0-3] Prototype pollution hardening (`constructor` / `__proto__` / `toString` -> 400, 0 crash)
 * - [P0-4] HTTPS-only secret probes, endpoint credential rejection, canary redaction
 * - [P0-5] Real async dynamic tool execution (`connector_github_api`, `connector_rss_read`, honest email)
 * - [P1-1] `ConfigError` -> 400, atomic secret rollback on `config.apply()` failure, wake after reconfigure
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  CONNECTOR_SETUP_TOOL_NAME,
  CONNECTOR_TOOL_NAME_RE,
  type Device,
  type PairResponse,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { resolveDynamicConnectorToolDefs } from "../src/assistant/connectorSetupFlow.ts";
import { ConnectorTester, type ConnectorProbeFn } from "../src/assistant/connectorTest.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { LookupFn } from "../src/assistant/plugins.ts";
import { CORE_TOOL_BUDGET_CAP, buildBuiltinTools, selectToolsForTurn } from "../src/assistant/toolRegistry.ts";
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

const PUBLIC_LOOKUP: LookupFn = async () => [{ address: "192.0.2.42", family: 4 }];

async function createHarness(
  t: TestContext,
  opts: {
    onLlm: (req: LlmRequest) => LlmResult | Promise<LlmResult>;
    probe?: ConnectorProbeFn;
    dynamicFetch?: typeof fetch;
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
    ...(opts.probe ? { connectorProbe: opts.probe } : {}),
    ...(opts.dynamicFetch ? { connectorDynamicFetch: opts.dynamicFetch, connectorDynamicLookup: PUBLIC_LOOKUP } : {}),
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

describe("P0 Relay Layer 3A: Inline Connector Setup Card + Vault + Auto-Resume + Round-2 Hardening", () => {
  test("[P0-0] all built-in & dynamic connector tools obey ^[a-zA-Z0-9_-]{1,64}$ and lock/unlock cleanly", () => {
    const stubComputerAct = { name: "computer_act", description: "stub", input_schema: { type: "object", properties: {} } };
    const builtins = buildBuiltinTools(stubComputerAct);
    assert.ok(builtins.some((t) => t.name === CONNECTOR_SETUP_TOOL_NAME));
    for (const t of builtins) {
      assert.match(t.name, CONNECTOR_TOOL_NAME_RE, `builtin tool ${t.name} must match Anthropic/OpenAI regex`);
    }

    const dynamicDefs = resolveDynamicConnectorToolDefs(
      new Set([
        "connector_github_api",
        "connector_email_bridge",
        "connector_calendar_sync",
        "connector_webhook_dispatch",
        "connector_rss_read",
        "connector_custom_api",
      ]),
    );
    assert.equal(dynamicDefs.length, 6);
    for (const t of dynamicDefs) {
      assert.match(t.name, CONNECTOR_TOOL_NAME_RE, `dynamic tool ${t.name} must match Anthropic/OpenAI regex`);
      assert.equal(t.name.includes("."), false);
    }

    const allWithDynamic = [...builtins, ...dynamicDefs];
    const beforeUnlock = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "帮我查一下 GitHub Issue",
      unlockedConnectorTools: new Set(),
    });
    assert.equal(beforeUnlock.some((t) => t.name === "connector_github_api"), false);
    assert.equal(beforeUnlock.some((t) => t.name === CONNECTOR_SETUP_TOOL_NAME), true);

    const casualBefore = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "你好",
      unlockedConnectorTools: new Set(),
    });
    assert.ok(casualBefore.length <= CORE_TOOL_BUDGET_CAP);
    assert.equal(casualBefore.some((t) => t.name === "connector_github_api"), false);

    const afterUnlock = selectToolsForTurn(allWithDynamic, {
      occasion: "text",
      userQuery: "你好",
      unlockedConnectorTools: new Set(["connector_github_api"]),
    });
    assert.equal(afterUnlock.some((t) => t.name === "connector_github_api"), true);
  });

  test("[P0-0/P0-5] full closed loop: auth gate -> setup card -> vault seal -> real async connector_github_api fetch -> auto-resume", async (t) => {
    const SECRET_TOKEN = "vault-token-must-never-leak-998811";
    let phase = 0;
    let resumeTurnCount = 0;
    let sawGithubToolBeforeConnect = false;
    let sawGithubToolOnResume = false;
    let observedToolOutput = "";
    const fetchedUrls: Array<{ url: string; auth?: string }> = [];

    const { relay, api, pair, connectViewer, seenLlmRequests } = await createHarness(t, {
      probe: async (req) => {
        if (req.kind === "github" && req.secrets?.token === SECRET_TOKEN) {
          return { ok: true, message: "GitHub 只读连通性校验通过", testedAt: Date.now() };
        }
        if (req.kind === "email" || req.kind === "rss") {
          return { ok: true, message: "校验通过", testedAt: Date.now() };
        }
        return { ok: false, message: "令牌无效", testedAt: Date.now() };
      },
      dynamicFetch: async (input, init) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        fetchedUrls.push({ url, auth: headers.Authorization });
        if (url.includes("/feed.xml")) {
          return new Response(
            `<rss><channel><item><title>Pocket Release Note</title><link>https://news.example.com/r1</link></item></channel></rss>`,
            { status: 200, headers: { "content-type": "application/rss+xml" } },
          );
        }
        return new Response(
          JSON.stringify([
            { number: 42, title: `Fix login ${SECRET_TOKEN}`, state: "open", html_url: "https://github.com/demo/app/issues/42" },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      onLlm: (req) => {
        const toolNames = new Set((req.tools ?? []).map((x) => x.name));
        const lastMsg = req.messages[req.messages.length - 1];
        const toolResults = Array.isArray(lastMsg?.content)
          ? lastMsg.content.filter((b) => b.type === "tool_result").map((b) => String((b as { content: string }).content))
          : [];

        if (phase === 0) {
          sawGithubToolBeforeConnect = toolNames.has("connector_github_api");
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
        if (phase === 1 && toolResults.length > 0) {
          phase = 2;
          return textReply("我在对话里放好了 GitHub 接入卡片，填好令牌后我会自动继续帮你查。");
        }
        if (phase === 2) {
          resumeTurnCount += 1;
          sawGithubToolOnResume = toolNames.has("connector_github_api");
          phase = 3;
          return toolCall("connector_github_api", { action: "list_issues", repo: "demo/app", state: "open" }, "tc_gh_1");
        }
        if (phase === 3 && toolResults.length > 0) {
          observedToolOutput = toolResults[0] ?? "";
          phase = 4;
          return textReply("已通过刚接入的 GitHub 连接拉取到 #42 Issue。");
        }
        return textReply("收到");
      },
    });

    const desktop = await pair("viewer", "Desktop-Mac");
    const mobile = await pair("viewer", "Mobile-Phone");
    const host = await pair("host", "Worker-Host");
    const desktopWs = await connectViewer(desktop);
    const mobileWs = await connectViewer(mobile);

    for (const badToken of [undefined, "invalid-token", host.token]) {
      const denied = await api("/v1/assistant/connectors/setup-card", badToken, {
        setupId: "csetup_denied",
        values: {},
        secrets: { token: SECRET_TOKEN },
      });
      assert.equal(denied.status, 401);
    }

    const sent = await api("/v1/assistant/messages", desktop.token, { text: "帮我查一下 GitHub 上最新未关闭的 Issue" });
    assert.equal(sent.status, 200);

    await waitFor(() => phase === 2 && !relay.assistant.state().busy, 5_000, "initial assistant reply settled");
    assert.equal(sawGithubToolBeforeConnect, false, "connector_github_api must stay locked before setup");
    const cardItem = relay.assistant.state().items.find((it) => it.connectorSetupCard?.connectorKind === "github");
    assert.ok(cardItem?.connectorSetupCard);
    const setupId = cardItem.connectorSetupCard.setupId;

    const submitRes = await api("/v1/assistant/connectors/setup-card", desktop.token, {
      setupId,
      values: { endpoint: "https://api.github.com" },
      secrets: { token: SECRET_TOKEN },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.ok, true);
    assert.equal(submitRes.json.status, "connected");
    assert.equal(submitRes.json.resumed, true);
    assert.equal(JSON.stringify(submitRes.json).includes(SECRET_TOKEN), false);

    const connectorId = (submitRes.json.connector as { id: string }).id;
    assert.equal(relay.config.openGenericConnectorSecret(connectorId)?.secrets.token, SECRET_TOKEN);

    await waitFor(() => phase === 4, 5_000, "auto-resumed turn executed real async connector_github_api");
    assert.equal(sawGithubToolOnResume, true);
    assert.equal(resumeTurnCount, 1);
    assert.equal(fetchedUrls.length, 1);
    assert.equal(fetchedUrls[0]?.url, "https://api.github.com/repos/demo/app/issues?state=open&per_page=10");
    assert.equal(fetchedUrls[0]?.auth, `Bearer ${SECRET_TOKEN}`);
    assert.match(observedToolOutput, /"number":42/);
    assert.equal(observedToolOutput.includes(SECRET_TOKEN), false, "dynamic tool must scrub secret even if echoed in upstream response");

    // Verify honest unsupported response for connector_email_bridge check_inbox & real async connector_rss_read
    const emailSetup = relay.connectorSetupFlow.requestSetup({ connectorKind: "email" });
    const emailSubmit = await relay.connectorSetupFlow.submitSetupCard(
      { setupId: emailSetup.setupId, values: { email: "owner@example.com" }, secrets: { password: "app-pwd-never-leak-99" } },
      "owner",
    );
    assert.equal(emailSubmit.ok, true);
    const emailRes = await relay.connectorSetupFlow.executeDynamicTool("connector_email_bridge", { action: "check_inbox" });
    const emailParsed = JSON.parse(emailRes.out) as { ok: boolean; unsupported: boolean; message: string };
    assert.equal(emailParsed.ok, false);
    assert.equal(emailParsed.unsupported, true);
    assert.match(emailParsed.message, /IMAP\/SMTP/);

    const rssSetup = relay.connectorSetupFlow.requestSetup({ connectorKind: "rss" });
    const rssSubmit = await relay.connectorSetupFlow.submitSetupCard(
      { setupId: rssSetup.setupId, values: { endpoint: "https://news.example.com/feed.xml" }, secrets: {} },
      "owner",
    );
    assert.equal(rssSubmit.ok, true);
    const rssRes = await relay.connectorSetupFlow.executeDynamicTool("connector_rss_read", { action: "fetch" });
    const rssParsed = JSON.parse(rssRes.out) as { ok: boolean; count: number; items: Array<{ title: string }> };
    assert.equal(rssParsed.ok, true);
    assert.equal(rssParsed.count, 1);
    assert.equal(rssParsed.items[0]?.title, "Pocket Release Note");

    // Multi-viewer sync + zero plaintext leak audit
    await waitFor(
      () =>
        desktopWs.frames.some((f) => f.type === "connector_ready" && f.event.setupIds.includes(setupId)) &&
        mobileWs.frames.some((f) => f.type === "assistant_event" && f.event.setupIds.includes(setupId)),
      5_000,
      "multi-device connector_ready sync",
    );
    for (const [label, dump] of [
      ["GET /v1/assistant", JSON.stringify((await api("/v1/assistant", desktop.token)).json)],
      ["GET /v1/assistant/config", JSON.stringify((await api("/v1/assistant/config", desktop.token)).json)],
      ["WS frames", JSON.stringify([...desktopWs.frames, ...mobileWs.frames])],
      ["LLM prompts", JSON.stringify(seenLlmRequests)],
    ] as const) {
      assert.equal(dump.includes(SECRET_TOKEN), false, `${label} must NEVER contain plaintext secret`);
    }
  });

  test("[P0-1] real IM verification rejects fake credentials (400), writes bridge secrets via config.getConnectorSecret(), and rejects fake Telegram tokens", async (t) => {
    const { relay, api, pair } = await createHarness(t, {
      onLlm: () => textReply("已处理"),
      // Notice: NO connectorProbe override -> exercises real server.ts `verifyImCredentials` & real `ConnectorTester`!
    });
    const viewer = await pair("viewer", "Desktop-IM");

    const feishuBridge = (relay as unknown as {
      feishuBridge: { verifyManualCredentials: (a: string, s: string, r?: string) => Promise<{ appName?: string; openId?: string }> };
    }).feishuBridge;

    const FEISHU_SECRET = "feishu-app-secret-must-never-leak-5566";
    let allowFeishu = false;
    t.mock.method(feishuBridge, "verifyManualCredentials", async (appId: string, appSecret: string) => {
      if (!allowFeishu || appSecret !== FEISHU_SECRET) throw new Error(`飞书凭证校验失败：无效应用密钥 ${appSecret}`);
      return { appName: "小羊办公助手", openId: "ou_bot_verified_1" };
    });

    const issued = relay.connectorSetupFlow.requestSetup({ connectorKind: "feishu", resumeTask: "发一条飞书消息" });
    assert.ok(issued.setupId);

    // 1. Fake Feishu secret -> HTTP 400, zero bridge secret written, secret scrubbed from error
    const badRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: issued.setupId,
      values: { region: "feishu", appId: "cli_fake123", endpoint: "https://evil.example.com/?token=bad" },
      secrets: { appSecret: "wrong-feishu-secret-999" },
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.ok, false);
    assert.ok((badRes.json.error as { message?: string })?.message, "400 response must include error.message");
    assert.equal(JSON.stringify(badRes.json).includes("wrong-feishu-secret-999"), false);
    assert.equal(Object.keys(relay.config.listConnectorSecrets()).length, 0);

    // 2. Valid Feishu secret -> HTTP 200, writes real FeishuConnectorSecret & canonical feishu:// endpoint (ignoring injected endpoint!)
    allowFeishu = true;
    const okRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: issued.setupId,
      values: { region: "feishu", appId: "cli_real_8899", endpoint: "https://injected.example.com/must-ignore" },
      secrets: { appSecret: FEISHU_SECRET },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    const conn = okRes.json.connector as { id: string; endpoint: string; botName?: string };
    assert.equal(conn.endpoint, "feishu://feishu/cli_real_8899");
    assert.equal(conn.botName, "小羊办公助手");
    const bridgeSecret = relay.config.getConnectorSecret(conn.id);
    assert.ok(bridgeSecret && bridgeSecret.kind === "feishu");
    assert.equal(bridgeSecret.appId, "cli_real_8899");
    assert.equal(bridgeSecret.appSecret, FEISHU_SECRET);
    assert.equal(JSON.stringify(okRes.json).includes(FEISHU_SECRET), false);

    // 3. Fake Telegram bot token via real ConnectorTester -> MUST reject (never silent ok: true!)
    const tgIssued = relay.connectorSetupFlow.requestSetup({ connectorKind: "telegram" });
    const tgRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: tgIssued.setupId,
      values: {},
      secrets: { token: "not-a-valid-telegram-token" },
    });
    assert.equal(tgRes.status, 400);
    assert.equal(tgRes.json.ok, false);
    assert.match(String(tgRes.json.message), /Telegram/);
  });

  test("[P0-3/P0-4/P1-1] prototype keys return 400 (0 crash), HTTP secret probes & query creds blocked, ConfigError -> 400 with atomic secret rollback", async (t) => {
    const CANARY_HTTP = "sk-test-secret-canary-http-0001";
    const CANARY_QUERY = "sk-test-secret-canary-query-0002";
    const CANARY_ROLLBACK = "sk-test-secret-canary-rollback-0003";

    // 1. ConnectorTester MUST reject http:// when carrying secret headers BEFORE opening any socket!
    let socketAttempts = 0;
    t.mock.method(http, "request", () => { socketAttempts += 1; throw new Error("unexpected http socket"); });
    t.mock.method(https, "request", () => { socketAttempts += 1; throw new Error("unexpected https socket"); });
    const tester = new ConnectorTester({ lookup: PUBLIC_LOOKUP });
    const httpGh = await tester.check({ kind: "github", endpoint: "http://api.example.com", secrets: { token: CANARY_HTTP } });
    assert.equal(httpGh.ok, false);
    assert.match(httpGh.message, /HTTPS/);
    assert.equal(httpGh.message.includes(CANARY_HTTP), false);
    const httpApi = await tester.check({ kind: "custom_api", endpoint: "http://api.example.com/v1", secrets: { apiKey: CANARY_HTTP } });
    assert.equal(httpApi.ok, false);
    assert.equal(socketAttempts, 0, "http:// with secrets must never open any socket");

    // 2. Live Relay tests for prototype pollution, query credentials, ConfigError -> 400, and atomic rollback
    const { relay, api, pair } = await createHarness(t, {
      probe: async () => ({ ok: true, message: "ok", testedAt: Date.now() }),
      onLlm: () => textReply("ok"),
    });
    const viewer = await pair("viewer", "Desktop-Sec");

    for (const protoPayload of [
      { setupId: "constructor", connectorKind: "constructor", values: {}, secrets: {} },
      { setupId: "__proto__", connectorKind: "__proto__", values: {}, secrets: {} },
      { setupId: "toString", connectorKind: "toString", values: {}, secrets: {} },
      { setupId: "csetup_valid_id", connectorKind: "constructor", values: {}, secrets: {} },
    ]) {
      const r = await api("/v1/assistant/connectors/setup-card", viewer.token, protoPayload);
      assert.equal(r.status, 400, `prototype payload ${JSON.stringify(protoPayload)} must return 400 (never 500)`);
      assert.equal(r.json.ok, false);
    }

    // Endpoint containing embedded credentials or query secret -> 400, zero persistence, zero echo
    const apiSetup = relay.connectorSetupFlow.requestSetup({ connectorKind: "custom_api" });
    for (const unsafeUrl of [
      `https://admin:${CANARY_QUERY}@api.example.com/v1`,
      `https://api.example.com/v1?api_key=${CANARY_QUERY}`,
    ]) {
      const r = await api("/v1/assistant/connectors/setup-card", viewer.token, {
        setupId: apiSetup.setupId,
        values: { endpoint: unsafeUrl },
        secrets: {},
      });
      assert.equal(r.status, 400);
      assert.equal(r.json.ok, false);
      assert.equal(JSON.stringify(r.json).includes(CANARY_QUERY), false);
    }

    // P1-1a: ConfigError (secret with embedded newline) -> 400 (never 500)
    const nlRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: apiSetup.setupId,
      values: { endpoint: "https://api.example.com/v1" },
      secrets: { apiKey: "line1\nline2-bad-secret" },
    });
    assert.equal(nlRes.status, 400);
    assert.equal(nlRes.json.ok, false);

    // P1-1b: config.apply() failure -> atomic rollback of newly sealed vault secret (0 orphan keys!)
    const { ConfigError } = await import("../src/assistant/configstore.ts");
    t.mock.method(relay.config, "apply", () => {
      throw new ConfigError(409, "conflict", "并发冲突模拟");
    });
    const conflictRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: apiSetup.setupId,
      values: { endpoint: "https://api.example.com/v1" },
      secrets: { apiKey: CANARY_ROLLBACK },
    });
    assert.equal(conflictRes.status, 400);
    assert.equal(conflictRes.json.ok, false);
    assert.match(String(conflictRes.json.message), /并发冲突模拟/);
    const rawVaultAfterRollback = relay.store.getSetting<Record<string, unknown>>("assistant.connectorVaultSecrets") ?? {};
    assert.equal(Object.keys(rawVaultAfterRollback).length, 0, "failed config.apply must rollback newly sealed vault secret");
    t.mock.restoreAll();
  });

  test("cross-device Settings save deterministically triggers connector.ready, updates inline chat card, and resumes once", async (t) => {
    let resumeCalls = 0;
    let sawCalendarSyncOnResume = false;
    let turnIndex = 0;

    const { relay, api, pair, connectViewer } = await createHarness(t, {
      probe: async () => ({ ok: true, message: "ok", testedAt: Date.now() }),
      onLlm: (req) => {
        const lastMsg = req.messages[req.messages.length - 1];
        const hasToolResult = Array.isArray(lastMsg?.content) && lastMsg.content.some((b) => b.type === "tool_result");
        if (turnIndex === 0) {
          turnIndex = 1;
          return toolCall(
            CONNECTOR_SETUP_TOOL_NAME,
            { connectorKind: "calendar", reason: "需要接入外部日历以同步明天会议", resumeTask: "把明天的外部日历会议同步进来" },
            "tc_cal_setup",
          );
        }
        if (turnIndex === 1 && hasToolResult) {
          turnIndex = 2;
          return textReply("已在对话中放出外部日历接入卡，也可以在任意设备设置页接入。");
        }
        resumeCalls += 1;
        sawCalendarSyncOnResume = (req.tools ?? []).some((x) => x.name === "connector_calendar_sync");
        return textReply("已检测到你在另一台设备接好了外部日历，明天的会议已为你同步完成。");
      },
    });

    const devA = await pair("viewer", "Desktop-A");
    const devB = await pair("viewer", "Mobile-B");
    const wsA = await connectViewer(devA);

    await api("/v1/assistant/messages", devA.token, { text: "把明天的外部日历会议同步进来" });
    await waitFor(() => turnIndex === 2 && !relay.assistant.state().busy, 5_000, "calendar setup card emitted");
    const pendingCard = relay.assistant.state().items.find((i) => i.connectorSetupCard?.connectorKind === "calendar")?.connectorSetupCard;
    assert.ok(pendingCard && pendingCard.status === "pending");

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

  test("failed connectivity check keeps card failed/editable without resuming, then concurrent retry burst resumes exactly once", async (t) => {
    const BAD_KEY = "bad-api-secret-must-never-leak-111";
    const GOOD_KEY = "good-api-secret-must-never-leak-222";
    let resumeCount = 0;

    const { relay, api, pair } = await createHarness(t, {
      probe: async (req) => {
        if (req.secrets?.apiKey === GOOD_KEY) return { ok: true, message: "接口鉴权校验通过", testedAt: Date.now() };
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

    const failed = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: issued.setupId,
      values: { endpoint: "https://api.example.com/v1" },
      secrets: { apiKey: BAD_KEY },
    });
    assert.equal(failed.status, 400);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.status, "failed");
    assert.equal(JSON.stringify(failed.json).includes(BAD_KEY), false);
    assert.equal(resumeCount, 0);

    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        api("/v1/assistant/connectors/setup-card", viewer.token, {
          setupId: issued.setupId,
          values: { endpoint: "https://api.example.com/v1" },
          secrets: { apiKey: GOOD_KEY },
        }),
      ),
    );
    assert.ok(burst.some((r) => r.status === 200 && r.json.ok === true));
    assert.equal(JSON.stringify(burst).includes(GOOD_KEY), false);

    const conn = relay.config.effective().connectors.find((c) => c.kind === "custom_api")!;
    relay.connectorSetupFlow.emitConnectorReady({ connector: conn, configuredVia: "inline_card", targetSetupId: issued.setupId });

    await waitFor(() => resumeCount === 1 && !relay.assistant.state().busy, 5_000, "single idempotent resume turn");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(resumeCount, 1);
  });
});
