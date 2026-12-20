/**
 * Wave 2 Module #1 — Tea Circle v2 Real End-to-End Scenario Suite (S1 ~ S5).
 *
 * Runs against REAL ephemeral-port Relay servers (`port: 0`, `os.tmpdir()`) using Node's
 * built-in global `WebSocket` (zero mocked transports, zero hardcoded local paths or ports):
 * - S1: Universal invite link -> monochrome hairline landing page + real pure-white animated WebP avatar
 *       -> deep-link confirm friend card -> real-time mutual add -> replay & expiry rejection
 * - S2: Dual-person + multi-device real-time messaging, incoming source alert & unread count, zero plaintext in Relay DB
 * - S3: Personal Assistant A autonomously queries `tea_list_peers` by specialty and consults Assistant B via `tea_ask_peer` with strict secret scrubbing
 * - S4: Dual-assistant collaboration records transparently visible in both owners' timelines + 3-person group chat sync & leave/rejoin epoch isolation
 * - S5: Offline disconnect/reconnect `sinceSeq` catch-up + duplicate `msgId` idempotency + bidirectional friend removal (`removePeer`) & post-unlink access denial
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TEA_INVITE_MIN_TTL_MS,
  TeaHouseEngine,
  buildTeaUniversalInviteUrl,
  generateTeaMessageId,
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

interface LiveTeaClient {
  deviceId: string;
  token: string;
  engine: TeaHouseEngine;
  ws: WebSocket | null;
  incomingAlerts: Array<{ msg: TeaDecryptedMessage; room: TeaRoomSummary | null }>;
  receivedEvents: TeaIncomingServerFrame[];
  disconnect: () => Promise<void>;
  reconnect: () => Promise<void>;
  close: () => Promise<void>;
}

function createRelayTransport(baseUrl: string, token: string): TeaTransport {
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

async function openGlobalWs(
  baseUrl: string,
  token: string,
  onFrame: (frame: TeaIncomingServerFrame) => void,
): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/v1/ws?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket connect timeout")), 5_000);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("WebSocket connect failed"));
      },
      { once: true },
    );
  });
  ws.addEventListener("message", (ev) => {
    try {
      const frame = JSON.parse(String(ev.data)) as TeaIncomingServerFrame;
      if (frame.type === "tea_message" || frame.type === "tea_room_update" || frame.type === "tea_event") {
        onFrame(frame);
      }
    } catch {
      // ignore non-tea frames
    }
  });
  return ws;
}

async function connectClient(
  relay: Relay,
  baseUrl: string,
  opts: {
    accountId: string;
    deviceName: string;
    displayName?: string;
    avatarId?: string;
    pairSecret: string;
    specialties?: string[];
    bio?: string;
  },
): Promise<LiveTeaClient> {
  const created = relay.store.createDevice({ name: opts.deviceName, kind: "viewer", platform: "darwin" });
  const deviceId = created.device.id;
  const token = created.token;
  const incomingAlerts: Array<{ msg: TeaDecryptedMessage; room: TeaRoomSummary | null }> = [];
  const receivedEvents: TeaIncomingServerFrame[] = [];

  const engine = new TeaHouseEngine({
    transport: createRelayTransport(baseUrl, token),
    deviceId,
    accountId: opts.accountId,
    pairSecret: opts.pairSecret,
    ...(opts.displayName ? { displayName: opts.displayName } : {}),
    ...(opts.avatarId ? { avatarId: opts.avatarId } : {}),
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

  const handleFrame = (frame: TeaIncomingServerFrame) => {
    receivedEvents.push(frame);
    void engine.handleServerFrame(frame).catch(() => {});
  };

  let ws: WebSocket | null = await openGlobalWs(baseUrl, token, handleFrame);

  const disconnect = async () => {
    if (!ws) return;
    const cur = ws;
    ws = null;
    if (cur.readyState === WebSocket.OPEN || cur.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 400);
        cur.addEventListener(
          "close",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        cur.close();
      });
    }
  };

  const reconnect = async () => {
    await disconnect();
    ws = await openGlobalWs(baseUrl, token, handleFrame);
    await engine.syncAll();
  };

  return {
    deviceId,
    token,
    engine,
    get ws() {
      return ws;
    },
    incomingAlerts,
    receivedEvents,
    disconnect,
    reconnect,
    close: disconnect,
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test("S1: Universal Invite Link -> Monochrome Hairline Landing + Real Animated WebP Avatar -> Deep-Link Confirm Card -> Mutual Add & Guards", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-s1-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-tc-v2-s1",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const alice = await connectClient(relay, baseUrl, {
    accountId: "acc_s1_alice",
    deviceName: "Alice-Desktop",
    displayName: "小羊",
    avatarId: "xiaoyang-color",
    pairSecret: "s1-alice-vault-secret-9999",
    specialties: ["前端架构", "排障调试", "跨端同步"],
    bio: "确认后，你们和各自的助理都可以在茶话会里即时互通",
  });
  const bob = await connectClient(relay, baseUrl, {
    accountId: "acc_s1_bob",
    deviceName: "Bob-Mobile",
    displayName: "柴犬",
    avatarId: "shiba-dev",
    pairSecret: "s1-bob-vault-secret-9999",
    specialties: ["Rust", "性能优化"],
    bio: "专注底层与性能排查",
  });

  try {
    // 1. Alice generates universal clickable invite link
    const created = await alice.engine.createInvite("dm");
    assert.equal(created.url, buildTeaUniversalInviteUrl(baseUrl, created.invite.token, created.handshakeKey));
    const parsed = parseTeaInviteLink(created.url);
    assert.deepEqual(parsed, { token: created.invite.token, handshakeKey: created.handshakeKey });

    // 2. Public GET /tea/invite/:token landing page matches monochrome minimal hairline spec
    const landingRes = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}`);
    assert.equal(landingRes.status, 200);
    const html = await landingRes.text();

    // Clean copy & ZERO awkward copy / technical jargon / pink gradients
    assert.ok(html.includes("小羊 邀请你加入茶话会"));
    assert.ok(html.includes("前端架构"));
    assert.ok(html.includes("排障调试"));
    assert.ok(html.includes(`herdrpocket://tea/invite/${encodeURIComponent(created.invite.token)}`));
    assert.ok(html.includes('id="btn-open-app"'));
    assert.ok(html.includes('id="btn-copy-link"'));
    assert.ok(html.includes('id="btn-avatar-pulse"'));
    assert.ok(html.includes("prefers-color-scheme: dark"));
    assert.ok(html.includes("prefers-reduced-motion: reduce"));
    assert.ok(html.includes("data-app-focused"));
    assert.equal(html.includes(created.handshakeKey), false, "Landing HTML must NEVER leak #k= handshake key");

    for (const forbidden of [
      "喝一杯茶",
      "喝杯茶",
      "喝茶",
      "茶友",
      "茶桌",
      "端到端加密",
      "指纹",
      "#db2777",
      "#f43f5e",
      "#f472b6",
      "#a78bfa",
      "linear-gradient",
      "conic-gradient",
    ]) {
      assert.equal(html.includes(forbidden), false, `Landing HTML must not contain forbidden token: ${forbidden}`);
    }

    // 3. Real pure-white animated WebP avatar asset served cleanly by Relay
    const avRes = await fetch(`${baseUrl}/tea/avatar/xiaoyang-live`);
    assert.equal(avRes.status, 200);
    assert.equal(avRes.headers.get("content-type"), "image/webp");
    const avBuf = Buffer.from(await avRes.arrayBuffer());
    assert.equal(avBuf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(avBuf.subarray(8, 12).toString("ascii"), "WEBP");
    assert.equal(avBuf.includes(Buffer.from("ANIM")), true, "Default landing avatar must be real animated WebP");

    // Traversal & prototype-chain attempts on /tea/avatar/* MUST return clean 404 (NEVER 500)
    for (const badSlug of [
      "constructor",
      "__proto__",
      "toString",
      "valueOf",
      "..%2F..%2Fpackage.json",
    ]) {
      const badAvRes = await fetch(`${baseUrl}/tea/avatar/${badSlug}`);
      assert.equal(badAvRes.status, 404, `GET /tea/avatar/${badSlug} must return 404, got ${badAvRes.status}`);
    }

    // Trailing-slash landing pages (`/tea/invite/:token/` and `//`) resolve avatar URL cleanly to HTTP 200 WebP
    for (const trailingSuffix of ["/", "//"]) {
      const trailingUrl = `${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}${trailingSuffix}`;
      const trailingRes = await fetch(trailingUrl);
      assert.equal(trailingRes.status, 200);
      const trailingHtml = await trailingRes.text();
      const imgSrcMatch = /<img\s+src="([^"]+)"/.exec(trailingHtml);
      assert.ok(imgSrcMatch?.[1], `Expected <img src> in ${trailingUrl}`);
      const resolvedAvatarUrl = new URL(imgSrcMatch[1], trailingUrl).toString();
      const resolvedAvRes = await fetch(resolvedAvatarUrl);
      assert.equal(resolvedAvRes.status, 200, `Resolved avatar ${resolvedAvatarUrl} from ${trailingUrl} must be 200`);
      assert.equal(resolvedAvRes.headers.get("content-type"), "image/webp");
    }

    // P0-1 XSS regression: trustProxy Relay MUST ignore malicious x-forwarded-proto and escape inline JSON `<`/`>`
    const xssTmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-xss-"));
    const proxyRelay = new Relay({
      dbPath: path.join(xssTmpDir, "relay.db"),
      adminToken: "admin-tc-v2-xss",
      trustProxy: true,
      log: () => {},
      releasePollIntervalMs: 0,
    });
    try {
      const proxyPort = await proxyRelay.listen(0, "127.0.0.1");
      const proxyBase = `http://127.0.0.1:${proxyPort}`;
      const proxyAlice = await connectClient(proxyRelay, proxyBase, {
        accountId: "acc_xss_alice",
        deviceName: "XSS-Desktop",
        displayName: "安全测试</script><script>window.__nameXss=1</script>",
        pairSecret: "xss-alice-secret-9999",
      });
      try {
        const proxyInv = await proxyAlice.engine.createInvite("dm");
        const maliciousRes = await fetch(`${proxyBase}/tea/invite/${encodeURIComponent(proxyInv.invite.token)}`, {
          headers: {
            "x-forwarded-proto": "http://evil</script><script>window.__qaXss=1</script>",
          },
        });
        assert.equal(maliciousRes.status, 200);
        const maliciousHtml = await maliciousRes.text();
        assert.equal(maliciousHtml.includes("window.__qaXss"), false, "Malicious x-forwarded-proto must never appear in HTML");
        assert.equal(maliciousHtml.includes("</script><script>"), false, "Inline script must never allow </script> breakout");
        const scriptBlocks = [...maliciousHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        assert.equal(scriptBlocks.length, 1, "Landing page must contain strictly 1 inline <script> block");
        assert.equal(/<\/script/i.test(scriptBlocks[0]![1]!), false, "Inline script must never contain raw </script");
        assert.ok(
          scriptBlocks[0]![1]!.includes(`var webLink = "http://127.0.0.1:${proxyPort}/?teaInvite=`),
          "Invalid x-forwarded-proto must fall back cleanly to http://",
        );

        const validHttpsRes = await fetch(`${proxyBase}/tea/invite/${encodeURIComponent(proxyInv.invite.token)}`, {
          headers: { "x-forwarded-proto": "https, http" },
        });
        assert.equal(validHttpsRes.status, 200);
        const validHttpsHtml = await validHttpsRes.text();
        assert.ok(validHttpsHtml.includes(`"https://127.0.0.1:${proxyPort}/?teaInvite=`));
      } finally {
        await proxyAlice.close();
      }
    } finally {
      await proxyRelay.close();
      rmSync(xssTmpDir, { recursive: true, force: true });
    }

    // Defense-in-depth: even if publicUrl itself contains `</script>`, inline JSON escaping prevents breakout
    const jsonEscTmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-jsonesc-"));
    const jsonEscRelay = new Relay({
      dbPath: path.join(jsonEscTmpDir, "relay.db"),
      adminToken: "admin-tc-v2-jsonesc",
      publicUrl: "https://pocket.example.com/a</script><script>window.__pubXss=1</script>&x=1",
      log: () => {},
      releasePollIntervalMs: 0,
    });
    try {
      const escPort = await jsonEscRelay.listen(0, "127.0.0.1");
      const escBase = `http://127.0.0.1:${escPort}`;
      const escAlice = await connectClient(jsonEscRelay, escBase, {
        accountId: "acc_esc_alice",
        deviceName: "Esc-Desktop",
        displayName: "转义校验",
        pairSecret: "esc-alice-secret-9999",
      });
      try {
        const escInv = await escAlice.engine.createInvite("dm");
        const escRes = await fetch(`${escBase}/tea/invite/${encodeURIComponent(escInv.invite.token)}`);
        assert.equal(escRes.status, 200);
        const escHtml = await escRes.text();
        const escScripts = [...escHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        assert.equal(escScripts.length, 1, "Escaped publicUrl must still produce strictly 1 <script> block");
        assert.equal(escHtml.includes("</script><script>"), false, "Inline JSON must never allow </script><script>");
        assert.ok(escScripts[0]![1]!.includes("\\u003c/script\\u003e"), "Inline JSON must unicode-escape < and >");
        assert.ok(escScripts[0]![1]!.includes("\\u0026x=1"), "Inline JSON must unicode-escape &");
      } finally {
        await escAlice.close();
      }
    } finally {
      await jsonEscRelay.close();
      rmSync(jsonEscTmpDir, { recursive: true, force: true });
    }

    // 4. Bob opens deep link -> previews inviter card -> accepts -> both peer rosters update live
    const deepUrl = `herdrpocket://tea/invite/${created.invite.token}#k=${created.handshakeKey}`;
    const preview = await bob.engine.previewInvite(deepUrl);
    assert.equal(preview.preview.creator.displayName, "小羊");
    assert.deepEqual(preview.preview.creator.specialties, ["前端架构", "排障调试", "跨端同步"]);

    const accepted = await bob.engine.acceptInvite(deepUrl);
    assert.equal(accepted.peer.displayName, "小羊");
    await waitFor(
      () =>
        alice.engine.getSnapshot().peers.some((p) => p.displayName === "柴犬") &&
        bob.engine.getSnapshot().peers.some((p) => p.displayName === "小羊"),
      "both Alice and Bob show each other in friend list",
    );

    // 5. Replay & expiry both return 410 and error landing page is also monochrome (zero #db2777)
    const replayRes = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}`);
    assert.equal(replayRes.status, 410);
    const replayHtml = await replayRes.text();
    assert.equal(replayHtml.includes("#db2777"), false, "Error landing page must be monochrome (zero pink)");

    const shortInv = await alice.engine.createInvite("dm", undefined, TEA_INVITE_MIN_TTL_MS);
    await new Promise((r) => setTimeout(r, TEA_INVITE_MIN_TTL_MS + 100));
    const expiredRes = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(shortInv.invite.token)}`);
    assert.equal(expiredRes.status, 410);
  } finally {
    await alice.close();
    await bob.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("S2: Dual-Person Multi-Device Real-Time Messaging + Immediate Incoming Alert Source + Zero Plaintext in Relay DB", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-s2-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-tc-v2-s2",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const bobVaultKey = "s2-bob-shared-vault-secret-2026";
  const alice = await connectClient(relay, baseUrl, {
    accountId: "acc_s2_alice",
    deviceName: "Alice-Desktop",
    displayName: "Alice",
    avatarId: "xiaoyang-color",
    pairSecret: "s2-alice-vault-secret-2026",
  });
  const bobDesktop = await connectClient(relay, baseUrl, {
    accountId: "acc_s2_bob",
    deviceName: "Bob-Desktop",
    displayName: "Bob",
    avatarId: "shiba-dev",
    pairSecret: bobVaultKey,
  });
  // Bob's second device (Mobile) shares the same accountId + vault secret
  const bobMobile = await connectClient(relay, baseUrl, {
    accountId: "acc_s2_bob",
    deviceName: "Bob-Mobile",
    pairSecret: bobVaultKey,
  });

  try {
    assert.equal(
      bobDesktop.engine.getSnapshot().identity?.identityId,
      bobMobile.engine.getSnapshot().identity?.identityId,
      "Bob desktop & mobile must share identical Tea Circle identity via vault sync",
    );

    const inv = await alice.engine.createInvite("dm");
    const dmRoom = (await bobDesktop.engine.acceptInvite(inv.url)).room;
    await waitFor(
      () =>
        alice.engine.getSnapshot().rooms.some((r) => r.id === dmRoom.id) &&
        bobMobile.engine.getSnapshot().rooms.some((r) => r.id === dmRoom.id),
      "all devices sync new DM room",
    );

    // Bob is viewing another tab -> Alice sends two messages -> BOTH Bob Desktop & Bob Mobile receive live alerts + exact unread=2
    bobDesktop.engine.setActiveRoom(null);
    bobMobile.engine.setActiveRoom(null);

    const m1 = "你好 Bob，发版前请确认一下 Linux 打包脚本";
    const m2 = "另外我们把新方案同步到了茶话会";
    await alice.engine.sendMessage(dmRoom.id, m1);
    await alice.engine.sendMessage(dmRoom.id, m2);

    await waitFor(
      () => bobDesktop.incomingAlerts.length >= 2 && bobMobile.incomingAlerts.length >= 2,
      "Bob desktop & mobile receive both incoming source alerts immediately",
    );
    assert.equal(bobDesktop.incomingAlerts[0]!.msg.senderDisplayName, "Alice");
    assert.equal(bobDesktop.incomingAlerts[0]!.msg.text, m1);
    assert.equal(bobMobile.incomingAlerts[1]!.msg.text, m2);
    assert.equal(bobDesktop.engine.getSnapshot().unreadByRoom[dmRoom.id], 2);
    assert.equal(bobMobile.engine.getSnapshot().unreadByRoom[dmRoom.id], 2);

    // Bob opens room on mobile & replies -> Alice receives live with exact ordering and zero duplicates
    bobMobile.engine.setActiveRoom(dmRoom.id);
    assert.equal(bobMobile.engine.getSnapshot().unreadByRoom[dmRoom.id] ?? 0, 0);
    alice.engine.setActiveRoom(null);
    const replyText = "收到！手机端和桌面端都同步看到了";
    await bobMobile.engine.sendMessage(dmRoom.id, replyText);

    await waitFor(
      () =>
        alice.incomingAlerts.some((a) => a.msg.text === replyText) &&
        (bobDesktop.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? []).some((m) => m.text === replyText),
      "Alice and Bob desktop receive Bob mobile reply",
    );

    const aliceSeqs = (alice.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? []).map((m) => m.roomSeq);
    assert.deepEqual(aliceSeqs, [1, 2, 3], "Message sequence must be strictly monotonic with zero duplicates");

    // Zero-knowledge SQLite audit
    const stored = JSON.stringify(relay.store.db.prepare("SELECT ciphertext, aad FROM tea_messages").all());
    for (const plain of [m1, m2, replyText]) {
      assert.equal(stored.includes(plain), false, `Relay DB must never store plaintext: ${plain}`);
    }
  } finally {
    await alice.close();
    await bobDesktop.close();
    await bobMobile.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("S3 & S4: Autonomous Assistant Consultation Circle + Transparent Dual-Owner Timeline + 3-Person Group Leave/Rejoin Isolation", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-s34-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-tc-v2-s34",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const alice = await connectClient(relay, baseUrl, {
    accountId: "acc_s34_alice",
    deviceName: "Alice-Mac",
    displayName: "小羊（Alice）",
    avatarId: "xiaoyang-color",
    pairSecret: "s34-alice-secret-2026",
    specialties: ["前端架构", "视觉交互"],
    bio: "负责桌面和移动端交互体验",
  });
  const bob = await connectClient(relay, baseUrl, {
    accountId: "acc_s34_bob",
    deviceName: "Bob-Linux",
    displayName: "阿柴（Bob）",
    avatarId: "shiba-dev",
    pairSecret: "s34-bob-secret-2026",
    specialties: ["Linux 打包", "systemd 排障"],
    bio: "擅长 Linux 打包与内核依赖排障",
  });
  const carol = await connectClient(relay, baseUrl, {
    accountId: "acc_s34_carol",
    deviceName: "Carol-Mac",
    displayName: "小狐（Carol）",
    avatarId: "fox-architect",
    pairSecret: "s34-carol-secret-2026",
    specialties: ["系统架构", "性能压测"],
    bio: "擅长压测与高并发排障",
  });

  try {
    // Establish friendships: Alice <-> Bob, Alice <-> Carol
    const invAB = await alice.engine.createInvite("dm");
    const dmAB = (await bob.engine.acceptInvite(invAB.url)).room;
    const invAC = await alice.engine.createInvite("dm");
    await carol.engine.acceptInvite(invAC.url);
    await waitFor(() => alice.engine.getSnapshot().peers.length === 2, "Alice has 2 peers");

    // --- S3: Assistant A discovers specialist Bob via tea_list_peers and consults Assistant B via tea_ask_peer ---
    assert.ok(pluginToolDefs(DEFAULT_PLUGINS, []).some((t) => t.name === "tea_list_peers"));
    assert.ok(pluginToolDefs(DEFAULT_PLUGINS, []).some((t) => t.name === "tea_ask_peer"));
    assert.ok(pluginPromptHints(DEFAULT_PLUGINS).includes("tea_ask_peer"));

    let bobAssistantSeenQuestion = "";
    relay.setTeaPeerConsultHandler(async (req) => {
      bobAssistantSeenQuestion = req.question;
      // Record question transparently in shared Tea Circle timeline
      await alice.engine.sendMessage(req.roomId, `【小羊请教】${req.question}`);
      const syntheticLeak = ["sk", "bob", "secret", "888888888888"].join("-");
      const guidance = `请锁定 libwebkit2gtk-4.1 并设置 NO_STRIP=1，不要把 api_key=${syntheticLeak} 写进打包脚本。`;
      // Record sanitized conclusion transparently in shared Tea Circle timeline
      await bob.engine.sendMessage(
        req.roomId,
        "【阿柴回复】建议固定 libwebkit2gtk-4.1 并设置 NO_STRIP=1，清理环境变量即可稳定出包。",
      );
      return guidance;
    });

    const aliceId = alice.engine.getSnapshot().identity!.identityId;
    const pluginDeps = {
      plugins: DEFAULT_PLUGINS,
      webhooks: [],
      resolveDevice: () => "unused",
      deviceName: () => "unused",
      callHost: async () => ({}),
      requireConfirm: () => null,
      teaTools: relay.createTeaToolsRuntime(aliceId),
    };

    const listRes = await executePluginTool("tea_list_peers", { specialty: "Linux" }, pluginDeps);
    assert.ok(listRes && listRes.out.includes("阿柴（Bob）") && !listRes.out.includes("小狐（Carol）"));

    const syntheticToken = ["sk", "alice", "private", "777777777777"].join("-");
    const syntheticPath = ["", "Users", "alice", ".ssh", "id_ed25519"].join("/");
    const askRes = await executePluginTool(
      "tea_ask_peer",
      {
        peerName: "阿柴",
        question: `Linux 打包报 libwebkit 依赖错误怎么解？顺便我的 Bearer ${syntheticToken} 和 ${syntheticPath} 报错。`,
        waitMs: 5_000,
      },
      pluginDeps,
    );
    assert.ok(askRes);
    assert.equal(bobAssistantSeenQuestion.includes("777777777777"), false, "Outgoing question must redact Bearer token");
    assert.equal(bobAssistantSeenQuestion.includes(syntheticPath), false, "Outgoing question must redact local path");
    assert.equal(containsTeaConsultSecret(bobAssistantSeenQuestion), false);
    assert.ok(askRes.out.includes("libwebkit2gtk-4.1"));
    assert.equal(askRes.out.includes("888888888888"), false, "Incoming reply must also redact leaked API keys");

    // --- S4 Part A: Both owners transparently see the dual-assistant exchange in their Tea Circle timeline ---
    await waitFor(
      () =>
        (alice.engine.getSnapshot().messagesByRoom[dmAB.id] ?? []).length >= 2 &&
        (bob.engine.getSnapshot().messagesByRoom[dmAB.id] ?? []).length >= 2,
      "both Alice and Bob see transparent dual-assistant collaboration timeline",
    );
    const aliceDmText = (alice.engine.getSnapshot().messagesByRoom[dmAB.id] ?? []).map((m) => m.text).join("\n");
    const bobDmText = (bob.engine.getSnapshot().messagesByRoom[dmAB.id] ?? []).map((m) => m.text).join("\n");
    assert.ok(aliceDmText.includes("【小羊请教】") && aliceDmText.includes("【阿柴回复】"));
    assert.ok(bobDmText.includes("【小羊请教】") && bobDmText.includes("【阿柴回复】"));

    // --- S4 Part B: 3-person group chat real-time sync + leave & keyEpoch forward-secrecy isolation ---
    const bobId = bob.engine.getSnapshot().identity!.identityId;
    const carolId = carol.engine.getSnapshot().identity!.identityId;
    const grp = await alice.engine.createGroup("周末研发茶话会", [bobId, carolId]);
    await waitFor(
      () =>
        bob.engine.getSnapshot().rooms.some((r) => r.id === grp.id) &&
        carol.engine.getSnapshot().rooms.some((r) => r.id === grp.id),
      "all 3 members sync group room",
    );

    const beforeLeaveMsg = "【小羊同步】Linux 打包结论已落地，准备联调！";
    await alice.engine.sendMessage(grp.id, beforeLeaveMsg);
    await waitFor(
      () =>
        (bob.engine.getSnapshot().messagesByRoom[grp.id] ?? []).some((m) => m.verified && m.text === beforeLeaveMsg) &&
        (carol.engine.getSnapshot().messagesByRoom[grp.id] ?? []).some((m) => m.verified && m.text === beforeLeaveMsg),
      "all 3 members receive pre-leave group message",
    );

    const epochBeforeLeave =
      alice.engine
        .getSnapshot()
        .rooms.find((r) => r.id === grp.id)
        ?.members.find((m) => m.identityId === aliceId)?.keyEpoch ?? 0;

    // Carol leaves the group -> Alice sends a post-leave message -> sender key epoch MUST rotate!
    await carol.engine.leaveRoom(grp.id);
    await waitFor(
      () =>
        alice.engine
          .getSnapshot()
          .rooms.find((r) => r.id === grp.id)
          ?.members.find((m) => m.identityId === carolId)?.leftAt !== null,
      "Alice observes Carol left group",
    );

    const afterLeaveSecret = "Carol 退群后的新纪元私密进度消息";
    await alice.engine.sendMessage(grp.id, afterLeaveSecret);
    await waitFor(
      () =>
        (bob.engine.getSnapshot().messagesByRoom[grp.id] ?? []).some(
          (m) => m.verified && m.text === afterLeaveSecret,
        ),
      "Bob decrypts rotated post-leave group message",
    );

    const epochAfterLeave =
      alice.engine
        .getSnapshot()
        .rooms.find((r) => r.id === grp.id)
        ?.members.find((m) => m.identityId === aliceId)?.keyEpoch ?? 0;
    assert.ok(epochAfterLeave > epochBeforeLeave, "Group sender keyEpoch must strictly increment after member leave");

    // Carol can no longer fetch messages for the left group (403)
    const carolFetchLeft = await fetch(`${baseUrl}/v1/tea/rooms/${encodeURIComponent(grp.id)}/messages`, {
      headers: { authorization: `Bearer ${carol.token}` },
    });
    assert.equal(carolFetchLeft.status, 403, "Departed member must be denied access to post-leave messages");
  } finally {
    await alice.close();
    await bob.close();
    await carol.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("S5: Offline Reconnect Catch-Up + Duplicate msgId Idempotency + Bidirectional Friend Removal & Access Denial", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "herdr-tc-v2-s5-"));
  const relay = new Relay({
    dbPath: path.join(tmpDir, "relay.db"),
    adminToken: "admin-tc-v2-s5",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  const alice = await connectClient(relay, baseUrl, {
    accountId: "acc_s5_alice",
    deviceName: "Alice-Mac",
    displayName: "Alice",
    avatarId: "xiaoyang-color",
    pairSecret: "s5-alice-secret-2026",
  });
  const bob = await connectClient(relay, baseUrl, {
    accountId: "acc_s5_bob",
    deviceName: "Bob-Mac",
    displayName: "Bob",
    avatarId: "fox-architect",
    pairSecret: "s5-bob-secret-2026",
  });

  try {
    const inv = await alice.engine.createInvite("dm");
    const dmRoom = (await bob.engine.acceptInvite(inv.url)).room;
    await waitFor(() => alice.engine.getSnapshot().peers.length === 1, "Alice & Bob connected");

    // 1. Bob goes completely offline (WS disconnected)
    await bob.disconnect();

    // Alice sends 12 messages while Bob is offline
    const offlineBatch: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const text = `离线容错消息 #${i}`;
      offlineBatch.push(text);
      const sent = await alice.engine.sendMessage(dmRoom.id, text);
      assert.equal(sent.verified, true);
    }

    // 2. Network retry idempotency: posting the exact same msgId 3 times stores strictly 1 message
    const firstMsg = await alice.engine.sendMessage(dmRoom.id, "幂等去重校验消息");
    assert.equal(firstMsg.verified, true);
    const existingRow = relay.store.db
      .prepare("SELECT * FROM tea_messages WHERE room_id = ? AND msg_id = ?")
      .get(dmRoom.id, firstMsg.msgId) as {
      msg_id: string;
      kind: string;
      key_epoch: number;
      nonce: string;
      ciphertext: string;
      signature: string;
      aad: string;
    };
    assert.ok(existingRow);
    for (let retry = 0; retry < 3; retry += 1) {
      const retryRes = await fetch(`${baseUrl}/v1/tea/rooms/${encodeURIComponent(dmRoom.id)}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${alice.token}` },
        body: JSON.stringify({
          msgId: existingRow.msg_id,
          kind: existingRow.kind,
          keyEpoch: existingRow.key_epoch,
          nonce: existingRow.nonce,
          ciphertext: existingRow.ciphertext,
          signature: existingRow.signature,
          aad: existingRow.aad,
        }),
      });
      assert.equal(retryRes.status, 200);
      const retryJson = (await retryRes.json()) as { deduplicated?: boolean };
      assert.equal(retryJson.deduplicated, true, `Retry #${retry + 1} with same msgId must deduplicate`);
    }

    // 3. Bob reconnects -> monotonic sinceSeq catch-up delivers all 13 messages in exact order, 0 dupes, 0 drops
    await bob.reconnect();
    await waitFor(
      () => (bob.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? []).length === 13,
      "Bob catches up all 13 offline messages cleanly",
    );
    const bobMsgs = bob.engine.getSnapshot().messagesByRoom[dmRoom.id] ?? [];
    assert.deepEqual(
      bobMsgs.slice(0, 12).map((m) => m.text),
      offlineBatch,
      "Offline catch-up messages must preserve exact order with zero drops",
    );
    assert.equal(bobMsgs[12]!.text, "幂等去重校验消息");
    assert.equal(new Set(bobMsgs.map((m) => m.msgId)).size, 13, "Zero duplicate msgIds allowed");

    // 4. Bidirectional Friend Removal (`removePeer`) -> real-time removal on BOTH sides + post-unlink guards
    const bobId = bob.engine.getSnapshot().identity!.identityId;
    const aliceId = alice.engine.getSnapshot().identity!.identityId;
    await alice.engine.removePeer(bobId);

    await waitFor(
      () =>
        alice.engine.getSnapshot().peers.length === 0 &&
        bob.engine.getSnapshot().peers.length === 0 &&
        !alice.engine.getSnapshot().rooms.some((r) => r.id === dmRoom.id) &&
        !bob.engine.getSnapshot().rooms.some((r) => r.id === dmRoom.id),
      "both Alice and Bob remove unlinked peer and DM room immediately",
    );

    // Consultation after unlink MUST fail closed (no peer found)
    const aliceRuntime = relay.createTeaToolsRuntime(aliceId);
    const peersAfterUnlink = await aliceRuntime.listPeers();
    assert.equal(peersAfterUnlink.length, 0);
    await assert.rejects(
      () => aliceRuntime.askPeer({ peerIdentityId: bobId, question: "解除后不应可请教" }),
      /未找到|好友/,
    );

    // Direct message send to unlinked DM room MUST fail closed (403 not_room_member)
    const postUnlinkRes = await fetch(`${baseUrl}/v1/tea/rooms/${encodeURIComponent(dmRoom.id)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alice.token}` },
      body: JSON.stringify({
        msgId: generateTeaMessageId(),
        kind: "dm",
        keyEpoch: 0,
        nonce: existingRow.nonce,
        ciphertext: existingRow.ciphertext,
        signature: existingRow.signature,
        aad: existingRow.aad,
      }),
    });
    assert.equal(postUnlinkRes.status, 403, "Sending DM after friend removal must be rejected with 403");

    // P0-3 regression: pulling an unlinked peer into a brand-new group MUST be rejected with 403 peer_removed
    const postUnlinkGroupRes = await fetch(`${baseUrl}/v1/tea/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${alice.token}` },
      body: JSON.stringify({
        title: "解除后强拉群测试",
        memberIdentityIds: [bobId],
      }),
    });
    assert.equal(postUnlinkGroupRes.status, 403, "Creating group with unlinked peer must return 403");
    const postUnlinkGroupJson = (await postUnlinkGroupRes.json()) as { error?: { code?: string } };
    assert.equal(postUnlinkGroupJson.error?.code, "peer_removed");
  } finally {
    await alice.close();
    await bob.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
