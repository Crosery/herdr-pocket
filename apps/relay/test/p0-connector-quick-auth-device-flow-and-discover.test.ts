/**
 * Permanent P0 Relay Integration & Security Suite for All-Connectors Zero-Friction Quick-Auth:
 * 1. Frame-0 `requestSetupReady` emits non-`"vault_form"` zero-friction `quickAuthMode` across ALL 14 connectors,
 *    and `failCard()` without an existing card preserves the zero-friction mode + presets.
 * 2. GitHub RFC 8628 Device Flow full lifecycle (`authorization_pending -> slow_down -> access_token -> /user ->
 *    encrypted vault -> connector_ready -> single resumeTask`), single-flight replacement on repeat starts,
 *    0 orphaned pollers on slow `prewarmCard` timeout, viewer-only auth, saving/connected cancel protection,
 *    untrusted verification_uri rejection, and 0 plaintext secret leakage across HTTP/WS/SQLite/LLM.
 * 3. GitHub honest fallback to Fine-Grained Token link when `POCKET_GITHUB_OAUTH_CLIENT_ID` is absent (0 fake codes!).
 * 4. RSS / Site `<link rel="alternate">` HTML auto-discovery + direct RSS XML + SSRF private IP / DNS rebind /
 *    redirect / 512 KiB oversize HTML / loopback `<link>` / credential-bearing `?token=` link rejection + auto-connect.
 * 5. Managed Webhook 1-click provisioning via real `EventHooksStore` (`/v1/assistant/webhooks/:hookId`),
 *    external unauthenticated HMAC-SHA256 signed POST -> 202 accepted, wrong signature -> 403, missing sig -> 401,
 *    `Host` header smuggling rejected, `Cache-Control: no-store`, persisted non-secret `webhookUrl`, 0 secret leak.
 * 6. Email 6/6 standard presets pass real `ConnectorTester` setup-card submission (no HTTP 443 HEAD on IMAP),
 *    Calendar subscription link auto-discovery works, and `custom_api` continues past a 301 on `/v1/models` to `/health`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  ASSISTANT_CONNECTOR_KINDS,
  CONNECTOR_QUICK_AUTH_METADATA,
  CONNECTOR_SETUP_TOOL_NAME,
  GITHUB_DEVICE_VERIFY_URL,
  GITHUB_FINE_GRAINED_TOKEN_URL,
  resolveDefaultConnectorQuickAuthMode,
  type Device,
  type PairResponse,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { RSS_DISCOVER_MAX_HTML_BYTES } from "../src/assistant/connectorQuickAuth.ts";
import { signWebhookPayload } from "../src/assistant/eventHooks.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { LookupFn } from "../src/assistant/plugins.ts";
import { Relay } from "../src/server.ts";

const TEST_POLL_INTERVAL_MS = 5;
const TEST_WAIT_POLL_MS = 15;
const TEST_WAIT_TIMEOUT_MS = 6_000;
const TEST_SNAPSHOT_TIMEOUT_MS = 4_000;
const TEST_IDEMPOTENCY_SETTLE_MS = 120;
const TEST_ADMIN_TOKEN_BYTES = 20;
const TEST_GITHUB_EXPIRY_SEC = 900;
const OVERSIZE_EXTRA_BYTES = 4_096;
const SLOW_PREWARM_DELAY_MS = 80;
const SHORT_PREWARM_WAIT_MS = 15;
const PUBLIC_LOOKUP: LookupFn = async () => [{ address: "198.51.100.42", family: 4 }];
const PRIVATE_DNS_LOOKUP: LookupFn = async () => [{ address: "10.0.0.5", family: 4 }];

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

async function rawHttpPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": Buffer.byteLength(body).toString(), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

async function createHarness(
  t: TestContext,
  opts: {
    onLlm?: (req: LlmRequest) => LlmResult | Promise<LlmResult>;
    githubOAuthClientId?: string;
    connectorQuickAuthFetch?: typeof fetch;
    connectorQuickAuthLookup?: LookupFn;
  } = {},
) {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-qa-all-connectors-"));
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
    ...(opts.githubOAuthClientId ? { githubOAuthClientId: opts.githubOAuthClientId } : {}),
    ...(opts.connectorQuickAuthFetch ? { connectorQuickAuthFetch: opts.connectorQuickAuthFetch } : {}),
    ...(opts.connectorQuickAuthLookup ? { connectorQuickAuthLookup: opts.connectorQuickAuthLookup } : {}),
    connectorQuickAuthPollIntervalMs: TEST_POLL_INTERVAL_MS,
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
    return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, unknown> };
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

  return { relay, port, base, api, pair, connectViewer, seenLlm };
}

describe("P0 Relay: All-14 Connectors Zero-Friction Quick-Auth, GitHub Device Flow, RSS Discover & Managed Webhook", () => {
  test("requestSetupReady emits non-vault_form frame-0 cards for ALL 14 connectors & failCard without existing card preserves quickAuthMode", async (t) => {
    const { relay, api, pair } = await createHarness(t, {
      connectorQuickAuthFetch: async (input) => {
        const url = String(input);
        if (url === "https://github.com/login/device/code") {
          return jsonResp({ device_code: "dc_all14", user_code: "ALL1-4CHK", verification_uri: GITHUB_DEVICE_VERIFY_URL, expires_in: TEST_GITHUB_EXPIRY_SEC, interval: 1 });
        }
        return jsonResp({ error: "authorization_pending" });
      },
      githubOAuthClientId: "Ov23liAll14Check",
    });

    for (const kind of ASSISTANT_CONNECTOR_KINDS) {
      const res = await relay.connectorSetupFlow.requestSetupReady({ connectorKind: kind, force: true });
      assert.ok(res.card, `missing card for ${kind}`);
      assert.equal(res.card.quickAuthMode, resolveDefaultConnectorQuickAuthMode(kind), `${kind} emitted quickAuthMode mismatch`);
      assert.notEqual(res.card.quickAuthMode, "vault_form", `${kind} must NEVER emit vault_form by default`);
      assert.ok(res.card.quickAuthActionLabel && res.card.quickAuthActionLabel.length > 0, `${kind} must emit quickAuthActionLabel`);
      if (kind === "github") {
        assert.equal(res.card.deviceUserCode, "ALL1-4CHK");
        assert.equal(res.card.quickAuthUrl, GITHUB_DEVICE_VERIFY_URL);
        assert.match(res.card.quickAuthAttemptId ?? "", /^cqa_/);
      }
    }

    // Regression (QA P0-1): submitting an unknown setupId (!existingCard) with invalid input must preserve zero-friction quickAuthMode!
    const viewer = await pair("viewer", "Desktop-FailCard");
    const badSubmit = await api("/v1/assistant/connectors/setup-card", viewer.token, {
      setupId: "csetup_nonexistent_email_1",
      connectorKind: "email",
      values: { email: "not-an-email", endpoint: "https://imap.qq.com" },
      secrets: { password: "dummy-app-password" },
    });
    assert.equal(badSubmit.status, 400);
    assert.equal(badSubmit.json.ok, false);
    const failedCard = badSubmit.json.card as Record<string, unknown> | undefined;
    assert.ok(failedCard, "failed submission must return sanitized card");
    assert.equal(failedCard.quickAuthMode, "auto_discover", "failCard(!existingCard) must NEVER fall back to vault_form");
    assert.ok(typeof failedCard.quickAuthActionLabel === "string" && failedCard.quickAuthActionLabel.length > 0);
    assert.ok(Array.isArray(failedCard.quickAuthPresets) && failedCard.quickAuthPresets.length === 6);
  });

  test("GitHub RFC 8628 Device Flow completes full lifecycle, single-flight supersedes prior attempt, and slow prewarm timeout leaves 0 orphan pollers", async (t) => {
    const GH_SECRET_TOKEN = "gho_test-device-flow-secret-must-never-leak-778899";
    let tokenPollCount = 0;
    let chatTurn = 0;
    let resumeCount = 0;
    let simulateUntrustedUri = false;

    const { relay, api, pair, connectViewer, seenLlm } = await createHarness(t, {
      githubOAuthClientId: "Ov23liTestClient01",
      onLlm: () => {
        chatTurn += 1;
        if (chatTurn === 1) {
          return {
            content: [{
              type: "tool_use",
              id: "tu_gh_df_1",
              name: CONNECTOR_SETUP_TOOL_NAME,
              input: { connectorKind: "github", reason: "需要查看 GitHub 仓库 Issue", resumeTask: "帮我列出仓库未关闭 Issue" },
            }],
            stopReason: "tool_use",
            model: "test",
          };
        }
        if (chatTurn === 2) return textReply("已生成 GitHub 一键授权卡片，请点按钮确认。");
        resumeCount += 1;
        return textReply("GitHub 已通过一键授权接入，已继续查询仓库 Issue。");
      },
      connectorQuickAuthFetch: async (input, init) => {
        const url = String(input);
        assert.equal(init?.redirect, "error", "GitHub Device Flow fetch must fail closed on redirects");
        if (url === "https://github.com/login/device/code") {
          return jsonResp({
            device_code: "dc_gh_real_1",
            user_code: "WDJB-MJHT",
            verification_uri: simulateUntrustedUri ? "https://evil.example.com/device" : GITHUB_DEVICE_VERIFY_URL,
            expires_in: TEST_GITHUB_EXPIRY_SEC,
            interval: 1,
          });
        }
        if (url === "https://github.com/login/oauth/access_token") {
          tokenPollCount += 1;
          if (tokenPollCount === 1) return jsonResp({ error: "authorization_pending" });
          if (tokenPollCount === 2) return jsonResp({ error: "slow_down" });
          return jsonResp({ access_token: GH_SECRET_TOKEN, token_type: "bearer", scope: "read:user repo" });
        }
        if (url === "https://api.github.com/user") {
          const authHdr = (init?.headers as Record<string, string> | undefined)?.Authorization;
          assert.equal(authHdr, `Bearer ${GH_SECRET_TOKEN}`);
          return jsonResp({ login: "octo-dev", id: 1001 });
        }
        throw new Error(`unexpected GitHub URL: ${url}`);
      },
    });

    const viewer = await pair("viewer", "Desktop-GH");
    const host = await pair("host", "Host-Denied");
    const ws = await connectViewer(viewer);

    // 1. Viewer-only route enforcement
    for (const badToken of [undefined, "bad-tok", host.token]) {
      const denied = await api("/v1/assistant/connectors/quick-auth/start", badToken, { connectorKind: "github" });
      assert.equal(denied.status, 401);
      const deniedDisc = await api("/v1/assistant/connectors/discover", badToken, { connectorKind: "rss", url: "https://blog.example.com" });
      assert.equal(deniedDisc.status, 401);
    }

    // 2. Untrusted verification_uri rejected fail-closed
    simulateUntrustedUri = true;
    const untrustedStart = await api("/v1/assistant/connectors/quick-auth/start", viewer.token, { connectorKind: "github" });
    assert.equal(untrustedStart.status, 200);
    assert.equal(untrustedStart.json.status, "failed");
    assert.equal(untrustedStart.json.errorCode, "invalid_verification_url");
    assert.equal(untrustedStart.json.verificationUrl, undefined);
    simulateUntrustedUri = false;

    // 3. Real chat -> frame-0 pre-warmed GitHub Device Flow card -> polls pending -> slow_down -> access_token -> /user -> vault -> resume!
    const sent = await api("/v1/assistant/messages", viewer.token, { text: "帮我查一下 GitHub 未关闭 Issue" });
    assert.equal(sent.status, 200);

    await waitFor(
      () => ws.frames.some((f) => f.type === "assistant_item" && f.item.connectorSetupCard?.connectorKind === "github"),
      TEST_WAIT_TIMEOUT_MS,
      "frame-0 GitHub device_flow card",
    );
    const cardFrame = ws.frames.find(
      (f): f is Extract<ServerFrame, { type: "assistant_item" }> =>
        f.type === "assistant_item" && f.item.connectorSetupCard?.connectorKind === "github",
    )!;
    const frame0 = cardFrame.item.connectorSetupCard!;
    assert.equal(frame0.quickAuthMode, "device_flow");
    assert.equal(frame0.deviceUserCode, "WDJB-MJHT");
    assert.equal(frame0.quickAuthUrl, GITHUB_DEVICE_VERIFY_URL);
    assert.match(frame0.quickAuthAttemptId ?? "", /^cqa_/);

    await waitFor(
      () =>
        ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorKind === "github" && f.event.setupIds.includes(frame0.setupId)) &&
        resumeCount === 1,
      TEST_WAIT_TIMEOUT_MS,
      "GitHub Device Flow connected & auto-resumed",
    );

    const attemptId = frame0.quickAuthAttemptId!;
    const polled = await api(`/v1/assistant/connectors/quick-auth/${attemptId}`, viewer.token);
    assert.equal(polled.status, 200);
    assert.equal(polled.json.status, "connected");
    assert.equal(polled.json.accountHint, "@octo-dev");
    assert.ok(tokenPollCount >= 3, "poller must process authorization_pending -> slow_down -> access_token");

    // Cancel after connected must be a no-op
    await api(`/v1/assistant/connectors/quick-auth/${attemptId}/cancel`, viewer.token, {});
    assert.equal((await api(`/v1/assistant/connectors/quick-auth/${attemptId}`, viewer.token)).json.status, "connected");

    const connId = String(polled.json.connectorId);
    assert.equal(relay.config.openGenericConnectorSecret(connId)?.secrets.token, GH_SECRET_TOKEN);
    const updatedCard = relay.assistant.findItemById(cardFrame.item.id)?.connectorSetupCard;
    assert.equal(updatedCard?.status, "connected");
    assert.equal(updatedCard?.deviceUserCode, undefined);
    assert.equal(updatedCard?.quickAuthUrl, undefined);

    await new Promise((r) => setTimeout(r, TEST_IDEMPOTENCY_SETTLE_MS));
    assert.equal(resumeCount, 1);

    for (const [label, dump] of [
      ["poll HTTP", JSON.stringify(polled.json)],
      ["assistant state", JSON.stringify((await api("/v1/assistant", viewer.token)).json)],
      ["config view", JSON.stringify((await api("/v1/assistant/config", viewer.token)).json)],
      ["WS frames", JSON.stringify(ws.frames)],
      ["LLM prompts", JSON.stringify(seenLlm)],
    ] as const) {
      assert.equal(dump.includes(GH_SECRET_TOKEN), false, `${label} must NEVER leak GitHub access_token`);
    }

    // 4. Regression (QA P0-3): single-flight replacement + slow prewarmCard timeout cancels late attempt (0 orphan pollers)
    const polledCodes = new Set<string>();
    let seq = 0;
    const sfHarness = await createHarness(t, {
      githubOAuthClientId: "Ov23liSingleFlight",
      connectorQuickAuthFetch: async (input, init) => {
        const url = String(input);
        if (url === "https://github.com/login/device/code") {
          seq += 1;
          return jsonResp({ device_code: `dc_sf_${seq}`, user_code: `SF00-000${seq}`, verification_uri: GITHUB_DEVICE_VERIFY_URL, expires_in: TEST_GITHUB_EXPIRY_SEC, interval: 1 });
        }
        if (url === "https://github.com/login/oauth/access_token") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { device_code?: string };
          if (parsed.device_code) polledCodes.add(parsed.device_code);
          return jsonResp({ error: "authorization_pending" });
        }
        return jsonResp({});
      },
    });
    const sfViewer = await sfHarness.pair("viewer", "Desktop-SF");
    const first = await sfHarness.api("/v1/assistant/connectors/quick-auth/start", sfViewer.token, { connectorKind: "github" });
    const second = await sfHarness.api("/v1/assistant/connectors/quick-auth/start", sfViewer.token, { connectorKind: "github" });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(first.json.id, second.json.id);
    const firstStatus = await sfHarness.api(`/v1/assistant/connectors/quick-auth/${String(first.json.id)}`, sfViewer.token);
    assert.equal(firstStatus.json.status, "cancelled", "starting a new GitHub device flow must supersede/cancel prior open attempt");
    await sfHarness.api(`/v1/assistant/connectors/quick-auth/${String(second.json.id)}/cancel`, sfViewer.token, {});

    // Slow prewarmCard timeout must cancel the late-arriving attempt so 0 /access_token polls fire!
    let orphanPollCalls = 0;
    const slowHarness = await createHarness(t, {
      githubOAuthClientId: "Ov23liSlowPrewarm",
      connectorQuickAuthFetch: async (input, init) => {
        const url = String(input);
        if (url === "https://github.com/login/device/code") {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, SLOW_PREWARM_DELAY_MS);
            init?.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          if (init?.signal?.aborted) throw new Error("aborted");
          return jsonResp({ device_code: "dc_orphan", user_code: "ORPH-0001", verification_uri: GITHUB_DEVICE_VERIFY_URL, expires_in: TEST_GITHUB_EXPIRY_SEC, interval: 1 });
        }
        if (url === "https://github.com/login/oauth/access_token") {
          orphanPollCalls += 1;
          return jsonResp({ error: "authorization_pending" });
        }
        return jsonResp({});
      },
    });
    const prewarmRes = await slowHarness.relay.connectorQuickAuth.prewarmCard("github", "assistant", SHORT_PREWARM_WAIT_MS);
    assert.equal(prewarmRes, null, "slow prewarm exceeding waitMs must return null");
    await new Promise((r) => setTimeout(r, SLOW_PREWARM_DELAY_MS + 60));
    assert.equal(orphanPollCalls, 0, "timed-out prewarmCard must immediately cancel attempt with 0 orphan pollers");
  });

  test("GitHub transparently falls back to official Fine-Grained Token link when clientId is absent (never fakes a device code)", async (t) => {
    const prevEnv = process.env.POCKET_GITHUB_OAUTH_CLIENT_ID;
    delete process.env.POCKET_GITHUB_OAUTH_CLIENT_ID;
    t.after(() => { if (prevEnv !== undefined) process.env.POCKET_GITHUB_OAUTH_CLIENT_ID = prevEnv; });

    let networkCalls = 0;
    const { api, pair } = await createHarness(t, {
      connectorQuickAuthFetch: async () => { networkCalls += 1; throw new Error("unexpected network call"); },
    });
    const viewer = await pair("viewer", "Desktop-GH-Fallback");
    const res = await api("/v1/assistant/connectors/quick-auth/start", viewer.token, { connectorKind: "github" });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, "fallback_link");
    assert.equal(res.json.verificationUrl, GITHUB_FINE_GRAINED_TOKEN_URL);
    assert.equal(res.json.userCode, undefined, "MUST NEVER fake a device user_code when clientId is absent");
    assert.equal(networkCalls, 0);
  });

  test("RSS HTML auto-discovery blocks SSRF, redirects, 512KiB oversize, loopback links, and ?token= credential links", async (t) => {
    let upstreamCalls = 0;
    let resumeCount = 0;
    const { relay, api, pair, connectViewer } = await createHarness(t, {
      onLlm: () => { resumeCount += 1; return textReply("已通过自动发现的 RSS 订阅源继续任务"); },
      connectorQuickAuthLookup: PUBLIC_LOOKUP,
      connectorQuickAuthFetch: async (input, init) => {
        upstreamCalls += 1;
        const url = String(input);
        assert.equal(init?.redirect, "error", "RSS discover fetch must reject redirects fail-closed");
        if (url === "https://blog.example.com/") {
          return new Response(
            `<!doctype html><html><head><title>研发周刊</title><link type="application/atom+xml" href="/feeds/all.atom" rel="alternate" title="研发周刊 Atom"/></head><body>Hello</body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url === "https://direct.example.com/rss.xml") {
          return new Response(
            `<rss version="2.0"><channel><title>直连播客</title><item><title>Ep 1</title></item></channel></rss>`,
            { status: 200, headers: { "content-type": "application/rss+xml" } },
          );
        }
        if (url === "https://redirect.example.com/") {
          return new Response("", { status: 302, headers: { location: "https://internal.example.com/feed" } });
        }
        if (url === "https://huge.example.com/") {
          return new Response("x".repeat(RSS_DISCOVER_MAX_HTML_BYTES + OVERSIZE_EXTRA_BYTES), {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://evil-link.example.com/") {
          return new Response(
            `<html><head><link rel="alternate" type="application/rss+xml" href="http://127.0.0.1/secret.xml"/></head></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        if (url === "https://cred-link.example.com/") {
          return new Response(
            `<html><head><link rel="alternate" type="application/rss+xml" href="https://cred-link.example.com/feed.xml?token=leak_rss_tok_9911"/></head></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    const viewer = await pair("viewer", "Desktop-RSS");
    const ws = await connectViewer(viewer);

    // 1. SSRF private IPs blocked BEFORE any fetch!
    upstreamCalls = 0;
    for (const ssrfUrl of ["http://127.0.0.1/feed", "http://169.254.169.254/latest/meta-data/", "http://localhost:8080/rss", "http://10.0.0.1/feed"]) {
      const blocked = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: ssrfUrl });
      assert.equal(blocked.status, 400, `SSRF target ${ssrfUrl} must return 400`);
      assert.equal(blocked.json.ok, false);
    }
    assert.equal(upstreamCalls, 0, "SSRF private targets must make ZERO upstream network calls");

    // 2. Redirect, oversize 512KiB HTML cap, malicious loopback <link>, and ?token= credential <link> rejected fail-closed!
    assert.equal((await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://redirect.example.com/" })).json.errorCode, "redirect_not_allowed");
    assert.equal((await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://huge.example.com/" })).json.errorCode, "response_too_large");
    assert.equal((await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://evil-link.example.com/" })).json.errorCode, "feed_not_found");

    // Regression (QA P1-1): RSS <link> carrying sensitive query credential (?token=...) must be rejected!
    const credLink = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://cred-link.example.com/", autoConnect: true });
    assert.equal(credLink.status, 400);
    assert.equal(credLink.json.ok, false);
    assert.equal(credLink.json.errorCode, "unsafe_feed_credentials");
    assert.equal(JSON.stringify((await api("/v1/assistant/config", viewer.token)).json).includes("leak_rss_tok_9911"), false);

    // 3. DNS rebinding to RFC1918 IP blocked
    const dnsRebindHarness = await createHarness(t, {
      connectorQuickAuthLookup: PRIVATE_DNS_LOOKUP,
      connectorQuickAuthFetch: async () => { throw new Error("must not fetch private DNS resolution"); },
    });
    const rebindViewer = await dnsRebindHarness.pair("viewer", "Desktop-DNS");
    const rebindRes = await dnsRebindHarness.api("/v1/assistant/connectors/discover", rebindViewer.token, { connectorKind: "rss", url: "https://rebind.example.com/" });
    assert.equal(rebindRes.status, 400);
    assert.equal(rebindRes.json.ok, false);

    // 4. HTML <link rel="alternate"> relative href discovery + 1-click autoConnect + auto-resume!
    const rssSetup = await relay.connectorSetupFlow.requestSetupReady({ connectorKind: "rss", resumeTask: "汇总研发周刊最新文章" });
    assert.equal(rssSetup.card?.quickAuthMode, "auto_discover");
    const discovered = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "rss",
      url: "https://blog.example.com/",
      setupId: rssSetup.setupId,
      autoConnect: true,
    });
    assert.equal(discovered.status, 200);
    assert.equal(discovered.json.ok, true);
    assert.equal(discovered.json.discoveredUrl, "https://blog.example.com/feeds/all.atom");
    assert.equal(discovered.json.title, "研发周刊 Atom");
    assert.equal(discovered.json.connected, true);

    await waitFor(
      () => ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorKind === "rss") && resumeCount === 1,
      TEST_WAIT_TIMEOUT_MS,
      "RSS auto-discover triggers connector_ready & auto-resume",
    );

    const directRes = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://direct.example.com/rss.xml", autoConnect: false });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.json.discoveredUrl, "https://direct.example.com/rss.xml");
    assert.equal(directRes.json.title, "直连播客");
  });

  test("Managed Webhook creates real EventHooks HMAC-SHA256 endpoint (202 signed / 403 bad sig / 401 missing / Host smuggling blocked), Email 6/6 presets pass real setup-card, Calendar & custom_api 301->/health pass", async (t) => {
    let resumeCount = 0;
    const { relay, port, api, pair, connectViewer } = await createHarness(t, {
      onLlm: () => { resumeCount += 1; return textReply("托管 Webhook 已启用，继续执行任务。"); },
      connectorQuickAuthLookup: PUBLIC_LOOKUP,
      connectorQuickAuthFetch: async (input) => {
        const url = String(input);
        if (url === "https://api.example.com/v1/models") return jsonResp({ data: [{ id: "m1" }] }, 200);
        if (url === "https://auth-api.example.com/v1/models") return jsonResp({ error: "unauthorized" }, 401);
        if (url === "https://redir-api.example.com/v1/models") return new Response("", { status: 301, headers: { location: "https://redir-api.example.com/v2/models" } });
        if (url === "https://redir-api.example.com/health") return jsonResp({ status: "healthy" }, 200);
        if (url === "https://cal.example.com/public/team.ics") {
          return new Response("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n", { status: 200, headers: { "content-type": "text/calendar; charset=utf-8" } });
        }
        return jsonResp({ ok: true }, 200);
      },
    });
    const viewer = await pair("viewer", "Desktop-WH");
    const ws = await connectViewer(viewer);

    // 1. Managed Webhook 1-click generation -> real EventHooks /v1/assistant/webhooks/:hookId + one-time signingSecret + Cache-Control: no-store
    const whSetup = await relay.connectorSetupFlow.requestSetupReady({ connectorKind: "webhook", resumeTask: "监听告警 Webhook 通知" });
    assert.equal(whSetup.card?.quickAuthMode, "managed_webhook");

    const whRes = await api("/v1/assistant/connectors/quick-auth/start", viewer.token, {
      connectorKind: "webhook",
      setupId: whSetup.setupId,
    });
    assert.equal(whRes.status, 200);
    assert.equal(whRes.headers.get("cache-control"), "no-store", "one-time signingSecret response must set Cache-Control: no-store");
    assert.equal(whRes.json.status, "connected");
    const hookId = String(whRes.json.hookId ?? "");
    const webhookUrl = String(whRes.json.webhookUrl ?? "");
    const oneTimeSecret = String(whRes.json.signingSecret ?? "");
    assert.ok(hookId.length >= 4, "must return EventHooks hookId");
    assert.match(webhookUrl, new RegExp(`^http://127\\.0\\.0\\.1:${port}/v1/assistant/webhooks/${hookId}$`));
    assert.match(oneTimeSecret, /^whsec_[0-9a-f]{32,64}$/);
    assert.match(String(whRes.json.maskedSecretHint ?? ""), /^••••[0-9a-f]{4}$/);

    const connId = String(whRes.json.connectorId);
    const sealed = relay.config.openGenericConnectorSecret(connId);
    assert.equal(sealed?.secrets.signingSecret, oneTimeSecret);
    assert.equal(sealed?.secrets.hookId, hookId);

    await waitFor(
      () => ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorId === connId) && resumeCount === 1,
      TEST_WAIT_TIMEOUT_MS,
      "managed webhook connector_ready & auto-resume",
    );

    // Real external unauthenticated POST to generated webhookUrl with valid HMAC-SHA256 -> HTTP 202 accepted!
    const rawEventBody = JSON.stringify({ event: "deploy.succeeded", service: "billing" });
    const signed = signWebhookPayload(oneTimeSecret, rawEventBody, Date.now());
    const okInbound = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pocket-signature-256": signed.signature,
        "x-pocket-timestamp": signed.timestamp,
      },
      body: rawEventBody,
    });
    assert.equal(okInbound.status, 202, "external HMAC-SHA256 signed POST without viewer Bearer token must be accepted");
    const okInboundJson = (await okInbound.json()) as Record<string, unknown>;
    assert.equal(okInboundJson.accepted, true);
    assert.equal(okInboundJson.hookId, hookId);

    // Wrong HMAC signature -> HTTP 403; missing signature headers -> HTTP 401
    const badSig = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pocket-signature-256": "sha256=" + "0".repeat(64),
        "x-pocket-timestamp": String(Date.now()),
      },
      body: rawEventBody,
    });
    assert.equal(badSig.status, 403, "wrong HMAC signature must be rejected with 403");

    const missingSig = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawEventBody,
    });
    assert.equal(missingSig.status, 401, "missing HMAC headers must be rejected with 401");

    // Host header smuggling must be rejected (never embeds attacker.example.com or ?leak=1)
    const smuggled = await rawHttpPost(
      port,
      "/v1/assistant/connectors/quick-auth/start",
      {
        host: "attacker.example.com@pocket.example.com?leak=1#",
        authorization: `Bearer ${viewer.token}`,
        "content-type": "application/json",
      },
      JSON.stringify({ connectorKind: "webhook", label: "Host Smuggle Check" }),
    );
    assert.equal(smuggled.status, 200);
    const smuggledJson = JSON.parse(smuggled.body) as Record<string, unknown>;
    const smuggledUrl = String(smuggledJson.webhookUrl ?? "");
    assert.match(smuggledUrl, /^https:\/\/pocket\.example\.com\/v1\/assistant\/webhooks\//);
    assert.equal(smuggledUrl.includes("attacker.example.com"), false);
    assert.equal(smuggledUrl.includes("?leak=1"), false);

    // Persisted card retains non-secret webhookUrl, and ZERO plaintext whsec_ leaks into WS, assistant state, or config view!
    const assistantState = await api("/v1/assistant", viewer.token);
    const stateDump = JSON.stringify(assistantState.json);
    assert.ok(stateDump.includes(webhookUrl), "persisted connected card must retain non-secret webhookUrl across refreshes");
    for (const [label, dump] of [
      ["WS frames", JSON.stringify(ws.frames)],
      ["assistant state", stateDump],
      ["config view", JSON.stringify((await api("/v1/assistant/config", viewer.token)).json)],
    ] as const) {
      assert.equal(dump.includes(oneTimeSecret), false, `${label} must NEVER expose plaintext whsec_ secret`);
    }

    // 2. Regression (Product P0-1): ALL 6/6 Email standard provider presets pass real ConnectorTester submission (no HTTP 443 HEAD to IMAP)!
    const emailPresets = CONNECTOR_QUICK_AUTH_METADATA.email.quickAuthPresets ?? [];
    assert.equal(emailPresets.length, 6);
    for (const preset of emailPresets) {
      const setup = await relay.connectorSetupFlow.requestSetupReady({ connectorKind: "email", force: true });
      const submitRes = await api("/v1/assistant/connectors/setup-card", viewer.token, {
        setupId: setup.setupId,
        connectorKind: "email",
        values: { email: `user_${preset.id}@example.com`, endpoint: preset.endpoint },
        secrets: { password: `app_pass_${preset.id}_9988` },
      });
      assert.equal(submitRes.status, 200, `Email preset ${preset.id} (${preset.endpoint}) must succeed in real ConnectorTester`);
      assert.equal(submitRes.json.ok, true);
      assert.equal(submitRes.json.status, "connected");
    }

    // 3. Calendar public subscription link auto-discovery + connect
    const calOk = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "calendar",
      url: "https://cal.example.com/public/team.ics",
      autoConnect: true,
    });
    assert.equal(calOk.status, 200);
    assert.equal(calOk.json.ok, true);
    assert.equal(calOk.json.connected, true);

    // 4. Custom API auto-probe: 200 open -> autoConnect; 401 -> requiresSecret; 301 on /v1/models continues to /health!
    const apiOk = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "custom_api", url: "https://api.example.com", autoConnect: true,
    });
    assert.equal(apiOk.status, 200);
    assert.equal(apiOk.json.connected, true);

    const apiAuth = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "custom_api", url: "https://auth-api.example.com", autoConnect: true,
    });
    assert.equal(apiAuth.status, 200);
    assert.equal(apiAuth.json.connected, false);
    assert.equal(apiAuth.json.requiresSecret, true);

    // Regression (QA P1-1): 301 on /v1/models must NOT abort loop — continues to /health and succeeds!
    const apiRedirThenHealth = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "custom_api", url: "https://redir-api.example.com", autoConnect: true,
    });
    assert.equal(apiRedirThenHealth.status, 200);
    assert.equal(apiRedirThenHealth.json.ok, true);
    assert.equal(apiRedirThenHealth.json.connected, true);
    assert.equal(apiRedirThenHealth.json.discoveredUrl, "https://redir-api.example.com/health");

    const emailPreset = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "email", presetId: "qq_mail",
    });
    assert.equal(emailPreset.status, 200);
    assert.equal(emailPreset.json.discoveredUrl, "https://imap.qq.com");
  });
});
