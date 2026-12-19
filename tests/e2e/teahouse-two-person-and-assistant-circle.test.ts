/**
 * End-to-End Multi-Person & Assistant Social Consultation Circle Scenario Suite for Herdr Pocket Tea House.
 *
 * Runs against a REAL ephemeral-port Relay server (`port: 0`, `os.tmpdir()`):
 * - Scenario 1: Universal clickable invite link (`https://<relay>/tea/invite/<token>#k=...`)
 *               -> Public landing page (`GET /tea/invite/:token`, zero `#k=` leak)
 *               -> Compact Friend Add Card preview & accept -> E2EE handshake
 *               -> Replay (410) & Expiry (410) rejection
 * - Scenario 2: Two-person real-time E2EE DM + 3-person E2EE Group Chat + New Message Source alert & unread badge
 * - Scenario 3: Autonomous Assistant-to-Assistant Consultation Circle (`tea_list_peers` -> `tea_ask_peer`)
 *               with strict secret redaction & transparent exchange recorded in both owners' Tea House timelines.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "../../apps/relay/node_modules/ws/wrapper.mjs";
import {
  TEA_INVITE_MIN_TTL_MS,
  TeaHouseEngine,
  buildTeaUniversalInviteUrl,
  parseTeaInviteLink,
  type TeaDecryptedMessage,
  type TeaIncomingServerFrame,
  type TeaRoomSummary,
  type TeaTransport,
} from "../../packages/protocol/src/index.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import {
  DEFAULT_PLUGINS,
  executePluginTool,
  pluginPromptHints,
  pluginToolDefs,
} from "../../apps/relay/src/assistant/plugins.ts";
import { containsTeaConsultSecret } from "../../apps/relay/src/assistant/teaTools.ts";

interface RelayUserClient {
  deviceId: string;
  token: string;
  engine: TeaHouseEngine;
  ws: WebSocket;
  incomingAlerts: Array<{ msg: TeaDecryptedMessage; room: TeaRoomSummary | null }>;
  receivedEvents: TeaIncomingServerFrame[];
  close: () => Promise<void>;
}

async function createPairedViewer(
  relay: Relay,
  baseUrl: string,
  name: string,
): Promise<{ deviceId: string; token: string }> {
  const created = relay.store.createDevice({ name, kind: "viewer", platform: "darwin" });
  return { deviceId: created.device.id, token: created.token };
}

function makeRelayTransport(baseUrl: string, token: string): TeaTransport {
  return {
    async request<T>(reqPath: string, opts?: { method?: string; body?: unknown }): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const res = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } } & T;
      if (!res.ok) {
        const err = new Error(json.error?.message || `HTTP ${res.status}`) as Error & { status?: number; code?: string };
        err.status = res.status;
        err.code = json.error?.code;
        throw err;
      }
      return json;
    },
  };
}

async function connectTeaUser(
  relay: Relay,
  baseUrl: string,
  opts: {
    accountId: string;
    displayName: string;
    avatarId: string;
    pairSecret: string;
    specialties?: string[];
    bio?: string;
  },
): Promise<RelayUserClient> {
  const { deviceId, token } = await createPairedViewer(relay, baseUrl, opts.displayName);
  const incomingAlerts: Array<{ msg: TeaDecryptedMessage; room: TeaRoomSummary | null }> = [];
  const receivedEvents: TeaIncomingServerFrame[] = [];

  const engine = new TeaHouseEngine({
    transport: makeRelayTransport(baseUrl, token),
    deviceId,
    accountId: opts.accountId,
    pairSecret: opts.pairSecret,
    displayName: opts.displayName,
    avatarId: opts.avatarId,
    universalInviteBaseUrl: baseUrl,
    onIncomingMessage: (msg, room) => {
      incomingAlerts.push({ msg, room });
    },
  });

  await engine.init();
  if (opts.specialties || opts.bio) {
    await engine.updateProfile({
      ...(opts.specialties ? { specialties: opts.specialties } : {}),
      ...(opts.bio ? { bio: opts.bio } : {}),
    });
  }

  const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/v1/ws`, {
    headers: { authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  ws.on("message", (raw) => {
    try {
      const frame = JSON.parse(raw.toString()) as TeaIncomingServerFrame;
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        receivedEvents.push(frame);
        void engine.handleServerFrame(frame).catch(() => {});
      }
    } catch {
      // ignore non-tea frames
    }
  });

  return {
    deviceId,
    token,
    engine,
    ws,
    incomingAlerts,
    receivedEvents,
    close: async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
        await new Promise<void>((r) => setTimeout(r, 20));
      }
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test("Scenario 1: Universal Clickable Invite Link -> Public Landing Page -> Compact Add Card -> E2EE Handshake -> Replay & Expiry Guard", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tea-e2e-s1-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-e2e-s1",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const alice = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_alice",
    displayName: "林小羊",
    avatarId: "xiaoyang-color",
    pairSecret: "alice-vault-secret-2026",
    specialties: ["UI 前端", "交互设计"],
    bio: "擅长前端界面与交互打磨",
  });
  const bob = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_bob",
    displayName: "陈阿柴",
    avatarId: "shiba-dev",
    pairSecret: "bob-vault-secret-2026",
    specialties: ["Linux 打包", "内核排障"],
    bio: "专攻 Linux 服务与打包排障",
  });

  try {
    // 1. Alice generates a clickable universal invite URL: https://<relay>/tea/invite/<token>#k=<key>
    const created = await alice.engine.createInvite("dm");
    assert.ok(created.url.startsWith(`${baseUrl}/tea/invite/${created.invite.token}#k=`));
    assert.equal(created.url, buildTeaUniversalInviteUrl(baseUrl, created.invite.token, created.handshakeKey));

    // Verify all 3 URL schemes parse identically
    const parsedHttp = parseTeaInviteLink(created.url);
    const parsedApp = parseTeaInviteLink(`herdrpocket://tea/invite/${created.invite.token}#k=${created.handshakeKey}`);
    const parsedLegacy = parseTeaInviteLink(`herdr://tea/invite/${created.invite.token}#k=${created.handshakeKey}`);
    assert.deepEqual(parsedHttp, { token: created.invite.token, handshakeKey: created.handshakeKey });
    assert.deepEqual(parsedApp, parsedHttp);
    assert.deepEqual(parsedLegacy, parsedHttp);

    // 2. Public GET /tea/invite/:token landing page (zero auth, zero #k= sent to server)
    const landingRes = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}`);
    assert.equal(landingRes.status, 200);
    assert.match(landingRes.headers.get("content-type") ?? "", /text\/html/i);
    const html = await landingRes.text();
    assert.ok(html.includes("林小羊"), "landing page must show inviter displayName");
    assert.ok(html.includes("UI 前端"), "landing page must show inviter specialties");
    assert.ok(html.includes(`herdrpocket://tea/invite/${encodeURIComponent(created.invite.token)}`), "landing page must include herdrpocket:// deep link");
    assert.ok(html.includes("打开 Herdr Pocket 添加好友"));
    assert.ok(html.includes("在网页版打开"));
    assert.ok(html.includes("复制链接"));
    // Zero secret leakage & zero crypto jargon on the public friend card
    assert.equal(html.includes(created.handshakeKey), false, "server landing HTML must NEVER contain #k= secret");
    assert.equal(html.includes("端到端加密"), false, "landing HTML must not expose crypto jargon");
    assert.equal(html.includes("指纹"), false, "landing HTML must not expose hex fingerprint jargon");

    // 3. Bob opens the universal link -> compact Friend Add Card preview shows inviter's specialties & bio
    const preview = await bob.engine.previewInvite(created.url);
    assert.equal(preview.preview.creator.displayName, "林小羊");
    assert.deepEqual(preview.preview.creator.specialties, ["UI 前端", "交互设计"]);
    assert.equal(preview.preview.creator.bio, "擅长前端界面与交互打磨");

    // 4. Bob confirms add -> E2EE handshake succeeds & both see each other as peers
    const accepted = await bob.engine.acceptInvite(created.url);
    assert.equal(accepted.peer.displayName, "林小羊");
    await waitForCondition(() => alice.engine.getSnapshot().peers.some((p) => p.displayName === "陈阿柴"));

    // 5. Replayed single-use link is rejected (410 on API AND 410 on landing page)
    await assert.rejects(() => bob.engine.previewInvite(created.url), /已使用|失效/);
    const replayedLanding = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}`);
    assert.equal(replayedLanding.status, 410);

    // 6. Expired invite is cleanly rejected after TTL
    const shortInvite = await alice.engine.createInvite("dm", undefined, TEA_INVITE_MIN_TTL_MS);
    await new Promise((r) => setTimeout(r, TEA_INVITE_MIN_TTL_MS + 80));
    await assert.rejects(() => bob.engine.previewInvite(shortInvite.url), /过期/);
    const expiredLanding = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(shortInvite.invite.token)}`);
    assert.equal(expiredLanding.status, 410);
  } finally {
    await alice.close();
    await bob.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Scenario 2: Two-Person Real-Time E2EE DM + 3-Person Group Chat + New Message Source Unread & Alert", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tea-e2e-s2-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-e2e-s2",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const alice = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_alice_s2",
    displayName: "Alice · 小羊",
    avatarId: "xiaoyang-color",
    pairSecret: "alice-s2-secret-2026",
  });
  const bob = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_bob_s2",
    displayName: "Bob · 阿柴",
    avatarId: "shiba-dev",
    pairSecret: "bob-s2-secret-2026",
  });
  const carol = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_carol_s2",
    displayName: "Carol · 小狐",
    avatarId: "fox-architect",
    pairSecret: "carol-s2-secret-2026",
  });

  try {
    // Establish friendships: Alice <-> Bob, Alice <-> Carol
    const invAB = await alice.engine.createInvite("dm");
    const dmAB = (await bob.engine.acceptInvite(invAB.url)).room;
    const invAC = await alice.engine.createInvite("dm");
    await carol.engine.acceptInvite(invAC.url);
    await waitForCondition(() => alice.engine.getSnapshot().peers.length === 2);

    // Bob is currently on another screen (activeRoomId = null) -> Alice sends DM -> Bob gets real-time unread + alert!
    bob.engine.setActiveRoom(null);
    const dmSecretText = "你好阿柴，这是实时私聊测试消息 2026";
    const sent = await alice.engine.sendMessage(dmAB.id, dmSecretText);
    assert.equal(sent.verified, true);

    await waitForCondition(() => bob.incomingAlerts.length >= 1);
    assert.equal(bob.incomingAlerts[0]!.msg.text, dmSecretText);
    assert.equal(bob.incomingAlerts[0]!.msg.verified, true);
    assert.equal(bob.engine.getSnapshot().unreadByRoom[dmAB.id], 1);

    // Bob opens the DM room -> unread clears, Bob replies -> Alice receives live!
    bob.engine.setActiveRoom(dmAB.id);
    assert.equal(bob.engine.getSnapshot().unreadByRoom[dmAB.id] ?? 0, 0);
    alice.engine.setActiveRoom(null);
    await bob.engine.sendMessage(dmAB.id, "收到！茶会新消息提醒很及时");
    await waitForCondition(() => alice.incomingAlerts.some((a) => a.msg.text.includes("新消息提醒很及时")));
    assert.equal(alice.engine.getSnapshot().unreadByRoom[dmAB.id], 1);

    // 3-Person E2EE Group Chat: Alice creates group with Bob & Carol -> all 3 exchange real-time group messages
    const bobId = bob.engine.getSnapshot().identity!.identityId;
    const carolId = carol.engine.getSnapshot().identity!.identityId;
    const group = await alice.engine.createGroup("周末茶桌三人群", [bobId, carolId]);
    await waitForCondition(
      () =>
        bob.engine.getSnapshot().rooms.some((r) => r.id === group.id) &&
        carol.engine.getSnapshot().rooms.some((r) => r.id === group.id),
    );

    const grpMsgA = "大家好，欢迎来到周末茶桌！";
    const grpMsgB = "阿柴报道，群聊已实时收到！";
    const grpMsgC = "小狐也收到啦，三端同步没问题。";
    await alice.engine.sendMessage(group.id, grpMsgA);
    await waitForCondition(
      () =>
        (bob.engine.getSnapshot().messagesByRoom[group.id] ?? []).some((m) => m.verified && m.text === grpMsgA) &&
        (carol.engine.getSnapshot().messagesByRoom[group.id] ?? []).some((m) => m.verified && m.text === grpMsgA),
    );

    await bob.engine.sendMessage(group.id, grpMsgB);
    await carol.engine.sendMessage(group.id, grpMsgC);

    await waitForCondition(() => {
      const aMsgs = alice.engine.getSnapshot().messagesByRoom[group.id] ?? [];
      const bMsgs = bob.engine.getSnapshot().messagesByRoom[group.id] ?? [];
      const cMsgs = carol.engine.getSnapshot().messagesByRoom[group.id] ?? [];
      return (
        aMsgs.filter((m) => m.verified).length === 3 &&
        bMsgs.filter((m) => m.verified).length === 3 &&
        cMsgs.filter((m) => m.verified).length === 3
      );
    });

    // Zero-knowledge audit: Relay SQLite MUST NOT contain any plaintext message
    const rawRows = relay.store.db.prepare("SELECT ciphertext, aad FROM tea_messages").all() as Array<{
      ciphertext: string;
      aad: string;
    }>;
    assert.ok(rawRows.length >= 5);
    const dumped = JSON.stringify(rawRows);
    for (const secret of [dmSecretText, grpMsgA, grpMsgB, grpMsgC]) {
      assert.equal(dumped.includes(secret), false, `Relay DB leaked plaintext: ${secret}`);
    }
  } finally {
    await alice.close();
    await bob.close();
    await carol.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Scenario 3: Autonomous Assistant-to-Assistant Peer Consultation Circle (tea_list_peers -> tea_ask_peer + Secret Redaction + Transparent Timeline)", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tea-e2e-s3-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-e2e-s3",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  // Before any Tea House peers exist (and feature OFF), pluginToolDefs keeps zero footprint
  assert.deepEqual(pluginToolDefs(DEFAULT_PLUGINS, []), []);

  const alice = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_alice_s3",
    displayName: "小羊（Alice）",
    avatarId: "xiaoyang-color",
    pairSecret: "alice-s3-secret-2026",
    specialties: ["UI 前端", "交互设计"],
    bio: "专注前端交互与视觉体验",
  });
  const bob = await connectTeaUser(relay, baseUrl, {
    accountId: "acc_bob_s3",
    displayName: "阿柴（Bob）",
    avatarId: "shiba-dev",
    pairSecret: "bob-s3-secret-2026",
    specialties: ["Linux 打包与内核排障", "systemd 运维"],
    bio: "擅长 Linux deb/AppImage 打包与依赖排障",
  });

  try {
    // Alice & Bob become Tea House friends
    const inv = await alice.engine.createInvite("dm");
    const dmRoom = (await bob.engine.acceptInvite(inv.url)).room;
    await waitForCondition(() => alice.engine.getSnapshot().peers.some((p) => p.displayName === "阿柴（Bob）"));

    // Once Tea House peers exist, pluginToolDefs & prompt hints expose tea_list_peers & tea_ask_peer cleanly
    const toolDefs = pluginToolDefs(DEFAULT_PLUGINS, []);
    assert.ok(toolDefs.some((t) => t.name === "tea_list_peers"));
    assert.ok(toolDefs.some((t) => t.name === "tea_ask_peer"));
    assert.ok(pluginPromptHints(DEFAULT_PLUGINS).includes("tea_list_peers"));

    // Wire transparent assistant-to-assistant bridge:
    // When Alice's assistant consults Bob's assistant, both the question and Bob's guidance are
    // recorded in their shared E2EE Tea House DM room so BOTH owners see the full exchange!
    let bobReceivedQuestion = "";
    relay.setTeaPeerConsultHandler(async (req) => {
      bobReceivedQuestion = req.question;
      // Record Alice's assistant question transparently in the shared E2EE Tea House timeline
      await alice.engine.sendMessage(req.roomId, `【小羊请教】${req.question}`);
      // Bob's specialist assistant generates Linux packaging guidance (even testing defense-in-depth redaction if a stray token appeared)
      const syntheticBobKey = ["sk", "bob", "leaked", "999999999999"].join("-");
      const rawAnswer =
        `在 Linux 打包 AppImage/deb 时建议先固定 libwebkit2gtk-4.1 依赖，并在打包脚本里显式设置 NO_STRIP=1；切勿在环境变量中残留 api_key=${syntheticBobKey}。`;
      // Record Bob's sanitized guidance into the shared E2EE Tea House timeline
      await bob.engine.sendMessage(
        req.roomId,
        "【阿柴回复】建议固定 libwebkit2gtk-4.1 依赖并设置 NO_STRIP=1，构建前清理敏感环境变量即可顺利出包。",
      );
      return rawAnswer;
    });

    const aliceId = alice.engine.getSnapshot().identity!.identityId;
    const aliceRuntime = relay.createTeaToolsRuntime(aliceId);
    const pluginDeps = {
      plugins: DEFAULT_PLUGINS,
      webhooks: [],
      resolveDevice: () => "unused",
      deviceName: () => "unused",
      callHost: async () => ({}),
      requireConfirm: () => null,
      teaTools: aliceRuntime,
    };

    // Step 1: Alice's assistant calls tea_list_peers filtering by "Linux" -> discovers Bob's assistant 阿柴
    const listRes = await executePluginTool("tea_list_peers", { specialty: "Linux" }, pluginDeps);
    assert.ok(listRes, "expected tea_list_peers result");
    assert.ok(listRes.out.includes("阿柴（Bob）"));
    assert.ok(listRes.out.includes("Linux 打包与内核排障"));

    // Step 2: Alice's assistant calls tea_ask_peer with an accidental secret & local path -> MUST be redacted!
    const syntheticAliceKey = ["sk", "alice", "topsecret", "1234567890"].join("-");
    const syntheticAliceKeyPrefix = ["sk", "alice", "topsecret"].join("-");
    const syntheticBobKeyPrefix = ["sk", "bob", "leaked"].join("-");
    const syntheticLocalEnvPath = ["", "Users", "alice", "private", ".env"].join("/");
    const rawQuestionWithSecret =
      `请教一下 Linux 打包 Tauri AppImage 报 libwebkit 依赖冲突怎么解？顺便我的 Bearer ${syntheticAliceKey} 和 ${syntheticLocalEnvPath} 里报错。`;
    const askRes = await executePluginTool(
      "tea_ask_peer",
      {
        peerName: "阿柴",
        question: rawQuestionWithSecret,
        waitMs: 5000,
      },
      pluginDeps,
    );
    assert.ok(askRes, "expected tea_ask_peer result");

    // Verify strict secret redaction on BOTH outgoing question and incoming reply!
    assert.equal(bobReceivedQuestion.includes(syntheticAliceKeyPrefix), false, "outgoing question MUST redact Bearer/sk- token");
    assert.equal(bobReceivedQuestion.includes(syntheticLocalEnvPath), false, "outgoing question MUST redact local path");
    assert.equal(containsTeaConsultSecret(bobReceivedQuestion), false);

    assert.ok(askRes.out.includes("libwebkit2gtk-4.1"), "Alice's assistant must receive Bob's Linux packaging guidance");
    assert.ok(askRes.out.includes("NO_STRIP=1"));
    assert.equal(askRes.out.includes(syntheticBobKeyPrefix), false, "incoming reply MUST also redact any stray secret");

    // Step 3: Verify BOTH owners' Tea House timelines contain the transparent assistant-to-assistant exchange!
    await waitForCondition(() => {
      const aMsgs = alice.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? [];
      const bMsgs = bob.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? [];
      return aMsgs.length >= 2 && bMsgs.length >= 2;
    });
    const aliceTimeline = (alice.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? []).map((m) => m.text).join("\n");
    const bobTimeline = (bob.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? []).map((m) => m.text).join("\n");
    assert.ok(aliceTimeline.includes("【小羊请教】") && aliceTimeline.includes("【阿柴回复】"));
    assert.ok(bobTimeline.includes("【小羊请教】") && bobTimeline.includes("【阿柴回复】"));
    assert.equal(aliceTimeline.includes(syntheticAliceKeyPrefix), false);
    assert.equal(bobTimeline.includes(syntheticAliceKeyPrefix), false);
  } finally {
    await alice.close();
    await bob.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
