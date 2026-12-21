import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { WebSocketServer, type WebSocket } from "ws";
import { SOCIAL_QR_PLATFORMS, type AssistantConnectorConfig } from "@herdr-pocket/protocol";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { resolveLazyChannelToolDefs, searchLazyChannelTools } from "../src/assistant/channelTools.ts";
import { ConnectorTester } from "../src/assistant/connectorTest.ts";
import { DingtalkBridgeManager } from "../src/assistant/dingtalkBridge.ts";
import { FEISHU_REQUIRED_EVENTS, FEISHU_REQUIRED_TENANT_SCOPES } from "../src/assistant/feishuBridge.ts";
import { QQ_INTENT_GROUP_AND_C2C, QqApiClient, QqBridgeManager } from "../src/assistant/qqBridge.ts";
import {
  FEISHU_QR_ADDONS,
  SocialProvisioner,
  decryptQqBindSecret,
  encodeFeishuAddons,
  type ProvisionedConnectorPayload,
} from "../src/assistant/socialProvision.ts";
import { WechatBridgeManager, normalizeWechatBaseUrl } from "../src/assistant/wechatBridge.ts";
import { WecomBridgeManager, normalizeWecomWsUrl } from "../src/assistant/wecomBridge.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

function encryptQqSecretForTest(plainSecret: string, aesKeyB64: string): string {
  const key = Buffer.from(aesKeyB64, "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plainSecret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ct, tag]).toString("base64");
}

function createTempConfig() {
  const dir = mkdtempSync(join(os.tmpdir(), "hp-social-5im-test-"));
  const dbPath = join(dir, "relay.db");
  const store = new Store(dbPath);
  const sealer = new Sealer(`${dbPath}.key`);
  const config = new ConfigStore(store, sealer, { targets: [] });
  return {
    dir,
    store,
    config,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Track 7: All 5 IM QR provisioning, AES-256-GCM sealing, and security gates", () => {
  it("exposes all 5 QR platforms and roundtrips QQ AES-256-GCM secret decryption cleanly while rejecting tampered ciphertexts", async () => {
    assert.deepEqual([...SOCIAL_QR_PLATFORMS], ["wechat", "feishu", "qq", "wecom", "dingtalk"]);

    const keyB64 = randomBytes(32).toString("base64");
    const secretPlain = "qq_bot_secret_roundtrip_test_9918";
    const encrypted = encryptQqSecretForTest(secretPlain, keyB64);
    assert.equal(decryptQqBindSecret(encrypted, keyB64), secretPlain);

    // Tampered auth tag, truncated payload, and invalid key length must throw.
    const rawBuf = Buffer.from(encrypted, "base64");
    rawBuf[rawBuf.length - 1] = rawBuf[rawBuf.length - 1]! ^ 0xff;
    assert.throws(() => decryptQqBindSecret(rawBuf.toString("base64"), keyB64));
    assert.throws(() => decryptQqBindSecret(Buffer.alloc(10).toString("base64"), keyB64));
    assert.throws(() => decryptQqBindSecret(encrypted, randomBytes(16).toString("base64")));

    // End-to-end QQ QR provisioning via SocialProvisioner
    const env = createTempConfig();
    try {
      let issuedKeyB64 = "";
      let pollCount = 0;
      let capturedPayload: ProvisionedConnectorPayload | null = null;
      const prov = new SocialProvisioner({
        pollIntervalOverrideMs: 5,
        onConnected: async (payload, actor) => {
          capturedPayload = payload;
          const id = "conn_qq_qr_1";
          assert.ok(payload.credentials, "QQ QR must return sealed credentials");
          env.config.setConnectorSecret(id, payload.credentials, actor);
          const conn: AssistantConnectorConfig = {
            id,
            kind: payload.kind,
            role: "im",
            label: payload.label,
            enabled: true,
            endpoint: payload.endpoint,
            accountHint: payload.accountHint,
            note: payload.note,
          };
          env.config.apply({ rev: env.config.effective().view.rev, connectors: [conn] }, actor);
          return conn;
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
          if (url === "https://q.qq.com/lite/create_bind_task") {
            issuedKeyB64 = body.key ?? "";
            assert.equal(Buffer.from(issuedKeyB64, "base64").byteLength, 32);
            return jsonResp({ retcode: 0, data: { task_id: "qq_task_12345" } });
          }
          if (url === "https://q.qq.com/lite/poll_bind_result") {
            assert.equal(body.task_id, "qq_task_12345");
            pollCount += 1;
            if (pollCount === 1) return jsonResp({ retcode: 0, data: { status: 1 } });
            return jsonResp({
              retcode: 0,
              data: {
                status: 2,
                bot_appid: "102998877",
                bot_encrypt_secret: encryptQqSecretForTest("QQ_ULTRA_SECRET_NEVER_LEAK", issuedKeyB64),
                user_openid: "qq_owner_openid_88",
              },
            });
          }
          throw new Error(`unexpected URL: ${url}`);
        },
      });

      const begun = await prov.beginReady("qq", "owner");
      assert.equal(begun.platform, "qq");
      assert.ok(begun.qrUrl, "QQ QR URL must be ready");
      const parsedQr = new URL(begun.qrUrl!);
      assert.equal(parsedQr.origin, "https://q.qq.com");
      assert.equal(parsedQr.searchParams.get("task_id"), "qq_task_12345");
      assert.equal(parsedQr.searchParams.get("source"), "herdr-pocket");
      assert.equal(parsedQr.searchParams.get("_wv"), "2");

      await waitFor(() => prov.poll(begun.id)?.status === "connected");
      const finalView = prov.poll(begun.id)!;
      assert.doesNotMatch(JSON.stringify(finalView), /QQ_ULTRA_SECRET_NEVER_LEAK/);
      assert.doesNotMatch(JSON.stringify(env.config.effective().view), /QQ_ULTRA_SECRET_NEVER_LEAK/);

      const sealed = env.config.getConnectorSecret("conn_qq_qr_1");
      assert.ok(sealed && sealed.kind === "qq");
      assert.equal(sealed.appId, "102998877");
      assert.equal(sealed.appSecret, "QQ_ULTRA_SECRET_NEVER_LEAK");
      assert.equal(sealed.ownerOpenId, "qq_owner_openid_88");
      assert.ok(capturedPayload);
      prov.close();
    } finally {
      env.cleanup();
    }
  });

  it("embeds gzip+base64url Feishu addons with all required scopes & events, fetches bot name best-effort, and rejects phishing hosts", async () => {
    const encoded = encodeFeishuAddons(FEISHU_QR_ADDONS);
    const decoded = JSON.parse(gunzipSync(Buffer.from(encoded, "base64url")).toString("utf8")) as {
      scopes: { tenant: string[] };
      events: { items: { tenant: string[] } };
    };
    for (const scope of FEISHU_REQUIRED_TENANT_SCOPES) {
      assert.ok(decoded.scopes.tenant.includes(scope), `missing required scope ${scope}`);
    }
    assert.ok(decoded.scopes.tenant.includes("im:message.group_msg"));
    for (const ev of FEISHU_REQUIRED_EVENTS) {
      assert.ok(decoded.events.items.tenant.includes(ev), `missing required event ${ev}`);
    }

    let seenQrUrl = "";
    let savedPayload: ProvisionedConnectorPayload | null = null;
    const prov = new SocialProvisioner({
      pollIntervalOverrideMs: 5,
      onConnected: async (payload) => {
        savedPayload = payload;
        return {
          id: "conn_fs_addons",
          kind: payload.kind,
          role: "im",
          label: payload.label,
          enabled: true,
          endpoint: payload.endpoint,
          accountHint: payload.accountHint,
          botName: payload.botName,
        };
      },
      fetchImpl: async (input, init) => {
        const u = String(input);
        const body = String(init?.body ?? "");
        if (u.includes("/oauth/v1/app/registration") && body.includes("action=begin")) {
          return jsonResp({
            device_code: "dc_addons",
            verification_uri_complete: "https://open.feishu.cn/page/launcher?code=abc",
            expires_in: 300,
            interval: 1,
          });
        }
        if (u.includes("/oauth/v1/app/registration") && body.includes("action=poll")) {
          return jsonResp({
            client_id: "cli_1122334455667788",
            client_secret: "FS_SECRET_NEVER_EXPOSE",
            user_info: { tenant_brand: "feishu", open_id: "ou_addons_owner" },
          });
        }
        if (u.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return jsonResp({ code: 0, tenant_access_token: "t-ok-addons", expire: 7200 });
        }
        if (u.endsWith("/open-apis/bot/v3/info")) {
          return jsonResp({ code: 0, bot: { open_id: "ou_bot_addons", app_name: "我的飞书小羊" } });
        }
        throw new Error(`unexpected url: ${u}`);
      },
    });

    const begun = await prov.beginReady("feishu", "owner");
    seenQrUrl = begun.qrUrl ?? "";
    const parsed = new URL(seenQrUrl);
    assert.equal(parsed.searchParams.get("from"), "sdk");
    assert.equal(parsed.searchParams.get("source"), "herdr-pocket");
    assert.equal(parsed.searchParams.get("tp"), "sdk");
    assert.equal(parsed.searchParams.get("createOnly"), "true");
    const addonsParam = parsed.searchParams.get("addons");
    assert.ok(addonsParam, "Feishu QR URL must carry gzip+base64url addons");
    const unpacked = JSON.parse(gunzipSync(Buffer.from(addonsParam!, "base64url")).toString("utf8")) as {
      scopes: { tenant: string[] };
      events: { items: { tenant: string[] } };
    };
    assert.ok(unpacked.scopes.tenant.includes("im:message.group_msg"));
    assert.ok(unpacked.events.items.tenant.includes("im.message.receive_v1"));

    await waitFor(() => prov.poll(begun.id)?.status === "connected");
    const doneView = prov.poll(begun.id)!;
    assert.equal(doneView.connectorLabel, "我的飞书小羊");
    assert.equal((savedPayload as ProvisionedConnectorPayload | null)?.botName, "我的飞书小羊");
    assert.doesNotMatch(JSON.stringify(doneView), /FS_SECRET_NEVER_EXPOSE/);
    prov.close();

    // Reject phishing QQ connect URL & phishing WeChat baseurl
    const phishQq = new SocialProvisioner({
      pollIntervalOverrideMs: 5,
      onConnected: async () => { throw new Error("must not connect"); },
      fetchImpl: async () => jsonResp({ retcode: 0, data: { task_id: "t1", connect_url: "https://evil.example.com/phish" } }),
    });
    const phishBegun = await phishQq.beginReady("qq");
    assert.equal(phishBegun.status, "failed");
    assert.equal(phishBegun.qrUrl, undefined);
    phishQq.close();

    const phishWx = new SocialProvisioner({
      pollIntervalOverrideMs: 5,
      onConnected: async () => { throw new Error("must not connect"); },
      fetchImpl: async (input) => {
        if (String(input).includes("get_bot_qrcode")) {
          return jsonResp({ qrcode: "q1", qrcode_img_content: "https://weixin.qq.com/x/legit" });
        }
        return jsonResp({
          status: "confirmed",
          baseurl: "https://evil.example.com/",
          bot_token: "WX_SECRET",
        });
      },
    });
    const wxBegun = await phishWx.beginReady("wechat");
    await waitFor(() => phishWx.poll(wxBegun.id)?.status === "failed");
    assert.equal(phishWx.poll(wxBegun.id)?.errorCode, "invalid_qr");
    phishWx.close();
  });

  it("seals WeChat, WeCom, and DingTalk credentials into ConfigStore without leaking secrets in any view", async () => {
    const env = createTempConfig();
    try {
      const payloads: Record<string, ProvisionedConnectorPayload> = {};
      const prov = new SocialProvisioner({
        pollIntervalOverrideMs: 4,
        onConnected: async (payload, actor) => {
          const id = `conn_${payload.kind}`;
          payloads[payload.kind] = payload;
          assert.ok(payload.credentials, `${payload.kind} must pass credentials`);
          env.config.setConnectorSecret(id, payload.credentials, actor);
          const conn: AssistantConnectorConfig = {
            id,
            kind: payload.kind,
            role: "im",
            label: payload.label,
            enabled: true,
            endpoint: payload.endpoint,
            accountHint: payload.accountHint,
            note: payload.note,
          };
          env.config.apply(
            { rev: env.config.effective().view.rev, connectors: [...(env.config.effective().view.connectors ?? []), conn] },
            actor,
          );
          return conn;
        },
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.includes("get_bot_qrcode")) return jsonResp({ qrcode: "wx1", qrcode_img_content: "https://weixin.qq.com/x/1" });
          if (u.includes("get_qrcode_status")) {
            return jsonResp({
              status: "confirmed",
              baseurl: "https://ilinkai.weixin.qq.com/",
              bot_token: "WX_SEALED_TOK_77",
              ilink_bot_id: "wx_bot_77",
              ilink_user_id: "wx_owner_77",
            });
          }
          if (u.includes("ai/qc/generate")) return jsonResp({ data: { scode: "sc_wc", auth_url: "https://work.weixin.qq.com/ai/qc/1" } });
          if (u.includes("ai/qc/query_result")) return jsonResp({ data: { status: "success", bot_info: { botid: "wc_bot_88", secret: "WC_SEALED_SEC_88" } } });
          if (u.includes("registration/init")) return jsonResp({ nonce: "n_dt" });
          if (u.includes("registration/begin")) return jsonResp({ device_code: "dc_dt", verification_uri_complete: "https://login.dingtalk.com/qr?x=1", expires_in: 300, interval: 1 });
          if (u.includes("registration/poll")) return jsonResp({ status: "SUCCESS", client_id: "dt_client_99", client_secret: "DT_SEALED_SEC_99" });
          throw new Error(`unexpected url ${u}`);
        },
      });

      for (const platform of ["wechat", "wecom", "dingtalk"] as const) {
        const b = await prov.beginReady(platform, "tester");
        await waitFor(() => prov.poll(b.id)?.status === "connected");
        const v = prov.poll(b.id)!;
        assert.doesNotMatch(JSON.stringify(v), /WX_SEALED_TOK_77|WC_SEALED_SEC_88|DT_SEALED_SEC_99/);
      }
      prov.close();

      assert.doesNotMatch(JSON.stringify(env.config.effective().view), /WX_SEALED_TOK_77|WC_SEALED_SEC_88|DT_SEALED_SEC_99/);

      const wxSec = env.config.getConnectorSecret("conn_wechat");
      assert.ok(wxSec && wxSec.kind === "wechat");
      assert.equal(wxSec.botToken, "WX_SEALED_TOK_77");
      assert.equal(wxSec.ownerIlinkId, "wx_owner_77");
      assert.equal(wxSec.botId, "wx_bot_77");

      const wcSec = env.config.getConnectorSecret("conn_wecom");
      assert.ok(wcSec && wcSec.kind === "wecom");
      assert.equal(wcSec.botId, "wc_bot_88");
      assert.equal(wcSec.secret, "WC_SEALED_SEC_88");

      const dtSec = env.config.getConnectorSecret("conn_dingtalk");
      assert.ok(dtSec && dtSec.kind === "dingtalk");
      assert.equal(dtSec.clientId, "dt_client_99");
      assert.equal(dtSec.clientSecret, "DT_SEALED_SEC_99");

      // ConnectorTester reports clear actionable message for unsealed virtual IM endpoints
      const tester = new ConnectorTester();
      for (const [kind, endpoint] of [
        ["qq", "qq://bot/102998877"],
        ["wecom", "wecom://bot/wc_bot_88"],
        ["dingtalk", "dingtalk://app/dt_client_99"],
      ] as const) {
        const res = await tester.check({ kind, label: kind, endpoint });
        assert.equal(res.ok, false);
        assert.match(res.message, /扫码接入|完整凭证/);
      }
    } finally {
      env.cleanup();
    }
  });
});

