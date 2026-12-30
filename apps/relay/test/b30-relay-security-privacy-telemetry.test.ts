/**
 * Permanent deterministic regression suite for Relay Security, Privacy & Telemetry fixes (beta.30):
 * - M-02: Short-lived one-time `POST /v1/auth/stream-ticket`, `Sec-WebSocket-Protocol` (`herdr-pocket-v1` + `herdr-ticket.`/`herdr-auth.`),
 *         single-use/expiry/scope/revocation enforcement, and URL credential redaction
 * - M-01: Recursive path & URL-encoded path redaction in `EventLog.redact()` / `packData()`,
 *         and metadata-only `assistant.turn` logging (zero raw user/assistant prose in `events`)
 * - M-04: Persistent `AssistantTelemetryTreeStore` across restarts, tiered 14-day `events` retention under info floods,
 *         granular `platform`/`appVersion` persistence on `devices`/`events`, and live persistent `PrivacyTelemetryCollector`
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import WebSocket from "ws";
import type { Device } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { EventLog, redact } from "../src/eventlog.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { AssistantTelemetryTreeStore } from "../src/assistant/telemetryTreeStore.ts";
import {
  STREAM_TICKET_PREFIX,
  STREAM_TICKET_TTL_MS,
  StreamTicketStore,
  WS_SUBPROTOCOL_PRIMARY,
  selectWsSubprotocol,
} from "../src/streamTickets.ts";
import { normalizeTelemetryPlatform } from "../src/telemetryPersistence.ts";

function openWs(
  url: string,
  opts?: { protocols?: string[]; headers?: Record<string, string> },
): Promise<{ ws: WebSocket; protocol: string }> {
  return new Promise((resolve, reject) => {
    const ws = opts?.protocols
      ? new WebSocket(url, opts.protocols, opts.headers ? { headers: opts.headers } : undefined)
      : new WebSocket(url, opts?.headers ? { headers: opts.headers } : undefined);
    ws.once("open", () => resolve({ ws, protocol: ws.protocol }));
    ws.once("error", reject);
  });
}

function expectWsRejected(url: string, opts?: { protocols?: string[]; headers?: Record<string, string> }): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = opts?.protocols
      ? new WebSocket(url, opts.protocols, opts.headers ? { headers: opts.headers } : undefined)
      : new WebSocket(url, opts?.headers ? { headers: opts.headers } : undefined);
    ws.once("open", () => {
      ws.close();
      reject(new Error("expected WebSocket upgrade to be rejected"));
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("error", () => {
      // handled via unexpected-response when HTTP error code returned
    });
  });
}

describe("M-02: Token-free WS/Notify auth via POST /v1/auth/stream-ticket & Sec-WebSocket-Protocol", () => {
  test("StreamTicketStore enforces 30s TTL, single-use atomicity, scope isolation, and device revocation", () => {
    let nowMs = 1_700_000_000_000;
    const store = new StreamTicketStore({ now: () => nowMs, ttlMs: STREAM_TICKET_TTL_MS });
    const viewer = { id: "v1", name: "Desktop", kind: "viewer" as const, online: true, createdAt: 100, lastSeenAt: 100 };
    const host = { id: "h1", name: "Mac", kind: "host" as const, online: true, createdAt: 200, lastSeenAt: 200 };
    const devices = new Map<string, Device>([
      ["v1", viewer],
      ["h1", host],
    ]);

    const t1 = store.issue(viewer, "ws");
    assert.ok(t1.ticket.startsWith(STREAM_TICKET_PREFIX));
    assert.equal(t1.ttlMs, 30_000);
    // Wrong scope rejected & consumed
    assert.equal(store.consume(t1.ticket, "notify", (id) => devices.get(id) ?? null), null);
    assert.equal(store.consume(t1.ticket, "ws", (id) => devices.get(id) ?? null), null);

    // Valid single-use consume succeeds once, replay fails
    const t2 = store.issue(viewer, "notify");
    assert.equal(store.consume(t2.ticket, "notify", (id) => devices.get(id) ?? null)?.id, "v1");
    assert.equal(store.consume(t2.ticket, "notify", (id) => devices.get(id) ?? null), null);

    // Expiry enforced after 30s
    const t3 = store.issue(viewer, "ws");
    nowMs += 30_001;
    assert.equal(store.consume(t3.ticket, "ws", (id) => devices.get(id) ?? null), null);

    // Revocation invalidates pending tickets
    const t4 = store.issue(viewer, "ws");
    assert.equal(store.revokeDevice("v1"), 1);
    assert.equal(store.consume(t4.ticket, "ws", (id) => devices.get(id) ?? null), null);

    // selectWsSubprotocol always echoes non-secret primary subprotocol
    assert.equal(
      selectWsSubprotocol(new Set(["herdr-ticket.hst_secret1234567890", WS_SUBPROTOCOL_PRIMARY])),
      WS_SUBPROTOCOL_PRIMARY,
    );
    assert.equal(
      selectWsSubprotocol(new Set(["herdr-auth.hp_secret1234567890", WS_SUBPROTOCOL_PRIMARY])),
      WS_SUBPROTOCOL_PRIMARY,
    );
  });

  test("Relay HTTP /v1/auth/stream-ticket + WS/Notify upgrades work without query ?token= and block replay/admin/host misuse", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b30-m02-relay-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "adm_super_secret_token_12345",
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const baseHttp = `http://127.0.0.1:${port}`;
    const baseWs = `ws://127.0.0.1:${port}`;
    const viewerPair = relay.store.createDevice({ name: "Mac Desktop", kind: "viewer", platform: "macos" });
    const hostPair = relay.store.createDevice({ name: "Work Mac", kind: "host", platform: "macos" });

    // 1. Unauthenticated / admin / query-token requests to stream-ticket are rejected (401)
    assert.equal((await fetch(`${baseHttp}/v1/auth/stream-ticket`, { method: "POST" })).status, 401);
    assert.equal(
      (await fetch(`${baseHttp}/v1/auth/stream-ticket?token=${viewerPair.token}`, { method: "POST" })).status,
      401,
      "stream-ticket must NEVER accept query ?token=",
    );
    assert.equal(
      (
        await fetch(`${baseHttp}/v1/auth/stream-ticket`, {
          method: "POST",
          headers: { Authorization: "Bearer adm_super_secret_token_12345" },
        })
      ).status,
      401,
    );

    // 2. Host cannot request viewer-only notify/live scope (403)
    const hostNotifyRes = await fetch(`${baseHttp}/v1/auth/stream-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hostPair.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "notify" }),
    });
    assert.equal(hostNotifyRes.status, 403);

    // 3. Viewer mints 30s ticket via Authorization: Bearer and connects to /v1/ws using Sec-WebSocket-Protocol (zero query token!)
    const ticketRes = await fetch(`${baseHttp}/v1/auth/stream-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${viewerPair.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "ws" }),
    });
    assert.equal(ticketRes.status, 200);
    assert.equal(ticketRes.headers.get("cache-control"), "no-store");
    const issued = (await ticketRes.json()) as { ticket: string; ttlMs: number; scope: string; expiresAt: number };
    assert.ok(issued.ticket.startsWith(STREAM_TICKET_PREFIX));
    assert.equal(issued.ttlMs, 30_000);
    assert.equal(issued.scope, "ws");

    const conn1 = await openWs(`${baseWs}/v1/ws`, {
      protocols: [WS_SUBPROTOCOL_PRIMARY, `herdr-ticket.${issued.ticket}`],
    });
    assert.equal(conn1.protocol, WS_SUBPROTOCOL_PRIMARY, "101 must echo only herdr-pocket-v1, never the ticket");
    conn1.ws.close();

    // 4. Replaying the same ticket MUST fail with 401
    const replayStatus = await expectWsRejected(`${baseWs}/v1/ws`, {
      protocols: [WS_SUBPROTOCOL_PRIMARY, `herdr-ticket.${issued.ticket}`],
    });
    assert.equal(replayStatus, 401);

    // 5. /v1/notify with clean URL (?since=0, zero token) via subprotocol ticket + via herdr-auth.<token>
    const notifyTicket = (await (
      await fetch(`${baseHttp}/v1/auth/stream-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${viewerPair.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "notify" }),
      })
    ).json()) as { ticket: string };
    const conn2 = await openWs(`${baseWs}/v1/notify?since=0`, {
      protocols: [WS_SUBPROTOCOL_PRIMARY, `herdr-ticket.${notifyTicket.ticket}`],
    });
    assert.equal(conn2.protocol, WS_SUBPROTOCOL_PRIMARY);
    conn2.ws.close();

    // Direct subprotocol herdr-auth.<token> (zero-RTT, zero query)
    const conn3 = await openWs(`${baseWs}/v1/ws`, {
      protocols: [WS_SUBPROTOCOL_PRIMARY, `herdr-auth.${viewerPair.token}`],
    });
    assert.equal(conn3.protocol, WS_SUBPROTOCOL_PRIMARY);
    conn3.ws.close();

    // ?ticket=<hst_...> query fallback
    const qTicket = (await (
      await fetch(`${baseHttp}/v1/auth/stream-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${viewerPair.token}` },
      })
    ).json()) as { ticket: string };
    const conn4 = await openWs(`${baseWs}/v1/ws?ticket=${encodeURIComponent(qTicket.ticket)}`);
    conn4.ws.close();

    // Legacy ?token= compatibility still works during migration
    const conn5 = await openWs(`${baseWs}/v1/ws?token=${encodeURIComponent(viewerPair.token)}`);
    conn5.ws.close();
  });
});

describe("M-01: EventLog path/credential redaction & metadata-only assistant.turn", () => {
  test("redact() and packData() strip Unix/Linux/Windows/URL-encoded user paths and stream tickets idempotently", () => {
    const store = new Store(":memory:");
    const log = new EventLog(store, { journal: () => {} });
    try {
      const sample = [
        "unix=/Users/alice_dev/work/project/app.ts",
        "linux=/home/bob42/.config/secret.json",
        "win=C:\\Users\\Charlie\\Documents\\notes.txt",
        "winSlash=D:/Users/Dana/repo/main.ts",
        "urlEnc=https://pocket.example.com/file?p=%2FUsers%2Falice_dev%2Ffoo&h=%2fhome%2fbob42%2fbar&w=C%3A%5CUsers%5CCharlie%5Cx",
        "dblEnc=%252FUsers%252Falice_dev%252Fdeep",
        "qs=wss://pocket.example.com/v1/ws?ticket=hst_secretTicket1234567890&token=hp_secretToken1234567890",
        "proto=herdr-auth.hp_secretToken1234567890 herdr-ticket.hst_secretTicket1234567890",
      ].join(" | ");

      const once = redact(sample);
      const twice = redact(once);
      assert.equal(twice, once, "redact() must be strictly idempotent");

      for (const secret of ["alice_dev", "bob42", "Charlie", "Dana", "hst_secretTicket1234567890", "hp_secretToken1234567890"]) {
        assert.equal(once.includes(secret), false, `redacted string must not leak "${secret}": ${once}`);
      }
      assert.ok(once.includes("/Users/<redacted>/work/project/app.ts"));
      assert.ok(once.includes("/home/<redacted>/.config/secret.json"));
      assert.ok(once.includes("C:\\Users\\<redacted>\\Documents\\notes.txt"));
      assert.ok(once.includes("%2FUsers%2F<redacted>%2Ffoo"));

      // Nested data objects & arrays are recursively redacted
      log.record({
        kind: "assistant.tool",
        msg: "read_file /Users/alice_dev/private/diary.md",
        data: {
          nested: { path: "C:\\Users\\Charlie\\secret.txt", encoded: "%2Fhome%2Fbob42%2Fkey" },
          list: ["/Users/alice_dev/a.ts"],
          ticket: "hst_nestedTicket9876543210",
        },
      });
      const stored = log.query({ kind: "assistant.tool", limit: 5 })[0]!;
      const dumped = JSON.stringify(stored);
      for (const leak of ["alice_dev", "Charlie", "bob42", "hst_nestedTicket9876543210"]) {
        assert.equal(dumped.includes(leak), false, `stored event must never leak "${leak}": ${dumped}`);
      }
    } finally {
      store.close();
    }
  });

  test("assistant.turn writes only structured metadata — zero user prompt or assistant prose leaks into events", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b30-m01-turn-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store, { journal: () => {} });
    const secretPrompt = "PRIVATE_USER_PROMPT_9f8a7b_关于银行卡和薪资隐私";
    const secretReply = "PRIVATE_ASSISTANT_REPLY_3c4d5e_已为你整理完毕";
    let failNext = false;

    const asst = new Assistant({
      store,
      workspace: store.workspace(new Sealer(null)),
      configuredEffort: "xhigh",
      llm: async () => {
        if (failNext) throw new Error("upstream 502 bad gateway");
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: secretReply }] };
      },
      host: {
        devices: () => [],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        event: (ev) => eventLog.record(ev),
        call: async () => ({}) as never,
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    asst.say(secretPrompt, { id: "v1", name: "Phone" });
    await (asst as unknown as { chain: Promise<unknown> }).chain;

    failNext = true;
    asst.say(`${secretPrompt}_FAIL`, { id: "v1", name: "Phone" });
    await (asst as unknown as { chain: Promise<unknown> }).chain;

    const turnEvents = eventLog.query({ kind: "assistant.turn", limit: 20 });
    assert.ok(turnEvents.length >= 2);
    const dumped = JSON.stringify(turnEvents);
    assert.equal(dumped.includes("PRIVATE_USER_PROMPT_9f8a7b"), false, "user prompt prose must NEVER enter events");
    assert.equal(dumped.includes("PRIVATE_ASSISTANT_REPLY_3c4d5e"), false, "assistant reply prose must NEVER enter events");

    const okTurn = turnEvents.find((e) => e.level === "info" && e.data?.occasion === "text" && e.data?.metric === undefined);
    assert.ok(okTurn, "expected structured metadata turn event");
    assert.equal(typeof okTurn.data?.totalMs, "number");
    assert.equal(typeof okTurn.data?.askedChars, "number");
    assert.equal(typeof okTurn.data?.saidChars, "number");
    assert.equal(okTurn.data?.toolCount, 0);

    const errTurn = turnEvents.find((e) => e.level === "error");
    assert.ok(errTurn, "expected structured error turn event");
    assert.equal(errTurn.data?.errorCode, "upstream_5xx");
    assert.equal(errTurn.data?.asked, undefined);
  });
});

describe("M-04: Persistent telemetry tree, tiered 14d event retention, granular platform/appVersion & live privacy telemetry", () => {
  test("AssistantTelemetryTree persists completed traces to SQLite and hydrates across Relay restarts", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b30-m04-tree-"));
    const dbPath = join(dir, "relay.db");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Boot 1: execute one assistant turn and close
    const store1 = new Store(dbPath);
    const asst1 = new Assistant({
      store: store1,
      workspace: store1.workspace(new Sealer(null)),
      llm: async () => ({ model: "test", stopReason: "end_turn", content: [{ type: "text", text: "好的，已处理。" }] }),
      host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, call: async () => ({}) as never },
    });
    asst1.say("你好", { id: "v1", name: "Phone" });
    await (asst1 as unknown as { chain: Promise<unknown> }).chain;
    const tracesBoot1 = asst1.recentTraces(10);
    assert.ok(tracesBoot1.length >= 1);
    const persistedId = tracesBoot1[0]!.traceId;
    asst1.close();
    store1.close();

    // Boot 2: fresh Assistant on same SQLite DB must immediately hydrate persisted traces!
    const store2 = new Store(dbPath);
    const treeStore2 = new AssistantTelemetryTreeStore(store2.database());
    assert.ok(treeStore2.count() >= 1);
    assert.equal(treeStore2.get(persistedId)?.traceId, persistedId);

    const asst2 = new Assistant({
      store: store2,
      workspace: store2.workspace(new Sealer(null)),
      llm: async () => ({ model: "test", stopReason: "end_turn", content: [{ type: "text", text: "ok" }] }),
      host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, call: async () => ({}) as never },
    });
    const tracesBoot2 = asst2.recentTraces(10);
    assert.ok(tracesBoot2.some((tr) => tr.traceId === persistedId), "persisted trace must survive Relay restart");
    asst2.close();
    store2.close();
  });

  test("tiered event retention preserves 12-day-old warn/error & core metrics when flooded by noisy info rows", () => {
    const store = new Store(":memory:");
    const nowMs = 1_700_000_000_000;
    const DAY = 86_400_000;
    try {
      // Seed 12-day-old warn/error & core assistant.turn metrics (well within 14d window)
      store.putEvents([
        { ts: nowMs - 12 * DAY, source: "relay", kind: "assistant.acp", level: "error", msg: "critical-12d-error" },
        { ts: nowMs - 11 * DAY, source: "host", kind: "perf.host_lag", level: "warn", msg: "important-11d-warn" },
        { ts: nowMs - 10 * DAY, source: "relay", kind: "assistant.turn", level: "info", msg: "core-10d-turn" },
        // 5-day-old noisy info (beyond 3d noisy TTL)
        { ts: nowMs - 5 * DAY, source: "host", kind: "hc.false_working", level: "info", msg: "stale-noisy-5d" },
      ]);
      // Flood 80 recent noisy info rows (exceeding maxRows=30)
      const noiseRows = Array.from({ length: 80 }, (_, idx) => ({
        ts: nowMs - (80 - idx) * 1000,
        source: "host",
        kind: idx % 2 === 0 ? "perf.rpc" : "hc.false_working",
        level: "info",
        msg: `noise-${idx}`,
      }));
      store.putEvents(noiseRows);

      const res = store.pruneEventsTiered({
        nowMs,
        retentionMs: 14 * DAY,
        noisyInfoRetentionMs: 3 * DAY,
        maxRows: 30,
        noisyInfoMaxRows: 9,
      });
      assert.equal(res.noisyExpiredDeleted, 1);
      assert.ok(res.noisyCapDeleted >= 71);

      const remaining = store.queryEvents({ limit: 100 });
      assert.ok(remaining.length <= 30);
      assert.ok(remaining.some((r) => r.msg === "critical-12d-error"), "12d error must survive noisy info flood");
      assert.ok(remaining.some((r) => r.msg === "important-11d-warn"), "11d warn must survive noisy info flood");
      assert.ok(remaining.some((r) => r.msg === "core-10d-turn"), "10d core metric must survive noisy info flood");
      assert.equal(remaining.some((r) => r.msg === "stale-noisy-5d"), false, "5d noisy info must be pruned by 3d TTL");
    } finally {
      store.close();
    }
  });

  test("Relay persists granular platform & appVersion on devices/events and keeps PrivacyTelemetryCollector live across restarts", async (t) => {
    assert.equal(normalizeTelemetryPlatform("mobile", { deviceName: "My iPhone 16" }), "ios");
    assert.equal(normalizeTelemetryPlatform("mobile", { data: { platform: "android" } }), "android");
    assert.equal(normalizeTelemetryPlatform("mobile", { existingPlatform: "harmony" }), "harmony");
    assert.equal(normalizeTelemetryPlatform("darwin"), "macos");

    const dir = mkdtempSync(join(tmpdir(), "hp-b30-m04-persist-"));
    const dbPath = join(dir, "relay.db");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Boot 1: pair an iPhone viewer (initially generic platform="mobile"), upload logs + connect WS hello
    const relay1 = new Relay({ dbPath, log: () => {} });
    const port1 = await relay1.listen(0, "127.0.0.1");
    const base1 = `http://127.0.0.1:${port1}`;
    const phone = relay1.store.createDevice({ name: "iPhone 16 Pro", kind: "viewer", platform: "mobile" });

    // WS connect + hello frame with appVersion
    const { ws } = await openWs(`ws://127.0.0.1:${port1}/v1/ws`, {
      headers: { Authorization: `Bearer ${phone.token}` },
    });
    ws.send(JSON.stringify({ type: "hello", version: 1, platform: "ios", appVersion: "0.3.46-beta.30" }));
    await new Promise((r) => setTimeout(r, 80));
    ws.close();

    // Upload client logs with granular platform + appVersion
    const uploadRes = await fetch(`${base1}/v1/logs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${phone.token}`,
        "Content-Type": "application/json",
        "X-Pocket-App-Version": "0.3.46-beta.30",
      },
      body: JSON.stringify({
        entries: [
          { ts: Date.now(), kind: "sys.mobile_boot", level: "info", msg: "booted", data: { platform: "ios", appVersion: "0.3.46-beta.30", ms: 420 } },
        ],
      }),
    });
    assert.equal(uploadRes.status, 200);

    // Check devices & events carry persisted granular platform + appVersion
    const savedDev = relay1.store.getDevice(phone.device.id);
    assert.equal(savedDev?.platform, "ios");
    assert.equal(savedDev?.version, "0.3.46-beta.30");

    const queriedLogs = (await (
      await fetch(`${base1}/v1/logs?platform=ios&appVersion=0.3.46-beta.30&kind=sys.mobile_boot`, {
        headers: { Authorization: `Bearer ${phone.token}` },
      })
    ).json()) as { entries: Array<{ platform?: string; appVersion?: string; kind: string }> };
    assert.equal(queriedLogs.entries.length, 1);
    assert.equal(queriedLogs.entries[0]!.platform, "ios");
    assert.equal(queriedLogs.entries[0]!.appVersion, "0.3.46-beta.30");

    const stats1 = (await (await fetch(`${base1}/v1/telemetry/stats`)).json()) as {
      acceptedTotal: number;
      byEvent: Record<string, { count: number }>;
      byPlatform: Record<string, number>;
      byVersion: Record<string, number>;
    };
    assert.ok(stats1.acceptedTotal >= 2, `expected live PrivacyTelemetryCollector acceptedTotal >= 2, got ${stats1.acceptedTotal}`);
    assert.ok((stats1.byEvent["ws.connect"]?.count ?? 0) >= 1);
    assert.ok((stats1.byEvent["app.boot"]?.count ?? 0) >= 1);
    assert.ok((stats1.byPlatform["ios"] ?? 0) >= 2);
    assert.ok((stats1.byVersion["0.3.46-beta.30"] ?? 0) >= 2);

    await relay1.close();

    // Boot 2: fresh Relay on same SQLite DB must hydrate PrivacyTelemetryCollector stats!
    const relay2 = new Relay({ dbPath, log: () => {} });
    const port2 = await relay2.listen(0, "127.0.0.1");
    try {
      const stats2 = (await (await fetch(`http://127.0.0.1:${port2}/v1/telemetry/stats`)).json()) as {
        acceptedTotal: number;
        byPlatform: Record<string, number>;
        byVersion: Record<string, number>;
      };
      assert.equal(stats2.acceptedTotal, stats1.acceptedTotal, "PrivacyTelemetryCollector stats must persist across Relay restarts");
      assert.equal(stats2.byPlatform["ios"], stats1.byPlatform["ios"]);
      assert.equal(stats2.byVersion["0.3.46-beta.30"], stats1.byVersion["0.3.46-beta.30"]);
    } finally {
      await relay2.close();
    }
  });
});
