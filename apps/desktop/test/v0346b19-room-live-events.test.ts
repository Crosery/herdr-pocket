/**
 * Permanent behavioral & compiled-render regression suite for Room 3a live reply snapshots
 * and `bot_room_changed` WebSocket dirty-marker coordination across Desktop & H5.
 *
 * Zero `.tsx` source-grep assertions; uses real loopback HTTP server on ephemeral port 0,
 * real `botCollaborationClient` + `botRoomLiveSync` + protocol `mergeBotRoomLiveReplies`,
 * and real compiled `BotChatLiveReplyRow` rendering via `renderToStaticMarkup`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VIRTUAL_REACT_DOM_URL = new URL("./__virtual_r3a_react_dom.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-dom" && context.parentURL?.includes("/src/")) {
      return { url: VIRTUAL_REACT_DOM_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_REACT_DOM_URL) {
      return {
        format: "module",
        shortCircuit: true,
        source: 'import * as RD from "react-dom"; export * from "react-dom"; export const createPortal = (n) => n; export default { ...RD, createPortal };',
      };
    }
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:webp|png|svg|jpg|jpeg)(?:\?.*)?$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "/asset.webp";' };
    }
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const code = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(code, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
        fileName: fileURLToPath(url),
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BOT_ROOM_LIVE_PREVIEW_CHARS, type BotRoomLiveReply } from "@herdr-pocket/protocol";
import {
  botCollaborationStore,
  botRoomLiveStore,
  loadBotRoomMessages,
  loadBotRooms,
  notifyBotRoomChanged,
  resetBotCollaborationSession,
  startBotRoomMessageSync,
  stopBotRoom,
  subscribeOpenBotRoom,
} from "../src/lib/botCollaborationClient";
import {
  beginBotRoomHistoryFetch,
  beginBotRoomLiveFetch,
  isBotRoomOpen,
  registerBotRoomLiveRefresher,
  resetBotRoomLiveSync,
} from "../src/lib/botRoomLiveSync";
import { liveStore, settingsStore } from "../src/lib/store";

const { BotChatLiveReplyRow } = await import("../src/components/BotChatSurface");

interface FixtureRoom {
  roomId: string;
  name: string;
  kind?: "direct" | "group";
  directBotId?: string;
  memberBotIds: string[];
  leadBotId: string;
  replyMode: "lead" | "all" | "mentions";
  sequence: number;
  stoppedThroughSequence: number;
  runRevision: number;
  busy: boolean;
  messages: Array<{
    messageId: string;
    roomId: string;
    sequence: number;
    role: "user" | "bot" | "system";
    botId?: string;
    runId?: string;
    text: string;
    createdAt: number;
  }>;
}

interface HeldGet {
  arrived: Promise<{ roomId: string; beforeSeq?: number; afterSeq?: number }>;
  release: () => void;
}

class LoopbackRoom3aRelay {
  server: http.Server | null = null;
  url = "";
  rooms = new Map<string, FixtureRoom>();
  liveByRoom = new Map<string, unknown>();
  echoLiveOnHistory = false;
  gets: Array<{ roomId: string; beforeSeq?: number; afterSeq?: number }> = [];
  posts: Array<{ roomId: string; path: string }> = [];
  nextStatus = new Map<string, number>();
  interceptors: Array<{
    roomId: string;
    predicate?: (info: { beforeSeq?: number; afterSeq?: number }) => boolean;
    onHit: (info: { roomId: string; beforeSeq?: number; afterSeq?: number }) => void;
    gate: Promise<void>;
  }> = [];

  seed(room: Partial<FixtureRoom> & { roomId: string }): void {
    this.rooms.set(room.roomId, {
      name: room.roomId,
      kind: "group",
      memberBotIds: ["bot-a"],
      leadBotId: "bot-a",
      replyMode: "lead",
      sequence: 1,
      stoppedThroughSequence: 0,
      runRevision: 1,
      busy: true,
      messages: [
        {
          messageId: `u-${room.roomId}-1`,
          roomId: room.roomId,
          sequence: 1,
          role: "user",
          text: "请查进度",
          createdAt: 1_700_000_000_000,
        },
      ],
      ...room,
    });
  }

  holdNextGet(roomId: string, predicate?: (info: { beforeSeq?: number; afterSeq?: number }) => boolean): HeldGet {
    let releaseFn: (() => void) | null = null;
    const gate = new Promise<void>((r) => { releaseFn = r; });
    let hitResolve: ((info: { roomId: string; beforeSeq?: number; afterSeq?: number }) => void) | null = null;
    const arrived = new Promise<{ roomId: string; beforeSeq?: number; afterSeq?: number }>((r) => { hitResolve = r; });
    this.interceptors.push({ roomId, predicate, onHit: (info) => hitResolve?.(info), gate });
    return { arrived, release: () => releaseFn?.() };
  }

  async start(): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = u.pathname;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      const forcedKey = `${req.method} ${p}`;
      if (this.nextStatus.has(forcedKey)) {
        const st = this.nextStatus.get(forcedKey)!;
        this.nextStatus.delete(forcedKey);
        return send(st, { error: st === 503 ? "service_unavailable" : "error" });
      }
      if (p === "/v1/assistant/bot-rooms" && req.method === "GET") {
        return send(200, { rooms: [...this.rooms.values()].map(({ messages: _m, ...r }) => r) });
      }
      const msgM = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgM) {
        const rid = decodeURIComponent(msgM[1]!);
        const room = this.rooms.get(rid);
        if (!room) return send(404, { error: "not_found" });
        if (req.method === "POST") {
          this.posts.push({ roomId: rid, path: p });
          return send(201, { room: { ...room, messages: undefined }, message: room.messages[room.messages.length - 1] });
        }
        if (req.method === "GET") {
          const beforeSeq = u.searchParams.has("beforeSequence") ? Number(u.searchParams.get("beforeSequence")) : undefined;
          const afterSeq = u.searchParams.has("afterSequence") ? Number(u.searchParams.get("afterSequence")) : undefined;
          const isHistory = Number.isFinite(beforeSeq);
          const info = { roomId: rid, beforeSeq, afterSeq };
          this.gets.push(info);
          const snapRoom = { ...room, messages: undefined };
          const msgs = room.messages.filter((m) =>
            isHistory ? m.sequence < beforeSeq! : Number.isFinite(afterSeq) ? m.sequence > afterSeq! : true,
          );
          const snapLive = (!isHistory || this.echoLiveOnHistory) && this.liveByRoom.has(rid)
            ? structuredClone(this.liveByRoom.get(rid))
            : undefined;
          const idx = this.interceptors.findIndex((x) => x.roomId === rid && (!x.predicate || x.predicate(info)));
          if (idx >= 0) {
            const [ic] = this.interceptors.splice(idx, 1);
            ic!.onHit(info);
            await ic!.gate;
          }
          return send(200, {
            room: snapRoom,
            messages: msgs,
            hasMore: isHistory ? false : msgs.length < room.messages.length,
            ...(snapLive !== undefined ? { liveReplies: snapLive } : {}),
          });
        }
      }
      const stopM = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/stop$/);
      if (stopM && req.method === "POST") {
        const rid = decodeURIComponent(stopM[1]!);
        const room = this.rooms.get(rid);
        if (!room) return send(404, { error: "not_found" });
        this.posts.push({ roomId: rid, path: p });
        room.busy = false;
        room.stoppedThroughSequence = room.sequence;
        room.runRevision += 1;
        this.liveByRoom.set(rid, []);
        return send(200, { ok: true, room: { ...room, messages: undefined } });
      }
      return send(200, { ok: true });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = this.server.address();
    assert.ok(addr && typeof addr === "object");
    this.url = `http://127.0.0.1:${addr.port}`;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

const flush = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms));

let activeRelay: LoopbackRoom3aRelay | null = null;
const cleanups: Array<() => void> = [];

async function setupRelay(): Promise<LoopbackRoom3aRelay> {
  resetBotCollaborationSession();
  const relay = new LoopbackRoom3aRelay();
  await relay.start();
  activeRelay = relay;
  settingsStore.set((s) => ({ ...s, server: relay.url }));
  liveStore.set((s) => ({ ...s, link: "online" }));
  return relay;
}

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()?.();
  resetBotCollaborationSession();
  liveStore.set((s) => ({ ...s, link: "idle" }));
  if (activeRelay) {
    await activeRelay.close();
    activeRelay = null;
  }
});

describe("Room 3a live replies & bot_room_changed dirty-marker behavioral regressions", () => {
  test("1. Burst dirty markers coalesce into single-flight + 1 trailing GET with zero POSTs, and closed rooms are ignored", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-a", sequence: 2, runRevision: 3, busy: true });
    relay.seed({ roomId: "room-closed", sequence: 1, runRevision: 1, busy: true });
    relay.liveByRoom.set("room-a", [{
      roomId: "room-a", runId: "run-1", botId: "bot-a", sourceSequence: 2, runRevision: 3, revision: 1, phase: "thinking",
    }]);

    // Closed room gets zero GETs.
    notifyBotRoomChanged("room-closed");
    await flush(30);
    assert.equal(relay.gets.length, 0);

    const unsubA = subscribeOpenBotRoom("room-a");
    cleanups.push(unsubA);

    const held = relay.holdNextGet("room-a");
    for (let i = 0; i < 10; i += 1) notifyBotRoomChanged("room-a");
    await held.arrived;
    assert.equal(relay.gets.length, 1, "only one GET must be in flight during burst");

    // Advance snapshot while first GET is in flight; trailing GET will pick up revision 2.
    relay.liveByRoom.set("room-a", [{
      roomId: "room-a", runId: "run-1", botId: "bot-a", sourceSequence: 2, runRevision: 3, revision: 2,
      phase: "responding", text: "最新快照",
    }]);
    held.release();
    await flush(60);

    assert.equal(relay.gets.length, 2, "burst of 10 dirty markers must coalesce into exactly 1 active + 1 trailing GET");
    assert.equal(relay.posts.length, 0, "dirty markers must never initiate any POST");
    const live = botRoomLiveStore.get().byRoom["room-a"] ?? [];
    assert.equal(live.length, 1);
    assert.equal(live[0]!.revision, 2);
    assert.equal(live[0]!.text, "最新快照");
  });

  test("2. Dirty marker never preempts in-flight beforeSequence history paging and history never overwrites liveReplies", async () => {
    const relay = await setupRelay();
    relay.seed({
      roomId: "room-h",
      sequence: 5,
      runRevision: 2,
      busy: true,
      messages: [
        { messageId: "m1", roomId: "room-h", sequence: 1, role: "user", text: "历史问题", createdAt: 1_700_000_000_000 },
        { messageId: "m5", roomId: "room-h", sequence: 5, role: "user", text: "当前问题", createdAt: 1_700_000_005_000 },
      ],
    });
    relay.liveByRoom.set("room-h", [{
      roomId: "room-h", runId: "run-h", botId: "bot-a", sourceSequence: 5, runRevision: 2, revision: 4,
      phase: "responding", text: "正在实时汇总当前结果",
    }]);

    const unsub = subscribeOpenBotRoom("room-h");
    cleanups.push(unsub);
    await loadBotRoomMessages("room-h");
    assert.equal(botRoomLiveStore.get().byRoom["room-h"]?.[0]?.revision, 4);

    // Server even echoes an older/stale liveReplies on history page; client MUST pass incoming = undefined!
    relay.echoLiveOnHistory = true;
    relay.liveByRoom.set("room-h", [{
      roomId: "room-h", runId: "run-h", botId: "bot-a", sourceSequence: 5, runRevision: 2, revision: 1,
      phase: "responding", text: "绝不应覆盖",
    }]);
    const heldHistory = relay.holdNextGet("room-h", (info) => info.beforeSeq === 5);
    const historyPromise = loadBotRoomMessages("room-h", { beforeSequence: 5 });
    await heldHistory.arrived;

    // Dirty marker arrives while history page is in flight -> must NOT fire a concurrent live GET yet!
    const getsBeforeDirty = relay.gets.length;
    notifyBotRoomChanged("room-h");
    await flush(30);
    assert.equal(relay.gets.length, getsBeforeDirty, "dirty marker must defer until beforeSequence finishes");

    // Now set real newer snapshot for the trailing GET after history finishes.
    const trailingGate = relay.holdNextGet("room-h", (info) => info.beforeSeq === undefined);
    heldHistory.release();
    await historyPromise;
    // Immediately after history lands (before trailing GET finishes), revision 4 must remain intact!
    assert.equal(botRoomLiveStore.get().byRoom["room-h"]?.[0]?.text, "正在实时汇总当前结果");

    relay.liveByRoom.set("room-h", [{
      roomId: "room-h", runId: "run-h", botId: "bot-a", sourceSequence: 5, runRevision: 2, revision: 5,
      phase: "responding", text: "历史翻页完成后追平的预览",
    }]);
    await trailingGate.arrived;
    trailingGate.release();
    await flush(40);
    assert.equal(botRoomLiveStore.get().byRoom["room-h"]?.[0]?.revision, 5);
    assert.equal(botRoomLiveStore.get().byRoom["room-h"]?.[0]?.text, "历史翻页完成后追平的预览");
  });

  test("3. Snapshot replacement, truncated notice, strict plain-text render, max preview cap, and zero history pollution", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-s", sequence: 2, runRevision: 4, busy: true });
    const unsub = subscribeOpenBotRoom("room-s");
    cleanups.push(unsub);

    // Phase: thinking (no fake text)
    relay.liveByRoom.set("room-s", [{
      roomId: "room-s", runId: "run-s1", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 1,
      phase: "thinking", text: "协议应剔除 thinking 的文本",
    }]);
    await loadBotRoomMessages("room-s");
    let snap = botRoomLiveStore.get().byRoom["room-s"] ?? [];
    assert.equal(snap.length, 1);
    assert.equal(snap[0]!.phase, "thinking");
    assert.equal(snap[0]!.text, undefined);
    const thinkingHtml = renderToStaticMarkup(
      React.createElement(BotChatLiveReplyRow, { reply: snap[0]!, bots: [{ projectId: "bot-a", name: "柴宝", color: "#ea580c" } as never], conversationKind: "direct" }),
    );
    assert.ok(thinkingHtml.includes("正在思考"));
    assert.ok(!thinkingHtml.includes("协议应剔除"));

    // Phase: reading_project (honest waiting label, no fake streaming)
    relay.liveByRoom.set("room-s", [{
      roomId: "room-s", runId: "run-s1", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 2,
      phase: "reading_project", text: "不应展示的假文本",
    }]);
    await loadBotRoomMessages("room-s");
    snap = botRoomLiveStore.get().byRoom["room-s"] ?? [];
    assert.equal(snap[0]!.phase, "reading_project");
    assert.equal(snap[0]!.text, undefined);
    const readingHtml = renderToStaticMarkup(
      React.createElement(BotChatLiveReplyRow, { reply: snap[0]!, bots: [{ projectId: "bot-a", name: "柴宝", color: "#ea580c" } as never], conversationKind: "direct" }),
    );
    assert.ok(readingHtml.includes("正在查看项目状态"));
    assert.ok(!readingHtml.includes("不应展示的假文本"));

    // Phase: responding with Markdown link, external image, raw HTML & truncated: true -> strictly plain text!
    const dangerousText = "进展：[点此链接](https://evil.example.com) ![pixel](https://evil.example.com/x.png) <script>alert(1)</script>";
    relay.liveByRoom.set("room-s", [{
      roomId: "room-s", runId: "run-s1", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 3,
      phase: "responding", text: dangerousText, truncated: true,
    }]);
    await loadBotRoomMessages("room-s");
    snap = botRoomLiveStore.get().byRoom["room-s"] ?? [];
    assert.equal(snap[0]!.text, dangerousText);
    assert.equal(snap[0]!.truncated, true);
    const respHtml = renderToStaticMarkup(
      React.createElement(BotChatLiveReplyRow, { reply: snap[0]!, bots: [{ projectId: "bot-a", name: "柴宝", color: "#ea580c" } as never], conversationKind: "group" }),
    );
    assert.ok(respHtml.includes("预览，完成后显示全文"), "truncated preview must disclose full text appears on completion");
    assert.ok(!/<a\b/i.test(respHtml), "live preview must never render clickable <a> links");
    assert.ok(!/<img\b[^>]*evil\.example\.com/i.test(respHtml), "live preview must never render external images");
    assert.ok(!/<script\b/i.test(respHtml), "live preview must escape HTML/script tags");
    assert.ok(respHtml.includes("[点此链接](https://evil.example.com)"));

    // Snapshot replacement (never append) & over-limit (>2048 UTF-16) rejected by protocol
    relay.liveByRoom.set("room-s", [{
      roomId: "room-s", runId: "run-s1", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 4,
      phase: "responding", text: "完整替换后的新前缀",
    }]);
    await loadBotRoomMessages("room-s");
    assert.equal(botRoomLiveStore.get().byRoom["room-s"]?.[0]?.text, "完整替换后的新前缀");

    relay.liveByRoom.set("room-s", [{
      roomId: "room-s", runId: "run-s1", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 5,
      phase: "responding", text: "x".repeat(BOT_ROOM_LIVE_PREVIEW_CHARS + 1),
    }]);
    await loadBotRoomMessages("room-s");
    assert.equal((botRoomLiveStore.get().byRoom["room-s"] ?? []).length, 0, "oversized preview payload must be rejected");

    // Live previews NEVER enter persisted BotRoomRecord.messages
    const storedRoom = botCollaborationStore.get().rooms.find((r) => r.roomId === "room-s");
    assert.equal(storedRoom?.messages.length, 1, "transient live replies must never enter room.messages");
  });

  test("4. Out-of-order stale GET, wrong runRevision, and late live replies after stop are rejected cleanly", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-race", sequence: 2, runRevision: 5, busy: true });
    const unsub = subscribeOpenBotRoom("room-race");
    cleanups.push(unsub);

    // Hold old GET #1 with rev 1
    relay.liveByRoom.set("room-race", [{
      roomId: "room-race", runId: "run-r", botId: "bot-a", sourceSequence: 2, runRevision: 5, revision: 1,
      phase: "responding", text: "旧快照 rev1",
    }]);
    const heldOld = relay.holdNextGet("room-race");
    const oldReq = loadBotRoomMessages("room-race");
    await heldOld.arrived;

    // Newer GET #2 returns rev 3
    relay.liveByRoom.set("room-race", [{
      roomId: "room-race", runId: "run-r", botId: "bot-a", sourceSequence: 2, runRevision: 5, revision: 3,
      phase: "responding", text: "新快照 rev3",
    }]);
    await loadBotRoomMessages("room-race");
    assert.equal(botRoomLiveStore.get().byRoom["room-race"]?.[0]?.revision, 3);

    // Release stale GET #1 -> MUST NOT regress to rev 1
    heldOld.release();
    await oldReq;
    assert.equal(botRoomLiveStore.get().byRoom["room-race"]?.[0]?.revision, 3);
    assert.equal(botRoomLiveStore.get().byRoom["room-race"]?.[0]?.text, "新快照 rev3");

    // Mismatched runRevision inside liveReplies -> ignored by protocol
    relay.liveByRoom.set("room-race", [{
      roomId: "room-race", runId: "run-r", botId: "bot-a", sourceSequence: 2, runRevision: 4, revision: 9,
      phase: "responding", text: "错代际快照",
    }]);
    await loadBotRoomMessages("room-race");
    assert.equal((botRoomLiveStore.get().byRoom["room-race"] ?? []).length, 0);

    // Restore valid rev 4, hold a GET, then stop room -> release held GET -> stays cleared!
    relay.liveByRoom.set("room-race", [{
      roomId: "room-race", runId: "run-r", botId: "bot-a", sourceSequence: 2, runRevision: 5, revision: 4,
      phase: "responding", text: "停止前快照",
    }]);
    await loadBotRoomMessages("room-race");
    assert.equal(botRoomLiveStore.get().byRoom["room-race"]?.length, 1);

    const heldPreStop = relay.holdNextGet("room-race");
    const preStopReq = loadBotRoomMessages("room-race");
    await heldPreStop.arrived;

    await stopBotRoom("room-race");
    assert.equal((botRoomLiveStore.get().byRoom["room-race"] ?? []).length, 0, "stop must immediately clear live previews");

    heldPreStop.release();
    await preStopReq;
    assert.equal((botRoomLiveStore.get().byRoom["room-race"] ?? []).length, 0, "late pre-stop GET must never resurrect live preview");
  });

  test("5. HTTP 503 resilience + WS disconnect immediately clears & fences in-flight GET + reconnect catches up", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-net", sequence: 2, runRevision: 2, busy: true });
    relay.liveByRoom.set("room-net", [{
      roomId: "room-net", runId: "run-n", botId: "bot-a", sourceSequence: 2, runRevision: 2, revision: 1,
      phase: "responding", text: "断线前预览",
    }]);
    const unsub = subscribeOpenBotRoom("room-net");
    cleanups.push(unsub);
    await loadBotRoomMessages("room-net");
    assert.equal(botRoomLiveStore.get().byRoom["room-net"]?.[0]?.text, "断线前预览");

    // 503 on GET does not wipe existing room messages or lock out future refreshes
    relay.nextStatus.set("GET /v1/assistant/bot-rooms/room-net/messages", 503);
    const after503 = await loadBotRoomMessages("room-net");
    assert.equal(after503?.messages.length, 1, "503 must preserve existing room messages");

    // Hold a GET, then simulate WS disconnect -> transient live preview clears immediately and late GET is fenced!
    const heldBeforeDrop = relay.holdNextGet("room-net");
    const dropReq = loadBotRoomMessages("room-net");
    await heldBeforeDrop.arrived;

    liveStore.set((s) => ({ ...s, link: "connecting" }));
    assert.equal((botRoomLiveStore.get().byRoom["room-net"] ?? []).length, 0, "WS disconnect must immediately clear live previews");

    heldBeforeDrop.release();
    await dropReq;
    assert.equal((botRoomLiveStore.get().byRoom["room-net"] ?? []).length, 0, "in-flight GET finishing after disconnect must not repopulate live previews");

    // Reconnect catches up subscribed room automatically
    relay.liveByRoom.set("room-net", [{
      roomId: "room-net", runId: "run-n", botId: "bot-a", sourceSequence: 2, runRevision: 2, revision: 3,
      phase: "responding", text: "重连后追平的最新预览",
    }]);
    const getsBeforeReconnect = relay.gets.length;
    liveStore.set((s) => ({ ...s, link: "online" }));
    await flush(60);
    assert.ok(relay.gets.length > getsBeforeReconnect, "WS reconnect must trigger catch-up GET for open room");
    assert.equal(botRoomLiveStore.get().byRoom["room-net"]?.[0]?.text, "重连后追平的最新预览");
  });

  test("6. A->B room switch clears A immediately and blocks cross-room late contamination", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-a", sequence: 2, runRevision: 2, busy: true });
    relay.seed({ roomId: "room-b", sequence: 1, runRevision: 1, busy: true });
    relay.liveByRoom.set("room-a", [{
      roomId: "room-a", runId: "run-a", botId: "bot-a", sourceSequence: 2, runRevision: 2, revision: 1,
      phase: "responding", text: "房间 A 预览",
    }]);
    relay.liveByRoom.set("room-b", [{
      roomId: "room-b", runId: "run-b", botId: "bot-a", sourceSequence: 1, runRevision: 1, revision: 1,
      phase: "thinking",
    }]);

    const unsubA = subscribeOpenBotRoom("room-a");
    await loadBotRoomMessages("room-a");
    assert.equal(botRoomLiveStore.get().byRoom["room-a"]?.length, 1);

    // Start in-flight GET for A, then switch A -> B before A's GET resolves!
    const heldA = relay.holdNextGet("room-a");
    const reqA = loadBotRoomMessages("room-a");
    await heldA.arrived;

    unsubA();
    assert.equal((botRoomLiveStore.get().byRoom["room-a"] ?? []).length, 0, "unsubscribing room A must clear its transient previews");
    const unsubB = subscribeOpenBotRoom("room-b");
    cleanups.push(unsubB);
    await loadBotRoomMessages("room-b");
    assert.equal(botRoomLiveStore.get().byRoom["room-b"]?.[0]?.runId, "run-b");

    // Release held GET for A + send late dirty marker for A -> ZERO contamination!
    heldA.release();
    await reqA;
    const getsForABefore = relay.gets.filter((g) => g.roomId === "room-a").length;
    notifyBotRoomChanged("room-a");
    await flush(40);
    assert.equal(relay.gets.filter((g) => g.roomId === "room-a").length, getsForABefore, "late dirty marker for closed room A must not fetch");
    assert.equal((botRoomLiveStore.get().byRoom["room-a"] ?? []).length, 0, "closed room A must stay empty");
    assert.equal(botRoomLiveStore.get().byRoom["room-b"]?.[0]?.runId, "run-b", "room B must remain isolated and intact");
  });

  test("7. Same-runRevision explicit [], member revocation, final bot/system receipt runId, and old-relay undefined compatibility", async () => {
    const relay = await setupRelay();
    relay.seed({ roomId: "room-rev", memberBotIds: ["bot-a", "bot-b"], sequence: 2, runRevision: 6, busy: true });
    const unsub = subscribeOpenBotRoom("room-rev");
    cleanups.push(unsub);

    // Two active live replies in group room
    relay.liveByRoom.set("room-rev", [
      { roomId: "room-rev", runId: "run-1", botId: "bot-a", sourceSequence: 2, runRevision: 6, revision: 1, phase: "responding", text: "A 在写" },
      { roomId: "room-rev", runId: "run-2", botId: "bot-b", sourceSequence: 2, runRevision: 6, revision: 1, phase: "responding", text: "B 在写" },
    ]);
    await loadBotRoomMessages("room-rev");
    assert.equal(botRoomLiveStore.get().byRoom["room-rev"]?.length, 2);

    // Member bot-b revoked -> loadBotRooms (incoming = undefined) revalidates and immediately evicts bot-b
    relay.rooms.get("room-rev")!.memberBotIds = ["bot-a"];
    await loadBotRooms();
    assert.deepEqual((botRoomLiveStore.get().byRoom["room-rev"] ?? []).map((x) => x.botId), ["bot-a"]);

    // Same runRevision explicit empty [] -> clears remaining preview
    relay.liveByRoom.set("room-rev", []);
    await loadBotRoomMessages("room-rev");
    assert.equal((botRoomLiveStore.get().byRoom["room-rev"] ?? []).length, 0, "explicit [] at same runRevision must clear old previews");

    // Final bot receipt carrying runId clears matching preview even if server still echoed it
    relay.liveByRoom.set("room-rev", [
      { roomId: "room-rev", runId: "run-3", botId: "bot-a", sourceSequence: 2, runRevision: 6, revision: 2, phase: "responding", text: "待落盘" },
    ]);
    await loadBotRoomMessages("room-rev");
    assert.equal(botRoomLiveStore.get().byRoom["room-rev"]?.[0]?.runId, "run-3");

    relay.rooms.get("room-rev")!.messages.push({
      messageId: "b-3", roomId: "room-rev", sequence: 3, role: "bot", botId: "bot-a", runId: "run-3", text: "正式完成回复", createdAt: Date.now(),
    });
    relay.rooms.get("room-rev")!.sequence = 3;
    await loadBotRoomMessages("room-rev");
    assert.equal((botRoomLiveStore.get().byRoom["room-rev"] ?? []).length, 0, "bot receipt with matching runId must immediately clear live preview");

    // Old relay compatibility: omit liveReplies completely -> legacy startBotRoomMessageSync polling still finishes cleanly
    relay.seed({ roomId: "room-legacy", sequence: 1, runRevision: 1, busy: true });
    relay.liveByRoom.delete("room-legacy");
    const unsubLegacy = subscribeOpenBotRoom("room-legacy");
    cleanups.push(unsubLegacy);
    await loadBotRoomMessages("room-legacy");
    assert.equal((botRoomLiveStore.get().byRoom["room-legacy"] ?? []).length, 0);

    const stopPoll = startBotRoomMessageSync("room-legacy", { intervalMs: 25, maxCycles: 4 });
    cleanups.push(stopPoll);
    await flush(35);
    relay.rooms.get("room-legacy")!.busy = false;
    relay.rooms.get("room-legacy")!.sequence = 2;
    relay.rooms.get("room-legacy")!.messages.push({
      messageId: "legacy-2", roomId: "room-legacy", sequence: 2, role: "bot", botId: "bot-a", text: "旧中继回复", createdAt: Date.now(),
    });
    await flush(60);
    const legacyRoom = botCollaborationStore.get().rooms.find((r) => r.roomId === "room-legacy");
    assert.equal(legacyRoom?.busy, false);
    assert.equal(legacyRoom?.messages.some((m) => m.text === "旧中继回复"), true);
  });

  test("8. Zero-delay cross-generation fences: disconnect/reopen/reset locks, drain microtask, stale unsubscribe, unsubscribed GET & pre-disconnect metadata", async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    // (8a) Pure zero-delay flight-slot invariants for both live & history locks
    const prevRefresherCalls: string[] = [];
    let currentRefresher: (roomId: string) => Promise<void> = async (roomId) => {
      prevRefresherCalls.push(roomId);
    };
    registerBotRoomLiveRefresher((rid) => currentRefresher(rid));

    const restoreDefaultRefresher = () => {
      registerBotRoomLiveRefresher(async (roomId) => {
        const cur = botCollaborationStore.get().rooms.find((r) => r.roomId === roomId);
        const maxSeq = cur ? cur.messages.reduce((mx, m) => Math.max(mx, m.sequence || 0), cur.nextAfterSequence ?? 0) : 0;
        await loadBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
      });
    };
    cleanups.push(restoreDefaultRefresher);

    for (const kind of ["live", "history"] as const) {
      const begin = kind === "live" ? beginBotRoomLiveFetch : beginBotRoomHistoryFetch;
      const calls: string[] = [];
      currentRefresher = async (rid) => { calls.push(rid); };

      // 1) Old in-flight across WS disconnect -> reconnect must NOT block reconnect catch-up
      resetBotRoomLiveSync();
      liveStore.set((s) => ({ ...s, link: "online" }));
      const unsub1 = subscribeOpenBotRoom(`reconnect-${kind}`);
      const endOld1 = begin(`reconnect-${kind}`);
      liveStore.set((s) => ({ ...s, link: "connecting" }));
      liveStore.set((s) => ({ ...s, link: "online" }));
      await flushMicrotasks();
      assert.deepEqual(calls, [`reconnect-${kind}`], `${kind}: reconnect catch-up must fire despite old in-flight`);
      endOld1();
      unsub1();

      // 2) Old in-flight across A -> close -> A + dirty marker must NOT block reopened room
      calls.length = 0;
      resetBotRoomLiveSync();
      liveStore.set((s) => ({ ...s, link: "online" }));
      const unsub2a = subscribeOpenBotRoom(`reopen-${kind}`);
      const endOld2 = begin(`reopen-${kind}`);
      unsub2a();
      const unsub2b = subscribeOpenBotRoom(`reopen-${kind}`);
      notifyBotRoomChanged(`reopen-${kind}`);
      await flushMicrotasks();
      assert.deepEqual(calls, [`reopen-${kind}`], `${kind}: reopened room dirty marker must fire despite old in-flight`);
      endOld2();
      unsub2b();

      // 3) Reset + reopen same roomId: old finally must NOT release new lock; new finally MUST drain trailing
      calls.length = 0;
      resetBotRoomLiveSync();
      liveStore.set((s) => ({ ...s, link: "online" }));
      const unsub3a = subscribeOpenBotRoom(`reset-${kind}`);
      const endOld3 = begin(`reset-${kind}`);
      resetBotRoomLiveSync();
      const unsub3b = subscribeOpenBotRoom(`reset-${kind}`);
      // Old unsubscribe from prior epoch MUST NOT decrement new identity's open refcount!
      unsub3a();
      assert.equal(isBotRoomOpen(`reset-${kind}`), true, `${kind}: stale unsubscribe must not close reopened room`);
      const endNew3 = begin(`reset-${kind}`);
      notifyBotRoomChanged(`reset-${kind}`);
      endOld3();
      await flushMicrotasks();
      assert.deepEqual(calls, [], `${kind}: old finally must never release new generation lock`);
      endNew3();
      await flushMicrotasks();
      assert.deepEqual(calls, [`reset-${kind}`], `${kind}: new finally must drain trailing dirty marker`);
      unsub3b();
    }

    // (8b) Queued drain microtask must be fenced across synchronous reset + reopen same roomId
    {
      const calls: string[] = [];
      currentRefresher = async (rid) => { calls.push(rid); };
      resetBotRoomLiveSync();
      liveStore.set((s) => ({ ...s, link: "online" }));
      const unsubOld = subscribeOpenBotRoom("cross");
      const endOld = beginBotRoomLiveFetch("cross");
      notifyBotRoomChanged("cross");
      endOld(); // queues drain microtask for old generation
      // Synchronously switch identity and reopen same roomId before microtask executes!
      resetBotRoomLiveSync();
      const unsubNew = subscribeOpenBotRoom("cross");
      await flushMicrotasks();
      assert.deepEqual(calls, [], "drain microtask from old epoch must never fire GET for new identity");
      unsubOld();
      assert.equal(isBotRoomOpen("cross"), true, "stale unsubOld after reset must preserve new open subscription");
      unsubNew();
    }

    // (8c) Unsubscribed plain GET started before first subscribe + late pre-disconnect metadata/messages cannot overwrite new generation
    restoreDefaultRefresher();
    const relay = await setupRelay();
    relay.seed({
      roomId: "room-fence",
      sequence: 1,
      runRevision: 1,
      busy: true,
      messages: [
        { messageId: "m-old-1", roomId: "room-fence", sequence: 1, role: "user", text: "旧代未订阅消息", createdAt: 1_700_000_000_000 },
      ],
    });
    relay.liveByRoom.set("room-fence", [{
      roomId: "room-fence", runId: "run-old", botId: "bot-a", sourceSequence: 1, runRevision: 1, revision: 1,
      phase: "responding", text: "旧未订阅快照",
    }]);

    // Start unsubscribed plain GET first, hold it
    const heldUnsub = relay.holdNextGet("room-fence");
    const unsubGetPromise = loadBotRoomMessages("room-fence");
    await heldUnsub.arrived;

    // Now first subscribe opens the room and newer server state arrives
    const unsubFence = subscribeOpenBotRoom("room-fence");
    cleanups.push(unsubFence);
    relay.rooms.get("room-fence")!.sequence = 2;
    relay.rooms.get("room-fence")!.runRevision = 2;
    relay.rooms.get("room-fence")!.busy = false;
    relay.rooms.get("room-fence")!.messages = [
      { messageId: "m-new-2", roomId: "room-fence", sequence: 2, role: "bot", botId: "bot-a", text: "首次订阅后的新代数据", createdAt: 1_700_000_002_000 },
    ];
    relay.liveByRoom.set("room-fence", []);
    await loadBotRoomMessages("room-fence");

    // Release earlier unsubscribed GET -> MUST NOT merge stale old message/metadata or resurrect live preview!
    heldUnsub.release();
    const unsubResult = await unsubGetPromise;
    assert.equal(unsubResult, null, "unsubscribed GET resolving after first subscribe must be fenced");
    const afterUnsub = botCollaborationStore.get().rooms.find((r) => r.roomId === "room-fence");
    assert.deepEqual(afterUnsub?.messages.map((m) => m.messageId), ["m-new-2"]);
    assert.equal(afterUnsub?.busy, false);
    assert.equal((botRoomLiveStore.get().byRoom["room-fence"] ?? []).length, 0);

    // Pre-disconnect full room metadata/messages resolving late AFTER WS disconnect -> reconnect MUST NOT overwrite post-disconnect state!
    relay.rooms.get("room-fence")!.sequence = 3;
    relay.rooms.get("room-fence")!.runRevision = 3;
    relay.rooms.get("room-fence")!.busy = true;
    relay.rooms.get("room-fence")!.messages = [
      { messageId: "m-pre-drop", roomId: "room-fence", sequence: 3, role: "user", text: "断连前旧快照消息", createdAt: 1_700_000_003_000 },
    ];
    const heldPreDrop = relay.holdNextGet("room-fence");
    const preDropPromise = loadBotRoomMessages("room-fence");
    await heldPreDrop.arrived;

    // Disconnect WS -> reconnect WS -> server has post-reconnect clean state
    relay.rooms.get("room-fence")!.sequence = 2;
    relay.rooms.get("room-fence")!.runRevision = 2;
    relay.rooms.get("room-fence")!.busy = false;
    relay.rooms.get("room-fence")!.messages = [
      { messageId: "m-new-2", roomId: "room-fence", sequence: 2, role: "bot", botId: "bot-a", text: "首次订阅后的新代数据", createdAt: 1_700_000_002_000 },
    ];
    liveStore.set((s) => ({ ...s, link: "connecting" }));
    liveStore.set((s) => ({ ...s, link: "online" }));

    // Release pre-disconnect GET late -> MUST be fenced (neither room metadata nor messages overwritten!)
    heldPreDrop.release();
    const preDropResult = await preDropPromise;
    assert.equal(preDropResult, null, "pre-disconnect GET resolving after disconnect must be fenced");
    const afterReconnect = botCollaborationStore.get().rooms.find((r) => r.roomId === "room-fence");
    assert.equal(afterReconnect?.busy, false, "pre-disconnect busy=true must not overwrite post-disconnect state");
    assert.equal(afterReconnect?.messages.some((m) => m.messageId === "m-pre-drop"), false, "pre-disconnect messages must not pollute post-disconnect room");
  });
});
