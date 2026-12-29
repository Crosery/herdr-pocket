import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  SOCIAL_PHONE_PROTOCOL_VERSION,
  SOCIAL_PHONE_SKIN_SCHEMA_VERSION,
  validateSocialPhoneSkinPackage,
  type ServerFrame,
  type SocialPhoneActivityEvent,
  type SocialPhoneStateResponse,
} from "@herdr-pocket/protocol";
import { SocialPhoneStore } from "../src/assistant/socialPhoneStore.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

async function apiJson(
  baseUrl: string,
  path: string,
  opts: { token: string; method?: string; body?: unknown },
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers: {
      authorization: `Bearer ${opts.token}`,
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("Deliverable B: Protocol Skin Schema & Strict SQLite Isolation Store", () => {
  test("validateSocialPhoneSkinPackage accepts pure-data skin and rejects CSS/script injection", () => {
    const valid = validateSocialPhoneSkinPackage({
      schemaVersion: SOCIAL_PHONE_SKIN_SCHEMA_VERSION,
      skinId: "sakura-glass",
      name: "樱粉玻璃",
      version: "1.0.0",
      palette: {
        bezelBg: "#1f1d24",
        bezelBorder: "rgba(255, 182, 193, 0.45)",
        screenBg: "#fff9fb",
        headerBg: "#ffffff",
        bubbleIncomingBg: "#f5eef1",
        bubbleIncomingFg: "#241d21",
        bubbleOutgoingBg: "#e11d48",
        bubbleOutgoingFg: "#ffffff",
        accent: "#e11d48",
        accentSoft: "rgba(225, 29, 72, 0.12)",
        muted: "#7a6f75",
      },
      geometry: { borderRadiusPx: 28, bezelWidthPx: 6, notchStyle: "island" },
      typography: { fontScale: 1.0, compactDensity: false },
    });
    assert.equal(valid.ok, true);

    const injected = validateSocialPhoneSkinPackage({
      schemaVersion: 1,
      skinId: "evil-skin",
      name: "Bad",
      version: "1.0.0",
      palette: {
        bezelBg: "url(javascript:alert(1))",
        bezelBorder: "#000",
        screenBg: "#fff",
        headerBg: "#fff",
        bubbleIncomingBg: "#eee",
        bubbleIncomingFg: "#000",
        bubbleOutgoingBg: "#000",
        bubbleOutgoingFg: "#fff",
        accent: "#f00",
        accentSoft: "#fee",
        muted: "#888",
      },
    });
    assert.equal(injected.ok, false);
  });

  test("SQLite isolation, pure-image attachments, unread vs status separation, and persistent takeover across reopen", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-sp-store-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sp = new SocialPhoneStore(store.database());
    t.after(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. Pure-image message (text === "") with attachment stored cleanly & isolated per (assistantId, bindingId, channel, roomId, threadId)
    const imgRec = sp.recordMessage({
      assistantId: "main",
      bindingId: "fb_main_1",
      connectorId: "conn_fs_1",
      channel: "feishu",
      roomId: "oc_group_alpha",
      externalThreadId: "omt_1",
      chatType: "group",
      title: "产品研发群",
      senderKind: "external",
      senderId: "ou_alice",
      senderName: "林晓",
      text: "",
      attachments: [
        { id: "img_1", kind: "image", mimeType: "image/png", fileKey: "img_v3_abc", width: 1280, height: 720 },
      ],
      externalMessageId: "om_img_001",
    });
    assert.equal(imgRec.message.text, "");
    assert.equal(imgRec.message.attachments?.length, 1);
    assert.equal(imgRec.thread.snippet, "[图片]");
    assert.equal(imgRec.thread.unreadCount, 1);
    assert.equal(imgRec.thread.status, "unreplied");

    // Same roomId under a DIFFERENT assistantId/bindingId is strictly isolated!
    const otherBotRec = sp.recordMessage({
      assistantId: "bot-ops",
      bindingId: "fb_ops_2",
      connectorId: "conn_fs_2",
      channel: "feishu",
      roomId: "oc_group_alpha",
      externalThreadId: "omt_1",
      chatType: "group",
      title: "产品研发群",
      senderKind: "external",
      senderName: "林晓",
      text: "另一个助理视角的群消息",
    });
    assert.notEqual(otherBotRec.thread.id, imgRec.thread.id);

    // 2. NEVER writes to assistant_items or assistant_memories!
    const mainItemsCount = (store.database().prepare("SELECT COUNT(*) AS n FROM assistant_items").get() as { n: number }).n;
    assert.equal(mainItemsCount, 0, "SocialPhoneStore must NEVER write into assistant_items");

    // 3. Clearing unread MUST NOT flip status from 'unreplied' to 'replied'!
    const readThread = sp.markThreadRead(imgRec.thread.id);
    assert.equal(readThread.unreadCount, 0);
    assert.equal(readThread.status, "unreplied", "unreadCount=0 must preserve unreplied status");

    // 4. Persistent takeover survives fresh store reopening on the same SQLite database
    const taken = sp.setTakeover(imgRec.thread.id, true, "主人");
    assert.equal(taken.takenOver, true);
    assert.equal(taken.status, "taken_over");

    const reopened = new SocialPhoneStore(store.database());
    assert.equal(reopened.isThreadTakenOver({ threadId: imgRec.thread.id }), true);
    assert.equal(reopened.getThread(imgRec.thread.id)?.takenOver, true);
  });
});

describe("Deliverable B: Real Relay HTTP Routes, Channel Delivery Receipts, Atomic Approvals & Live WS Push", () => {
  test("end-to-end state, real reply (sent/unverified/failed), takeover, idempotent unified approval, confirmed promote & live social_phone_event WS", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t074-sp-relay-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-secret-token",
      llm: async () => ({ model: "test", stopReason: "end_turn", content: [{ type: "text", text: "好的，收到。" }] }),
    });
    const port = await relay.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = "admin-secret-token";
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Connect a viewer WebSocket to assert REAL `social_phone_event` frames!
    const pairRes = await apiJson(baseUrl, "/v1/pair/codes", { token, body: { kind: "viewer" } });
    const claimRes = await apiJson(baseUrl, "/v1/pair", {
      token,
      body: { code: pairRes.json.code, name: "Test Desktop", kind: "viewer" },
    });
    const viewerToken = String(claimRes.json.token);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws`, { headers: { authorization: `Bearer ${viewerToken}` } });
    const receivedSocialEvents: SocialPhoneActivityEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as ServerFrame;
      if (frame.type === "social_phone_event") receivedSocialEvents.push(frame.event);
    });
    t.after(() => ws.close());

    // Create a REAL project bot and a REAL Feishu binding + feishu_pending_approvals ticket!
    const projBot = relay.assistant.projectBots.createBot({ name: "发布管家", repoPath: "/workspace/demo", specialty: "发布运维", color: "#f43f5e" });
    const binding = relay.feishuScenario.store.createBinding({
      authDomain: "local:feishu:t1",
      tenantKey: "t1",
      targetKind: "project",
      botId: projBot.projectId,
      botGenerationUid: relay.assistant.projectBots.store.collaboration.generation(projBot.projectId) ?? "gen-1",
      connectorId: "conn_feishu_ops",
      region: "feishu",
      appId: "cli_a1b2c3d4e5f6",
      feishuName: "发布管家机器人",
      feishuAvatarUrl: "https://pocket.example.com/avatar-ops.png",
      defaultScenario: "work_group_oncall",
      status: "active",
    });
    const pendingFeishuApproval = relay.feishuScenario.store.createPendingApproval({
      bindingId: binding.bindingId,
      roomId: "oc_release_room",
      targetMessageId: "om_src_99",
      actionKind: "group_reply_commitment",
      draftText: "今晚 22:00 安排灰度发布。",
      reason: "涉及发布承诺，需主人确认",
    });

    // Stub REAL bridge adapter methods cleanly on the relay's feishuBridge instance
    const realSends: Array<{ text: string; threadId?: string; replyToMessageId?: string }> = [];
    let sendMode: "ok" | "timeout" | "fail" = "ok";
    const feishuBridgeAny = (relay as unknown as {
      feishuBridge: { sendOutbound: (opts: { text: string; threadId?: string; replyToMessageId?: string }) => Promise<{ ok: boolean; externalMessageId?: string; error?: string }> };
    }).feishuBridge;
    feishuBridgeAny.sendOutbound = async (opts) => {
      realSends.push({ text: opts.text, threadId: opts.threadId, replyToMessageId: opts.replyToMessageId });
      if (sendMode === "timeout") {
        await delay(400);
        return { ok: true, externalMessageId: "om_late" };
      }
      if (sendMode === "fail") {
        return { ok: false, error: "feishu_rate_limited" };
      }
      return { ok: true, externalMessageId: `om_real_${realSends.length}` };
    };

    // 1. GET /v1/assistant/social-phone/state returns REAL roster, bindings, unified feishu_pending_approvals
    const state1 = await apiJson(baseUrl, "/v1/assistant/social-phone/state", { token: viewerToken });
    assert.equal(state1.status, 200);
    const body1 = state1.json as unknown as SocialPhoneStateResponse;
    assert.equal(body1.version, SOCIAL_PHONE_PROTOCOL_VERSION);
    assert.ok(body1.assistants.some((a) => a.id === "main"));
    assert.ok(body1.assistants.some((a) => a.id === projBot.projectId && a.name === "发布管家"));
    assert.ok(body1.accounts.some((acc) => acc.bindingId === binding.bindingId && acc.botName === "发布管家机器人"));
    assert.ok(body1.approvals.some((ap) => ap.approvalId === pendingFeishuApproval.approvalId && ap.source === "feishu_pending"));
    const targetThread = body1.threads.find((th) => th.roomId === "oc_release_room")!;
    assert.ok(targetThread, "Feishu pending approval must materialize its isolated thread");

    // 2. Approval version conflict (409) & idempotent single-send approve via REAL adapter
    const badVer = await apiJson(baseUrl, `/v1/assistant/social-phone/approvals/${pendingFeishuApproval.approvalId}`, {
      token: viewerToken,
      body: { action: "approve", version: 99 },
    });
    assert.equal(badVer.status, 409);
    assert.equal(realSends.length, 0);

    const [apRes1, apRes2] = await Promise.all([
      apiJson(baseUrl, `/v1/assistant/social-phone/approvals/${pendingFeishuApproval.approvalId}`, {
        token: viewerToken,
        body: { action: "edit_and_send", text: "今晚 22:30 安排灰度发布。", version: 1 },
      }),
      apiJson(baseUrl, `/v1/assistant/social-phone/approvals/${pendingFeishuApproval.approvalId}`, {
        token: viewerToken,
        body: { action: "edit_and_send", text: "今晚 22:30 安排灰度发布。", version: 1 },
      }),
    ]);
    assert.equal(realSends.length, 1, "single-send guarantee: concurrent approval calls MUST send at most once!");
    assert.equal(realSends[0]!.text, "今晚 22:30 安排灰度发布。");
    assert.ok([apRes1.status, apRes2.status].includes(200));
    const feishuRow = relay.feishuScenario.store.listPendingApprovals(binding.bindingId).find((a) => a.approvalId === pendingFeishuApproval.approvalId);
    assert.equal(feishuRow?.consumed, true, "upstream feishu_pending_approvals row must be marked consumed");

    // Replay after settlement is idempotent with 0 extra sends
    const apReplay = await apiJson(baseUrl, `/v1/assistant/social-phone/approvals/${pendingFeishuApproval.approvalId}`, {
      token: viewerToken,
      body: { action: "approve" },
    });
    assert.equal(apReplay.status, 200);
    assert.equal(apReplay.json.idempotent, true);
    assert.equal(realSends.length, 1);

    // 3. Expired approval returns HTTP 410 and sends nothing
    const expiredAp = relay.socialPhone.store.createApproval({
      bindingId: binding.bindingId,
      channel: "feishu",
      roomId: "oc_release_room",
      actionKind: "group_reply_commitment",
      draftText: "已过期草稿",
      reason: "测试过期",
      expiresAt: Date.now() - 10_000,
    });
    const expRes = await apiJson(baseUrl, `/v1/assistant/social-phone/approvals/${expiredAp.approvalId}`, {
      token: viewerToken,
      body: { action: "approve" },
    });
    assert.equal(expRes.status, 410);
    assert.equal(realSends.length, 1);

    // 4. Thread reply: REAL sent (200), REAL timeout -> unverified (202), REAL failure -> failed (502, never faked!)
    const encodedTid = encodeURIComponent(targetThread.id);
    sendMode = "ok";
    const repOk = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/reply`, {
      token: viewerToken,
      body: { text: "我来直接接手回复。" },
    });
    assert.equal(repOk.status, 200);
    assert.equal(repOk.json.deliveryState, "sent");
    assert.equal((repOk.json.thread as { takenOver: boolean }).takenOver, true);

    sendMode = "timeout";
    const repTimeout = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/reply`, {
      token: viewerToken,
      body: { text: "超时测试消息", timeoutMs: 80 },
    });
    assert.equal(repTimeout.status, 202);
    assert.equal(repTimeout.json.deliveryState, "unverified", "timeout MUST be recorded as unverified, never faked sent");

    sendMode = "fail";
    const msgCountBeforeFail = relay.socialPhone.store.getThread(targetThread.id)!.messages.length;
    const repFail = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/reply`, {
      token: viewerToken,
      body: { text: "失败测试消息" },
    });
    assert.equal(repFail.status, 502);
    assert.equal(repFail.json.deliveryState, "failed");
    assert.equal(relay.socialPhone.store.getThread(targetThread.id)!.messages.length, msgCountBeforeFail, "failed send must NOT fake a sent message bubble");

    // 5. Takeover pauses auto-reply on inbound bridge messages; toggling off resumes
    const pausedReply = await relay.socialPhone.handleBridgeInbound({
      channel: "feishu",
      connectorId: "conn_feishu_ops",
      bindingId: binding.bindingId,
      assistantId: projBot.projectId,
      roomId: "oc_release_room",
      chatType: "group",
      senderName: "测试同事",
      senderRole: "external",
      text: "请问现在可以发吗？",
      origin: { channel: "feishu", chatType: "group", threadId: "oc_release_room", sender: "测试同事" },
      isMentioned: true,
    });
    assert.equal(pausedReply, "", "taken-over thread MUST pause auto-reply");

    const takeOff = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/takeover`, {
      token: viewerToken,
      body: { takenOver: false },
    });
    assert.equal(takeOff.status, 200);
    assert.equal((takeOff.json.thread as { takenOver: boolean }).takenOver, false);

    // 6. Explicit owner-confirmed promotion ONLY appends the confirmed excerpt to main chat!
    const itemsBeforePromote = relay.assistant.state().items.length;
    const unconfirmedPromote = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/promote`, {
      token: viewerToken,
      body: { excerpt: "只带这一句", confirmed: false },
    });
    assert.equal(unconfirmedPromote.status, 400);
    assert.equal(relay.assistant.state().items.length, itemsBeforePromote);

    const confirmedPromote = await apiJson(baseUrl, `/v1/assistant/social-phone/threads/${encodedTid}/promote`, {
      token: viewerToken,
      body: { excerpt: "测试同事问：请问现在可以发吗？", note: "请帮我评估发布风险", confirmed: true },
    });
    assert.equal(confirmedPromote.status, 200);
    assert.equal(relay.assistant.state().items.length, itemsBeforePromote + 1);
    const promotedText = relay.assistant.state().items.at(-1)?.text ?? "";
    assert.match(promotedText, /请问现在可以发吗/);
    assert.doesNotMatch(promotedText, /超时测试消息/, "unselected isolated messages must NEVER leak into main chat");

    // 7. Live `social_phone_event` WS frames arrived with monotonic seq per opId!
    await delay(50);
    assert.ok(receivedSocialEvents.length >= 4, `expected live social_phone_event WS frames, got ${receivedSocialEvents.length}`);
    const phases = new Set(receivedSocialEvents.map((e) => e.phase));
    assert.ok(phases.has("sending") && phases.has("sent") && phases.has("unverified") && phases.has("failed") && phases.has("reading"));
    const byOp = new Map<string, number[]>();
    for (const ev of receivedSocialEvents) {
      const seqs = byOp.get(ev.opId) ?? [];
      seqs.push(ev.seq);
      byOp.set(ev.opId, seqs);
    }
    for (const [opId, seqs] of byOp) {
      for (let i = 1; i < seqs.length; i += 1) {
        assert.ok(seqs[i]! > seqs[i - 1]!, `seq must be strictly monotonic for opId=${opId}`);
      }
    }
  });
});
