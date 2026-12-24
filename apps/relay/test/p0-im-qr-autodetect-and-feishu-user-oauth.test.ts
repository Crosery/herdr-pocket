/**
 * Permanent P0 Relay Regression & Security Suite:
 * 1. Pre-warmed QR issuance (`requestSetupReady`) embeds official `qrUrl`, `provisionAttemptId`, `qrExpiresAt` on frame 0
 *    with graceful fallback on upstream errors.
 * 2. Full `socialProvisioner.onConnected` -> `notifyExternalConnectorReady` -> flips pending Feishu card to `connected`,
 *    broadcasts WS `connector_ready`, and enqueues `resumeTask` strictly once under concurrent duplicate callbacks.
 * 3. `FeishuUserOAuthManager` RFC 8628 device flow (`start -> authorization_pending -> slow_down -> connected`),
 *    Viewer-only HTTP auth enforcement, strict HTTPS host pinning (`redirect: "error"`), granular `read_only` vs
 *    `read_write` scopes, AES-256-GCM sealed storage (0 plaintext token leaks), auto-refresh, and `detectNoRefreshToken`.
 * 4. `FeishuBridgeManager` personal identity read-only queries + fail-closed human confirmation before outbound colleague/group sends.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { Device, PairResponse, ServerFrame } from "@herdr-pocket/protocol";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import {
  FEISHU_USER_READ_ONLY_SCOPES,
  FEISHU_USER_WRITE_EXTRA_SCOPES,
  FeishuUserOAuthManager,
  detectNoRefreshToken,
  pinFeishuHttpsHost,
} from "../src/assistant/feishuUserOAuth.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function textReply(text: string): LlmResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", model: "test" };
}

async function waitFor(pred: () => boolean, timeoutMs = 6_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function createRelayHarness(
  t: TestContext,
  opts: {
    onLlm?: (req: LlmRequest) => LlmResult | Promise<LlmResult>;
    socialProvisionFetch?: typeof fetch;
    feishuUserOAuthFetch?: typeof fetch;
  } = {},
) {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-feishu-qr-oauth-"));
  const admin = randomBytes(20).toString("hex");
  const seenLlm: LlmRequest[] = [];
  const llm: Llm = async (req) => {
    seenLlm.push(req);
    return opts.onLlm ? await opts.onLlm(req) : textReply("已处理");
  };
  const relay = new Relay({
    dbPath: join(dir, "relay.db"),
    adminToken: admin,
    llm,
    sideLlm: async () => textReply("{}"),
    socialProvisionFetch: opts.socialProvisionFetch,
    socialProvisionPollIntervalMs: 5,
    feishuUserOAuthFetch: opts.feishuUserOAuthFetch,
    feishuUserOAuthPollIntervalMs: 5,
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
    ws.on("message", (buf) => frames.push(JSON.parse(buf.toString()) as ServerFrame));
    await waitFor(() => frames.some((f) => f.type === "snapshot"), 4_000, "viewer snapshot");
    return { ws, frames };
  }

  return { relay, api, pair, connectViewer, seenLlm };
}

describe("P0 Relay: Pre-Warmed 5-IM QR Auto-Detect, Idempotent Resume & Feishu User OAuth Device Flow", () => {
  test("requestSetupReady pre-warms official Feishu QR on frame 0, QR scan auto-flips card to connected, broadcasts connector_ready, and resumes resumeTask strictly once", async (t) => {
    const FEISHU_BOT_SECRET = "fs-bot-secret-must-never-leak-9922";
    let allowConfirm = false;
    let resumeCount = 0;

    const { relay, api, pair, connectViewer, seenLlm } = await createRelayHarness(t, {
      onLlm: () => {
        resumeCount += 1;
        return textReply("飞书已扫码连好，已继续执行原任务。");
      },
      socialProvisionFetch: async (input, init) => {
        const url = String(input);
        const body = String(init?.body ?? "");
        assert.equal(init?.redirect, "error", "socialProvision fetch must fail closed on redirects");
        if (url.includes("/oauth/v1/app/registration") && body.includes("action=begin")) {
          return jsonResp({
            device_code: "dc_feishu_prewarm_1",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?code=prewarm_ok",
            expires_in: 300,
            interval: 1,
          });
        }
        if (url.includes("/oauth/v1/app/registration") && body.includes("action=poll")) {
          if (!allowConfirm) return jsonResp({ error: "authorization_pending" }, 400);
          return jsonResp({
            client_id: "cli_1122334455667788",
            client_secret: FEISHU_BOT_SECRET,
            user_info: { tenant_brand: "feishu", open_id: "ou_owner_qr_1" },
          });
        }
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResp({ code: 0, tenant_access_token: "t-feishu-prewarm", expire: 7200 });
        }
        if (url.endsWith("/open-apis/bot/v3/info")) {
          return jsonResp({ code: 0, bot: { open_id: "ou_bot_qr_1", app_name: "小羊飞书助理" } });
        }
        throw new Error(`unexpected socialProvision URL: ${url}`);
      },
    });

    const viewer = await pair("viewer", "Desktop-QR");
    const ws = await connectViewer(viewer);

    // 1. Pre-warmed card issuance embeds provisionAttemptId + official qrUrl + qrExpiresAt on frame 0!
    const issued = await relay.connectorSetupFlow.requestSetupReady({
      connectorKind: "feishu",
      reason: "需要连接飞书来查消息",
      resumeTask: "帮我看下飞书里今天的群消息",
    });
    assert.ok(issued.setupId && issued.card);
    assert.equal(issued.card.quickAuthMode, "qr");
    assert.equal(issued.card.qrPlatform, "feishu");
    assert.equal(issued.card.supportsUserOAuth, true);
    assert.equal(issued.card.authScopesMode, "read_only");
    assert.match(issued.card.provisionAttemptId ?? "", /^sp_/);
    assert.ok(issued.card.qrUrl?.startsWith("https://open.feishu.cn/page/launcher"), "must embed pinned official Feishu QR URL");
    assert.ok(typeof issued.card.qrExpiresAt === "number" && issued.card.qrExpiresAt > Date.now());

    // 2. Simulate user scanning QR & tapping Confirm in Feishu -> socialProvisioner.onConnected fires!
    allowConfirm = true;
    await waitFor(
      () =>
        ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorKind === "feishu" && f.event.setupIds.includes(issued.setupId!)) &&
        resumeCount === 1,
      5_000,
      "QR completion triggers connector_ready and single resumeTask",
    );

    const updatedItem = relay.assistant.findItemById(issued.item!.id);
    assert.equal(updatedItem?.connectorSetupCard?.status, "connected");
    assert.equal(updatedItem?.connectorSetupCard?.qrUrl, undefined, "connected card must clear qrUrl");
    const connId = updatedItem?.connectorSetupCard?.connectorId!;
    assert.ok(connId);

    // 3. Concurrent duplicate notifyExternalConnectorReady storm -> MUST remain strictly idempotent (0 extra resume turns!)
    await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve(relay.connectorSetupFlow.notifyExternalConnectorReady("feishu", connId, "小羊飞书助理")),
      ),
    );
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(resumeCount, 1, "duplicate/concurrent callbacks must NEVER double-dispatch resumeTask");

    // 4. Zero plaintext secret leaks across HTTP views, WS frames, or LLM prompts
    const assistantStateDump = JSON.stringify((await api("/v1/assistant", viewer.token)).json);
    const configDump = JSON.stringify((await api("/v1/assistant/config", viewer.token)).json);
    for (const [label, dump] of [
      ["assistant state", assistantStateDump],
      ["config view", configDump],
      ["ws frames", JSON.stringify(ws.frames)],
      ["llm prompts", JSON.stringify(seenLlm)],
    ] as const) {
      assert.equal(dump.includes(FEISHU_BOT_SECRET), false, `${label} must NEVER leak Feishu app secret`);
    }
  });

  test("FeishuUserOAuthManager enforces viewer-only routes, RFC 8628 slow_down, host pinning, scope boundary, AES-256-GCM sealing, refresh, and no_refresh_token diagnostics", async (t) => {
    const ACCESS_TOK_1 = "u-feishu-access-token-secret-1111";
    const REFRESH_TOK_1 = "ur-feishu-refresh-token-secret-2222";
    const ACCESS_TOK_2 = "u-feishu-access-token-rotated-3333";
    const REFRESH_TOK_2 = "ur-feishu-refresh-token-rotated-4444";
    const APP_SECRET = "fs-app-secret-for-user-oauth-5555";

    const seenScopes: string[] = [];
    let pollStep = 0;
    let simulateUntrustedVerify = false;
    let simulateNoRefreshToken = false;

    const { relay, api, pair, connectViewer } = await createRelayHarness(t, {
      feishuUserOAuthFetch: async (input, init) => {
        const url = String(input);
        assert.equal(init?.redirect, "error", "Feishu OAuth fetch must reject redirects fail-closed");
        if (url === "https://accounts.feishu.cn/oauth/v1/device_authorization") {
          const params = new URLSearchParams(String(init?.body ?? ""));
          seenScopes.push(params.get("scope") ?? "");
          return jsonResp({
            device_code: `dc_user_${seenScopes.length}`,
            user_code: "ABCD-1234",
            verification_uri_complete: simulateUntrustedVerify
              ? "https://evil.example.com/steal?code=1"
              : "https://accounts.feishu.cn/oauth/device?user_code=ABCD-1234",
            expires_in: 300,
            interval: 1,
          });
        }
        if (url === "https://open.feishu.cn/open-apis/authen/v2/oauth/token") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { grant_type?: string; refresh_token?: string };
          if (body.grant_type === "refresh_token") {
            assert.equal(body.refresh_token, REFRESH_TOK_1);
            return jsonResp({
              access_token: ACCESS_TOK_2,
              refresh_token: REFRESH_TOK_2,
              expires_in: 7200,
              refresh_token_expires_in: 2592000,
              scope: FEISHU_USER_READ_ONLY_SCOPES.join(" "),
            });
          }
          pollStep += 1;
          if (pollStep === 1) return jsonResp({ error: "authorization_pending" }, 400);
          if (pollStep === 2) return jsonResp({ error: "slow_down" }, 400);
          return jsonResp({
            access_token: ACCESS_TOK_1,
            ...(simulateNoRefreshToken ? {} : { refresh_token: REFRESH_TOK_1, refresh_token_expires_in: 2592000 }),
            expires_in: 7200,
            scope: seenScopes[seenScopes.length - 1],
          });
        }
        throw new Error(`unexpected OAuth URL: ${url}`);
      },
    });

    // Seed a sealed Feishu app credential in ConfigStore
    const connId = "conn_feishu_oauth_1";
    relay.config.setConnectorSecret(
      connId,
      { kind: "feishu", region: "feishu", appId: "cli_aabbccddeeff0011", appSecret: APP_SECRET, ownerOpenId: "ou_owner_1" },
      "owner",
    );
    relay.config.apply(
      {
        rev: relay.config.effective().view.rev,
        connectors: [{ id: connId, kind: "feishu", role: "im", label: "飞书", enabled: true, region: "feishu", endpoint: "feishu://feishu/cli_aabbccddeeff0011", lastTestOk: true }],
      },
      "owner",
    );
    (relay as unknown as { reconfigure: (src: string, by: string, msg: string) => void }).reconfigure("config", "owner", "seed");

    const viewer = await pair("viewer", "Desktop-OAuth");
    const host = await pair("host", "Host-Denied");
    const ws = await connectViewer(viewer);

    // 1. Viewer-only route enforcement: unauthenticated, bad token, and host token MUST be 401
    for (const badToken of [undefined, "invalid-tok", host.token]) {
      const denied = await api("/v1/assistant/feishu/user-oauth/start", badToken, { connectorId: connId, permissionMode: "read_only" });
      assert.equal(denied.status, 401);
    }

    // 2. Host pinning unit checks
    assert.equal(pinFeishuHttpsHost("https://accounts.feishu.cn/oauth/device", ["accounts.feishu.cn"]), "https://accounts.feishu.cn/oauth/device");
    assert.equal(pinFeishuHttpsHost("http://accounts.feishu.cn/oauth/device", ["accounts.feishu.cn"]), undefined);
    assert.equal(pinFeishuHttpsHost("https://accounts.feishu.cn.evil.com/x", ["accounts.feishu.cn"]), undefined);
    assert.equal(pinFeishuHttpsHost("https://u:p@accounts.feishu.cn/x", ["accounts.feishu.cn"]), undefined);

    // 3. Untrusted verification_uri_complete is rejected fail-closed!
    simulateUntrustedVerify = true;
    const blocked = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.status, "failed");
    assert.equal(blocked.json.errorCode, "invalid_verification_url");
    assert.equal(blocked.json.verificationUrl, undefined);

    // 4. Full RFC 8628 read_only device flow: start -> pending -> slow_down -> connected + connector_ready
    simulateUntrustedVerify = false;
    pollStep = 0;
    const started = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    assert.equal(started.status, 200);
    const attemptId = String(started.json.id);
    assert.match(attemptId, /^fuo_/);
    assert.equal(started.json.permissionMode, "read_only");
    assert.equal(started.json.verificationUrl, "https://accounts.feishu.cn/oauth/device?user_code=ABCD-1234");
    const readOnlyTokens = seenScopes[seenScopes.length - 1]!.split(/\s+/).filter(Boolean);
    for (const writeScope of FEISHU_USER_WRITE_EXTRA_SCOPES) {
      assert.equal(readOnlyTokens.includes(writeScope), false, `read_only must NEVER request ${writeScope}`);
    }

    await waitFor(
      () => relay.feishuUserOAuth.poll(attemptId)?.status === "connected" && ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorId === connId),
      5_000,
      "Feishu user OAuth completion",
    );

    const polled = await api(`/v1/assistant/feishu/user-oauth/${attemptId}`, viewer.token);
    assert.equal(polled.status, 200);
    assert.equal(polled.json.status, "connected");
    assert.equal(polled.json.hasRefreshToken, true);

    // 5. ZERO plaintext tokens in HTTP response, WS frames, token status, or raw SQLite setting!
    const rawStored = JSON.stringify(relay.store.getSetting("assistant.feishuUserOAuthTokens") ?? {});
    const statusDump = JSON.stringify(relay.feishuUserOAuth.getTokenStatus(connId));
    for (const [label, dump] of [
      ["poll HTTP response", JSON.stringify(polled.json)],
      ["WS frames", JSON.stringify(ws.frames)],
      ["token status", statusDump],
      ["raw SQLite sealed vault", rawStored],
    ] as const) {
      assert.equal(dump.includes(ACCESS_TOK_1), false, `${label} must NEVER contain plaintext access_token`);
      assert.equal(dump.includes(REFRESH_TOK_1), false, `${label} must NEVER contain plaintext refresh_token`);
      assert.equal(dump.includes(APP_SECRET), false, `${label} must NEVER contain plaintext app_secret`);
    }

    // 6. Token refresh rotates sealed tokens cleanly
    const refreshed = await relay.feishuUserOAuth.refreshUserToken(connId, { force: true });
    assert.equal(refreshed.ok, true);
    const resolved = await relay.feishuUserOAuth.getValidUserAccessToken(connId);
    assert.equal(resolved?.token, ACCESS_TOK_2);

    // 7. No-refresh-token diagnostic surfacing + read_write scope verification
    assert.equal(detectNoRefreshToken({ refresh_token: "" }).hasRefreshToken, false);
    assert.match(detectNoRefreshToken({}).notice ?? "", /offline_access/);
    simulateNoRefreshToken = true;
    pollStep = 0;
    const rwStart = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_write" });
    const rwId = String(rwStart.json.id);
    const readWriteTokens = seenScopes[seenScopes.length - 1]!.split(/\s+/).filter(Boolean);
    for (const writeScope of FEISHU_USER_WRITE_EXTRA_SCOPES) {
      assert.ok(readWriteTokens.includes(writeScope), `read_write must include ${writeScope}`);
    }
    await waitFor(() => relay.feishuUserOAuth.poll(rwId)?.status === "connected", 5_000, "read_write OAuth completion");
    const rwView = relay.feishuUserOAuth.poll(rwId)!;
    assert.equal(rwView.hasRefreshToken, false);
    assert.match(rwView.refreshNotice ?? "", /offline_access/);
    const failRefresh = await relay.feishuUserOAuth.refreshUserToken(connId, { force: true });
    assert.equal(failRefresh.ok, false);
    assert.equal(failRefresh.errorCode, "no_refresh_token");
  });

  test("FeishuBridgeManager allows read-only user queries and enforces fail-closed human confirmation before outbound colleague/group sends", async (t) => {
    const dir = mkdtempSync(join(os.tmpdir(), "hp-feishu-user-guard-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sealer = new Sealer(`${dbPath}.key`);
    const config = new ConfigStore(store, sealer, { targets: [] });
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const USER_TOK = "u-personal-identity-token-778899";
    let mode: "read_only" | "read_write" = "read_only";
    const apiCalls: Array<{ method: string; url: string; auth?: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      apiCalls.push({ method, url, auth: headers.authorization });
      assert.equal(init?.redirect, "error");
      if (url.includes("/open-apis/im/v1/chats")) {
        return jsonResp({ code: 0, data: { items: [{ chat_id: "oc_team_1", name: "产品研发群" }] } });
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        return jsonResp({ code: 0, data: { message_id: "om_user_sent_1" } });
      }
      return jsonResp({ code: 0, data: { items: [] } });
    };

    const bridge = new FeishuBridgeManager({
      getSecret: (id) => config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => config.setConnectorSecret(id, sec, actor),
      getUserAccessToken: async (cid) => ({
        connectorId: cid,
        region: "feishu",
        permissionMode: mode,
        token: USER_TOK,
        grantedScopes: [...FEISHU_USER_READ_ONLY_SCOPES],
        expiresAt: Date.now() + 3_600_000,
      }),
      fetchImpl: mockFetch,
      askAssistant: async () => "ok",
    });
    t.after(() => bridge.close());

    // 1. Read-only user query succeeds in read_only mode
    const chatsRes = await bridge.queryUserReadOnly({ connectorId: "conn_fs_1", resource: "chats" });
    assert.equal(chatsRes.ok, true);
    assert.equal(chatsRes.items?.length, 1);
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]?.auth, `Bearer ${USER_TOK}`);

    // 2. Outbound colleague DM without humanConfirmed === true -> FAIL CLOSED (0 network requests!)
    const unconfirmedRo = await bridge.sendUserMessageWithGuard({
      connectorId: "conn_fs_1",
      receiveIdType: "open_id",
      receiveId: "ou_colleague_9",
      text: "你好同事",
      humanConfirmed: false,
    });
    assert.equal(unconfirmedRo.ok, false);
    assert.equal(unconfirmedRo.requiresConfirmation, true);
    assert.equal(unconfirmedRo.errorCode, "human_confirmation_required");
    assert.equal(apiCalls.length, 1, "unconfirmed send MUST NOT make any network call");

    // 3. Even with humanConfirmed === true, read_only scope blocks outbound send fail-closed!
    const confirmedButReadOnly = await bridge.sendUserMessageWithGuard({
      connectorId: "conn_fs_1",
      receiveIdType: "open_id",
      receiveId: "ou_colleague_9",
      text: "你好同事",
      humanConfirmed: true,
    });
    assert.equal(confirmedButReadOnly.ok, false);
    assert.equal(confirmedButReadOnly.errorCode, "read_only_scope");
    assert.equal(apiCalls.length, 1, "read_only scope MUST NOT send outbound message");

    // 4. Switch to read_write: unconfirmed STILL blocked; confirmed succeeds!
    mode = "read_write";
    const unconfirmedRw = await bridge.sendOutbound({
      connectorId: "conn_fs_1",
      identity: "user",
      threadId: "oc_team_1",
      chatType: "group",
      text: "发到群里",
      humanConfirmed: false,
    });
    assert.equal(unconfirmedRw.ok, false);
    assert.equal(unconfirmedRw.requiresConfirmation, true);
    assert.equal(apiCalls.length, 1);

    const confirmedRw = await bridge.sendUserMessageWithGuard({
      connectorId: "conn_fs_1",
      receiveIdType: "chat_id",
      receiveId: "oc_team_1",
      text: "经本人确认后的群通知",
      humanConfirmed: true,
    });
    assert.equal(confirmedRw.ok, true);
    assert.equal(confirmedRw.externalMessageId, "om_user_sent_1");
    assert.equal(apiCalls.length, 2);
  });
});
