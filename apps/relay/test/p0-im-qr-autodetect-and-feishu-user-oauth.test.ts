/**
 * Permanent P0 Relay Regression & Security Suite:
 * 1. Real Assistant chat (`POST /v1/assistant/messages` -> `connector_request_setup`) awaits `requestSetupReady`
 *    so the VERY FIRST broadcast/persisted `connectorSetupCard` already carries pre-warmed `provisionAttemptId`,
 *    official `qrUrl`, and `qrExpiresAt`.
 * 2. Pre-warmed QR completion NEVER self-cancels: `SocialProvisioner.cancel()` protects `"saving"` & `"connected"`,
 *    `GET /v1/assistant/social/provision/:id` stays `"connected"` with real `connectorId`, `configuredVia` matches
 *    true actor (`inline_card` vs `settings`), and duplicate `notifyExternalConnectorReady` calls remain strictly idempotent.
 * 3. `FeishuUserOAuthManager`: viewer-only routes, RFC 8628 `slow_down`, host pinning (`redirect: "error"`),
 *    granular `read_only` vs `read_write` scopes, AES-256-GCM sealing (0 plaintext leaks), single-flight refresh lock
 *    + graceful `null` on network errors, blank `access_token` rejection, safe `errorCode` sanitization,
 *    and plain-language no-refresh-token notice (0 raw `offline_access` jargon).
 * 4. `FeishuBridgeManager` + Assistant tool wiring (`connector_feishu_user_query`, `connector_feishu_user_send`):
 *    offline bot runtime falls back to stored personal OAuth connector, `grantedScopes` must include
 *    `im:message:send_as_user`, and unapproved LLM sends (even with spoofed flags) are blocked by `safetyBoundary`
 *    until approved via real server-side approval card.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { AssistantItem, Device, PairResponse, ServerFrame } from "@herdr-pocket/protocol";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import {
  FEISHU_USER_READ_ONLY_SCOPES,
  FEISHU_USER_WRITE_EXTRA_SCOPES,
  detectNoRefreshToken,
  pinFeishuHttpsHost,
} from "../src/assistant/feishuUserOAuth.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const TEST_POLL_INTERVAL_MS = 5;
const TEST_WAIT_POLL_MS = 15;
const TEST_WAIT_TIMEOUT_MS = 6_000;
const TEST_SNAPSHOT_TIMEOUT_MS = 4_000;
const TEST_IDEMPOTENCY_SETTLE_MS = 120;
const TEST_REFRESH_DELAY_MS = 35;
const TEST_ADMIN_TOKEN_BYTES = 20;
const TEST_TOKEN_EXPIRY_SEC = 7_200;
const TEST_REFRESH_TOKEN_EXPIRY_SEC = 2_592_000;
const TEST_DEVICE_CODE_EXPIRY_SEC = 300;
const TEST_NEAR_EXPIRY_MS = 3_600_000;
const TEST_DUPLICATE_CALLBACK_COUNT = 8;
const SAFE_ERROR_CODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function textReply(text: string): LlmResult {
  return { content: [{ type: "text", text }], stopReason: "end_turn", model: "test" };
}

async function waitFor(pred: () => boolean, timeoutMs = TEST_WAIT_TIMEOUT_MS, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, TEST_WAIT_POLL_MS));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function createRelayHarness(
  t: TestContext,
  opts: {
    onLlm?: (req: LlmRequest) => LlmResult | Promise<LlmResult>;
    socialProvisionFetch?: typeof fetch;
    feishuUserOAuthFetch?: typeof fetch;
    feishuBridgeFetch?: typeof fetch;
  } = {},
) {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-feishu-qr-oauth-"));
  const admin = randomBytes(TEST_ADMIN_TOKEN_BYTES).toString("hex");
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
    socialProvisionPollIntervalMs: TEST_POLL_INTERVAL_MS,
    feishuUserOAuthFetch: opts.feishuUserOAuthFetch,
    feishuUserOAuthPollIntervalMs: TEST_POLL_INTERVAL_MS,
    feishuBridgeFetch: opts.feishuBridgeFetch,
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
    await waitFor(() => frames.some((f) => f.type === "snapshot"), TEST_SNAPSHOT_TIMEOUT_MS, "viewer snapshot");
    return { ws, frames };
  }

  return { relay, api, pair, connectViewer, seenLlm };
}

describe("P0 Relay: Real Chat Pre-Warm, Non-Self-Cancelling QR, Feishu OAuth Hardening & User Tool Wiring", () => {
  test("real assistant chat pre-warms frame-0 QR, saving/connected attempts cannot be self-cancelled, and duplicate callbacks stay idempotent", async (t) => {
    const FEISHU_BOT_SECRET = "fs-bot-secret-must-never-leak-9922";
    let allowConfirm = false;
    let releaseSaving!: () => void;
    let enteredSaving = false;
    const savingGate = new Promise<void>((resolve) => { releaseSaving = resolve; });
    let chatTurnStage = 0;
    let resumeCount = 0;

    const { relay, api, pair, connectViewer, seenLlm } = await createRelayHarness(t, {
      onLlm: () => {
        chatTurnStage += 1;
        if (chatTurnStage === 1) {
          return {
            content: [{
              type: "tool_use",
              id: "tu_feishu_setup_1",
              name: "connector_request_setup",
              input: { connectorKind: "feishu", reason: "需要连接飞书来查今天群消息" },
            }],
            stopReason: "tool_use",
            model: "test",
          };
        }
        if (chatTurnStage === 2) {
          return textReply("已生成飞书一键授权卡片，请点击授权。");
        }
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
            verification_uri_complete: "https://open.feishu.cn/page/launcher?code=prewarm_chat_frame0",
            expires_in: TEST_DEVICE_CODE_EXPIRY_SEC,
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
          enteredSaving = true;
          await savingGate;
          return jsonResp({ code: 0, tenant_access_token: "t-feishu-prewarm", expire: TEST_TOKEN_EXPIRY_SEC });
        }
        if (url.endsWith("/open-apis/bot/v3/info")) {
          return jsonResp({ code: 0, bot: { open_id: "ou_bot_qr_1", app_name: "小羊飞书助理" } });
        }
        throw new Error(`unexpected socialProvision URL: ${url}`);
      },
    });

    const viewer = await pair("viewer", "Desktop-QR");
    const ws = await connectViewer(viewer);

    // 1. Trigger REAL assistant chat -> LLM calls connector_request_setup -> assistant.ts awaits requestSetupReady!
    const sentMsg = await api("/v1/assistant/messages", viewer.token, { text: "帮我看下飞书里今天的群消息" });
    assert.equal(sentMsg.status, 200);

    await waitFor(
      () => ws.frames.some((f) => f.type === "assistant_item" && f.item.connectorSetupCard?.connectorKind === "feishu"),
      TEST_WAIT_TIMEOUT_MS,
      "real chat emits pre-warmed feishu connectorSetupCard",
    );

    const firstCardFrame = ws.frames.find(
      (f): f is Extract<ServerFrame, { type: "assistant_item" }> =>
        f.type === "assistant_item" && f.item.connectorSetupCard?.connectorKind === "feishu",
    )!;
    const frame0Card = firstCardFrame.item.connectorSetupCard!;
    assert.equal(frame0Card.quickAuthMode, "qr");
    assert.equal(frame0Card.qrPlatform, "feishu");
    assert.equal(frame0Card.title, "接入飞书");
    assert.equal(frame0Card.supportsUserOAuth, true);
    assert.equal(frame0Card.authScopesMode, "read_only");
    assert.match(frame0Card.provisionAttemptId ?? "", /^sp_/, "frame-0 chat card MUST already include provisionAttemptId");
    assert.ok(frame0Card.qrUrl?.startsWith("https://open.feishu.cn/page/launcher?code=prewarm_chat_frame0"), "frame-0 chat card MUST already embed pinned official Feishu QR URL");
    assert.ok(typeof frame0Card.qrExpiresAt === "number" && frame0Card.qrExpiresAt > Date.now());
    const attemptId = frame0Card.provisionAttemptId!;

    // 2. Confirm QR scan -> pause inside "saving" -> verify cancel() CANNOT abort a saving attempt!
    allowConfirm = true;
    await waitFor(() => enteredSaving, TEST_WAIT_TIMEOUT_MS, "attempt enters saving state");
    const pollDuringSaving = await api(`/v1/assistant/social/provision/${attemptId}`, viewer.token);
    assert.equal(pollDuringSaving.json.status, "saving");
    const cancelDuringSaving = await api(`/v1/assistant/social/provision/${attemptId}/cancel`, viewer.token, {});
    assert.equal(cancelDuringSaving.status, 200);
    const pollAfterCancelAttempt = await api(`/v1/assistant/social/provision/${attemptId}`, viewer.token);
    assert.equal(pollAfterCancelAttempt.json.status, "saving", "cancel() MUST NOT abort an attempt already in saving state");

    // Release saving -> onConnected completes -> attempt MUST stay "connected" (NEVER self-cancelled)!
    releaseSaving();
    await waitFor(
      () =>
        ws.frames.some(
          (f) =>
            f.type === "connector_ready" &&
            f.event.connectorKind === "feishu" &&
            f.event.setupIds.includes(frame0Card.setupId),
        ) && resumeCount === 1,
      TEST_WAIT_TIMEOUT_MS,
      "QR completion triggers connector_ready and single resumeTask",
    );

    const pollAfterConnect = await api(`/v1/assistant/social/provision/${attemptId}`, viewer.token);
    assert.equal(pollAfterConnect.status, 200);
    assert.equal(pollAfterConnect.json.status, "connected", "pre-warmed attempt MUST remain connected (NEVER self-cancelled)");
    assert.ok(typeof pollAfterConnect.json.connectorId === "string" && pollAfterConnect.json.connectorId.length > 0);
    const connId = String(pollAfterConnect.json.connectorId);

    // Calling cancel() after connected must also be a no-op!
    await api(`/v1/assistant/social/provision/${attemptId}/cancel`, viewer.token, {});
    const pollAfterLateCancel = await api(`/v1/assistant/social/provision/${attemptId}`, viewer.token);
    assert.equal(pollAfterLateCancel.json.status, "connected");

    // Verify configuredVia matches true actor ("inline_card" for connector_setup_card pre-warm)
    const readyFrame = ws.frames.find(
      (f): f is Extract<ServerFrame, { type: "connector_ready" }> =>
        f.type === "connector_ready" && f.event.connectorId === connId,
    )!;
    assert.equal(readyFrame.event.configuredVia, "inline_card");

    const updatedItem = relay.assistant.findItemById(firstCardFrame.item.id);
    assert.equal(updatedItem?.connectorSetupCard?.status, "connected");
    assert.equal(updatedItem?.connectorSetupCard?.qrUrl, undefined, "connected card must clear qrUrl");

    // 3. Concurrent duplicate notifyExternalConnectorReady storm -> strictly idempotent (0 extra resume turns!)
    await Promise.all(
      Array.from({ length: TEST_DUPLICATE_CALLBACK_COUNT }, () =>
        Promise.resolve(relay.connectorSetupFlow.notifyExternalConnectorReady("feishu", connId, "小羊飞书助理", { sourceAttemptId: attemptId })),
      ),
    );
    await new Promise((r) => setTimeout(r, TEST_IDEMPOTENCY_SETTLE_MS));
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

  test("FeishuUserOAuthManager enforces viewer-only auth, single-flight refresh, network-error resilience, blank token & errorCode sanitization, and plain-language notices", async (t) => {
    const ACCESS_TOK_1 = "u-feishu-access-token-secret-1111";
    const REFRESH_TOK_1 = "ur-feishu-refresh-token-secret-2222";
    const ACCESS_TOK_2 = "u-feishu-access-token-rotated-3333";
    const REFRESH_TOK_2 = "ur-feishu-refresh-token-rotated-4444";
    const APP_SECRET = "fs-app-secret-for-user-oauth-5555";
    const LEAK_CANARY = "secret_canary_998877";

    const seenScopes: string[] = [];
    let pollStep = 0;
    let refreshRequests = 0;
    let simulateUntrustedVerify = false;
    let simulateNoRefreshToken = false;
    let simulateBlankAccessToken = false;
    let simulateDirtyErrorCode = false;
    let simulateRefreshNetworkError = false;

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
            expires_in: TEST_DEVICE_CODE_EXPIRY_SEC,
            interval: 1,
          });
        }
        if (url === "https://open.feishu.cn/open-apis/authen/v2/oauth/token") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { grant_type?: string; refresh_token?: string };
          if (body.grant_type === "refresh_token") {
            refreshRequests += 1;
            if (simulateRefreshNetworkError) {
              throw new TypeError(`fetch failed ${LEAK_CANARY}`);
            }
            await new Promise((r) => setTimeout(r, TEST_REFRESH_DELAY_MS));
            return jsonResp({
              access_token: ACCESS_TOK_2,
              refresh_token: REFRESH_TOK_2,
              expires_in: TEST_TOKEN_EXPIRY_SEC,
              refresh_token_expires_in: TEST_REFRESH_TOKEN_EXPIRY_SEC,
              scope: FEISHU_USER_READ_ONLY_SCOPES.join(" "),
            });
          }
          if (simulateDirtyErrorCode) {
            return jsonResp({ error: `bad\n${LEAK_CANARY}_${"x".repeat(80)}`, error_description: `token=${LEAK_CANARY}` }, 400);
          }
          if (simulateBlankAccessToken) {
            return jsonResp({ access_token: "   \t  ", expires_in: TEST_TOKEN_EXPIRY_SEC }, 200);
          }
          pollStep += 1;
          if (pollStep === 1) return jsonResp({ error: "authorization_pending" }, 400);
          if (pollStep === 2) return jsonResp({ error: "slow_down" }, 400);
          return jsonResp({
            access_token: ACCESS_TOK_1,
            ...(simulateNoRefreshToken ? {} : { refresh_token: REFRESH_TOK_1, refresh_token_expires_in: TEST_REFRESH_TOKEN_EXPIRY_SEC }),
            expires_in: 1,
            scope: seenScopes[seenScopes.length - 1],
          });
        }
        throw new Error(`unexpected OAuth URL: ${url}`);
      },
    });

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

    // 1. Viewer-only route enforcement
    for (const badToken of [undefined, "invalid-tok", host.token]) {
      const denied = await api("/v1/assistant/feishu/user-oauth/start", badToken, { connectorId: connId, permissionMode: "read_only" });
      assert.equal(denied.status, 401);
    }

    // 2. Host pinning unit checks
    assert.equal(pinFeishuHttpsHost("https://accounts.feishu.cn/oauth/device", ["accounts.feishu.cn"]), "https://accounts.feishu.cn/oauth/device");
    assert.equal(pinFeishuHttpsHost("http://accounts.feishu.cn/oauth/device", ["accounts.feishu.cn"]), undefined);
    assert.equal(pinFeishuHttpsHost("https://accounts.feishu.cn.evil.com/x", ["accounts.feishu.cn"]), undefined);
    assert.equal(pinFeishuHttpsHost("https://u:p@accounts.feishu.cn/x", ["accounts.feishu.cn"]), undefined);

    // 3. Untrusted verification_uri_complete rejected fail-closed
    simulateUntrustedVerify = true;
    const blocked = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.status, "failed");
    assert.equal(blocked.json.errorCode, "invalid_verification_url");
    assert.equal(blocked.json.verificationUrl, undefined);
    simulateUntrustedVerify = false;

    // 4. Blank/whitespace access_token MUST be rejected fail-closed
    simulateBlankAccessToken = true;
    const blankStart = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    const blankId = String(blankStart.json.id);
    await waitFor(() => relay.feishuUserOAuth.poll(blankId)?.status === "failed", TEST_WAIT_TIMEOUT_MS, "blank access token rejected");
    assert.equal(relay.feishuUserOAuth.poll(blankId)?.errorCode, "empty_access_token");
    simulateBlankAccessToken = false;

    // 5. Dirty/oversized upstream error code MUST be sanitized against allowlist regex & leak-free
    simulateDirtyErrorCode = true;
    const dirtyStart = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    const dirtyId = String(dirtyStart.json.id);
    await waitFor(() => relay.feishuUserOAuth.poll(dirtyId)?.status === "failed", TEST_WAIT_TIMEOUT_MS, "dirty error code sanitized");
    const dirtyView = relay.feishuUserOAuth.poll(dirtyId)!;
    assert.match(dirtyView.errorCode ?? "", SAFE_ERROR_CODE_RE);
    assert.equal(JSON.stringify(dirtyView).includes(LEAK_CANARY), false, "sanitized error view must never leak canary");
    simulateDirtyErrorCode = false;

    // 6. Full RFC 8628 read_only flow + single-flight refresh lock + graceful null on network failure
    pollStep = 0;
    const started = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_only" });
    assert.equal(started.status, 200);
    const attemptId = String(started.json.id);
    assert.match(attemptId, /^fuo_/);
    const readOnlyTokens = seenScopes[seenScopes.length - 1]!.split(/\s+/).filter(Boolean);
    for (const writeScope of FEISHU_USER_WRITE_EXTRA_SCOPES) {
      assert.equal(readOnlyTokens.includes(writeScope), false, `read_only must NEVER request ${writeScope}`);
    }

    await waitFor(
      () => relay.feishuUserOAuth.poll(attemptId)?.status === "connected" && ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorId === connId),
      TEST_WAIT_TIMEOUT_MS,
      "Feishu user OAuth completion",
    );

    const polled = await api(`/v1/assistant/feishu/user-oauth/${attemptId}`, viewer.token);
    assert.equal(polled.json.status, "connected");
    assert.equal(polled.json.hasRefreshToken, true);

    // Zero plaintext tokens across HTTP, WS, token status, and sealed SQLite storage
    const rawStored = JSON.stringify(relay.store.getSetting("assistant.feishuUserOAuthTokens") ?? {});
    for (const [label, dump] of [
      ["poll HTTP response", JSON.stringify(polled.json)],
      ["WS frames", JSON.stringify(ws.frames)],
      ["token status", JSON.stringify(relay.feishuUserOAuth.getTokenStatus(connId))],
      ["raw SQLite sealed vault", rawStored],
    ] as const) {
      assert.equal(dump.includes(ACCESS_TOK_1), false, `${label} must NEVER contain plaintext access_token`);
      assert.equal(dump.includes(REFRESH_TOK_1), false, `${label} must NEVER contain plaintext refresh_token`);
      assert.equal(dump.includes(APP_SECRET), false, `${label} must NEVER contain plaintext app_secret`);
    }

    // Concurrent getValidUserAccessToken on near-expiry token -> strictly 1 upstream refresh_token request!
    refreshRequests = 0;
    const [tokA, tokB] = await Promise.all([
      relay.feishuUserOAuth.getValidUserAccessToken(connId),
      relay.feishuUserOAuth.getValidUserAccessToken(connId),
    ]);
    assert.equal(refreshRequests, 1, "concurrent near-expiry token fetches MUST share 1 single-flight refresh request");
    assert.equal(tokA?.token, ACCESS_TOK_2);
    assert.equal(tokB?.token, ACCESS_TOK_2);

    // Network error during forced refresh -> graceful failure / null (ZERO uncaught exception!)
    simulateRefreshNetworkError = true;
    const failedNetRefresh = await relay.feishuUserOAuth.refreshUserToken(connId, { force: true });
    assert.equal(failedNetRefresh.ok, false);
    assert.equal(failedNetRefresh.errorCode, "network_error");
    assert.equal(JSON.stringify(failedNetRefresh).includes(LEAK_CANARY), false);
    simulateRefreshNetworkError = false;

    // 7. Plain-language no-refresh-token notice (0 raw "offline_access" technical jargon!) + read_write scope check
    const noRefreshInfo = detectNoRefreshToken({ refresh_token: "" });
    assert.equal(noRefreshInfo.hasRefreshToken, false);
    assert.ok(noRefreshInfo.notice && noRefreshInfo.notice.includes("自动续期"));
    assert.equal(noRefreshInfo.notice?.includes("offline_access"), false, "end-user notice must not expose raw offline_access jargon");

    simulateNoRefreshToken = true;
    pollStep = 0;
    const rwStart = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_write" });
    const rwId = String(rwStart.json.id);
    const readWriteTokens = seenScopes[seenScopes.length - 1]!.split(/\s+/).filter(Boolean);
    for (const writeScope of FEISHU_USER_WRITE_EXTRA_SCOPES) {
      assert.ok(readWriteTokens.includes(writeScope), `read_write must include ${writeScope}`);
    }
    await waitFor(() => relay.feishuUserOAuth.poll(rwId)?.status === "connected", TEST_WAIT_TIMEOUT_MS, "read_write OAuth completion");
    const rwView = relay.feishuUserOAuth.poll(rwId)!;
    assert.equal(rwView.hasRefreshToken, false);
    assert.equal(rwView.refreshNotice?.includes("offline_access"), false);
    const failRefresh = await relay.feishuUserOAuth.refreshUserToken(connId, { force: true });
    assert.equal(failRefresh.ok, false);
    assert.equal(failRefresh.errorCode, "no_refresh_token");
  });

  test("FeishuBridgeManager falls back to stored user OAuth when bot runtime is offline, enforces grantedScopes send guard, and avoids raw chatId jargon", async (t) => {
    const dir = mkdtempSync(join(os.tmpdir(), "hp-feishu-user-guard-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sealer = new Sealer(`${dbPath}.key`);
    const config = new ConfigStore(store, sealer, { targets: [] });
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

    const USER_TOK = "u-personal-identity-token-778899";
    let mode: "read_only" | "read_write" = "read_only";
    let grantedScopes: string[] = [...FEISHU_USER_READ_ONLY_SCOPES];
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
        grantedScopes: [...grantedScopes],
        expiresAt: Date.now() + TEST_NEAR_EXPIRY_MS,
      }),
      resolveFallbackUserOAuthConnectorId: () => "conn_fs_offline_bot",
      fetchImpl: mockFetch,
      askAssistant: async () => "ok",
    });
    t.after(() => bridge.close());

    // 1. Offline bot runtime + omitted connectorId -> resolves via resolveFallbackUserOAuthConnectorId!
    const chatsRes = await bridge.queryUserReadOnly({ resource: "chats" });
    assert.equal(chatsRes.ok, true);
    assert.equal(chatsRes.items?.length, 1);
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0]?.auth, `Bearer ${USER_TOK}`);

    // 2. Missing chatId error uses plain Chinese (zero raw "chatId" jargon)
    const missingChatRes = await bridge.queryUserReadOnly({ resource: "messages" });
    assert.equal(missingChatRes.ok, false);
    assert.ok(missingChatRes.message && missingChatRes.message.includes("目标会话"));
    assert.equal(missingChatRes.message.includes("chatId"), false, "error message must not expose raw chatId jargon");

    // 3. Outbound send without humanConfirmed -> fail closed (0 network requests)
    const unconfirmed = await bridge.sendUserMessageWithGuard({
      receiveIdType: "open_id",
      receiveId: "ou_colleague_9",
      text: "你好同事",
      humanConfirmed: false,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.requiresConfirmation, true);
    assert.equal(unconfirmed.errorCode, "human_confirmation_required");
    assert.equal(apiCalls.length, 1);

    // 4. Even when permissionMode === "read_write" AND humanConfirmed === true, missing im:message:send_as_user MUST fail closed!
    mode = "read_write";
    grantedScopes = [...FEISHU_USER_READ_ONLY_SCOPES];
    const downgradedScope = await bridge.sendUserMessageWithGuard({
      receiveIdType: "open_id",
      receiveId: "ou_colleague_9",
      text: "你好同事",
      humanConfirmed: true,
    });
    assert.equal(downgradedScope.ok, false);
    assert.equal(downgradedScope.errorCode, "read_only_scope");
    assert.equal(apiCalls.length, 1, "downgraded grantedScopes MUST NOT send outbound message");

    // 5. With read_write + im:message:send_as_user + humanConfirmed -> succeeds!
    grantedScopes = [...FEISHU_USER_READ_ONLY_SCOPES, ...FEISHU_USER_WRITE_EXTRA_SCOPES];
    const confirmedRw = await bridge.sendUserMessageWithGuard({
      receiveIdType: "chat_id",
      receiveId: "oc_team_1",
      text: "经本人确认后的群通知",
      humanConfirmed: true,
    });
    assert.equal(confirmedRw.ok, true);
    assert.equal(confirmedRw.externalMessageId, "om_user_sent_1");
    assert.equal(apiCalls.length, 2);
  });

  test("Assistant wires connector_feishu_user_query (silent read-only) and connector_feishu_user_send (unbypassable safetyBoundary approval)", async (t) => {
    const USER_TOK = "u-assistant-tool-tok-5566";
    const APP_SECRET = "fs-app-secret-tool-test-7788";
    const outboundMessages: string[] = [];
    let llmStep = 0;
    let approvedActionId: string | null = null;

    const { relay, api, pair, connectViewer } = await createRelayHarness(t, {
      onLlm: () => {
        llmStep += 1;
        if (llmStep === 1) {
          return {
            content: [{ type: "tool_use", id: "tu_q_1", name: "connector_feishu_user_query", input: { resource: "chats" } }],
            stopReason: "tool_use",
            model: "test",
          };
        }
        if (llmStep === 2) {
          // Spoof confirmed + humanConfirmed flags — safetyBoundary MUST still block!
          return {
            content: [{
              type: "tool_use",
              id: "tu_s_1",
              name: "connector_feishu_user_send",
              input: {
                receiveIdType: "chat_id",
                receiveId: "oc_team_1",
                text: "帮我通知产品研发群",
                confirmed: true,
                humanConfirmed: true,
              },
            }],
            stopReason: "tool_use",
            model: "test",
          };
        }
        if (llmStep === 3) {
          return textReply("已查到产品研发群，发送消息已生成审批卡等待你确认。");
        }
        if (llmStep === 4 && approvedActionId) {
          return {
            content: [{
              type: "tool_use",
              id: "tu_s_2",
              name: "connector_feishu_user_send",
              input: {
                receiveIdType: "chat_id",
                receiveId: "oc_team_1",
                text: "帮我通知产品研发群",
                approvedActionId,
              },
            }],
            stopReason: "tool_use",
            model: "test",
          };
        }
        return textReply("已按你的批准以本人身份发送飞书消息。");
      },
      feishuUserOAuthFetch: async (input) => {
        const url = String(input);
        if (url === "https://accounts.feishu.cn/oauth/v1/device_authorization") {
          return jsonResp({
            device_code: "dc_tool_1",
            user_code: "TOOL-1234",
            verification_uri_complete: "https://accounts.feishu.cn/oauth/device?user_code=TOOL-1234",
            expires_in: TEST_DEVICE_CODE_EXPIRY_SEC,
            interval: 1,
          });
        }
        return jsonResp({
          access_token: USER_TOK,
          refresh_token: "ur-tool-ref-1",
          expires_in: TEST_TOKEN_EXPIRY_SEC,
          refresh_token_expires_in: TEST_REFRESH_TOKEN_EXPIRY_SEC,
          scope: [...FEISHU_USER_READ_ONLY_SCOPES, ...FEISHU_USER_WRITE_EXTRA_SCOPES].join(" "),
        });
      },
      feishuBridgeFetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/open-apis/im/v1/chats")) {
          return jsonResp({ code: 0, data: { items: [{ chat_id: "oc_team_1", name: "产品研发群" }] } });
        }
        if (url.includes("/open-apis/im/v1/messages")) {
          outboundMessages.push(String(init?.body ?? ""));
          return jsonResp({ code: 0, data: { message_id: "om_approved_send_1" } });
        }
        return jsonResp({ code: 0, data: { items: [] } });
      },
    });

    const connId = "conn_feishu_tools_1";
    relay.config.setConnectorSecret(
      connId,
      { kind: "feishu", region: "feishu", appId: "cli_tools11223344", appSecret: APP_SECRET, ownerOpenId: "ou_owner_t" },
      "owner",
    );
    relay.config.apply(
      {
        rev: relay.config.effective().view.rev,
        connectors: [{ id: connId, kind: "feishu", role: "im", label: "飞书", enabled: true, region: "feishu", endpoint: "feishu://feishu/cli_tools11223344", lastTestOk: true }],
      },
      "owner",
    );
    (relay as unknown as { reconfigure: (src: string, by: string, msg: string) => void }).reconfigure("config", "owner", "seed");

    const viewer = await pair("viewer", "Desktop-Tools");
    const ws = await connectViewer(viewer);

    // Complete personal read_write OAuth so user token is sealed in Relay
    const oauthStart = await api("/v1/assistant/feishu/user-oauth/start", viewer.token, { connectorId: connId, permissionMode: "read_write" });
    const oauthId = String(oauthStart.json.id);
    await waitFor(() => relay.feishuUserOAuth.poll(oauthId)?.status === "connected", TEST_WAIT_TIMEOUT_MS, "tool OAuth connected");

    // 1. Trigger assistant turn: read-only query succeeds silently, unapproved send is BLOCKED with safety_boundary card!
    await api("/v1/assistant/messages", viewer.token, { text: "查下我的飞书群，再帮我发条通知" });
    await waitFor(
      () => ws.frames.some((f) => f.type === "assistant_item" && f.item.action?.kind === "safety_boundary" && f.item.action.toolName === "connector_feishu_user_send"),
      TEST_WAIT_TIMEOUT_MS,
      "safety_boundary approval card for connector_feishu_user_send",
    );
    assert.equal(outboundMessages.length, 0, "unapproved connector_feishu_user_send (even with spoofed confirmed/humanConfirmed) MUST make 0 outbound calls");

    const approvalFrame = ws.frames.find(
      (f): f is Extract<ServerFrame, { type: "assistant_item" }> =>
        f.type === "assistant_item" && f.item.action?.kind === "safety_boundary" && f.item.action.toolName === "connector_feishu_user_send",
    )!;
    const action = approvalFrame.item.action!;
    approvedActionId = action.safetyActionId ?? null;
    assert.ok(approvedActionId);

    // 2. Owner explicitly approves the safety_boundary card -> next tool execution sends outbound message!
    const decided: AssistantItem = await relay.assistant.decide(action.id, "confirm");
    assert.equal(decided.action?.state, "done");
    await api("/v1/assistant/messages", viewer.token, { text: "我已确认，请发出" });
    await waitFor(() => outboundMessages.length === 1, TEST_WAIT_TIMEOUT_MS, "approved connector_feishu_user_send delivers message");
    assert.match(outboundMessages[0]!, /帮我通知产品研发群/);
  });
});
