/**
 * Permanent P0 Relay Integration & Security Suite for All-Connectors Zero-Friction Quick-Auth:
 * 1. Frame-0 `requestSetupReady` emits non-`"vault_form"` zero-friction `quickAuthMode` across ALL 14 connectors.
 * 2. GitHub RFC 8628 Device Flow full lifecycle (`authorization_pending -> slow_down -> access_token -> /user ->
 *    AES-256-GCM vault -> connector_ready -> single resumeTask`), viewer-only auth, saving/connected cancel protection,
 *    untrusted verification_uri rejection, and 0 plaintext secret leakage across HTTP/WS/SQLite/LLM.
 * 3. GitHub honest fallback to Fine-Grained Token link when `POCKET_GITHUB_OAUTH_CLIENT_ID` is absent (0 fake codes!).
 * 4. RSS / Site `<link rel="alternate">` HTML auto-discovery + direct RSS XML + SSRF private IP / DNS rebind /
 *    redirect / 512 KiB oversize HTML / malicious loopback `<link>` rejection + 1-click auto-connect & resume.
 * 5. Managed Webhook 1-click generation (`whsec_<32hex>` sealed in vault, masked status, 0 plaintext leak, auto-resume)
 *    + Custom API reachability probe + Email provider preset resolution.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import {
  ASSISTANT_CONNECTOR_KINDS,
  CONNECTOR_SETUP_TOOL_NAME,
  GITHUB_DEVICE_VERIFY_URL,
  GITHUB_FINE_GRAINED_TOKEN_URL,
  resolveDefaultConnectorQuickAuthMode,
  type Device,
  type PairResponse,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { RSS_DISCOVER_MAX_HTML_BYTES } from "../src/assistant/connectorQuickAuth.ts";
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

describe("P0 Relay: All-14 Connectors Zero-Friction Quick-Auth, GitHub Device Flow, RSS Discover & Managed Webhook", () => {
  test("requestSetupReady emits non-vault_form zero-friction frame-0 cards for ALL 14 connectors", async (t) => {
    const { relay } = await createHarness(t, {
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
  });

  test("GitHub RFC 8628 Device Flow completes pending -> slow_down -> /user -> AES-256-GCM vault -> connector_ready auto-resume with 0 secret leaks", async (t) => {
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

    // Vault holds sealed token; ZERO plaintext anywhere in HTTP, WS, SQLite assistant state, or LLM prompts!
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

  test("RSS HTML <link rel='alternate'> auto-discovery + SSRF private IP / DNS / redirect / 512KiB cap / loopback link rejection", async (t) => {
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

    // 2. Redirect, oversize 512KiB HTML cap, and malicious loopback <link> rejected fail-closed!
    const redir = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://redirect.example.com/" });
    assert.equal(redir.status, 400);
    assert.equal(redir.json.errorCode, "redirect_not_allowed");

    const huge = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://huge.example.com/" });
    assert.equal(huge.status, 400);
    assert.equal(huge.json.errorCode, "response_too_large");

    const evilLink = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://evil-link.example.com/" });
    assert.equal(evilLink.status, 400);
    assert.equal(evilLink.json.errorCode, "feed_not_found");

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

    // 5. Direct RSS XML URL discovery
    const directRes = await api("/v1/assistant/connectors/discover", viewer.token, { connectorKind: "rss", url: "https://direct.example.com/rss.xml", autoConnect: false });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.json.discoveredUrl, "https://direct.example.com/rss.xml");
    assert.equal(directRes.json.title, "直连播客");
  });

  test("Managed Webhook 1-click provisioning seals whsec_<32hex> in vault, emits connector_ready auto-resume, plus Custom API probe & Email presets", async (t) => {
    let resumeCount = 0;
    const { relay, api, pair, connectViewer } = await createHarness(t, {
      onLlm: () => { resumeCount += 1; return textReply("托管 Webhook 已启用，继续执行任务。"); },
      connectorQuickAuthLookup: PUBLIC_LOOKUP,
      connectorQuickAuthFetch: async (input) => {
        const url = String(input);
        if (url === "https://api.example.com/v1/models") return jsonResp({ data: [{ id: "m1" }] }, 200);
        if (url === "https://auth-api.example.com/v1/models") return jsonResp({ error: "unauthorized" }, 401);
        return jsonResp({ ok: true }, 200);
      },
    });
    const viewer = await pair("viewer", "Desktop-WH");
    const ws = await connectViewer(viewer);

    const whSetup = await relay.connectorSetupFlow.requestSetupReady({ connectorKind: "webhook", resumeTask: "监听告警 Webhook 通知" });
    assert.equal(whSetup.card?.quickAuthMode, "managed_webhook");

    const whRes = await api("/v1/assistant/connectors/quick-auth/start", viewer.token, {
      connectorKind: "webhook",
      setupId: whSetup.setupId,
    });
    assert.equal(whRes.status, 200);
    assert.equal(whRes.json.status, "connected");
    assert.match(String(whRes.json.webhookUrl ?? ""), /\/v1\/assistant\/connectors\/ingest\?connectorId=conn_webhook_/);
    assert.match(String(whRes.json.maskedSecretHint ?? ""), /^••••[0-9a-f]{4}$/);

    const connId = String(whRes.json.connectorId);
    const sealed = relay.config.openGenericConnectorSecret(connId);
    assert.ok(sealed?.secrets.signingSecret);
    assert.match(sealed.secrets.signingSecret, /^whsec_[0-9a-f]{32}$/);
    const plainSecret = sealed.secrets.signingSecret;

    await waitFor(
      () => ws.frames.some((f) => f.type === "connector_ready" && f.event.connectorId === connId) && resumeCount === 1,
      TEST_WAIT_TIMEOUT_MS,
      "managed webhook connector_ready & auto-resume",
    );

    // Zero plaintext whsec_ in HTTP response, WS frames, or config view!
    for (const [label, dump] of [
      ["webhook HTTP response", JSON.stringify(whRes.json)],
      ["WS frames", JSON.stringify(ws.frames)],
      ["config view", JSON.stringify((await api("/v1/assistant/config", viewer.token)).json)],
    ] as const) {
      assert.equal(dump.includes(plainSecret), false, `${label} must NEVER expose plaintext whsec_ secret`);
    }

    // Custom API auto-probe (200 open -> autoConnect; 401 -> requiresSecret) & Email preset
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

    const emailPreset = await api("/v1/assistant/connectors/discover", viewer.token, {
      connectorKind: "email", presetId: "qq_mail",
    });
    assert.equal(emailPreset.status, 200);
    assert.equal(emailPreset.json.discoveredUrl, "https://imap.qq.com");
  });
});
