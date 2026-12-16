import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import {
  FeishuBridgeManager,
  decodeFeishuFrame,
  encodeFeishuFrame,
  parseFeishuMessageText,
  splitFeishuReplyChunks,
} from "../src/assistant/feishuBridge.ts";
import { SocialProvisioner } from "../src/assistant/socialProvision.ts";
import { Store } from "../src/store.ts";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

describe("Feishu / Lark bidirectional long-connection bridge", () => {
  it("roundtrips pbbp2 binary frames and rejects malformed adversarial payloads cleanly", () => {
    const payload = Buffer.from(JSON.stringify({ schema: "2.0", header: { event_type: "im.message.receive_v1" } }), "utf8");
    const encoded = encodeFeishuFrame({
      seqId: 42n,
      logId: 9001n,
      service: 17,
      method: 1,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: "om_123" },
      ],
      payloadEncoding: "utf-8",
      payloadType: "json",
      payload,
      logIdNew: "log-new-1",
    });
    const decoded = decodeFeishuFrame(encoded);
    assert.equal(decoded.seqId, 42n);
    assert.equal(decoded.logId, 9001n);
    assert.equal(decoded.service, 17);
    assert.equal(decoded.method, 1);
    assert.deepEqual(decoded.headers, [
      { key: "type", value: "event" },
      { key: "message_id", value: "om_123" },
    ]);
    assert.equal(decoded.payloadEncoding, "utf-8");
    assert.equal(decoded.payloadType, "json");
    assert.equal(decoded.logIdNew, "log-new-1");
    assert.deepEqual(decoded.payload, payload);

    // Adversarial truncated, overflow, field-0, and out-of-bounds payloads must throw deterministically.
    for (const bad of [
      Buffer.alloc(0),
      Buffer.from([0x00, 0x01]),
      Buffer.from([0x08, 0x80, 0x80]), // truncated varint
      Buffer.from([0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]), // >64-bit varint
      Buffer.from([0x08, 0x01, 0x10, 0x01, 0x18, 0x01, 0x20, 0x01, 0x42, 0x7f, 0x01]), // length > remaining
    ]) {
      assert.throws(() => decodeFeishuFrame(bad));
    }
  });

  it("parses text/post messages, strips bot mentions, and splits long replies cleanly", () => {
    const dm = parseFeishuMessageText("text", JSON.stringify({ text: "  今天进展如何？ " }));
    assert.equal(dm.text, "今天进展如何？");
    assert.equal(dm.mentionedBot, false);

    const group = parseFeishuMessageText(
      "text",
      JSON.stringify({ text: "@_user_1 帮我看下线上日志" }),
      "ou_bot_999",
      [{ key: "@_user_1", id: { open_id: "ou_bot_999" } }],
    );
    assert.equal(group.mentionedBot, true);
    assert.equal(group.text, "帮我看下线上日志");

    const post = parseFeishuMessageText(
      "post",
      JSON.stringify({
        zh_cn: {
          title: "日报标题",
          content: [[{ tag: "text", text: "第一段内容" }], [{ tag: "text", text: "第二段内容" }]],
        },
      }),
    );
    assert.equal(post.text, "日报标题\n第一段内容\n第二段内容");

    const longText = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：测试飞书超长消息自动分段发送稳定性验证。`).join("\n");
    const chunks = splitFeishuReplyChunks(longText, 500);
    assert.ok(chunks.length >= 6);
    for (const c of chunks) assert.ok(c.length <= 500);
    assert.equal(chunks.join("\n").replace(/\n+/g, "\n"), longText);
  });

  it("QR flow seals appSecret + ownerOpenId without leaking, opens live WS, greets owner, receives fragmented DM & replies", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".feishu-bridge-test-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sealer = new Sealer(`${dbPath}.key`);
    const config = new ConfigStore(store, sealer, { targets: [] });

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;
    const serverSockets: WebSocket[] = [];
    const ackedFrames: ReturnType<typeof decodeFeishuFrame>[] = [];
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
      ws.on("message", (raw) => {
        const frame = decodeFeishuFrame(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        ackedFrames.push(frame);
      });
    });

    const sentMessages: Array<{ url: string; body: Record<string, unknown> }> = [];
    const reactions: Array<{ method: string; url: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/oauth/v1/app/registration")) {
        const bodyText = String(init?.body ?? "");
        if (bodyText.includes("action=begin")) {
          return jsonResp({
            device_code: "dev_feishu_ok",
            verification_uri_complete: "https://accounts.feishu.cn/qr?c=ok",
            expires_in: 300,
            interval: 1,
          });
        }
        return jsonResp({
          client_id: "cli_1234567890abcdef",
          client_secret: "sec_super_secret_never_leak",
          user_info: { tenant_brand: "feishu", open_id: "ou_owner_777" },
        });
      }
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResp({ code: 0, tenant_access_token: "t-token-ok", expire: 7200 });
      }
      if (url.endsWith("/open-apis/bot/v3/info")) {
        return jsonResp({ code: 0, bot: { open_id: "ou_bot_001", app_name: "小羊测试机器人", activate_status: 2 } });
      }
      if (url.endsWith("/callback/ws/endpoint")) {
        return jsonResp({
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${wsPort}/ws?service_id=9`,
            ClientConfig: { PingInterval: 120, ReconnectInterval: 1, ReconnectNonce: 0 },
          },
        });
      }
      if (url.includes("/reactions")) {
        reactions.push({ method, url });
        return jsonResp({ code: 0, data: { reaction_id: "react_1" } });
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        sentMessages.push({ url, body: parsed });
        return jsonResp({ code: 0, data: { message_id: `om_out_${sentMessages.length}` } });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    };

    const asked: string[] = [];
    const bridge = new FeishuBridgeManager({
      getSecret: (id) => config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => config.setConnectorSecret(id, sec, actor),
      askAssistant: async (req) => {
        asked.push(`${req.channelLabel}:${req.text}`);
        return `收到你在飞书说的话：${req.text}`;
      },
      fetchImpl: mockFetch,
      reconnectBaseMs: 50,
    });

    const provisioner = new SocialProvisioner({
      fetchImpl: mockFetch,
      pollIntervalOverrideMs: 5,
      onConnected: async (payload, actor) => {
        assert.ok(payload.credentials, "QR flow must pass credentials to server-side sealer");
        assert.equal(payload.credentials.appSecret, "sec_super_secret_never_leak");
        assert.equal(payload.credentials.ownerOpenId, "ou_owner_777");
        const id = "conn_feishu_qr_1";
        config.setConnectorSecret(id, payload.credentials, actor);
        const conn = {
          id,
          kind: "feishu" as const,
          role: "im" as const,
          label: payload.label,
          enabled: true,
          region: payload.region,
          endpoint: payload.endpoint,
          accountHint: payload.accountHint,
          ownerPaired: true,
          note: payload.note,
        };
        config.apply({ rev: config.effective().view.rev, connectors: [conn] }, actor);
        bridge.sync(config.effective().connectors, { welcomeConnectorIds: new Set([id]) });
        return conn;
      },
    });

    try {
      const begun = await provisioner.beginReady("feishu", "tester");
      assert.doesNotMatch(JSON.stringify(begun), /sec_super_secret_never_leak/);
      await waitFor(() => provisioner.poll(begun.id)?.status === "connected");
      const doneView = provisioner.poll(begun.id)!;
      assert.doesNotMatch(JSON.stringify(doneView), /sec_super_secret_never_leak/);

      // Config view NEVER exposes appSecret.
      const cfgView = config.effective().view;
      assert.doesNotMatch(JSON.stringify(cfgView), /sec_super_secret_never_leak/);

      // Wait for WS connection + automatic owner welcome DM.
      await waitFor(() => serverSockets.length >= 1 && sentMessages.length >= 1);
      assert.equal(sentMessages[0]!.body.receive_id, "ou_owner_777");
      assert.match(String(sentMessages[0]!.body.content), /已连上/);

      // Send a 2-fragment binary Feishu DM event over live WebSocket!
      const eventJson = Buffer.from(
        JSON.stringify({
          schema: "2.0",
          header: { event_type: "im.message.receive_v1", event_id: "ev_1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_owner_777" } },
            message: {
              message_id: "om_in_001",
              chat_id: "oc_dm_1",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "帮我查一下今天有没有待办" }),
            },
          },
        }),
        "utf8",
      );
      const mid = Math.floor(eventJson.byteLength / 2);
      const part0 = encodeFeishuFrame({
        seqId: 100n,
        logId: 200n,
        service: 9,
        method: 1,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "frag_1" },
          { key: "sum", value: "2" },
          { key: "seq", value: "0" },
        ],
        payload: eventJson.subarray(0, mid),
      });
      const part1 = encodeFeishuFrame({
        seqId: 101n,
        logId: 201n,
        service: 9,
        method: 1,
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "frag_1" },
          { key: "sum", value: "2" },
          { key: "seq", value: "1" },
        ],
        payload: eventJson.subarray(mid),
      });
      serverSockets[0]!.send(part0);
      serverSockets[0]!.send(part1);

      // Must ACK frame quickly and send reply back to Feishu.
      await waitFor(() => sentMessages.length >= 2 && ackedFrames.length >= 1);
      const ackPayload = JSON.parse(ackedFrames[0]!.payload!.toString("utf8")) as { code: number };
      assert.equal(ackPayload.code, 200);
      assert.deepEqual(asked, ["飞书:帮我查一下今天有没有待办"]);
      assert.match(sentMessages[1]!.url, /\/om_in_001\/reply$/);
      assert.match(String(sentMessages[1]!.body.content), /收到你在飞书说的话：帮我查一下今天有没有待办/);
      assert.ok(reactions.some((r) => r.method === "POST" && r.url.includes("/om_in_001/reactions")));

      // Live enrichment and real testConnector check.
      const enriched = bridge.enrichConnector(config.effective().connectors[0]!);
      assert.equal(enriched.liveState, "connected");
      assert.equal(enriched.ownerPaired, true);
      assert.equal(enriched.botName, "小羊测试机器人");
      assert.ok((enriched.lastInboundAt ?? 0) > 0);
      assert.ok((enriched.lastOutboundAt ?? 0) > 0);
      const testRes = await bridge.testConnector("conn_feishu_qr_1");
      assert.equal(testRes.ok, true);
      assert.match(testRes.message, /长连接在线/);
    } finally {
      provisioner.close();
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles manual pairing code verification, legacy needs_credentials detection, and 120-message concurrent chaos storm", async () => {
    const dir = mkdtempSync(join(process.cwd(), ".feishu-chaos-test-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sealer = new Sealer(`${dbPath}.key`);
    const config = new ConfigStore(store, sealer, { targets: [] });

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as { port: number }).port;
    const sockets: WebSocket[] = [];
    wss.on("connection", (ws) => sockets.push(ws));

    const replies: Array<{ messageId: string; text: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return jsonResp({ code: 0, tenant_access_token: "t-chaos", expire: 7200 });
      }
      if (url.endsWith("/open-apis/bot/v3/info")) {
        return jsonResp({ code: 0, bot: { open_id: "ou_bot_chaos", app_name: "压测机器人", activate_status: 2 } });
      }
      if (url.endsWith("/callback/ws/endpoint")) {
        return jsonResp({
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${wsPort}/ws?service_id=3`,
            ClientConfig: { PingInterval: 120, ReconnectInterval: 1, ReconnectNonce: 0 },
          },
        });
      }
      if (url.includes("/reactions")) return jsonResp({ code: 0, data: { reaction_id: "r_ok" } });
      const m = /\/messages\/([^/]+)\/reply$/.exec(url);
      if (m) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
        const text = JSON.parse(body.content || "{}").text ?? "";
        replies.push({ messageId: decodeURIComponent(m[1]!), text });
        return jsonResp({ code: 0, data: { message_id: `out_${replies.length}` } });
      }
      return jsonResp({ code: 0, data: { message_id: `out_${replies.length}` } });
    };

    let currentConcurrent = 0;
    let maxObservedConcurrent = 0;
    const perChatOrder = new Map<string, number[]>();

    const bridge = new FeishuBridgeManager({
      getSecret: (id) => config.getConnectorSecret(id),
      saveSecret: (id, sec, actor) => config.setConnectorSecret(id, sec, actor),
      askAssistant: async (req) => {
        currentConcurrent += 1;
        if (currentConcurrent > maxObservedConcurrent) maxObservedConcurrent = currentConcurrent;
        const seqMatch = /seq=(\d+)/.exec(req.text);
        if (seqMatch) {
          const list = perChatOrder.get(req.chatId) ?? [];
          list.push(Number(seqMatch[1]));
          perChatOrder.set(req.chatId, list);
        }
        await new Promise((r) => setTimeout(r, 8 + (Number(seqMatch?.[1] ?? 0) % 5) * 3));
        currentConcurrent -= 1;
        return `ack:${req.text}`;
      },
      fetchImpl: mockFetch,
      reconnectBaseMs: 30,
    });

    try {
      // 1. Legacy connector without sealed secret -> must surface `needs_credentials` clearly.
      const legacyConn = {
        id: "conn_legacy",
        kind: "feishu" as const,
        label: "旧飞书",
        enabled: true,
        endpoint: "feishu://feishu/cli_aaaa1111bbbb2222",
      };
      const manualConn = {
        id: "conn_manual",
        kind: "feishu" as const,
        label: "手动飞书",
        enabled: true,
        region: "feishu" as const,
        endpoint: "feishu://feishu/cli_bbbb2222cccc3333",
      };
      config.setConnectorSecret(
        manualConn.id,
        { kind: "feishu", region: "feishu", appId: "cli_bbbb2222cccc3333", appSecret: "sec_manual_secret_99" },
        "tester",
      );
      config.apply({ rev: config.effective().view.rev, connectors: [legacyConn, manualConn] }, "tester");
      bridge.sync(config.effective().connectors);

      const legacyView = bridge.enrichConnector(legacyConn);
      assert.equal(legacyView.liveState, "needs_credentials");
      const legacyTest = await bridge.testConnector(legacyConn.id);
      assert.equal(legacyTest.ok, false);
      assert.match(legacyTest.message, /App Secret/);

      // 2. Wait for manual connector WS connect -> needs_pairing with code HP-XXXXXX.
      await waitFor(() => bridge.enrichConnector(manualConn).liveState === "needs_pairing");
      const pairingCode = bridge.enrichConnector(manualConn).pairingCode!;
      assert.match(pairingCode, /^HP-[2-9A-HJ-NP-Z]{6}$/);

      // Wrong message before pairing -> rate-limited hint, not paired.
      await bridge.handleFeishuEvent(manualConn.id, "im.message.receive_v1", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_manual_owner" } },
        message: {
          message_id: "om_pair_wrong",
          chat_id: "oc_pair",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "hello" }),
        },
      });
      assert.equal(bridge.enrichConnector(manualConn).ownerPaired, false);

      // Exact pairing code -> binds owner persistently and flips to connected!
      await bridge.handleFeishuEvent(manualConn.id, "im.message.receive_v1", {
        sender: { sender_type: "user", sender_id: { open_id: "ou_manual_owner" } },
        message: {
          message_id: "om_pair_ok",
          chat_id: "oc_pair",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: `  ${pairingCode.toLowerCase()} ` }),
        },
      });
      assert.equal(bridge.enrichConnector(manualConn).liveState, "connected");
      assert.equal(bridge.enrichConnector(manualConn).ownerPaired, true);
      assert.equal(config.getConnectorSecret(manualConn.id)?.ownerOpenId, "ou_manual_owner");

      // 3. Chaos burst: 60 legitimate turns across 12 chats (5 sequential turns each)
      //    + 40 duplicate message_id redeliveries + 20 unauthorized senders + mid-storm WS drop!
      const beforeReplies = replies.length;
      const firePromises: Promise<void>[] = [];
      for (let chatIdx = 0; chatIdx < 12; chatIdx += 1) {
        const chatId = `oc_chaos_${chatIdx}`;
        for (let seq = 0; seq < 5; seq += 1) {
          const messageId = `om_c_${chatIdx}_${seq}`;
          const ev = {
            sender: { sender_type: "user", sender_id: { open_id: "ou_manual_owner" } },
            message: {
              message_id: messageId,
              chat_id: chatId,
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: `chat=${chatIdx} seq=${seq}` }),
            },
          };
          firePromises.push(bridge.handleFeishuEvent(manualConn.id, "im.message.receive_v1", ev));
          // Inject duplicate redelivery for 40 of the 60 messages.
          if (chatIdx < 8) {
            firePromises.push(bridge.handleFeishuEvent(manualConn.id, "im.message.receive_v1", ev));
          }
        }
      }
      // 20 unauthorized messages (only 1 rate-limited notice per unique sender).
      for (let u = 0; u < 20; u += 1) {
        firePromises.push(
          bridge.handleFeishuEvent(manualConn.id, "im.message.receive_v1", {
            sender: { sender_type: "user", sender_id: { open_id: "ou_intruder_1" } },
            message: {
              message_id: `om_unauth_${u}`,
              chat_id: "oc_intruder",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "steal access" }),
            },
          }),
        );
      }
      // Drop live WebSocket mid-storm to verify clean auto-reconnect.
      sockets[0]?.terminate();
      await Promise.all(firePromises);

      // Wait for all 60 legitimate turns + 1 rate-limited unauthorized notice to finish, AND WS reconnect.
      await waitFor(
        () =>
          replies.filter((r) => r.messageId.startsWith("om_c_")).length === 60 &&
          sockets.length >= 2 &&
          bridge.enrichConnector(manualConn).liveState === "connected",
        8_000,
      );

      const chaosReplies = replies.slice(beforeReplies).filter((r) => r.messageId.startsWith("om_c_"));
      assert.equal(chaosReplies.length, 60, "must reply exactly once per unique legitimate message (zero duplicates)");
      assert.ok(maxObservedConcurrent <= 8, `global concurrency exceeded cap: ${maxObservedConcurrent}`);
      assert.ok(maxObservedConcurrent >= 2, "expected concurrent execution across distinct chats");

      // Every single chat must have preserved strict sequential order [0, 1, 2, 3, 4].
      for (let chatIdx = 0; chatIdx < 12; chatIdx += 1) {
        assert.deepEqual(perChatOrder.get(`oc_chaos_${chatIdx}`), [0, 1, 2, 3, 4]);
      }
      const unauthNotices = replies.filter((r) => r.messageId.startsWith("om_unauth_"));
      assert.equal(unauthNotices.length, 1, "unauthorized sender notice must be rate-limited to 1");
    } finally {
      bridge.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