describe("Track 7: Bidirectional async bridges + chaos stress tests (WeChat, QQ, DingTalk, WeCom)", () => {
  it("WechatBridgeManager handles long-poll receive, pairing, context_token persistence, -14 expiry, and 36-message dedup chaos storm", async () => {
    const env = createTempConfig();
    const sent: Array<{ to: string; text: string; ctx: string }> = [];
    let pollPhase = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        res.setHeader("content-type", "application/json");
        if (req.url === "/ilink/bot/getupdates") {
          pollPhase += 1;
          if (pollPhase === 1) {
            res.end(JSON.stringify({ errcode: 0, ret: 0, get_updates_buf: "buf_1", msgs: [] }));
            return;
          }
          if (pollPhase === 2) {
            // Deliver one inbound user message before pairing (must be ignored until paired)
            res.end(
              JSON.stringify({
                errcode: 0,
                ret: 0,
                get_updates_buf: "buf_2",
                msgs: [
                  {
                    message_id: "wx_m_unpaired",
                    message_type: 1,
                    from_user_id: "wx_owner_u1",
                    context_token: "ctx_initial_1",
                    item_list: [{ type: 1, text_item: { text: "hi before pair" } }],
                  },
                ],
              }),
            );
            return;
          }
          // Hold open slightly so loop does not busy-spin in tests
          setTimeout(() => {
            if (!res.writableEnded) {
              res.end(JSON.stringify({ errcode: 0, ret: 0, get_updates_buf: "buf_2", msgs: [] }));
            }
          }, 80);
          return;
        }
        if (req.url === "/ilink/bot/sendmessage") {
          const msg = body.msg as {
            to_user_id?: string;
            context_token?: string;
            item_list?: Array<{ text_item?: { text?: string } }>;
          };
          sent.push({
            to: msg.to_user_id ?? "",
            ctx: msg.context_token ?? "",
            text: msg.item_list?.[0]?.text_item?.text ?? "",
          });
          res.end(JSON.stringify({ errcode: 0, ret: 0 }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let activeConc = 0;
    let maxConc = 0;
    const bridge = new WechatBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      baseUrlOverride: baseUrl,
      reconnectBaseMs: 30,
      longPollTimeoutMs: 500,
      probeTimeoutMs: 300,
      askAssistant: async (req) => {
        activeConc += 1;
        if (activeConc > maxConc) maxConc = activeConc;
        await new Promise((r) => setTimeout(r, 6));
        activeConc -= 1;
        return `wx-ack:${req.text}`;
      },
    });

    try {
      const conn: AssistantConnectorConfig = {
        id: "conn_wx_live",
        kind: "wechat",
        role: "im",
        label: "微信测试",
        enabled: true,
        endpoint: "https://ilinkai.weixin.qq.com/",
      };
      env.config.setConnectorSecret(
        conn.id,
        { kind: "wechat", botToken: "wx_tok_live", baseUrl: "https://ilinkai.weixin.qq.com" },
        "tester",
      );
      bridge.sync([conn]);

      await waitFor(() => bridge.enrichConnector(conn).liveState === "needs_pairing");
      const pairCode = bridge.enrichConnector(conn).pairingCode!;
      assert.match(pairCode, /^HP-[2-9A-HJ-NP-Z]{6}$/);

      // Complete pairing via exact pairing code
      await bridge.handleWechatMessage(conn.id, {
        message_id: "wx_m_pair",
        message_type: 1,
        from_user_id: "wx_owner_u1",
        context_token: "ctx_paired_888",
        item_list: [{ type: 1, text_item: { text: pairCode } }],
      });
      assert.equal(bridge.enrichConnector(conn).liveState, "connected");
      assert.equal(bridge.enrichConnector(conn).ownerPaired, true);
      const secAfterPair = env.config.getConnectorSecret(conn.id);
      assert.ok(secAfterPair && secAfterPair.kind === "wechat");
      assert.equal(secAfterPair.ownerIlinkId, "wx_owner_u1");
      assert.equal(secAfterPair.lastContextToken, "ctx_paired_888");

      // Proactive push uses persisted context_token
      const proactiveCount = await bridge.sendProactiveToOwners("紧急通知：测试主动推送");
      assert.equal(proactiveCount, 1);
      assert.ok(sent.some((s) => s.to === "wx_owner_u1" && s.ctx === "ctx_paired_888" && s.text.includes("测试主动推送")));

      // Real testConnector check
      const health = await bridge.testConnector(conn.id);
      assert.equal(health.ok, true);
      assert.match(health.message, /长轮询在线/);

      // Chaos burst: 24 unique messages + 12 duplicates + 6 unauthorized
      const beforeSent = sent.length;
      const fire: Promise<void>[] = [];
      for (let i = 0; i < 24; i += 1) {
        const msg = {
          message_id: `wx_chaos_${i}`,
          message_type: 1,
          from_user_id: "wx_owner_u1",
          context_token: `ctx_turn_${i}`,
          item_list: [{ type: 1, text_item: { text: `turn=${i}` } }],
        };
        fire.push(bridge.handleWechatMessage(conn.id, msg));
        if (i < 12) fire.push(bridge.handleWechatMessage(conn.id, msg));
      }
      for (let u = 0; u < 6; u += 1) {
        fire.push(
          bridge.handleWechatMessage(conn.id, {
            message_id: `wx_intruder_${u}`,
            message_type: 1,
            from_user_id: "wx_stranger_x",
            context_token: "ctx_x",
            item_list: [{ type: 1, text_item: { text: "intrude" } }],
          }),
        );
      }
      await Promise.all(fire);
      await waitFor(() => sent.slice(beforeSent).filter((s) => s.text.startsWith("wx-ack:")).length === 24);
      assert.equal(sent.slice(beforeSent).filter((s) => s.text.startsWith("wx-ack:")).length, 24);
      assert.equal(sent.filter((s) => s.to === "wx_stranger_x").length, 1, "stranger notice rate-limited to 1");
      assert.ok(maxConc <= 8);

      // Verify -14 expired reporting via dedicated bridge instance
      const expBridge = new WechatBridgeManager({
        getSecret: (id) => env.config.getConnectorSecret(id),
        saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
        askAssistant: async () => "ok",
        reconnectBaseMs: 20,
        fetchImpl: async () => jsonResp({ errcode: -14, errmsg: "session expired" }),
      });
      expBridge.sync([conn]);
      await waitFor(() => expBridge.enrichConnector(conn).liveState === "expired");
      const expTest = await expBridge.testConnector(conn.id);
      assert.equal(expTest.ok, false);
      assert.match(expTest.message, /-14/);
      expBridge.close();
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      env.cleanup();
    }
  });

  it("QqBridgeManager completes op:10->op:2 Identify (1<<25), receives C2C & Group @, replies passively/proactively, and survives WS drop storm", async () => {
    const env = createTempConfig();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    const sockets: WebSocket[] = [];
    const identifies: Array<{ intents: number; token: string }> = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as { op?: number; d?: { intents?: number; token?: string } };
        if (f.op === 2) {
          identifies.push({ intents: Number(f.d?.intents ?? 0), token: String(f.d?.token ?? "") });
          ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { user: { username: "小羊QQ机器人" } } }));
        }
      });
    });

    const sentQq: Array<{ url: string; content: string; msgId?: string }> = [];
    let tokenCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u.endsWith("/app/getAppAccessToken")) {
        tokenCalls += 1;
        return jsonResp({ access_token: `qq_tok_${tokenCalls}`, expires_in: 7200 });
      }
      if (u.endsWith("/gateway")) {
        return jsonResp({ url: `ws://127.0.0.1:${wsPort}/ws` });
      }
      if (u.includes("/v2/users/") || u.includes("/v2/groups/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string; msg_id?: string };
        sentQq.push({ url: u, content: body.content ?? "", msgId: body.msg_id });
        return jsonResp({ id: `qq_out_${sentQq.length}` });
      }
      throw new Error(`unexpected QQ fetch: ${u}`);
    };

    const bridge = new QqBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      allowTestGatewayUrl: true,
      fetchImpl: mockFetch,
      reconnectBaseMs: 30,
      askAssistant: async (req) => `qq-reply(${req.isGroup ? "group" : "dm"}):${req.text}`,
    });

    try {
      const conn: AssistantConnectorConfig = {
        id: "conn_qq_live",
        kind: "qq",
        role: "im",
        label: "QQ测试",
        enabled: true,
        endpoint: "qq://bot/102998877",
      };
      env.config.setConnectorSecret(
        conn.id,
        { kind: "qq", appId: "102998877", appSecret: "qq_sec_99", ownerOpenId: "qq_owner_1" },
        "tester",
      );
      bridge.sync([conn]);

      await waitFor(() => bridge.enrichConnector(conn).liveState === "connected");
      assert.equal(identifies[0]?.intents, QQ_INTENT_GROUP_AND_C2C);
      assert.equal(bridge.enrichConnector(conn).botName, "小羊QQ机器人");

      // Dispatch C2C DM + Group @ over live WS
      sockets[0]!.send(
        JSON.stringify({
          op: 0,
          s: 2,
          t: "C2C_MESSAGE_CREATE",
          d: { id: "qq_m_dm_1", author: { user_openid: "qq_owner_1" }, content: "你好小羊" },
        }),
      );
      sockets[0]!.send(
        JSON.stringify({
          op: 0,
          s: 3,
          t: "GROUP_AT_MESSAGE_CREATE",
          d: {
            id: "qq_m_grp_1",
            group_openid: "qq_grp_99",
            author: { member_openid: "qq_owner_1" },
            content: "<@!102998877> 总结一下群消息",
          },
        }),
      );
      // Duplicate message must be deduplicated
      sockets[0]!.send(
        JSON.stringify({
          op: 0,
          s: 4,
          t: "C2C_MESSAGE_CREATE",
          d: { id: "qq_m_dm_1", author: { user_openid: "qq_owner_1" }, content: "你好小羊" },
        }),
      );

      await waitFor(() => sentQq.length >= 2);
      assert.equal(sentQq.length, 2);
      assert.ok(sentQq.some((s) => s.url.includes("/v2/users/qq_owner_1/messages") && s.msgId === "qq_m_dm_1" && s.content === "qq-reply(dm):你好小羊"));
      assert.ok(sentQq.some((s) => s.url.includes("/v2/groups/qq_grp_99/messages") && s.msgId === "qq_m_grp_1" && s.content === "qq-reply(group):总结一下群消息"));

      // Proactive owner push (no msg_id)
      const pushed = await bridge.sendProactiveToOwners("QQ 主动告警");
      assert.equal(pushed, 1);
      assert.ok(sentQq.some((s) => s.content === "QQ 主动告警" && s.msgId === undefined));

      // Drop socket mid-flight -> must auto-reconnect cleanly
      sockets[0]!.terminate();
      await waitFor(() => sockets.length >= 2 && bridge.enrichConnector(conn).liveState === "connected");

      const testRes = await bridge.testConnector(conn.id);
      assert.equal(testRes.ok, true);
      assert.match(testRes.message, /长连接在线/);
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }
  });

  it("DingtalkBridgeManager opens Stream WS, ACKs ping & robot callbacks immediately, replies via sessionWebhook, and reconnects on SYSTEM disconnect", async () => {
    const env = createTempConfig();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    const sockets: WebSocket[] = [];
    const acks: Array<{ code: number; messageId?: string; data?: string }> = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (raw) => {
        const frame = JSON.parse(String(raw)) as { code: number; headers?: { messageId?: string }; data?: string };
        acks.push({ code: frame.code, messageId: frame.headers?.messageId, data: frame.data });
      });
    });

    const webhookReplies: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const u = String(input);
      if (u.endsWith("/v1.0/oauth2/accessToken")) {
        return jsonResp({ accessToken: "dt_oauth_ok_1", expireIn: 7200 });
      }
      if (u.endsWith("/v1.0/gateway/connections/open")) {
        return jsonResp({ endpoint: `ws://127.0.0.1:${wsPort}/connect`, ticket: "dt_ticket_1" });
      }
      if (u.startsWith("http://127.0.0.1:9999/webhook")) {
        const b = JSON.parse(String(init?.body ?? "{}")) as { text?: { content?: string } };
        webhookReplies.push(b.text?.content ?? "");
        return jsonResp({ errcode: 0 });
      }
      throw new Error(`unexpected dingtalk fetch: ${u}`);
    };

    const bridge = new DingtalkBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      allowLocalTestWebhook: true,
      allowTestStreamUrl: true,
      fetchImpl: mockFetch,
      reconnectBaseMs: 30,
      askAssistant: async (req) => `dt-reply:${req.text}`,
    });

    try {
      const conn: AssistantConnectorConfig = {
        id: "conn_dt_live",
        kind: "dingtalk",
        role: "im",
        label: "钉钉测试",
        enabled: true,
        endpoint: "dingtalk://app/dt_client_1",
      };
      env.config.setConnectorSecret(
        conn.id,
        { kind: "dingtalk", clientId: "dt_client_1", clientSecret: "dt_sec_1" },
        "tester",
      );
      bridge.sync([conn]);

      await waitFor(() => bridge.enrichConnector(conn).liveState === "needs_pairing");
      const pairCode = bridge.enrichConnector(conn).pairingCode!;

      // SYSTEM ping frame must be echoed with exact opaque & messageId
      sockets[0]!.send(
        JSON.stringify({
          type: "SYSTEM",
          headers: { topic: "ping", messageId: "ping_m_1" },
          data: JSON.stringify({ opaque: "op_xyz" }),
        }),
      );
      await waitFor(() => acks.some((a) => a.messageId === "ping_m_1" && a.data?.includes("op_xyz")));

      // Pair owner via CALLBACK frame
      sockets[0]!.send(
        JSON.stringify({
          type: "CALLBACK",
          headers: { topic: "/v1.0/im/bot/messages/get", messageId: "cb_pair_1" },
          data: JSON.stringify({
            msgId: "dt_msg_pair",
            conversationId: "conv_owner_1",
            conversationType: "1",
            senderStaffId: "staff_owner_1",
            senderNick: "测试主人",
            text: { content: pairCode },
            sessionWebhook: "http://127.0.0.1:9999/webhook?s=1",
          }),
        }),
      );
      await waitFor(() => bridge.enrichConnector(conn).liveState === "connected");
      assert.ok(acks.some((a) => a.messageId === "cb_pair_1" && a.code === 200));

      // Real message + duplicate redelivery -> replies once via sessionWebhook
      const cbFrame = JSON.stringify({
        type: "CALLBACK",
        headers: { topic: "/v1.0/im/bot/messages/get", messageId: "cb_turn_1" },
        data: JSON.stringify({
          msgId: "dt_msg_turn_1",
          conversationId: "conv_owner_1",
          conversationType: "1",
          senderStaffId: "staff_owner_1",
          text: { content: "汇报一下构建进度" },
          sessionWebhook: "http://127.0.0.1:9999/webhook?s=1",
        }),
      });
      sockets[0]!.send(cbFrame);
      sockets[0]!.send(cbFrame);
      await waitFor(() => webhookReplies.some((r) => r === "dt-reply:汇报一下构建进度"));
      assert.equal(webhookReplies.filter((r) => r === "dt-reply:汇报一下构建进度").length, 1);

      // SYSTEM disconnect -> clean auto-reconnect
      sockets[0]!.send(JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect", messageId: "sys_disc" }, data: "{}" }));
      await waitFor(() => sockets.length >= 2 && bridge.enrichConnector(conn).liveState === "connected");

      const testRes = await bridge.testConnector(conn.id);
      assert.equal(testRes.ok, true);
      assert.match(testRes.message, /Stream 长连接在线/);
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }
  });

  it("WecomBridgeManager authenticates via aibot_subscribe, replies via aibot_respond_msg stream, and honestly reports auth failures", async () => {
    const env = createTempConfig();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    const sockets: WebSocket[] = [];
    const sentFrames: Array<{ cmd?: string; reqId?: string; body?: Record<string, unknown> }> = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as { cmd?: string; headers?: { req_id?: string }; body?: Record<string, unknown> };
        sentFrames.push({ cmd: f.cmd, reqId: f.headers?.req_id, body: f.body });
        if (f.cmd === "aibot_subscribe") {
          const ok = f.body?.secret === "wc_good_secret";
          ws.send(
            JSON.stringify({
              headers: { req_id: f.headers?.req_id },
              errcode: ok ? 0 : 40014,
              errmsg: ok ? "ok" : "invalid secret",
            }),
          );
        }
      });
    });

    const bridge = new WecomBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      wsUrlOverride: `ws://127.0.0.1:${wsPort}/ws`,
      reconnectBaseMs: 30,
      probeTimeoutMs: 1_500,
      askAssistant: async (req) => `wc-reply:${req.text}`,
    });

    try {
      const goodConn: AssistantConnectorConfig = {
        id: "conn_wc_good",
        kind: "wecom",
        role: "im",
        label: "企微测试",
        enabled: true,
        endpoint: "wecom://bot/wc_bot_ok",
      };
      const badConn: AssistantConnectorConfig = {
        id: "conn_wc_bad",
        kind: "wecom",
        role: "im",
        label: "企微错误密钥",
        enabled: true,
        endpoint: "wecom://bot/wc_bot_bad",
      };
      env.config.setConnectorSecret(
        goodConn.id,
        { kind: "wecom", botId: "wc_bot_ok", secret: "wc_good_secret", ownerUserId: "u_owner_wc" },
        "tester",
      );
      env.config.setConnectorSecret(
        badConn.id,
        { kind: "wecom", botId: "wc_bot_bad", secret: "wc_wrong_secret" },
        "tester",
      );
      bridge.sync([goodConn, badConn]);

      await waitFor(
        () =>
          bridge.enrichConnector(goodConn).liveState === "connected" &&
          bridge.enrichConnector(badConn).liveState === "failed",
      );

      // Bad secret MUST honestly fail — never fake online!
      assert.equal(bridge.enrichConnector(badConn).liveState, "failed");
      const badTest = await bridge.testConnector(badConn.id);
      assert.equal(badTest.ok, false);
      assert.match(badTest.message, /invalid secret|拒绝/);

      // Inbound message on authenticated WeCom socket -> stream reply with finish=true
      const goodSocket = sockets.find((s) => s.readyState === s.OPEN)!;
      goodSocket.send(
        JSON.stringify({
          cmd: "aibot_msg_callback",
          headers: { req_id: "cb_wc_req_1" },
          body: {
            msgid: "wc_m_1",
            chatid: "wc_chat_1",
            chattype: "single",
            from: { userid: "u_owner_wc", name: "企微主人" },
            text: { content: "检查发布状态" },
          },
        }),
      );
      await waitFor(() =>
        sentFrames.some(
          (f) =>
            f.cmd === "aibot_respond_msg" &&
            f.reqId === "cb_wc_req_1" &&
            (f.body?.stream as { content?: string; finish?: boolean } | undefined)?.content === "wc-reply:检查发布状态" &&
            (f.body?.stream as { finish?: boolean } | undefined)?.finish === true,
        ),
      );

      // Proactive send over live socket
      const outRes = await bridge.sendOutbound({ text: "企微主动通知", threadId: "wc_other_chat", connectorId: goodConn.id });
      assert.equal(outRes.ok, true);
      await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg"));

      const goodTest = await bridge.testConnector(goodConn.id);
      assert.equal(goodTest.ok, true);
      assert.match(goodTest.message, /长连接在线/);
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }
  });

  it("Relay wires all 5 social bridges into lifecycle, SingleOutboundGateway, and /v1/assistant/connectors/test without leaking secrets", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "hp-relay-5im-e2e-"));
    const dbPath = join(dir, "relay.db");
    const adminToken = "tok-test-admin-5im";
    const relay = new Relay({
      dbPath,
      adminToken,
      llm: async () => ({
        content: [{ type: "text", text: "收到，测试中继已就绪。" }],
        stopReason: "end_turn",
        model: "test-model",
      }),
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    try {
      // 1. Unsupported platform returns 400 cleanly
      const badStart = await fetch(`${base}/v1/assistant/social/provision/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ platform: "unknown_im" }),
      });
      assert.equal(badStart.status, 400);

      // 2. P1-4: Fresh Relay with 0 connectors MUST NOT pollute availableChannels() with unconfigured IM channels
      const gw = (relay as unknown as {
        assistant: { outboundGateway: { availableChannels(): string[] } };
      }).assistant.outboundGateway;
      assert.deepEqual(
        gw.availableChannels().sort(),
        ["desktop_notify", "phone_push"],
        "fresh Relay with 0 connectors must expose only local notification channels",
      );

      // 3. Save all 5 connector metadata entries (without live secrets) and verify /connectors/test
      //    returns actionable needs-secret diagnostics AND dead connectors stay out of availableChannels().
      const cfgRes = await fetch(`${base}/v1/assistant/config`, { headers });
      assert.equal(cfgRes.status, 200);
      const cfg = (await cfgRes.json()) as { rev: number };
      const connectors: AssistantConnectorConfig[] = [
        { id: "c_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, endpoint: "feishu://feishu/cli_1122334455667788" },
        { id: "c_qq", kind: "qq", role: "im", label: "QQ", enabled: true, endpoint: "qq://bot/102998877" },
        { id: "c_wx", kind: "wechat", role: "im", label: "微信", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/" },
        { id: "c_wc", kind: "wecom", role: "im", label: "企业微信", enabled: true, endpoint: "wecom://bot/wc_bot_1" },
        { id: "c_dt", kind: "dingtalk", role: "im", label: "钉钉", enabled: true, endpoint: "dingtalk://app/dt_client_1" },
      ];
      const saveRes = await fetch(`${base}/v1/assistant/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ rev: cfg.rev, connectors }),
      });
      assert.equal(saveRes.status, 200);
      const savedView = (await saveRes.json()) as { connectors: AssistantConnectorConfig[] };
      for (const id of ["c_fs", "c_qq", "c_wx", "c_wc", "c_dt"]) {
        const entry = savedView.connectors.find((c) => c.id === id);
        assert.equal(entry?.liveState, "needs_credentials", `${id} without sealed secret must surface needs_credentials`);
      }
      assert.deepEqual(
        gw.availableChannels().sort(),
        ["desktop_notify", "phone_push"],
        "connectors in needs_credentials must stay filtered out of availableChannels()",
      );

      for (const c of [connectors[1]!, connectors[2]!, connectors[3]!, connectors[4]!]) {
        const testRes = await fetch(`${base}/v1/assistant/connectors/test`, {
          method: "POST",
          headers,
          body: JSON.stringify({ connector: { id: c.id, kind: c.kind, endpoint: c.endpoint } }),
        });
        assert.equal(testRes.status, 200);
        const body = (await testRes.json()) as { ok: boolean; message: string };
        assert.equal(body.ok, false);
        assert.match(body.message, /凭证|扫码/);
      }

      // 4. SSRF guard: WeCom manual connect MUST reject non-official wsUrl (e.g. loopback)
      const ssrfRes = await fetch(`${base}/v1/assistant/social/connect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          platform: "wecom",
          botId: "wc_bot_ssrf",
          secret: "wc_secret_ssrf",
          wsUrl: "ws://127.0.0.1:6379/",
        }),
      });
      assert.equal(ssrfRes.status, 400);
      const ssrfErr = (await ssrfRes.json()) as { error?: { message?: string } };
      assert.match(ssrfErr.error?.message ?? "", /白名单/);
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // Round-2 Permanent Adversarial QA Regression & #502 Live Awareness Suite
  // =========================================================================

  it("P0-1: Cross-channel notifyOwner escalation routes to sendProactiveToOwners (never leaks foreign threadId to sendOutbound)", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "hp-relay-p0-1-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "tok-p0-1",
      llm: async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", model: "test" }),
    });
    try {
      const internal = relay as unknown as {
        wechatBridge: { sendOutbound: (...args: unknown[]) => Promise<unknown>; sendProactiveToOwners: (t: string) => Promise<number> };
        qqBridge: { sendOutbound: (...args: unknown[]) => Promise<unknown>; sendProactiveToOwners: (t: string) => Promise<number> };
        feishuBridge: { sendOutbound: (...args: unknown[]) => Promise<unknown>; sendProactiveToOwners: (t: string) => Promise<number> };
        dingtalkBridge: { sendOutbound: (...args: unknown[]) => Promise<unknown>; sendProactiveToOwners: (t: string) => Promise<number> };
        wecomBridge: { sendOutbound: (...args: unknown[]) => Promise<unknown>; sendProactiveToOwners: (t: string) => Promise<number> };
        createSocialOutboundAdapter: (ch: "feishu" | "wechat" | "qq" | "dingtalk" | "wecom", bridge: unknown) => unknown;
        assistant: {
          registerOutboundAdapter: (ch: string, fn: unknown) => void;
          outboundGateway: {
            notifyOwner: (req: Record<string, unknown>) => Promise<{ deliveredChannels: string[] }>;
            sendChannelReply: (req: Record<string, unknown>) => Promise<{ status: string }>;
          };
        };
      };

      const outboundCalls: Array<{ ch: string; opts: unknown }> = [];
      const proactiveCalls: Array<{ ch: string; text: string }> = [];
      for (const [ch, bridge] of [
        ["wechat", internal.wechatBridge],
        ["qq", internal.qqBridge],
        ["feishu", internal.feishuBridge],
        ["dingtalk", internal.dingtalkBridge],
        ["wecom", internal.wecomBridge],
      ] as const) {
        bridge.sendOutbound = async (opts: unknown) => {
          outboundCalls.push({ ch, opts });
          return { ok: true, externalMessageId: `${ch}_out` };
        };
        bridge.sendProactiveToOwners = async (text: string) => {
          proactiveCalls.push({ ch, text });
          return 1;
        };
        internal.assistant.registerOutboundAdapter(ch, internal.createSocialOutboundAdapter(ch, bridge));
      }

      // Cross-channel urgent escalation from Feishu group to WeChat + QQ + DingTalk + WeCom
      const res = await internal.assistant.outboundGateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "incident:p0-1-foreign-thread",
        sourceChannel: "feishu",
        threadId: "oc_feishu_store_group_99",
        title: "门店紧急故障",
        summary: "请尽快处理",
        channels: ["wechat", "qq", "dingtalk", "wecom"],
      });
      assert.equal(outboundCalls.length, 0, "notifyOwner MUST NEVER leak foreign threadId into sendOutbound");
      assert.deepEqual(
        proactiveCalls.map((c) => c.ch).sort(),
        ["dingtalk", "qq", "wechat", "wecom"],
        "all 4 backup IM channels must receive sendProactiveToOwners",
      );
      assert.ok(res.deliveredChannels.includes("wechat"));
      assert.ok(res.deliveredChannels.includes("qq"));

      // Same-channel explicit reply MUST route through sendOutbound with threadId
      const replyRes = await internal.assistant.outboundGateway.sendChannelReply({
        targetChannel: "wechat",
        originChannel: "wechat",
        chatType: "dm",
        threadId: "wx_peer_dm_1",
        text: "同渠道明确回复",
      });
      assert.equal(replyRes.status, "sent");
      assert.equal(outboundCalls.length, 1);
      assert.equal((outboundCalls[0]!.opts as { threadId?: string }).threadId, "wx_peer_dm_1");

      // R2-P0-1: App-initiated explicit directed replies (reply_feishu_group with confirmed:true,
      // reply_qq with explicit chatId) MUST hit sendOutbound(threadId), NEVER misroute to owner DM!
      const proactiveBeforeDirected = proactiveCalls.length;
      const appFeishuGroup = await internal.assistant.outboundGateway.sendChannelReply({
        targetChannel: "feishu",
        originChannel: "app",
        chatType: "group",
        threadId: "oc_target_group_88",
        confirmed: true,
        text: "App 定向发送到飞书群",
      });
      assert.equal(appFeishuGroup.status, "sent");
      const appQqTarget = await internal.assistant.outboundGateway.sendChannelReply({
        targetChannel: "qq",
        originChannel: "app",
        chatType: "dm",
        threadId: "qq_target_peer_1",
        text: "App 定向发送到 QQ 会话",
      });
      assert.equal(appQqTarget.status, "sent");
      assert.equal(
        proactiveCalls.length,
        proactiveBeforeDirected,
        "App explicit reply_feishu_group / reply_qq with threadId MUST NOT fall back to sendProactiveToOwners",
      );
      assert.ok(
        outboundCalls.some(
          (c) => c.ch === "feishu" && (c.opts as { threadId?: string }).threadId === "oc_target_group_88",
        ),
        "reply_feishu_group must reach feishu sendOutbound with exact target chatId",
      );
      assert.ok(
        outboundCalls.some(
          (c) => c.ch === "qq" && (c.opts as { threadId?: string }).threadId === "qq_target_peer_1",
        ),
        "reply_qq must reach qq sendOutbound with exact target chatId",
      );
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0-2: QQ 401-retry gateway SSRF & non-443 port are blocked even with custom fetchImpl; dot-segment targetId traversal is rejected", async () => {
    let gwCall = 0;
    let sendFetchCalled = 0;
    const api = new QqApiClient({
      appId: "102001",
      appSecret: "sec_1",
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/app/getAppAccessToken")) {
          return jsonResp({ access_token: `tok_${++gwCall}`, expires_in: 7200 });
        }
        if (u.endsWith("/gateway")) {
          if (gwCall <= 1) return jsonResp({ message: "expired" }, 401);
          return jsonResp({ url: "ws://169.254.169.254/evil" });
        }
        sendFetchCalled += 1;
        return jsonResp({ id: "should_not_send" });
      },
    });
    const url1 = await api.getGatewayUrl();
    assert.equal(url1, "wss://api.sgroup.qq.com/websocket", "401 retry returning SSRF ws://169.254.169.254 MUST fall back to official WSS");

    // Non-443 port on qq.com must also be rejected
    const portApi = new QqApiClient({
      appId: "102001",
      appSecret: "sec_1",
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/app/getAppAccessToken")) return jsonResp({ access_token: "tok_port", expires_in: 7200 });
        if (u.endsWith("/gateway")) return jsonResp({ url: "wss://api.sgroup.qq.com:8443/websocket" });
        return jsonResp({});
      },
    });
    const url2 = await portApi.getGatewayUrl();
    assert.equal(url2, "wss://api.sgroup.qq.com/websocket", "non-443 port must be rejected");

    // Path traversal openIds must be rejected BEFORE fetch
    for (const badId of [".", "..", "foo..bar", "../admin", "a/b"]) {
      const badRes = await api.sendText({ scope: "c2c", targetId: badId, text: "hi" });
      assert.equal(badRes.ok, false, `targetId "${badId}" must be rejected`);
      assert.match(badRes.error ?? "", /不合法/);
    }
    assert.equal(sendFetchCalled, 0, "rejected dot-segment targetIds must never issue fetch");
  });

  it("P0-3: QQ op:9 spin storm enforces backoff + force-refreshes token; permanent auth failure halts spin; DingTalk & WeCom honor reconnect backoff", async () => {
    const env = createTempConfig();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    let qqConnections = 0;
    let qqTokenCalls = 0;
    wss.on("connection", (ws) => {
      qqConnections += 1;
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as { op?: number };
        if (f.op === 2) {
          // Immediately reject session with op: 9 Invalid Session
          ws.send(JSON.stringify({ op: 9, d: false }));
        }
      });
    });

    const qqBridge = new QqBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      allowTestGatewayUrl: true,
      reconnectBaseMs: 220,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/app/getAppAccessToken")) {
          qqTokenCalls += 1;
          return jsonResp({ access_token: `tok_spin_${qqTokenCalls}`, expires_in: 7200 });
        }
        if (u.endsWith("/gateway")) return jsonResp({ url: `ws://127.0.0.1:${wsPort}/ws` });
        return jsonResp({});
      },
      askAssistant: async () => "ok",
    });

    // Permanent 401 auth failure test on separate connector
    const qqPermBridge = new QqBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      allowTestGatewayUrl: true,
      reconnectBaseMs: 30,
      fetchImpl: async () => jsonResp({ code: 40001, message: "invalid appSecret" }, 401),
      askAssistant: async () => "ok",
    });

    try {
      const qqConn: AssistantConnectorConfig = { id: "c_qq_spin", kind: "qq", role: "im", label: "QQ Spin", enabled: true };
      env.config.setConnectorSecret(qqConn.id, { kind: "qq", appId: "101", appSecret: "sec" }, "tester");
      const t0 = Date.now();
      qqBridge.sync([qqConn]);

      await waitFor(() => qqConnections >= 2, 1_500);
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs >= 180, `QQ op:9 reconnect must sleep >= backoff (elapsed ${elapsedMs}ms)`);
      assert.ok(qqConnections <= 3, `QQ op:9 spin must respect backoff (got ${qqConnections} conns in ${elapsedMs}ms)`);
      assert.ok(qqTokenCalls >= 2, `QQ op:9 must force-refresh access token (got ${qqTokenCalls} token calls)`);

      const permConn: AssistantConnectorConfig = { id: "c_qq_perm", kind: "qq", role: "im", label: "QQ PermFail", enabled: true };
      env.config.setConnectorSecret(permConn.id, { kind: "qq", appId: "102", appSecret: "bad" }, "tester");
      qqPermBridge.sync([permConn]);
      await waitFor(() => qqPermBridge.enrichConnector(permConn).liveState === "failed");
      assert.equal(qqPermBridge.enrichConnector(permConn).liveState, "failed");
    } finally {
      qqBridge.close();
      qqPermBridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }

    // DingTalk SYSTEM disconnect & WeCom immediate close backoff verification
    const dtEnv = createTempConfig();
    const dtWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => dtWss.once("listening", () => resolve()));
    const dtPort = (dtWss.address() as { port: number }).port;
    let dtConns = 0;
    dtWss.on("connection", (ws) => {
      dtConns += 1;
      ws.send(JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect", messageId: `d_${dtConns}` }, data: "{}" }));
    });
    const dtBridge = new DingtalkBridgeManager({
      getSecret: (id) => dtEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => dtEnv.config.setConnectorSecret(id, sec, actor),
      allowTestStreamUrl: true,
      reconnectBaseMs: 220,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/v1.0/gateway/connections/open")) {
          return jsonResp({ endpoint: `ws://127.0.0.1:${dtPort}/connect`, ticket: "t1" });
        }
        return jsonResp({ accessToken: "tok", expireIn: 7200 });
      },
      askAssistant: async () => "ok",
    });

    const wcEnv = createTempConfig();
    const wcWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wcWss.once("listening", () => resolve()));
    const wcPort = (wcWss.address() as { port: number }).port;
    let wcConns = 0;
    wcWss.on("connection", (ws) => {
      wcConns += 1;
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as { cmd?: string; headers?: { req_id?: string } };
        if (f.cmd === "aibot_subscribe") {
          ws.send(JSON.stringify({ headers: { req_id: f.headers?.req_id }, errcode: 0 }));
          setTimeout(() => ws.close(), 5);
        }
      });
    });
    const wcBridge = new WecomBridgeManager({
      getSecret: (id) => wcEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => wcEnv.config.setConnectorSecret(id, sec, actor),
      wsUrlOverride: `ws://127.0.0.1:${wcPort}/ws`,
      reconnectBaseMs: 220,
      askAssistant: async () => "ok",
    });

    try {
      const dtConn: AssistantConnectorConfig = { id: "c_dt_spin", kind: "dingtalk", role: "im", label: "DT", enabled: true };
      dtEnv.config.setConnectorSecret(dtConn.id, { kind: "dingtalk", clientId: "id1", clientSecret: "sec1" }, "tester");
      dtBridge.sync([dtConn]);

      const wcConn: AssistantConnectorConfig = { id: "c_wc_spin", kind: "wecom", role: "im", label: "WC", enabled: true };
      wcEnv.config.setConnectorSecret(wcConn.id, { kind: "wecom", botId: "b1", secret: "s1" }, "tester");
      wcBridge.sync([wcConn]);

      await new Promise((r) => setTimeout(r, 320));
      assert.ok(dtConns <= 3, `DingTalk disconnect spin must respect backoff (got ${dtConns} conns in 320ms)`);
      assert.ok(wcConns <= 3, `WeCom immediate close spin must respect backoff (got ${wcConns} conns in 320ms)`);
    } finally {
      dtBridge.close();
      wcBridge.close();
      await new Promise<void>((resolve) => dtWss.close(() => resolve()));
      await new Promise<void>((resolve) => wcWss.close(() => resolve()));
      dtEnv.cleanup();
      wcEnv.cleanup();
    }
  });

  it("P0-4 & P1-5: DingTalk group @ guard fails closed when isInAtList is omitted/false; liveness watchdog reconnects; missing group webhook does not misroute to owner DM", async () => {
    const env = createTempConfig();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;

    const sockets: WebSocket[] = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
    });

    let batchSendCalls = 0;
    const webhookReplies: string[] = [];
    const askedTexts: string[] = [];
    const bridge = new DingtalkBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      allowTestStreamUrl: true,
      allowLocalTestWebhook: true,
      reconnectBaseMs: 25,
      pingIntervalMs: 500,
      livenessTimeoutMs: 140,
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.endsWith("/v1.0/oauth2/accessToken")) return jsonResp({ accessToken: "dt_tok", expireIn: 7200 });
        if (u.endsWith("/v1.0/gateway/connections/open")) {
          return jsonResp({ endpoint: `ws://127.0.0.1:${wsPort}/connect`, ticket: "dt_t" });
        }
        if (u.includes("/oToMessages/batchSend")) {
          batchSendCalls += 1;
          return jsonResp({ processQueryKey: "pk" });
        }
        if (u.startsWith("http://127.0.0.1:9998/hook")) {
          const b = JSON.parse(String(init?.body ?? "{}")) as { text?: { content?: string } };
          webhookReplies.push(b.text?.content ?? "");
          return jsonResp({ errcode: 0 });
        }
        return jsonResp({});
      },
      askAssistant: async (req) => {
        askedTexts.push(req.text);
        return `dt-grp:${req.text}`;
      },
    });

    try {
      const conn: AssistantConnectorConfig = { id: "c_dt_p04", kind: "dingtalk", role: "im", label: "DT", enabled: true };
      env.config.setConnectorSecret(
        conn.id,
        { kind: "dingtalk", clientId: "cid", clientSecret: "csec", ownerStaffId: "staff_owner" },
        "tester",
      );
      bridge.sync([conn]);
      await waitFor(() => bridge.enrichConnector(conn).liveState === "connected");

      // Group callback omitting isInAtList AND with isInAtList: false MUST BOTH be dropped
      sockets[0]!.send(
        JSON.stringify({
          type: "CALLBACK",
          headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m_omit" },
          data: JSON.stringify({
            msgId: "grp_omit_1",
            conversationId: "grp_1",
            conversationType: "2",
            senderStaffId: "staff_owner",
            text: { content: "群里闲聊未艾特" },
            sessionWebhook: "http://127.0.0.1:9998/hook",
          }),
        }),
      );
      sockets[0]!.send(
        JSON.stringify({
          type: "CALLBACK",
          headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m_false" },
          data: JSON.stringify({
            msgId: "grp_false_1",
            conversationId: "grp_1",
            conversationType: "2",
            senderStaffId: "staff_owner",
            isInAtList: false,
            text: { content: "明确未艾特" },
            sessionWebhook: "http://127.0.0.1:9998/hook",
          }),
        }),
      );
      // Group callback with isInAtList: true MUST succeed
      sockets[0]!.send(
        JSON.stringify({
          type: "CALLBACK",
          headers: { topic: "/v1.0/im/bot/messages/get", messageId: "m_true" },
          data: JSON.stringify({
            msgId: "grp_true_1",
            conversationId: "grp_1",
            conversationType: "2",
            senderStaffId: "staff_owner",
            isInAtList: true,
            text: { content: "艾特机器人干活" },
            sessionWebhook: "http://127.0.0.1:9998/hook",
          }),
        }),
      );
      await waitFor(() => webhookReplies.includes("dt-grp:艾特机器人干活"));
      assert.deepEqual(askedTexts, ["艾特机器人干活"], "only isInAtList===true group message may invoke askAssistant");

      // P1-5: Group sendOutbound without valid sessionWebhook MUST NOT fall back to owner DM batchSend
      const grpFail = await bridge.sendOutbound({
        text: "群通知",
        threadId: "conv_unknown_grp",
        chatType: "group",
        connectorId: conn.id,
      });
      assert.equal(grpFail.ok, false);
      assert.equal(grpFail.error, "dingtalk_group_webhook_unavailable");
      assert.equal(batchSendCalls, 0, "group send without webhook must never misroute to owner DM batchSend");

      // P1-5: Liveness watchdog must reconnect silent half-open socket automatically
      const countBefore = sockets.length;
      await waitFor(() => sockets.length > countBefore, 2_000);
      assert.ok(sockets.length > countBefore, "DingTalk liveness watchdog must reconnect dead socket");
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }
  });

  it("P0-5: WeCom proactive push always uses aibot_send_msg, multi-chunk stream sends cumulative text, and probeSubscribe rejects missing req_id/errcode", async () => {
    const env = createTempConfig();
    // 1. Rogue server sending {"cmd":"hello"} without matching req_id or errcode:0 MUST be rejected
    const rogueWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => rogueWss.once("listening", () => resolve()));
    const roguePort = (rogueWss.address() as { port: number }).port;
    rogueWss.on("connection", (ws) => {
      ws.on("message", () => {
        ws.send(JSON.stringify({ cmd: "hello" }));
      });
    });

    const rogueBridge = new WecomBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      wsUrlOverride: `ws://127.0.0.1:${roguePort}/ws`,
      probeTimeoutMs: 250,
      askAssistant: async () => "ok",
    });
    await assert.rejects(
      () => rogueBridge.verifyManualCredentials("bot_x", "WRONG_SECRET"),
      /超时|失败|拒绝/,
      "probeSubscribe must NEVER accept {\"cmd\":\"hello\"} as auth success",
    );
    rogueBridge.close();
    await new Promise<void>((resolve) => rogueWss.close(() => resolve()));

    // 2. Real WeCom server verifying cumulative multi-chunk stream + req_id cleanup + proactive aibot_send_msg
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;
    const sentFrames: Array<{ cmd?: string; reqId?: string; body?: Record<string, unknown> }> = [];
    const sockets: WebSocket[] = [];
    wss.on("connection", (ws) => {
      sockets.push(ws);
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw)) as { cmd?: string; headers?: { req_id?: string }; body?: Record<string, unknown> };
        sentFrames.push({ cmd: f.cmd, reqId: f.headers?.req_id, body: f.body });
        if (f.cmd === "aibot_subscribe") {
          ws.send(JSON.stringify({ headers: { req_id: f.headers?.req_id }, errcode: 0, errmsg: "ok" }));
        }
      });
    });

    const longReply = `${"第一段内容。".repeat(750)}尾部标记END_OK`;
    const bridge = new WecomBridgeManager({
      getSecret: (id) => env.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => env.config.setConnectorSecret(id, sec, actor),
      wsUrlOverride: `ws://127.0.0.1:${wsPort}/ws`,
      reconnectBaseMs: 30,
      askAssistant: async () => longReply,
    });

    try {
      const conn: AssistantConnectorConfig = { id: "c_wc_p05", kind: "wecom", role: "im", label: "企微", enabled: true };
      env.config.setConnectorSecret(
        conn.id,
        { kind: "wecom", botId: "b_ok", secret: "s_ok", ownerUserId: "u_wc_owner" },
        "tester",
      );
      bridge.sync([conn]);
      await waitFor(() => bridge.enrichConnector(conn).liveState === "connected");

      // Inbound message triggers multi-chunk cumulative stream
      sockets[0]!.send(
        JSON.stringify({
          cmd: "aibot_msg_callback",
          headers: { req_id: "req_multi_1" },
          body: {
            msgid: "m_multi_1",
            chatid: "u_wc_owner",
            chattype: "single",
            from: { userid: "u_wc_owner" },
            text: { content: "输出长文" },
          },
        }),
      );
      await waitFor(() =>
        sentFrames.some(
          (f) => f.cmd === "aibot_respond_msg" && (f.body?.stream as { finish?: boolean } | undefined)?.finish === true,
        ),
      );
      const streamFrames = sentFrames.filter((f) => f.cmd === "aibot_respond_msg" && f.reqId === "req_multi_1");
      assert.ok(streamFrames.length >= 2, `expected multi-chunk stream (got ${streamFrames.length})`);
      const finalStream = streamFrames[streamFrames.length - 1]!.body?.stream as { content: string; finish: boolean };
      assert.equal(finalStream.finish, true);
      assert.ok(finalStream.content.startsWith("第一段内容。"), "final stream frame must preserve cumulative prefix");
      assert.ok(finalStream.content.endsWith("尾部标记END_OK"), "final stream frame must contain full tail");

      // Subsequent sendProactiveToOwners MUST emit aibot_send_msg (NEVER reuse finished req_multi_1!)
      const beforeRespondCount = sentFrames.filter((f) => f.cmd === "aibot_respond_msg").length;
      const sentCount = await bridge.sendProactiveToOwners("企微紧急主动告警");
      assert.equal(sentCount, 1);
      await waitFor(() =>
        sentFrames.some(
          (f) =>
            f.cmd === "aibot_send_msg" &&
            f.body?.chatid === "u_wc_owner" &&
            (f.body?.text as { content?: string } | undefined)?.content === "企微紧急主动告警",
        ),
      );
      assert.equal(
        sentFrames.filter((f) => f.cmd === "aibot_respond_msg").length,
        beforeRespondCount,
        "sendProactiveToOwners must NEVER reuse finished aibot_respond_msg req_id",
      );
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      env.cleanup();
    }
  });

  it("P1-1, P1-2, P1-3, P1-6, P2-1, P2-2: reset prunes secrets, rollback on conflict, fixed-interval heartbeats, URL/port hardening, QQ 11251+seq, WeChat dedup/tester, lazy tools", async () => {
    // 1. P1-1: ConfigStore.apply({ reset: true }) prunes all sealed IM secrets
    const env = createTempConfig();
    try {
      env.config.setConnectorSecret("c1", { kind: "qq", appId: "1", appSecret: "s1" }, "t");
      env.config.setConnectorSecret("c2", { kind: "wechat", botToken: "t1", baseUrl: "https://ilinkai.weixin.qq.com" }, "t");
      assert.equal(Object.keys(env.config.listConnectorSecrets()).length, 2);
      env.config.apply({ rev: env.config.effective().view.rev, reset: true }, "t");
      assert.deepEqual(env.config.listConnectorSecrets(), {}, "reset: true must prune all sealed connector secrets");
    } finally {
      env.cleanup();
    }

    // 2. P1-3: URL / port origin-only hardening
    assert.throws(
      () => normalizeWechatBaseUrl("https://ilinkai.weixin.qq.com/evil/path?leak=1", false),
      /白名单|路径/,
    );
    assert.throws(
      () => normalizeWecomWsUrl("wss://openws.work.weixin.qq.com:8443/ws", false),
      /白名单/,
    );
    const evilWxProv = new SocialProvisioner({
      onConnected: async () => {
        throw new Error("must not save evil wechat path");
      },
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("get_bot_qrcode")) return jsonResp({ qrcode: "q1", qrcode_img_content: "https://weixin.qq.com/x/q1" });
        return jsonResp({ status: "confirmed", bot_token: "tok_secret", baseurl: "https://ilinkai.weixin.qq.com/evil?leak=1" });
      },
    });
    const wxAttempt = await evilWxProv.beginReady("wechat", "tester");
    await waitFor(() => {
      const p = evilWxProv.poll(wxAttempt.id);
      return p?.status === "failed";
    });
    assert.equal(evilWxProv.poll(wxAttempt.id)?.errorCode, "invalid_qr");
    evilWxProv.close();

    // 3. P1-6 & R2-P2: ConnectorTester blocks unsaved ilinkai.weixin.qq.com & wechat.com without issuing raw DNS/HEAD probe
    let testerLookups = 0;
    const tester = new ConnectorTester({
      lookup: async () => {
        testerLookups += 1;
        return [];
      },
    });
    for (const wxEp of ["https://ilinkai.weixin.qq.com/", "https://api.wechat.com/"]) {
      const wxProbe = await tester.check({ kind: "wechat", endpoint: wxEp });
      assert.equal(wxProbe.ok, false);
      assert.match(wxProbe.message, /扫码|凭证/);
    }
    assert.equal(testerLookups, 0, "ConnectorTester must not probe weixin.qq.com / wechat.com without sealed secret");

    // 3c. R2-P1-1: Instant HTTP 200 empty getupdates response MUST pace instead of tight-loop spinning CPU
    const spinEnv = createTempConfig();
    let emptyPollCount = 0;
    const spinBridge = new WechatBridgeManager({
      getSecret: (id) => spinEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => spinEnv.config.setConnectorSecret(id, sec, actor),
      askAssistant: async () => "ok",
      emptyPollMinPaceMs: 120,
      fetchImpl: async () => {
        emptyPollCount += 1;
        return jsonResp({ errcode: 0, ret: 0, msgs: [] });
      },
    });
    try {
      // Also verify wechat.com endpoint enriches to needs_credentials when secret is missing
      const unsealedWechatCom = spinBridge.enrichConnector({
        id: "c_wx_com_unsealed",
        kind: "wechat",
        label: "微信国际",
        enabled: true,
        endpoint: "https://ilink.wechat.com/",
      });
      assert.equal(unsealedWechatCom.liveState, "needs_credentials");

      const spinConn: AssistantConnectorConfig = { id: "c_wx_empty_pace", kind: "wechat", role: "im", label: "微信", enabled: true };
      spinEnv.config.setConnectorSecret(
        spinConn.id,
        { kind: "wechat", botToken: "tok_pace", baseUrl: "https://ilinkai.weixin.qq.com", ownerIlinkId: "wx_owner_pace" },
        "tester",
      );
      spinBridge.sync([spinConn]);
      await new Promise((r) => setTimeout(r, 280));
      assert.ok(emptyPollCount >= 1 && emptyPollCount <= 4, `instant empty getupdates must be paced (got ${emptyPollCount} calls in 280ms)`);
    } finally {
      spinBridge.close();
      spinEnv.cleanup();
    }

    // 3b. #507 Spec: WeChat proactive send before any inbound message (!contextToken) returns clear Chinese hint
    const noCtxEnv = createTempConfig();
    const noCtxBridge = new WechatBridgeManager({
      getSecret: (id) => noCtxEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => noCtxEnv.config.setConnectorSecret(id, sec, actor),
      askAssistant: async () => "ok",
      reconnectBaseMs: 500,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes("/ilink/bot/sendmessage")) {
          return jsonResp({ errcode: 40001, errmsg: "missing context_token" });
        }
        return new Promise<Response>(() => {});
      },
    });
    try {
      const noCtxConn: AssistantConnectorConfig = { id: "c_wx_noctx", kind: "wechat", role: "im", label: "微信", enabled: true };
      noCtxEnv.config.setConnectorSecret(
        noCtxConn.id,
        { kind: "wechat", botToken: "tok_noctx", baseUrl: "https://ilinkai.weixin.qq.com", ownerIlinkId: "wx_owner_noctx" },
        "tester",
      );
      noCtxBridge.sync([noCtxConn]);
      const detailed = await noCtxBridge.sendProactiveToOwnersDetailed("测试无上下文主动发送");
      assert.equal(detailed.sent, 0);
      assert.match(detailed.error ?? "", /context_token/);
      assert.match(detailed.error ?? "", /请先在微信给机器人发/);
    } finally {
      noCtxBridge.close();
      noCtxEnv.cleanup();
    }

    // 4. P1-6: QQ 11251 triggers token refresh + msg_seq increments per reply
    let qqTokCount = 0;
    const sentSeqs: number[] = [];
    let firstSend = true;
    const qqApi = new QqApiClient({
      appId: "1099",
      appSecret: "sec_99",
      fetchImpl: async (input, init) => {
        const u = String(input);
        if (u.endsWith("/app/getAppAccessToken")) {
          qqTokCount += 1;
          return jsonResp({ access_token: `tok_${qqTokCount}`, expires_in: 7200 });
        }
        if (u.includes("/v2/users/")) {
          const b = JSON.parse(String(init?.body ?? "{}")) as { msg_seq?: number };
          if (firstSend) {
            firstSend = false;
            return jsonResp({ code: 11251, message: "token expired" }, 401);
          }
          sentSeqs.push(Number(b.msg_seq ?? 0));
          return jsonResp({ id: `m_${sentSeqs.length}` });
        }
        return jsonResp({});
      },
    });
    await qqApi.sendText({ scope: "c2c", targetId: "u_ok_1", text: "first", msgId: "m_in_1", msgSeq: 1 });
    await qqApi.sendText({ scope: "c2c", targetId: "u_ok_1", text: "second", msgId: "m_in_1", msgSeq: 2 });
    assert.equal(qqTokCount, 2, "QQ 11251 must invalidate cached token and refresh");
    assert.deepEqual(sentSeqs, [1, 2]);

    // 5. P1-2: Fixed-interval heartbeats survive continuous inbound traffic in QQ & WeCom
    const hbEnv = createTempConfig();
    const hbWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => hbWss.once("listening", () => resolve()));
    const hbPort = (hbWss.address() as { port: number }).port;
    let qqHeartbeats = 0;
    let wcPings = 0;
    const hbSockets: WebSocket[] = [];
    hbWss.on("connection", (ws, req) => {
      hbSockets.push(ws);
      if (req.url === "/qq") {
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60 } }));
        ws.on("message", (raw) => {
          const f = JSON.parse(String(raw)) as { op?: number };
          if (f.op === 2) ws.send(JSON.stringify({ op: 0, s: 1, t: "READY", d: { user: { username: "hb" } } }));
          if (f.op === 1) {
            qqHeartbeats += 1;
            ws.send(JSON.stringify({ op: 11 }));
          }
        });
      } else {
        ws.on("message", (raw) => {
          const f = JSON.parse(String(raw)) as { cmd?: string; headers?: { req_id?: string } };
          if (f.cmd === "aibot_subscribe") ws.send(JSON.stringify({ headers: { req_id: f.headers?.req_id }, errcode: 0 }));
          if (f.cmd === "ping") {
            wcPings += 1;
            ws.send(JSON.stringify({ cmd: "pong", headers: { req_id: f.headers?.req_id }, errcode: 0 }));
          }
        });
      }
    });
    const hbQq = new QqBridgeManager({
      getSecret: (id) => hbEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => hbEnv.config.setConnectorSecret(id, sec, actor),
      allowTestGatewayUrl: true,
      heartbeatIntervalOverrideMs: 45,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith("/gateway")) return jsonResp({ url: `ws://127.0.0.1:${hbPort}/qq` });
        return jsonResp({ access_token: "hb_tok", expires_in: 7200 });
      },
      askAssistant: async () => "ok",
    });
    const hbWc = new WecomBridgeManager({
      getSecret: (id) => hbEnv.config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => hbEnv.config.setConnectorSecret(id, sec, actor),
      wsUrlOverride: `ws://127.0.0.1:${hbPort}/wc`,
      heartbeatIntervalMs: 45,
      askAssistant: async () => "ok",
    });
    try {
      const qqC: AssistantConnectorConfig = { id: "c_hb_qq", kind: "qq", role: "im", label: "QQ", enabled: true };
      const wcC: AssistantConnectorConfig = { id: "c_hb_wc", kind: "wecom", role: "im", label: "WC", enabled: true };
      hbEnv.config.setConnectorSecret(qqC.id, { kind: "qq", appId: "1", appSecret: "s" }, "t");
      hbEnv.config.setConnectorSecret(wcC.id, { kind: "wecom", botId: "b", secret: "s" }, "t");
      hbQq.sync([qqC]);
      hbWc.sync([wcC]);
      await waitFor(() => hbQq.enrichConnector(qqC).liveState === "needs_pairing" && hbWc.enrichConnector(wcC).liveState === "needs_pairing");
      // Flood inbound frames every 15ms for 180ms — heartbeats MUST still fire!
      let seq = 2;
      const flood = setInterval(() => {
        for (const ws of hbSockets) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ op: 0, s: seq++, t: "NOOP", d: {}, cmd: "noop" }));
          }
        }
      }, 15);
      await new Promise((r) => setTimeout(r, 200));
      clearInterval(flood);
      assert.ok(qqHeartbeats >= 2, `QQ fixed-interval heartbeat must not starve under traffic (got ${qqHeartbeats})`);
      assert.ok(wcPings >= 2, `WeCom fixed-interval ping must not starve under traffic (got ${wcPings})`);
    } finally {
      hbQq.close();
      hbWc.close();
      await new Promise<void>((resolve) => hbWss.close(() => resolve()));
      hbEnv.cleanup();
    }

    // 6. P2-2: reply_wecom & reply_dingtalk lazy mounting + search
    const wecomTools = resolveLazyChannelToolDefs({ boundChannels: ["wecom", "dingtalk"] }).map((t) => t.name);
    assert.ok(wecomTools.includes("reply_wecom"));
    assert.ok(wecomTools.includes("reply_dingtalk"));
    assert.ok(searchLazyChannelTools("企业微信").some((t) => t.name === "reply_wecom"));
    assert.ok(searchLazyChannelTools("钉钉").some((t) => t.name === "reply_dingtalk"));

    // 7. P1-1 rollback + P1-6 WeChat manual connect trailing-slash dedup on real Relay
    const rDir = mkdtempSync(join(os.tmpdir(), "hp-relay-p1-6-"));
    const relay = new Relay({
      dbPath: join(rDir, "relay.db"),
      adminToken: "tok-p1-6",
      llm: async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "end_turn", model: "test" }),
    });
    const rPort = await relay.listen(0, "127.0.0.1");
    const rBase = `http://127.0.0.1:${rPort}`;
    const rHeaders = { authorization: "Bearer tok-p1-6", "content-type": "application/json" };
    try {
      const internal = relay as unknown as {
        wechatBridge: { verifyManualCredentials: (t: string, b?: string) => Promise<{ baseUrl: string }> };
        config: ConfigStore;
        applyConnectorWithSecretRollback: (id: string, sec: unknown, next: AssistantConnectorConfig[], actor: string) => string;
      };
      internal.wechatBridge.verifyManualCredentials = async () => ({ baseUrl: "https://ilinkai.weixin.qq.com" });

      // Repeat manual connect twice -> MUST update existing connector in place (count stays 1)
      const first = await fetch(`${rBase}/v1/assistant/social/connect`, {
        method: "POST",
        headers: rHeaders,
        body: JSON.stringify({ platform: "wechat", botToken: "wx_tok_1" }),
      });
      assert.equal(first.status, 200);
      const second = await fetch(`${rBase}/v1/assistant/social/connect`, {
        method: "POST",
        headers: rHeaders,
        body: JSON.stringify({ platform: "wechat", botToken: "wx_tok_2" }),
      });
      assert.equal(second.status, 200);
      const secondJson = (await second.json()) as { config: { connectors: AssistantConnectorConfig[] } };
      assert.equal(
        secondJson.config.connectors.filter((c) => c.kind === "wechat").length,
        1,
        "repeat manual WeChat connect must update existing connector instead of duplicating",
      );

      // P1-1: Rollback when config.apply throws
      const origApply = internal.config.apply.bind(internal.config);
      internal.config.apply = () => {
        throw new Error("simulated_apply_conflict");
      };
      assert.throws(
        () =>
          internal.applyConnectorWithSecretRollback(
            "conn_rollback_new",
            { kind: "qq", appId: "rb1", appSecret: "rb_sec" },
            [],
            "tester",
          ),
        /simulated_apply_conflict/,
      );
      assert.equal(internal.config.getConnectorSecret("conn_rollback_new"), null, "new secret must roll back on config.apply error");
      internal.config.apply = origApply;
    } finally {
      await relay.close();
      rmSync(rDir, { recursive: true, force: true });
    }
  });

  it("#502 E2E: WeChat QR ilink_user_id auto-pairing -> 0-code DM -> Assistant live awareness in #现况 (dead connectors filtered) -> App reply_wechat/notify_owner delivers to ownerIlinkId", async () => {
    const sentToWechat: Array<{ to: string; text: string; ctx: string }> = [];
    let pollHits = 0;
    const ilinkServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        res.setHeader("content-type", "application/json");
        if (req.url?.includes("/ilink/bot/getupdates")) {
          pollHits += 1;
          if (pollHits === 1) {
            // Deliver first DM from auto-paired owner (NO pairing code!)
            res.end(
              JSON.stringify({
                ret: 0,
                get_updates_buf: "buf_e2e_1",
                msgs: [
                  {
                    message_id: "wx_e2e_first_dm",
                    message_type: 1,
                    from_user_id: "wx_auto_owner_777",
                    context_token: "ctx_auto_777",
                    item_list: [{ type: 1, text_item: { text: "上线一切正常吗" } }],
                  },
                ],
              }),
            );
            return;
          }
          setTimeout(() => res.end(JSON.stringify({ ret: 0, get_updates_buf: "buf_e2e_1", msgs: [] })), 120);
          return;
        }
        if (req.url?.includes("/ilink/bot/sendmessage")) {
          const m = body.msg as {
            to_user_id?: string;
            context_token?: string;
            item_list?: Array<{ text_item?: { text?: string } }>;
          };
          sentToWechat.push({
            to: String(m?.to_user_id ?? ""),
            text: String(m?.item_list?.[0]?.text_item?.text ?? ""),
            ctx: String(m?.context_token ?? ""),
          });
          res.end(JSON.stringify({ ret: 0 }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => ilinkServer.listen(0, "127.0.0.1", () => resolve()));
    const ilinkPort = (ilinkServer.address() as { port: number }).port;

    const rDir = mkdtempSync(join(os.tmpdir(), "hp-relay-502-e2e-"));
    const capturedSystems: string[] = [];
    const capturedTools: string[][] = [];
    let appReplyToolTriggered = false;
    const relay = new Relay({
      dbPath: join(rDir, "relay.db"),
      adminToken: "tok-502-e2e",
      llm: async (req) => {
        capturedSystems.push(req.system);
        capturedTools.push((req.tools ?? []).map((t) => t.name));
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const lastText =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : JSON.stringify(lastUser?.content ?? "");
        if (lastText.includes("给我在微信发条消息") && !appReplyToolTriggered) {
          appReplyToolTriggered = true;
          return {
            content: [
              {
                type: "tool_use",
                id: "tu_wx_send_1",
                name: "reply_wechat",
                input: { text: "来自 App 的微信实时通知" },
              },
            ],
            stopReason: "tool_use",
            model: "test",
          };
        }
        return {
          content: [{ type: "text", text: "微信已连接且已认主，一切正常。" }],
          stopReason: "end_turn",
          model: "test",
        };
      },
    });

    try {
      const internal = relay as unknown as {
        wechatBridge: { deps: { baseUrlOverride?: string; reconnectBaseMs?: number } };
        config: ConfigStore;
        eff: { view: { rev: number } };
        reconfigure: (what: "config", by: string, change: string) => void;
        assistant: {
          boundReachoutChannels: () => string[];
          outboundGateway: {
            availableChannels: () => string[];
            notifyOwner: (req: Record<string, unknown>) => Promise<{ deliveredChannels: string[] }>;
          };
          say: (text: string, asker: { id: string; name: string }) => unknown;
          state: () => { busy: boolean; items: Array<{ role: string; text?: string }> };
        };
      };
      // Point WechatBridge to our local iLink mock while preserving real official URL in sealed secret
      internal.wechatBridge.deps.baseUrlOverride = `http://127.0.0.1:${ilinkPort}`;
      internal.wechatBridge.deps.reconnectBaseMs = 20;

      // 1. Run real WeChat QR provision returning ilink_user_id -> ownerIlinkId
      let provisionedPayload: ProvisionedConnectorPayload | null = null;
      const prov = new SocialProvisioner({
        onConnected: async (payload) => {
          provisionedPayload = payload;
          return {
            id: "conn_wx_qr_auto",
            kind: payload.kind,
            role: "im",
            label: payload.label,
            enabled: true,
            endpoint: payload.endpoint,
            accountHint: payload.accountHint,
            ownerPaired: true,
          };
        },
        fetchImpl: async (input) => {
          const u = String(input);
          if (u.includes("get_bot_qrcode")) {
            return jsonResp({ qrcode: "qr_502", qrcode_img_content: "https://weixin.qq.com/x/qr_502" });
          }
          return jsonResp({
            status: "confirmed",
            bot_token: "wx_bot_tok_502",
            baseurl: "https://ilinkai.weixin.qq.com",
            ilink_bot_id: "bot_502",
            ilink_user_id: "wx_auto_owner_777",
          });
        },
      });
      const attempt = await prov.beginReady("wechat", "owner");
      await waitFor(() => prov.poll(attempt.id)?.status === "connected");
      prov.close();
      const savedPayload = provisionedPayload as ProvisionedConnectorPayload | null;
      assert.ok(savedPayload && savedPayload.credentials?.kind === "wechat");
      assert.equal(savedPayload.credentials.ownerIlinkId, "wx_auto_owner_777");

      // 2. Persist live WeChat connector + a dead legacy QQ connector (no secret -> needs_credentials)
      internal.config.setConnectorSecret("conn_wx_qr_auto", savedPayload.credentials, "owner");
      internal.config.apply(
        {
          rev: internal.eff.view.rev,
          connectors: [
            {
              id: "conn_wx_qr_auto",
              kind: "wechat",
              role: "im",
              label: "微信",
              enabled: true,
              endpoint: "https://ilinkai.weixin.qq.com/",
              ownerPaired: true,
            },
            {
              id: "conn_qq_dead",
              kind: "qq",
              role: "im",
              label: "QQ",
              enabled: true,
              endpoint: "qq://bot/999",
            },
            {
              id: "conn_wx_legacy_dead",
              kind: "wechat",
              role: "im",
              label: "旧微信",
              enabled: true,
            },
          ],
        },
        "owner",
      );
      internal.reconfigure("config", "owner", "502 e2e");

      // 3. First WeChat DM arrives with 0 pairing code -> auto-handled -> replies via sendmessage!
      await waitFor(() =>
        sentToWechat.some((m) => m.to === "wx_auto_owner_777" && m.ctx === "ctx_auto_777" && m.text.includes("一切正常")),
      );

      // 4. Live awareness: boundReachoutChannels & availableChannels include wechat and exclude dead QQ
      assert.ok(internal.assistant.boundReachoutChannels().includes("wechat"));
      assert.equal(internal.assistant.boundReachoutChannels().includes("qq"), false, "dead QQ must be filtered out");
      assert.ok(internal.assistant.outboundGateway.availableChannels().includes("wechat"));
      assert.equal(internal.assistant.outboundGateway.availableChannels().includes("qq"), false);

      // 5. App turn sees live social snapshot in volatile #现况 AND automatically mounts reply_wechat -> sends to ownerIlinkId!
      internal.assistant.say("我接了哪些渠道？给我在微信发条消息", { id: "v1", name: "手机" });
      await waitFor(() => sentToWechat.some((m) => m.to === "wx_auto_owner_777" && m.text === "来自 App 的微信实时通知"));
      await waitFor(() => !internal.assistant.state().busy);

      const appSystem = capturedSystems[capturedSystems.length - 1] ?? "";
      const situationIdx = appSystem.indexOf("# 现况");
      assert.ok(situationIdx >= 0, "system prompt must contain volatile # 现况 section");
      const stablePrefix = appSystem.slice(0, situationIdx);
      const volatileTail = appSystem.slice(situationIdx);
      assert.equal(stablePrefix.includes("已接入社交渠道"), false, "social snapshot MUST NOT pollute stableSystem KV cache prefix");
      assert.match(volatileTail, /已接入社交渠道：.*微信（已连接·已认主）/);
      assert.match(volatileTail, /QQ（缺少凭证，需重新扫码）/);
      assert.match(volatileTail, /微信「旧微信」（缺少凭证，需重新扫码）/);
      assert.ok(capturedTools.some((tl) => tl.includes("reply_wechat")), "App turn must mount reply_wechat when WeChat is live");

      // 6. notify_owner also delivers directly to ownerIlinkId over WeChat!
      const notifyRes = await internal.assistant.outboundGateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "incident:502-wx-notify",
        sourceChannel: "app",
        title: "紧急验收",
        summary: "端到端通知验证",
        channels: ["wechat"],
      });
      assert.ok(notifyRes.deliveredChannels.includes("wechat"));
      assert.ok(sentToWechat.some((m) => m.to === "wx_auto_owner_777" && m.text.includes("紧急验收")));

      // 7. #512/#514 Strict Reachout & #现况 Regression:
      //    connecting, needs_pairing, ownerPaired:false, expired, and unenriched !liveState
      //    MUST ALL be excluded from boundReachoutChannels() and NEVER labeled "已启用" or "已连接" in #现况!
      const origGetSnapshots = (internal.assistant as unknown as {
        opts: { getSocialChannelSnapshots?: () => AssistantConnectorConfig[] };
        backendBoard: () => string;
      }).opts.getSocialChannelSnapshots;
      const asstInternal = internal.assistant as unknown as {
        opts: { getSocialChannelSnapshots?: () => AssistantConnectorConfig[] };
        backendBoard: () => string;
        boundReachoutChannels: () => string[];
      };
      asstInternal.opts.getSocialChannelSnapshots = () => [
        { id: "ok_wx", kind: "wechat", role: "im", label: "微信", enabled: true, liveState: "connected", ownerPaired: true },
        { id: "np_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, liveState: "needs_pairing", ownerPaired: false },
        { id: "up_qq", kind: "qq", role: "im", label: "QQ", enabled: true, liveState: "connected", ownerPaired: false },
        { id: "leg_wc", kind: "wecom", role: "im", label: "企业微信", enabled: true },
        { id: "conn_dt", kind: "dingtalk", role: "im", label: "钉钉", enabled: true, liveState: "connecting", ownerPaired: true },
      ];
      const liveBound = asstInternal.boundReachoutChannels();
      assert.ok(liveBound.includes("wechat"), "connected+ownerPaired wechat must be included");
      assert.equal(liveBound.includes("feishu"), false, "needs_pairing feishu must be excluded from boundReachoutChannels");
      assert.equal(liveBound.includes("qq"), false, "connected but ownerPaired:false qq must be excluded from boundReachoutChannels");
      assert.equal(liveBound.includes("wecom"), false, "unenriched !liveState wecom must be excluded");
      assert.equal(liveBound.includes("dingtalk"), false, "connecting dingtalk must be excluded until liveState===connected");

      const board = asstInternal.backendBoard();
      assert.match(board, /已接入社交渠道：.*微信（已连接·已认主）/);
      assert.match(board, /飞书（待认主）/);
      assert.match(board, /QQ（待认主）/);
      assert.match(board, /企业微信（未建立连接，需重新扫码或检查凭证）/);
      assert.equal(board.includes("已启用"), false, "#现况 MUST NEVER falsely claim 已启用 for unenriched social connectors");
      assert.equal(board.includes("QQ（已连接"), false, "#现况 MUST NEVER claim 已连接 when ownerPaired===false");
      assert.equal(board.includes("企业微信（已连接"), false, "#现况 MUST NEVER claim 已连接 when liveState is undefined");
      asstInternal.opts.getSocialChannelSnapshots = origGetSnapshots;
    } finally {
      await relay.close();
      await new Promise<void>((resolve) => ilinkServer.close(() => resolve()));
      rmSync(rDir, { recursive: true, force: true });
    }
  });
});
