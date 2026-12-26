/**
 * Phase 2B contract & regression suite for Desktop + H5 Multi-Bot Frontend Alignment:
 * 1. Canonical 5-source `NeedsYouSource` + full field preservation (`id`, `createdAt`, `botId`, `actionLabel`, etc.) & legacy alias mapping.
 * 2. `BotRoomRecord` (`sequence`, `stoppedThroughSequence`) & `BotRoomMessage` (`messageId`, `role`, `botId`, `sequence`, `runId`, `mentions`) + sender resolution.
 * 3. Strict POST `/v1/assistant/bot-rooms/:roomId/messages` body guard (ONLY `{ text, requestId? }`, NEVER forbidden server-derived fields).
 * 4. Metadata-never-wipes-messages, `GET /:roomId/messages` history hydration, deleted-room tombstone/generation anti-resurrection, and busy/sequence targeted refresh.
 * 5. SSR render checks for all 5 source labels and `stoppedThroughSequence` UI state.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import type net from "node:net";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  ASSISTANT_NEEDS_YOU_PATH,
  BOT_HANDOFFS_API_PREFIX,
  BOT_PRESET_TEMPLATES as PROTOCOL_TEMPLATES,
  BOT_ROLE_KINDS,
  BOT_ROOMS_API_PREFIX,
  type BotRoomMessage as ProtocolBotRoomMessage,
  type BotRoomRecord as ProtocolBotRoomRecord,
  type NeedsYouOverview,
  type NeedsYouSource,
} from "@herdr-pocket/protocol";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "@radix-ui/react-portal") return { url: "virtual-radix-portal:", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url === "virtual-radix-portal:") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantTeamHeaderButton, BotActivityPanel } = await import("../src/components/BotActivityPanel.tsx");
const { BotRoomPanel } = await import("../src/components/BotRoomPanel.tsx");
const { BotSidePanel } = await import("../src/components/BotSidePanel.tsx");
const { BotTeamRosterSection } = await import("../src/components/BotTeamRosterSection.tsx");
const { botSideSurfaceStore, openBotDirectSideSurface, openBotRoomSideSurface, resetBotSideSurface } = await import("../src/lib/botLifecycle.ts");
const { QuotaAlertDock } = await import("../src/components/QuotaAlertDock.tsx");
const { setHostQuotasSnapshot, quotaAlertCenterStore } = await import("../src/lib/hostQuotasStore.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");
const collab = await import("../src/lib/botCollaborationClient.ts");
const { createProjectBot, deleteProjectBot, projectBotStore, updateProjectBot } = await import("../src/lib/projectBotClient.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");

const FORBIDDEN_POST_KEYS = ["role", "botId", "fromBotId", "runId", "incidentKey", "sequence"] as const;
const FORBIDDEN_UI_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const NATIVE_FORM_CONTROL_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

describe("Phase 2B Desktop & H5 Multi-Bot Protocol Contract Alignment", () => {
  test("1. Needs-You 5-source round-trip preserves id/createdAt/botId/actionLabel without downgrading and maps legacy aliases", () => {
    assert.equal(collab.NEEDS_YOU_API_PATH, ASSISTANT_NEEDS_YOU_PATH);
    assert.equal(collab.BOT_ROOMS_API_PATH, BOT_ROOMS_API_PREFIX);
    assert.equal(collab.BOT_HANDOFFS_API_PATH, BOT_HANDOFFS_API_PREFIX);
    assert.deepEqual(collab.BOT_PRESET_TEMPLATES.map((t) => [t.id, t.roleKind]), PROTOCOL_TEMPLATES.map((t) => [t.id, t.roleKind]));
    assert.deepEqual([...collab.BOT_ROLE_KINDS], [...BOT_ROLE_KINDS]);

    const payload: NeedsYouOverview = {
      generatedAt: 1_700_000_100_000,
      nowCount: 3,
      todayCount: 2,
      items: [
        {
          id: "agent:h1/hc:1", urgency: "now", source: "agent_blocked", title: "终端等待确认", summary: "确认是否继续执行",
          createdAt: 1_700_000_001_000, deviceId: "h1", spaceId: "sp-1", spaceName: "核心服务", agentKey: "h1/hc:1", actionLabel: "打开会话",
        },
        {
          id: "approval:act-9", urgency: "now", source: "approval", title: "等待你的批准", summary: "发送命令到主机",
          createdAt: 1_700_000_002_000, deviceId: "h1", agentKey: "h1/hc:1", itemId: "asst-msg-9", actionLabel: "查看审批",
        },
        {
          id: "decision:it-5", urgency: "now", source: "bot_decision", title: "确认数据库方案", summary: "请决定索引策略",
          createdAt: 1_700_000_003_000, botId: "bot-pm", deviceId: "h1", spaceId: "sp-1", spaceName: "核心服务", itemId: "it-5", actionLabel: "去决定",
        },
        {
          id: "handoff:run-7", urgency: "today", source: "handoff", title: "转交遇阻 · 审查员", summary: "未收到答复",
          createdAt: 1_700_000_004_000, botId: "bot-rev", itemId: "it-5", actionLabel: "查看转交",
        },
        {
          id: "schedule:task-2", urgency: "today", source: "schedule", title: "夜间巡检汇总", summary: "构建全部通过",
          createdAt: 1_700_000_005_000, itemId: "asst-msg-12", actionLabel: "查看结果",
        },
      ],
    };

    const parsed = collab.normalizeNeedsYouSnapshot(payload);
    assert.ok(parsed);
    assert.equal(parsed.generatedAt, 1_700_000_100_000);
    assert.equal(parsed.nowCount, 3);
    assert.equal(parsed.todayCount, 2);
    assert.deepEqual(
      parsed.items.map((it) => it.source),
      ["agent_blocked", "approval", "bot_decision", "handoff", "schedule"] satisfies NeedsYouSource[],
    );
    assert.equal(parsed.items[0]!.id, "agent:h1/hc:1");
    assert.equal(parsed.items[0]!.createdAt, 1_700_000_001_000);
    assert.equal(parsed.items[0]!.spaceId, "sp-1");
    assert.equal(parsed.items[0]!.spaceName, "核心服务");
    assert.equal(parsed.items[2]!.botId, "bot-pm");
    assert.equal(parsed.items[2]!.projectId, "bot-pm");
    assert.equal(parsed.items[2]!.actionLabel, "去决定");
    assert.equal(parsed.items[3]!.source, "handoff");
    assert.equal(parsed.items[4]!.source, "schedule");

    // Legacy alias compatibility without ever downgrading to non-canonical source strings
    const legacy = collab.normalizeNeedsYouSnapshot({
      generatedAt: 9_000,
      items: [
        { id: "leg-a", source: "agent", title: "旧阻塞", agentKey: "h1/1", updatedAt: 4_100 },
        { id: "leg-b", source: "project_bot", title: "旧请示", projectId: "bot-pm", updatedAt: 4_200 },
        { id: "leg-c", source: "assistant", title: "旧审批", updatedAt: 4_300 },
      ],
    });
    assert.ok(legacy);
    assert.deepEqual(legacy.items.map((it) => it.source), ["agent_blocked", "bot_decision", "approval"]);
    assert.equal(legacy.items[1]!.botId, "bot-pm");
    assert.equal(legacy.items[0]!.createdAt, 4_100);
    assert.deepEqual(collab.NEEDS_YOU_SOURCE_LABELS, {
      agent_blocked: "等待输入",
      approval: "待审批",
      bot_decision: "助理请示",
      handoff: "协作交接",
      schedule: "定时提醒",
    });
  });

  test("2. BotRoomMessage canonical fields + sender resolution against projectBots + stoppedThroughSequence state", () => {
    const bots = [
      { projectId: "bot-pm", name: "产品经理" },
      { projectId: "bot-rev", name: "代码审查官" },
    ];
    const userMsg = collab.normalizeBotRoomMessage(
      { messageId: "m-1", roomId: "r-1", sequence: 1, role: "user", text: "@代码审查官 看下改动", createdAt: 1000, mentions: ["bot-rev"] },
      "r-1",
      bots,
    );
    const botMsg = collab.normalizeBotRoomMessage(
      { messageId: "m-2", roomId: "r-1", sequence: 2, role: "bot", botId: "bot-rev", runId: "run-42", incidentKey: "pbanswer:bot-rev:run-42", text: "边界检查通过", createdAt: 2000 },
      "r-1",
      bots,
    );
    const sysMsg = collab.normalizeBotRoomMessage(
      { messageId: "m-3", roomId: "r-1", sequence: 3, role: "system", text: "已停止本轮回复", createdAt: 3000 },
      "r-1",
      bots,
    );
    const unknownBotMsg = collab.normalizeBotRoomMessage(
      { messageId: "m-4", roomId: "r-1", sequence: 4, role: "bot", botId: "bot-missing", text: "未知助理消息", createdAt: 4000 },
      "r-1",
      bots,
    );

    assert.equal(userMsg?.messageId, "m-1");
    assert.equal(userMsg?.senderName, "你");
    assert.deepEqual(userMsg?.mentions, ["bot-rev"]);
    assert.equal(botMsg?.botId, "bot-rev");
    assert.equal(botMsg?.runId, "run-42");
    assert.equal(botMsg?.incidentKey, "pbanswer:bot-rev:run-42");
    assert.equal(botMsg?.senderName, "代码审查官");
    assert.equal(sysMsg?.senderName, "系统");
    assert.equal(unknownBotMsg?.senderName, "协作助理");
    assert.equal(collab.resolveBotRoomSenderName(botMsg!, bots), "代码审查官");

    assert.equal(collab.isBotRoomStopped({ sequence: 2, stoppedThroughSequence: 0 }), false);
    assert.equal(collab.isBotRoomStopped({ sequence: 2, stoppedThroughSequence: 2 }), true);
    assert.equal(collab.isBotRoomStopped({ sequence: 3, stoppedThroughSequence: 2 }), false);
  });

  test("3. Real HTTP Relay contract: strict POST body, GET /:roomId/messages hydration, metadata-never-wipes-messages, tombstone anti-resurrection & busy sync", async (t) => {
    const rooms = new Map<string, ProtocolBotRoomRecord>();
    const messagesByRoom = new Map<string, ProtocolBotRoomMessage[]>();
    const postedBodies: Array<Record<string, unknown>> = [];
    const getMessagesHits: string[] = [];
    let holdRaceGet: (() => void) | null = null;
    let holdRacePost: (() => void) | null = null;
    let raceGetStarted: (() => void) | null = null;
    let racePostStarted: (() => void) | null = null;

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      let body: Record<string, unknown> = {};
      if (req.method === "POST" || req.method === "DELETE") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw) body = JSON.parse(raw) as Record<string, unknown>;
      }

      if (p === BOT_ROOMS_API_PREFIX && req.method === "GET") {
        // Real Relay returns pure room metadata WITHOUT `messages`
        return send(200, { rooms: [...rooms.values()] });
      }
      if (p === BOT_ROOMS_API_PREFIX && req.method === "POST") {
        const id = body.name === "竞态房间" ? "room-race" : "room-live";
        const room: ProtocolBotRoomRecord = {
          roomId: id,
          name: String(body.name),
          memberBotIds: body.memberBotIds as string[],
          leadBotId: String(body.leadBotId || (body.memberBotIds as string[])[0]),
          replyMode: (body.replyMode as ProtocolBotRoomRecord["replyMode"]) || "lead",
          sequence: 0,
          stoppedThroughSequence: 0,
          createdAt: 100,
          updatedAt: 100,
        };
        rooms.set(id, room);
        messagesByRoom.set(id, []);
        return send(201, { room });
      }
      const msgMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && req.method === "GET") {
        const id = decodeURIComponent(msgMatch[1]!);
        getMessagesHits.push(`${id}${url.search}`);
        if (id === "room-race") {
          raceGetStarted?.();
          await new Promise<void>((resolve) => { holdRaceGet = resolve; });
          return send(200, {
            room: { roomId: id, name: "竞态房间", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 1, stoppedThroughSequence: 0, createdAt: 100, updatedAt: 150 },
            messages: [{ messageId: "late-m1", roomId: id, sequence: 1, role: "bot", botId: "bot-pm", text: "迟到消息", createdAt: 150 }],
          });
        }
        const room = rooms.get(id);
        if (!room) return send(404, { error: "not_found" });
        const allMsgs = messagesByRoom.get(id) ?? [];
        const afterSeq = url.searchParams.has("afterSequence") ? Number(url.searchParams.get("afterSequence")) : null;
        const beforeSeq = url.searchParams.has("beforeSequence") ? Number(url.searchParams.get("beforeSequence")) : null;
        const filtered = afterSeq !== null ? allMsgs.filter((m) => m.sequence > afterSeq) : beforeSeq !== null ? allMsgs.filter((m) => m.sequence < beforeSeq) : allMsgs;
        return send(200, {
          rooms: [...rooms.values()],
          room,
          messages: filtered,
          hasMore: beforeSeq !== null ? false : Boolean(allMsgs.length && allMsgs[0]!.sequence > 1),
          ...(beforeSeq === null && allMsgs.length && allMsgs[0]!.sequence > 1 ? { nextBeforeSequence: allMsgs[0]!.sequence } : {}),
          ...(allMsgs.length ? { nextAfterSequence: allMsgs[allMsgs.length - 1]!.sequence } : {}),
        });
      }
      if (msgMatch && req.method === "POST") {
        const id = decodeURIComponent(msgMatch[1]!);
        postedBodies.push(body);
        if (FORBIDDEN_POST_KEYS.some((k) => k in body) || "mentions" in body) {
          return send(400, { error: "invalid", message: "房间消息不能指定发送身份或序号" });
        }
        if (id === "room-race") {
          racePostStarted?.();
          await new Promise<void>((resolve) => { holdRacePost = resolve; });
          return send(201, {
            room: { roomId: id, name: "竞态房间", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead", sequence: 2, stoppedThroughSequence: 0, createdAt: 100, updatedAt: 160 },
            message: { messageId: "late-u2", roomId: id, sequence: 2, role: "user", text: String(body.text), createdAt: 160 },
            handoffs: [],
            deduplicated: false,
          });
        }
        const room = rooms.get(id);
        if (!room) return send(404, { error: "not_found" });
        const nextSeq = room.sequence + 1;
        room.sequence = nextSeq;
        room.updatedAt = 200 + nextSeq;
        const userMessage: ProtocolBotRoomMessage = {
          messageId: `u-${nextSeq}`,
          roomId: id,
          sequence: nextSeq,
          role: "user",
          text: String(body.text),
          createdAt: 200 + nextSeq,
        };
        messagesByRoom.get(id)!.push(userMessage);
        // Simulate async bot reply arriving shortly after POST returns metadata-only room + running handoff
        setTimeout(() => {
          const r = rooms.get(id);
          if (!r || r.stoppedThroughSequence >= nextSeq) return;
          const botSeq = r.sequence + 1;
          r.sequence = botSeq;
          r.updatedAt = 300 + botSeq;
          messagesByRoom.get(id)!.push({
            messageId: `b-${botSeq}`,
            roomId: id,
            sequence: botSeq,
            role: "bot",
            botId: "bot-rev",
            runId: `run-${botSeq}`,
            text: "异步审查完成",
            createdAt: 300 + botSeq,
          });
        }, 35);
        return send(201, {
          message: userMessage,
          handoffs: [{ runId: `run-${nextSeq}`, status: "running", fromBotId: "@viewer", toBotId: "bot-rev", kind: "question", text: userMessage.text, roomId: id, sequence: nextSeq, depth: 1, createdAt: 200, updatedAt: 200 }],
          room, // Pure metadata WITHOUT `messages`
          deduplicated: false,
        });
      }
      const stopMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/stop$/);
      if (stopMatch && req.method === "POST") {
        const id = decodeURIComponent(stopMatch[1]!);
        const room = rooms.get(id)!;
        room.stoppedThroughSequence = room.sequence;
        room.updatedAt = 900;
        return send(200, { room }); // Pure metadata WITHOUT `messages`
      }
      const delMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)$/);
      if (delMatch && req.method === "DELETE") {
        const id = decodeURIComponent(delMatch[1]!);
        rooms.delete(id);
        messagesByRoom.delete(id);
        return send(200, { ok: true, deleted: true });
      }
      return send(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevCollab = collab.botCollaborationStore.get();
    const prevBot = projectBotStore.get();
    t.after(async () => {
      settingsStore.set(prevSettings);
      collab.botCollaborationStore.set(prevCollab);
      projectBotStore.set(prevBot);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    collab.botCollaborationStore.set({ ...prevCollab, rooms: [], activeRoomId: null });
    projectBotStore.set({
      ...prevBot,
      overview: {
        generatedAt: 1, llmCalls: 0, activeProjectId: "bot-pm", totalProjects: 2,
        totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
        projects: [
          { bot: { projectId: "bot-pm", name: "产品经理", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 1 },
          { bot: { projectId: "bot-rev", name: "代码审查官", repoPath: "/workspace/demo", color: "#2563EB", soulSummary: "", memorySummary: "", secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 1 }, counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 0, latestUpdatedAt: 1 },
        ],
      },
    });

    await collab.createBotRoom({ name: "联调房间", memberBotIds: ["bot-pm", "bot-rev"], leadBotId: "bot-pm", replyMode: "mentions" });

    // (a) Opening room calls GET /:roomId/messages
    messagesByRoom.get("room-live")!.push({ messageId: "hist-1", roomId: "room-live", sequence: 1, role: "bot", botId: "bot-pm", text: "历史开场白", createdAt: 110 });
    rooms.get("room-live")!.sequence = 1;
    const loaded = await collab.loadBotRoomMessages("room-live");
    assert.ok(getMessagesHits.includes("room-live"));
    assert.equal(loaded?.messages.length, 1);
    assert.equal(loaded?.messages[0]?.senderName, "产品经理");

    // (b) Metadata-only GET /bot-rooms MUST preserve existing messages
    await collab.loadBotRooms();
    assert.equal(collab.botCollaborationStore.get().rooms[0]?.messages.length, 1, "metadata refresh must NEVER wipe messages");

    // (e) Strict POST body & metadata-only POST response merges user message without wiping history
    const afterPost = await collab.sendBotRoomMessage("room-live", "@代码审查官 检查接口", { requestId: "req-101" });
    assert.deepEqual(postedBodies[0], { text: "@代码审查官 检查接口", requestId: "req-101" });
    for (const forbidden of FORBIDDEN_POST_KEYS) assert.equal(forbidden in postedBodies[0]!, false);
    assert.equal(afterPost?.messages.length, 2, "must retain hist-1 AND append u-2");
    assert.equal(afterPost?.busy, true, "active handoff marks room busy");

    // (d) Sequence/busy-driven targeted refresh uses ?afterSequence=<maxSeq>, pulls async bot reply, and preserves earlier messages
    const stopSync = collab.startBotRoomMessageSync("room-live", { intervalMs: 25, maxCycles: 12 });
    await new Promise((r) => setTimeout(r, 140));
    stopSync();
    const afterSync = collab.botCollaborationStore.get().rooms.find((r) => r.roomId === "room-live");
    assert.ok(getMessagesHits.some((h) => h.startsWith("room-live?afterSequence=")), "busy poll must pass ?afterSequence=");
    assert.equal(afterSync?.messages.length, 3, "async bot reply b-3 must be pulled by GET /:roomId/messages");
    assert.deepEqual(afterSync?.messages.map((m) => m.messageId), ["hist-1", "u-2", "b-3"]);
    assert.equal(afterSync?.messages[2]?.senderName, "代码审查官");
    assert.equal(afterSync?.busy, false, "receiving expected bot reply clears busy");

    // Incremental ?beforeSequence pagination & sequence-gap tolerance
    messagesByRoom.get("room-live")!.unshift({ messageId: "hist-0", roomId: "room-live", sequence: 0, role: "system", text: "更早消息", createdAt: 90 });
    await collab.loadBotRoomMessages("room-live", { beforeSequence: 1 });
    assert.ok(getMessagesHits.includes("room-live?beforeSequence=1"));
    const afterOlder = collab.botCollaborationStore.get().rooms.find((r) => r.roomId === "room-live");
    assert.equal(afterOlder?.messages.some((m) => m.messageId === "hist-0"), true);

    // stopBotRoom updates stoppedThroughSequence WITHOUT wiping messages
    const stopped = await collab.stopBotRoom("room-live");
    assert.equal(stopped?.stoppedThroughSequence, 3);
    assert.equal(collab.isBotRoomStopped(stopped), true);
    assert.equal(stopped?.messages.length, 4, "stopBotRoom must preserve existing messages");

    // (c) Deleted-room tombstone & generation guard prevents late GET/POST resurrection
    await collab.createBotRoom({ name: "竞态房间", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" });
    const getStarted = new Promise<void>((r) => { raceGetStarted = r; });
    const postStarted = new Promise<void>((r) => { racePostStarted = r; });
    const lateGetPromise = collab.loadBotRoomMessages("room-race");
    const latePostPromise = collab.sendBotRoomMessage("room-race", "迟到发言");
    await Promise.all([getStarted, postStarted]);
    await collab.deleteBotRoom("room-race");
    assert.equal(collab.botCollaborationStore.get().rooms.some((r) => r.roomId === "room-race"), false);
    holdRaceGet?.();
    holdRacePost?.();
    await Promise.all([lateGetPromise, latePostPromise]);
    assert.equal(collab.botCollaborationStore.get().rooms.some((r) => r.roomId === "room-race"), false, "late GET/POST must NEVER resurrect deleted room");
  });

  test("4. BotActivityPanel, BotRoomPanel, BotTeamRosterSection & BotSidePanel render all 5 NeedsYou source badges, room controls, and zero forbidden wording", () => {
    const prevCollab = collab.botCollaborationStore.get();
    const prevBot = projectBotStore.get();
    const prevLive = liveStore.get();
    try {
      const sampleBots = [
        {
          projectId: "bot-pm",
          name: "产品推进",
          repoPath: "/workspace/demo",
          deviceId: "h1",
          spaceId: "sp-1",
          spaceName: "核心服务",
          roleKind: "project" as const,
          color: "#E11D48",
          soulSummary: "",
          memorySummary: "",
          secretGrants: [],
          advisorEnabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          projectId: "bot-rev",
          name: "代码审查官",
          repoPath: "/workspace/review",
          roleKind: "reviewer" as const,
          color: "#2563EB",
          soulSummary: "",
          memorySummary: "",
          secretGrants: [],
          advisorEnabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 1,
          llmCalls: 0,
          activeProjectId: "bot-pm",
          totalProjects: 2,
          totals: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [
            {
              bot: sampleBots[0]!,
              counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
              totalItems: 1,
              latestUpdatedAt: 30,
            },
            {
              bot: sampleBots[1]!,
              counts: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 },
              totalItems: 0,
              latestUpdatedAt: 20,
            },
          ],
        },
      });
      liveStore.set({
        ...prevLive,
        agents: {
          h1: [
            {
              key: "h1/hc:1",
              deviceId: "h1",
              localId: "hc:1",
              title: "核心服务终端",
              cwd: "/workspace/demo",
              where: "/workspace/demo",
              space: "核心服务",
              status: "blocked",
              harness: "claude",
              updatedAt: 100,
            } as never,
          ],
        },
      });
      collab.botCollaborationStore.set({
        ...prevCollab,
        panelOpen: true,
        panelTab: "overview",
        panelBotId: "bot-pm",
        needsYou: {
          generatedAt: 100,
          nowCount: 3,
          todayCount: 2,
          items: [
            { id: "a1", urgency: "now", source: "agent_blocked", title: "会话阻塞", summary: "等待终端确认", agentKey: "h1/hc:1", actionLabel: "打开会话", createdAt: 10, updatedAt: 10 },
            { id: "a2", urgency: "now", source: "approval", title: "审批动作", summary: "确认执行发布", actionLabel: "查看审批", createdAt: 20, updatedAt: 20 },
            { id: "a3", urgency: "now", source: "bot_decision", title: "助理决策", summary: "确认索引范围", botId: "bot-pm", projectId: "bot-pm", actionLabel: "去决定", createdAt: 30, updatedAt: 30 },
            { id: "a4", urgency: "today", source: "handoff", title: "交接异常", summary: "等待审查员接手", botId: "bot-rev", actionLabel: "查看转交", createdAt: 40, updatedAt: 40 },
            { id: "a5", urgency: "today", source: "schedule", title: "定时汇报", summary: "夜间巡检完毕", actionLabel: "查看结果", createdAt: 50, updatedAt: 50 },
          ],
        },
        rooms: [{
          roomId: "r-stop",
          name: "发版房间",
          memberBotIds: ["bot-pm", "bot-rev"],
          leadBotId: "bot-pm",
          replyMode: "lead",
          sequence: 2,
          stoppedThroughSequence: 2,
          createdAt: 10,
          updatedAt: 20,
          messages: [
            { id: "m1", messageId: "m1", roomId: "r-stop", sequence: 1, role: "user", senderType: "user", senderId: "user", senderName: "你", text: "开始检查", createdAt: 10 },
            { id: "m2", messageId: "m2", roomId: "r-stop", sequence: 2, role: "bot", senderType: "bot", botId: "bot-pm", senderId: "bot-pm", senderName: "产品推进", text: "已完成第一轮", createdAt: 20 },
          ],
        }],
        activeRoomId: "r-stop",
      });

      // 1. Render real BotActivityPanel (overview tab) inside PocketModal
      const actOverviewHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotActivityPanel)));
      assert.ok(actOverviewHtml.includes('data-testid="bot-activity-panel"'), "BotActivityPanel modal content must render");
      assert.ok(actOverviewHtml.includes("协作助理与多助理房间"));
      assert.ok(actOverviewHtml.includes('data-testid="bot-panel-tab-overview"'));
      assert.ok(actOverviewHtml.includes('data-testid="bot-panel-tab-rooms"'));
      assert.match(actOverviewHtml, /data-testid="bot-panel-tab-overview"[^>]*class="[^"]*v3-pane-mode-text/, "overview tab must carry v3-pane-mode-text so Chinese text never overlaps at 22px");
      assert.match(actOverviewHtml, /data-testid="bot-panel-tab-rooms"[^>]*class="[^"]*v3-pane-mode-text/, "rooms tab must carry v3-pane-mode-text so Chinese text never overlaps at 22px");
      assert.ok(actOverviewHtml.includes("协作房间 (1)"));
      assert.ok(actOverviewHtml.includes('data-testid="bot-panel-inline-settings-btn"'));

      // Verify all 5 canonical Needs-You sources, labels, titles, and action buttons in rendered HTML
      const expectedSources: Array<[NeedsYouSource, string, string, string]> = [
        ["agent_blocked", collab.NEEDS_YOU_SOURCE_LABELS.agent_blocked, "会话阻塞", "打开会话"],
        ["approval", collab.NEEDS_YOU_SOURCE_LABELS.approval, "审批动作", "查看审批"],
        ["bot_decision", collab.NEEDS_YOU_SOURCE_LABELS.bot_decision, "助理决策", "去决定"],
        ["handoff", collab.NEEDS_YOU_SOURCE_LABELS.handoff, "交接异常", "查看转交"],
        ["schedule", collab.NEEDS_YOU_SOURCE_LABELS.schedule, "定时汇报", "查看结果"],
      ];
      for (const [source, label, title, action] of expectedSources) {
        assert.ok(actOverviewHtml.includes(`data-testid="bot-needs-you-item-${source}"`), `missing source row ${source}`);
        assert.ok(actOverviewHtml.includes(label), `missing source label ${label}`);
        assert.ok(actOverviewHtml.includes(title), `missing item title ${title}`);
        assert.ok(actOverviewHtml.includes(action), `missing action label ${action}`);
      }
      assert.ok(actOverviewHtml.includes('data-testid="bot-panel-bound-space-section"'));
      assert.ok(actOverviewHtml.includes("核心服务终端"));
      assert.ok(actOverviewHtml.includes("一键进入空间"));
      assert.ok(actOverviewHtml.includes("直达会话"));

      // 2. Switch BotActivityPanel to rooms tab via real store action and verify rendered BotRoomPanel inside modal
      collab.setBotActivityPanelTab("rooms");
      const actRoomsHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotActivityPanel)));
      assert.ok(actRoomsHtml.includes('data-testid="bot-panel-rooms-view"'));
      assert.ok(actRoomsHtml.includes('data-testid="bot-room-active-view"'));
      assert.ok(actRoomsHtml.includes('data-testid="bot-room-stopped-badge"'));
      assert.ok(actRoomsHtml.includes("已停止"));
      assert.ok(actRoomsHtml.includes("已停于此"));
      assert.ok(actRoomsHtml.includes("开始检查"));
      assert.ok(actRoomsHtml.includes("已完成第一轮"));
      assert.ok(actRoomsHtml.includes("产品推进"));
      assert.ok(actRoomsHtml.includes('data-testid="bot-room-message-input"'));
      assert.ok(actRoomsHtml.includes('data-testid="bot-room-send-btn"'));
      assert.ok(actRoomsHtml.includes('data-testid="bot-room-stop-btn"'));

      // 3. Standalone BotRoomPanel (stopped + active busy room states)
      const roomHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotRoomPanel, { bots: sampleBots })));
      assert.ok(roomHtml.includes('data-testid="bot-room-stopped-badge"'));
      assert.ok(roomHtml.includes("已停于此"));

      collab.botCollaborationStore.set((prev) => ({
        ...prev,
        rooms: prev.rooms.map((r) => ({ ...r, stoppedThroughSequence: 0, busy: true })),
      }));
      const busyRoomHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotRoomPanel, { bots: sampleBots })));
      assert.equal(busyRoomHtml.includes('data-testid="bot-room-stopped-badge"'), false);
      assert.ok(busyRoomHtml.includes("协作中"));
      assert.ok(busyRoomHtml.includes('data-testid="bot-room-stop-btn"'));
      assert.ok(busyRoomHtml.includes('data-testid="bot-room-send-btn"'));

      // 4. Closing BotActivityPanel via real store action unmounts modal content
      collab.closeBotActivityPanel();
      const actClosedHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotActivityPanel)));
      assert.equal(actClosedHtml.includes('data-testid="bot-activity-panel"'), false);

      // 5. Render right-rail BotTeamRosterSection, BotSidePanel (1v1 + room), and AssistantTeamHeaderButton
      const rosterHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotTeamRosterSection)));
      assert.ok(rosterHtml.includes('data-testid="bot-team-roster"'));
      assert.ok(rosterHtml.includes("协作小队"));
      assert.ok(rosterHtml.includes('data-testid="bot-team-item-bot-pm"'));
      assert.ok(rosterHtml.includes("产品推进"));
      assert.ok(rosterHtml.includes('data-testid="bot-team-needs-bot-pm"'));
      assert.ok(rosterHtml.includes('data-testid="bot-team-rooms-entry"'));
      assert.ok(rosterHtml.includes("协作房间 (1)"));

      openBotDirectSideSurface("bot-pm", "chat");
      const botSideDirectHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "bot", canWide: true, onCloseCard: () => {} })),
      );
      assert.ok(botSideDirectHtml.includes('data-testid="bot-side-panel"'));
      assert.ok(botSideDirectHtml.includes('data-testid="bot-side-back-btn"'));
      assert.ok(botSideDirectHtml.includes('data-testid="bot-side-avatar-btn"'));
      assert.ok(botSideDirectHtml.includes("一键进空间"));

      openBotRoomSideSurface("r-stop");
      const botSideRoomHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "room", canWide: true, onCloseCard: () => {} })),
      );
      assert.ok(botSideRoomHtml.includes('data-testid="bot-room-side-head"'));
      assert.ok(botSideRoomHtml.includes("发版房间"));
      resetBotSideSurface();
      assert.equal(botSideSurfaceStore.get().tab, "assistant");

      const headerBtnHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(AssistantTeamHeaderButton, { compact: true })));
      assert.ok(headerBtnHtml.includes('data-testid="assistant-team-shortcut"'));
      assert.ok(headerBtnHtml.includes("需要你"));

      // 6. Rendered output guardrails: zero raw /v1/assistant/ URLs, zero forbidden wording, zero emojis, zero native OS controls
      for (const [label, html] of [
        ["BotActivityPanel(overview)", actOverviewHtml],
        ["BotActivityPanel(rooms)", actRoomsHtml],
        ["BotRoomPanel(stopped)", roomHtml],
        ["BotRoomPanel(busy)", busyRoomHtml],
        ["BotTeamRosterSection", rosterHtml],
        ["BotSidePanel(direct)", botSideDirectHtml],
        ["BotSidePanel(room)", botSideRoomHtml],
        ["AssistantTeamHeaderButton", headerBtnHtml],
      ] as const) {
        assert.equal(html.includes("/v1/assistant/"), false, `${label}: must not expose raw /v1/assistant/ path`);
        assert.equal(FORBIDDEN_UI_WORDING_RE.test(html), false, `${label}: must not contain forbidden wording`);
        assert.equal(EMOJI_RE.test(html), false, `${label}: must not contain emojis`);
        assert.equal(NATIVE_FORM_CONTROL_RE.test(html), false, `${label}: must not render native OS form controls`);
      }
    } finally {
      collab.botCollaborationStore.set(prevCollab);
      projectBotStore.set(prevBot);
      liveStore.set(prevLive);
    }
  });

  test("5. Desktop room 503 resilience (DELETE/stop), monotonic out-of-order GET/ACK watermarks, and newly-created room survival", async (t) => {
    const rooms = new Map<string, ProtocolBotRoomRecord & { busy?: boolean }>();
    const messagesByRoom = new Map<string, ProtocolBotRoomMessage[]>();
    let failDeleteStatus: number | null = null;
    let failStopStatus: number | null = null;
    let holdNextGet: (() => void) | null = null;
    let onGetHeld: (() => void) | null = null;
    let holdNextList: (() => void) | null = null;
    let onListHeld: (() => void) | null = null;
    let holdNextStop: (() => void) | null = null;
    let onStopHeld: (() => void) | null = null;
    let holdNextPost: (() => void) | null = null;
    let onPostHeld: (() => void) | null = null;
    let getPollCount = 0;

    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = u.pathname;
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (code: number, payload: unknown) => {
        res.writeHead(code, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(payload));
      };

      if (p === BOT_ROOMS_API_PREFIX && req.method === "GET") {
        const snapshot = [...rooms.values()].map((r) => ({ ...r }));
        if (onListHeld) {
          const mark = onListHeld;
          onListHeld = null;
          mark();
          await new Promise<void>((resolve) => { holdNextList = resolve; });
        }
        return send(200, { rooms: snapshot });
      }
      if (p === BOT_ROOMS_API_PREFIX && req.method === "POST") {
        const roomId = `room-new-${rooms.size + 1}`;
        const rec: ProtocolBotRoomRecord & { busy?: boolean } = {
          roomId, name: String(body.name || "新房间"), memberBotIds: body.memberBotIds ?? ["bot-pm"],
          leadBotId: body.leadBotId ?? "bot-pm", replyMode: body.replyMode ?? "lead",
          sequence: 0, stoppedThroughSequence: 0, busy: false, createdAt: 100, updatedAt: 100,
        };
        rooms.set(roomId, rec);
        messagesByRoom.set(roomId, []);
        return send(201, { room: { ...rec } });
      }
      const msgMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && req.method === "GET") {
        const id = decodeURIComponent(msgMatch[1]!);
        getPollCount += 1;
        const roomSnap = rooms.get(id) ? { ...rooms.get(id)! } : undefined;
        const msgSnap = [...(messagesByRoom.get(id) ?? [])];
        if (onGetHeld) {
          const mark = onGetHeld;
          onGetHeld = null;
          mark();
          await new Promise<void>((resolve) => { holdNextGet = resolve; });
        }
        if (!roomSnap) return send(404, { error: { code: "not_found", message: "not_found" } });
        return send(200, { room: roomSnap, messages: msgSnap, hasMore: false });
      }
      if (msgMatch && req.method === "POST") {
        const id = decodeURIComponent(msgMatch[1]!);
        const room = rooms.get(id);
        if (!room) return send(404, { error: { code: "not_found", message: "not_found" } });
        const nextSeq = room.sequence + 1;
        room.sequence = nextSeq;
        room.busy = true;
        room.updatedAt = 200 + nextSeq;
        const userMessage: ProtocolBotRoomMessage = { messageId: `u-${nextSeq}`, roomId: id, sequence: nextSeq, role: "user", text: String(body.text), createdAt: 200 + nextSeq };
        messagesByRoom.get(id)!.push(userMessage);
        const roomSnap = { ...room };
        if (onPostHeld) {
          const mark = onPostHeld;
          onPostHeld = null;
          mark();
          await new Promise<void>((resolve) => { holdNextPost = resolve; });
        }
        return send(201, {
          room: roomSnap,
          message: userMessage,
          handoffs: [{ runId: `run-${nextSeq}`, status: "running", fromBotId: "@viewer", toBotId: "bot-pm", kind: "question", text: userMessage.text, roomId: id, sequence: nextSeq, depth: 1, createdAt: 200, updatedAt: 200 }],
          deduplicated: false,
        });
      }
      const stopMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/stop$/);
      if (stopMatch && req.method === "POST") {
        const id = decodeURIComponent(stopMatch[1]!);
        if (failStopStatus !== null) return send(failStopStatus, { error: { code: "internal", message: "gateway busy" } });
        const room = rooms.get(id)!;
        room.stoppedThroughSequence = room.sequence;
        room.busy = false;
        room.updatedAt += 10;
        const snap = { ...room };
        if (onStopHeld) {
          const mark = onStopHeld;
          onStopHeld = null;
          mark();
          await new Promise<void>((resolve) => { holdNextStop = resolve; });
        }
        return send(200, { room: snap });
      }
      const delMatch = p.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)$/);
      if (delMatch && req.method === "DELETE") {
        const id = decodeURIComponent(delMatch[1]!);
        if (failDeleteStatus !== null) return send(failDeleteStatus, { error: { code: "internal", message: "not_found text in 503 body" } });
        if (!rooms.has(id)) return send(404, { error: { code: "not_found", message: "room missing" } });
        rooms.delete(id);
        messagesByRoom.delete(id);
        return send(200, { ok: true, deleted: true });
      }
      return send(404, { error: { code: "not_found", message: "not_found" } });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevCollab = collab.botCollaborationStore.get();
    t.after(async () => {
      settingsStore.set(prevSettings);
      collab.botCollaborationStore.set(prevCollab);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    collab.botCollaborationStore.set({ ...prevCollab, rooms: [], activeRoomId: null });

    const created = await collab.createBotRoom({ name: "守护房间", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" });
    const id = created.roomId;
    rooms.get(id)!.sequence = 1;
    messagesByRoom.get(id)!.push({ messageId: "m-1", roomId: id, sequence: 1, role: "user", text: "原有消息", createdAt: 101 });
    await collab.loadBotRoomMessages(id);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.messages.length, 1);

    // (1) DELETE 503 and 403 MUST NOT write tombstone or drop room/messages; subsequent GET 200 still sees room
    failDeleteStatus = 503;
    await assert.rejects(() => collab.deleteBotRoom(id));
    failDeleteStatus = 403;
    await assert.rejects(() => collab.deleteBotRoom(id));
    failDeleteStatus = null;
    await collab.loadBotRooms();
    const afterFailedDel = collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id);
    assert.ok(afterFailedDel, "failed DELETE 503/403 must keep room intact and un-tombstoned");
    assert.equal(afterFailedDel.messages.length, 1);

    // (2) Out-of-order GETs: stale seq=1/busy=false cannot regress seq=2/busy=true, while historical messages still merge by messageId
    const staleIdleHeld = new Promise<void>((resolve) => { onGetHeld = resolve; });
    const staleIdlePromise = collab.loadBotRoomMessages(id);
    await staleIdleHeld;
    rooms.get(id)!.sequence = 2;
    rooms.get(id)!.busy = true;
    messagesByRoom.get(id)!.push({ messageId: "m-2", roomId: id, sequence: 2, role: "user", text: "新任务", createdAt: 102 });
    await collab.loadBotRoomMessages(id);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.sequence, 2);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, true);
    holdNextGet?.();
    await staleIdlePromise;
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.sequence, 2, "stale GET must never regress sequence");
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, true, "stale GET must never overwrite busy=true");

    // (3) POST /stop 503 rejects without clearing busy or cancelling active sync polling
    const stopPoll = collab.startBotRoomMessageSync(id, { intervalMs: 25, maxCycles: 10 });
    failStopStatus = 503;
    await assert.rejects(() => collab.stopBotRoom(id));
    failStopStatus = null;
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, true);
    const pollsBefore = getPollCount;
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(getPollCount > pollsBefore, "POST /stop 503 must NOT cancel active room polling");
    stopPoll();

    // (4) Out-of-order GET after stop (same seq=2, stale busy=true vs newer stopped=2/busy=false)
    const staleBusyHeld = new Promise<void>((resolve) => { onGetHeld = resolve; });
    const staleBusyPromise = collab.loadBotRoomMessages(id);
    await staleBusyHeld;
    await collab.stopBotRoom(id);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.stoppedThroughSequence, 2);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, false);
    holdNextGet?.();
    await staleBusyPromise;
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.stoppedThroughSequence, 2);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, false, "late same-seq busy GET must never overwrite stopped state");

    // (5) Late stop ACK arriving AFTER newer busy send must NOT clobber busy=true, and late send ACK arriving AFTER stop must NOT clobber busy=false
    const lateStopHeld = new Promise<void>((resolve) => { onStopHeld = resolve; });
    const lateStopPromise = collab.stopBotRoom(id);
    await lateStopHeld;
    await collab.sendBotRoomMessage(id, "启动新轮次");
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, true);
    holdNextStop?.();
    await lateStopPromise;
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, true, "late stop ACK must NEVER clobber newer busy send");

    const latePostHeld = new Promise<void>((resolve) => { onPostHeld = resolve; });
    const latePostPromise = collab.sendBotRoomMessage(id, "将被后续 stop 截断的发言");
    await latePostHeld;
    await collab.stopBotRoom(id);
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, false);
    holdNextPost?.();
    await latePostPromise;
    assert.equal(collab.botCollaborationStore.get().rooms.find((r) => r.roomId === id)?.busy, false, "late send ACK must NEVER overwrite newer stop busy=false");

    // (6) Stale GET /bot-rooms started before createBotRoom preserves newly created room
    const staleListHeld = new Promise<void>((resolve) => { onListHeld = resolve; });
    const staleListPromise = collab.loadBotRooms();
    await staleListHeld;
    const freshRoom = await collab.createBotRoom({ name: "并发新建房间", memberBotIds: ["bot-pm"], leadBotId: "bot-pm", replyMode: "lead" });
    holdNextList?.();
    await staleListPromise;
    assert.equal(collab.botCollaborationStore.get().rooms.some((r) => r.roomId === freshRoom.roomId), true, "stale list GET must preserve room created after list started");

    // (7) DELETE returning HTTP 404 (already gone on server) cleanly confirms deletion
    rooms.delete(freshRoom.roomId);
    await collab.deleteBotRoom(freshRoom.roomId);
    assert.equal(collab.botCollaborationStore.get().rooms.some((r) => r.roomId === freshRoom.roomId), false);
  });

  test("6. Real-Chrome QA P0/P1 regressions: QuotaAlertDock split offset & demo://local createProjectBot local CRUD", async () => {
    // (a) QuotaAlertDock adds `is-split` when active work tab is split-pane, and keeps `is-work` cleanly for single pane
    const prevShell = shellStore.get();
    const prevQuota = quotaAlertCenterStore.get();
    try {
      setHostQuotasSnapshot(
        "mac-qa",
        {
          updatedAt: Date.UTC(2026, 11, 26, 6, 0, 0),
          sources: ["codex"],
          quotas: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 86, windowMinutes: 300, resetAt: Date.UTC(2026, 11, 26, 8, 0, 0) }],
        },
        "QA Mac",
      );
      shellStore.set({
        ...prevShell,
        workbenchMode: "work",
        settings: null,
        selectedSpace: null,
        active: "tab-single",
        tabs: [
          { id: "tab-single", kind: "agent", agentKey: "h1/a1" },
          {
            id: "tab-split",
            kind: "agent",
            agentKey: "h1/a1",
            split: {
              focusedPaneId: "p1",
              root: {
                type: "split",
                id: "sp-1",
                axis: "row",
                weight: 1,
                children: [
                  { type: "leaf", id: "p1", weight: 1, content: { kind: "agent", agentKey: "h1/a1", mode: "chat" } },
                  { type: "leaf", id: "p2", weight: 1, content: { kind: "agent", agentKey: "h1/a2", mode: "term" } },
                ],
              },
            },
          },
        ],
      });
      const singleHtml = renderToStaticMarkup(React.createElement(QuotaAlertDock, { variant: "desktop" }));
      assert.match(singleHtml, /class="pk-quota-alert-dock is-work"/);
      assert.equal(singleHtml.includes("is-split"), false);

      shellStore.set((s) => ({ ...s, active: "tab-split" }));
      const splitHtml = renderToStaticMarkup(React.createElement(QuotaAlertDock, { variant: "desktop" }));
      assert.match(splitHtml, /class="pk-quota-alert-dock is-work is-split"/);

      // Task board tab must NEVER receive is-split
      shellStore.set((s) => ({
        ...s,
        active: "tab-tasks",
        tabs: [
          ...s.tabs,
          { id: "tab-tasks", kind: "tasks", title: "任务" },
        ],
      }));
      const tasksHtml = renderToStaticMarkup(React.createElement(QuotaAlertDock, { variant: "desktop" }));
      assert.match(tasksHtml, /class="pk-quota-alert-dock is-work"/);
      assert.equal(tasksHtml.includes("is-split"), false);

      const appCss = fs.readFileSync(fileURLToPath(new URL("../src/styles/app.css", import.meta.url)), "utf8");
      const dockCss = appCss.slice(appCss.indexOf(".pk-quota-alert-dock"), appCss.indexOf(".empty-state", appCss.indexOf(".pk-quota-alert-dock")));
      assert.match(dockCss, /\.pk-quota-alert-dock\.is-work\s*\{[^}]*top:\s*48px;/);
      assert.match(dockCss, /\.pk-quota-alert-dock\.is-work\.is-split\s*\{[^}]*top:\s*88px;/);
      assert.doesNotMatch(dockCss, /@media\s*\(min-width:\s*841px\)\s*and\s*\(max-width:\s*1180px\)/);
      assert.equal(/\bbottom\s*:/.test(dockCss), false);
      assert.equal(dockCss.includes(":has("), false);
    } finally {
      shellStore.set(prevShell);
      quotaAlertCenterStore.set(prevQuota);
    }

    // (b) demo://local createProjectBot / updateProjectBot / deleteProjectBot work locally with zero 404
    const prevSettings = settingsStore.get();
    const prevBot = projectBotStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: "demo://local" });
      projectBotStore.set({ ...prevBot, overview: null, drawerProjectId: null });
      const created = await createProjectBot({ name: "演示架构师", repoPath: "/workspace/demo-arch", roleKind: "architect", specialty: "架构审查" });
      assert.equal(created.name, "演示架构师");
      assert.equal(projectBotStore.get().overview?.projects.some((p) => p.bot.projectId === created.projectId), true);
      const updated = await updateProjectBot(created.projectId, { name: "演示总架构师", setActive: true });
      assert.equal(updated.bot.name, "演示总架构师");
      assert.equal(updated.activeProjectId, created.projectId);
      await deleteProjectBot(created.projectId);
      assert.equal(projectBotStore.get().overview?.projects.some((p) => p.bot.projectId === created.projectId), false);
    } finally {
      settingsStore.set(prevSettings);
      projectBotStore.set(prevBot);
    }
  });
});
