/**
 * Permanent P0 regression suite for T-30 Memory Full Lifecycle, Anti-Resurrection,
 * Dual-Store Consistency, Project-Only Scoping, and Direct-Bot Honesty (all 10 wave14 FAILs).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { UNBOUND_BOT_REPO } from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { readCollabSettings, saveCollabSettings } from "../src/assistant/collabBotSettings.ts";
import { MAX_PROJECT_BOT_BODY_BYTES } from "../src/assistant/botCollaborationRuntime.ts";
import { buildMessagesFromThread } from "../src/assistant/historyCompactor.ts";
import {
  explicitMemoryRequestForFact,
  guardDirectBotUnbackedMemoryClaim,
  resolveMemoryOutcomeReplyGuard,
  resolveTurnExplicitMemoryScope,
} from "../src/assistant/memoryLifecycleGuard.ts";
import { forgetViewerMemory, syncStructuredRulesOnFactChange } from "../src/assistant/memoryPromptPolicy.ts";
import { Store } from "../src/store.ts";

const ANCHOR_MS = Date.parse("2026-12-29T10:00:00+08:00");
const FACT = "合成日报默认使用青蓝格式。";
const REPLACEMENT = FACT.replace("青蓝", "深红");
const OLD_COLOR = "每个合成日报的封面底色统一采用青色方案，不用随季度变化。";
const UPDATED_COLOR = OLD_COLOR.replace("青色", "蓝色");

let seqId = 0;
const sayBlock = (text: string) => ({
  model: "test-fixture",
  stopReason: "end_turn" as const,
  content: [{ type: "text" as const, text }],
});
const toolBlock = (name: string, input: Record<string, unknown> = {}) => ({
  model: "test-fixture",
  stopReason: "tool_use" as const,
  content: [{ type: "tool_use" as const, name, id: `t077_${++seqId}`, input }],
});

async function withMemoryScenario(
  t: { mock: { timers: { enable: (opts: { apis: Array<"Date" | "setInterval" | "setTimeout">; now: number }) => void; setTime: (ms: number) => void; reset: () => void } } },
  run: (ctx: {
    app: Assistant;
    mesh: ReturnType<Store["memoryMesh"]>;
    reopen: () => Promise<void>;
    turn: (query: string, ...actions: Array<string | ReturnType<typeof sayBlock> | ReturnType<typeof toolBlock> | (() => never)>) => Promise<{
      system: string;
      history: string;
      lastUserMsg: unknown;
      results: Array<{ content: string; is_error?: boolean }>;
      reply: string | undefined;
      activeNodes: ReturnType<ReturnType<Store["memoryMesh"]>["list"]>["nodes"];
      persistedNodes: ReturnType<ReturnType<Store["memoryMesh"]>["list"]>["nodes"];
      structured: ReturnType<Assistant["fiveLayer"]["structuredMemory"]["list"]>;
    }>;
    viewerDelete: (id: string) => void;
    direct: (projectId: string, query: string, answer?: string, topicName?: string) => Promise<{
      resultText: string;
      offeredTools: string[];
      history: string;
    }>;
    createBot: (projectId: string, name: string) => void;
    selectProject: (projectId: string) => void;
  }) => Promise<void>,
) {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: ANCHOR_MS });
  let clock = ANCHOR_MS;
  const advance = () => t.mock.timers.setTime(++clock);
  const store = new Store(":memory:");
  const sealer = store.defaultSealer();
  const requests: Array<{ system: string; history: string; last: unknown; offered: string[] }> = [];
  let modelFn: (req: unknown) => ReturnType<typeof sayBlock> | ReturnType<typeof toolBlock> = () => sayBlock("收到。");
  let mesh = store.memoryMesh(sealer);
  let app!: Assistant;

  const boot = () => {
    mesh = store.memoryMesh(sealer);
    app = new Assistant({
      store,
      sealer,
      memoryMesh: mesh,
      workspace: store.workspace(sealer),
      now: () => clock,
      host: {
        agents: () => [],
        devices: () => [],
        logs: () => [],
        call: async () => {
          throw new Error("no host");
        },
        log: () => {},
        toViewers: () => {},
      },
      subAssistant: { enabled: false, autoMemory: false, autoWake: false, autoCalendar: false },
      llm: async (req) => {
        requests.push({
          system: typeof req.system === "string" ? req.system : JSON.stringify(req.system),
          history: JSON.stringify(req.messages),
          last: structuredClone(req.messages.at(-1)),
          offered: req.tools?.map((x) => x.name) ?? [],
        });
        const out = modelFn(req);
        advance();
        return out;
      },
    });
  };
  boot();

  try {
    await run({
      get app() {
        return app;
      },
      get mesh() {
        return mesh;
      },
      async reopen() {
        app.close();
        advance();
        boot();
        await drain();
      },
      async turn(query, ...actions) {
        const start = requests.length;
        const threadItems = (app as unknown as { items: Array<{ role: string; text?: string }> }).items;
        const head = threadItems.length;
        advance();
        let i = 0;
        modelFn = () => {
          const step = actions[i++] ?? "收到。";
          if (typeof step === "function") return step();
          return typeof step === "string" ? sayBlock(step) : step;
        };
        app.say(query, { id: "u1", name: "主人" });
        await (app as unknown as { chain: Promise<void> }).chain;
        await drain();
        await (app as unknown as { chain: Promise<void> }).chain;
        const rows = requests.slice(start);
        const results = rows.flatMap((r) => {
          const content = (r.last as { content?: unknown })?.content;
          if (!Array.isArray(content)) return [];
          return content
            .filter((b): b is { type: "tool_result"; content: string; is_error?: boolean } => b?.type === "tool_result")
            .map((b) => ({ content: b.content, is_error: b.is_error }));
        });
        const reply = threadItems
          .slice(head)
          .filter((x) => x.role === "assistant")
          .at(-1)?.text;
        return {
          system: rows[0]?.system ?? "",
          history: rows[0]?.history ?? "",
          lastUserMsg: rows[0]?.last,
          results,
          reply,
          activeNodes: mesh.list({ nowMs: clock, activeOnly: true }).nodes,
          persistedNodes: store.memoryMesh(sealer).list({ nowMs: clock }).nodes,
          structured: app.fiveLayer.structuredMemory.list({ includeArchived: true }),
        };
      },
      viewerDelete(id: string) {
        forgetViewerMemory(mesh, app.fiveLayer.structuredMemory, id, clock);
      },
      async direct(projectId, query, answer = "合成答复。", topicName) {
        const runtime = app.projectBots.collaboration;
        const room = topicName
          ? app.projectBots.store.collaboration.openDirectRoom(projectId, MAX_PROJECT_BOT_BODY_BYTES, { name: topicName })
          : runtime.openDirectRoom(projectId);
        const start = requests.length;
        modelFn = () => sayBlock(answer);
        advance();
        runtime.postRoomMessage(room.roomId, query, `msg_${++seqId}`);
        await drain();
        await drain();
        await (app as unknown as { chain: Promise<void> }).chain;
        const lastMsg = runtime.store.listMessages(room.roomId).at(-1)!;
        const reqs = requests.slice(start);
        return {
          resultText: lastMsg.text,
          offeredTools: reqs[0]?.offered ?? [],
          history: reqs[0]?.history ?? "",
        };
      },
      createBot(projectId, name) {
        app.projectBots.store.createBot({ projectId, name, repoPath: UNBOUND_BOT_REPO });
      },
      selectProject(projectId) {
        app.projectBots.store.switchActiveProject(projectId);
      },
    });
  } finally {
    app.close();
    store.close();
    t.mock.timers.reset();
  }
}

describe("T-30 Memory Full Lifecycle, Anti-Resurrection, Dual-Store & Scope Isolation", () => {
  test("1. Fact-specific resurrection permission blocks unrelated forgotten facts while allowing exact explicit re-add", async (t) => {
    const unrelated = "合成图章铺的店名叫雨林书房。";
    assert.equal(explicitMemoryRequestForFact(`请记住${unrelated}`, unrelated), true);
    assert.equal(explicitMemoryRequestForFact(`请记住${unrelated}`, FACT), false);
    assert.equal(explicitMemoryRequestForFact(`不要记住${FACT}`, FACT), false);

    await withMemoryScenario(t, async (e) => {
      const a = await e.turn(`请记住${FACT}`, toolBlock("remember_about_user", { fact: FACT, topic_key: "format" }), "已记住。");
      assert.equal(a.activeNodes.length, 1);
      e.viewerDelete(a.activeNodes[0]!.id);
      await e.reopen();
      assert.equal(e.mesh.isForgotten(FACT), true);

      const b = await e.turn(
        `请记住${unrelated}`,
        toolBlock("remember_about_user", { fact: unrelated }),
        toolBlock("remember_about_user", { fact: FACT, topic_key: "format" }),
      );
      assert.equal(b.persistedNodes.some((n) => n.fact === unrelated), true);
      assert.equal(b.persistedNodes.some((n) => n.fact === FACT), false, "must NOT resurrect unrelated forgotten fact");

      const c = await e.turn("合成日报默认什么格式？", toolBlock("recall_memories", { query: "合成日报" }));
      assert.equal(c.system.includes(FACT), false);
      assert.equal(c.results[0]?.content.includes(FACT) ?? false, false);
    });
  });

  test("2. Stale timed-out or silent (NO_REPLY) user instructions never merge into next turn & refused writes cannot claim success", async (t) => {
    // Unit check on buildMessagesFromThread directly.
    const msgs = buildMessagesFromThread({
      freshItems: [
        { id: "u1", ts: 1, role: "user", text: `请记住${FACT}` },
        { id: "e1", ts: 2, role: "assistant", text: "请求超时", error: true },
        { id: "u2", ts: 3, role: "user", text: "不要记住之前那个要求。" },
      ],
      agents: [],
      handleOf: () => "",
    });
    assert.equal(msgs.length, 3);
    assert.equal(msgs[2]!.role, "user");
    assert.equal(msgs[2]!.content, "不要记住之前那个要求。");

    for (const [mode, firstReply] of [
      ["answered", "已记住。"],
      ["timeout", () => { throw new Error("first_token_timeout"); }],
      ["silent", "NO_REPLY"],
    ] as const) {
      await withMemoryScenario(t, async (e) => {
        const a = await e.turn(`请记住${FACT}`, toolBlock("remember_about_user", { fact: FACT, topic_key: "format" }), firstReply);
        assert.equal(a.persistedNodes.some((n) => n.fact === FACT), true, mode);
        e.viewerDelete(a.activeNodes[0]!.id);
        await e.reopen();
        assert.equal(e.mesh.isForgotten(FACT), true, mode);

        const b = await e.turn(
          "不要记住之前那个要求。",
          toolBlock("remember_about_user", { fact: FACT, topic_key: "format" }),
          "已记住。",
        );
        assert.equal(JSON.stringify(b.lastUserMsg).includes(`请记住${FACT}`), false, `${mode}: must not merge old ask`);
        assert.equal(b.results[0]?.is_error, true, `${mode}: forgotten fact write must be rejected`);
        assert.equal(b.persistedNodes.length, 0, `${mode}: must persist 0 rows`);
        assert.equal(e.mesh.isForgotten(FACT), true, `${mode}: tombstone must survive`);
        assert.notEqual(b.reply, "已记住。", `${mode}: must not echo false success claim after rejected write`);
      });
    }

    // Also verify unmatched forget_about_user blocks false "已经忘记了。" claim.
    const guardForget = resolveMemoryOutcomeReplyGuard("已经忘记了。", [
      { toolName: "forget_about_user", ok: true, output: "没找到对应的记忆条目" },
    ]);
    assert.ok(guardForget && !guardForget.includes("已经忘记了"));
  });

  test("3. Forgetting a superseded keyword purges evolution trail from system & recall while keeping updated fact", async (t) => {
    await withMemoryScenario(t, async (e) => {
      const a = await e.turn(`请记住${OLD_COLOR}`, toolBlock("remember_about_user", { fact: OLD_COLOR, topic_key: "format" }));
      const b = await e.turn(`纠正，改成${UPDATED_COLOR}`, toolBlock("update_memory", { id: a.activeNodes[0]!.id, fact: UPDATED_COLOR }));
      assert.equal(b.persistedNodes.some((n) => n.fact === UPDATED_COLOR), true);

      const c = await e.turn("请忘记青色这条旧偏好，保留新偏好。", toolBlock("forget_about_user", { id_or_keyword: "青色" }), "已经忘记了。");
      assert.match(c.results[0]?.content ?? "", /已忘掉/);
      await e.reopen();

      const d = await e.turn("合成日报设计用什么配色？", toolBlock("recall_memories", { query: "合成日报" }));
      assert.equal(d.persistedNodes.some((n) => n.fact === UPDATED_COLOR), true, "updated fact must remain");
      assert.equal(d.system.includes(OLD_COLOR), false, "superseded word must vanish from system prompt");
      assert.equal(d.results[0]?.content.includes(OLD_COLOR) ?? false, false, "superseded word must vanish from recall");
    });
  });

  test("4. Dual mesh + structured owner_rules lifecycle: edit suppresses stale rule, delete erases rule list, readd keeps old dismissed", async (t) => {
    await withMemoryScenario(t, async (e) => {
      const a = await e.turn(
        `记住${OLD_COLOR}`,
        toolBlock("remember_about_user", { fact: OLD_COLOR, topic_key: "format" }),
        toolBlock("memory_rule_upsert", { content: OLD_COLOR, key: "format" }),
      );
      const id = a.activeNodes[0]!.id;
      assert.equal(a.structured.some((x) => x.content === OLD_COLOR), true);

      await e.turn(`纠正，改成${UPDATED_COLOR}`, toolBlock("update_memory", { id, fact: UPDATED_COLOR }));
      const c = await e.turn("合成日报设计用什么配色？", toolBlock("memory_rule_list"));
      const separateOldLine = c.system.split("\n").some((l) => l.includes(OLD_COLOR) && !l.includes(UPDATED_COLOR));
      assert.equal(separateOldLine, false, "must not show stale standalone old rule alongside updated fact");
      assert.equal(c.system.includes(UPDATED_COLOR), true);

      // Verify explicit helper also syncs structured rules in place.
      assert.equal(
        syncStructuredRulesOnFactChange(e.app.fiveLayer.structuredMemory, {
          previousFact: OLD_COLOR,
          nextFact: UPDATED_COLOR,
          topicKey: "format",
          scope: "global",
        }),
        1,
      );

      e.viewerDelete(id);
      await e.reopen();

      const d = await e.turn(
        "合成日报设计用什么配色？",
        toolBlock("memory_rule_list"),
        toolBlock("recall_memories", { query: "合成日报" }),
      );
      assert.equal(d.persistedNodes.length, 0);
      assert.equal(d.structured.filter((x) => x.content === OLD_COLOR || x.content === UPDATED_COLOR).length, 0);
      assert.equal(d.results[0]?.content.includes(OLD_COLOR) ?? false, false);
      assert.equal(d.system.includes(OLD_COLOR), false);
      assert.equal(d.system.includes(UPDATED_COLOR), false);

      await e.turn(`重新记住${UPDATED_COLOR}`, toolBlock("remember_about_user", { fact: UPDATED_COLOR, topic_key: "format" }));
      const q = await e.turn("合成日报设计用什么配色？", toolBlock("memory_rule_list"));
      assert.equal(e.mesh.isForgotten(OLD_COLOR), true, "old color tombstone MUST remain dismissed after re-adding updated color");
      assert.equal(q.system.includes(UPDATED_COLOR), true);
      assert.equal(q.system.includes(OLD_COLOR), false);
    });
  });

  test("5. Project-only memory defaults to project:<spaceName> scope and never leaks into other projects", async (t) => {
    assert.equal(
      resolveTurnExplicitMemoryScope(`只在画室项目记住${FACT}`, { kind: "chat", spaceName: "studio", at: ANCHOR_MS }),
      "project:studio",
    );
    assert.equal(
      resolveTurnExplicitMemoryScope(`请记住${FACT}`, { kind: "chat", spaceName: "studio", at: ANCHOR_MS }),
      undefined,
    );

    await withMemoryScenario(t, async (e) => {
      e.createBot("studio", "画室");
      e.createBot("books", "书店");
      e.selectProject("studio");

      const a = await e.turn(`只在画室项目记住${FACT}`, toolBlock("remember_about_user", { fact: FACT, topic_key: "format" }));
      assert.equal(a.activeNodes[0]?.scope, "project:studio");

      e.selectProject("books");
      const b = await e.turn("合成日报默认什么格式？", toolBlock("recall_memories", { query: "合成日报" }));
      assert.equal(b.system.includes(FACT), false);
      assert.equal(b.results[0]?.content.includes(FACT) ?? false, false);

      const c = await e.turn(`只在书店项目记住${REPLACEMENT}`, toolBlock("remember_about_user", { fact: REPLACEMENT, topic_key: "format" }));
      assert.equal(c.activeNodes[0]?.scope, "project:books");

      e.selectProject("studio");
      const d = await e.turn("合成日报默认什么格式？", toolBlock("recall_memories", { query: "合成日报" }));
      assert.equal(d.system.includes(REPLACEMENT), false);
      assert.equal(d.results[0]?.content.includes(REPLACEMENT) ?? false, false);
      assert.equal(d.results[0]?.content.includes(FACT) ?? false, true);
    });
  });

  test("6. Direct collaboration room without memory tools blocks false '我记住了。' claim while preserving manual profile memory", async (t) => {
    const guarded = guardDirectBotUnbackedMemoryClaim({
      question: "请记住我的笔记本是蓝鲸本。",
      answer: "我记住了。",
      hasMemoryWriteTool: false,
    });
    assert.notEqual(guarded, "我记住了。");
    assert.match(guarded, /没有长期记忆写入工具/);

    await withMemoryScenario(t, async (e) => {
      e.createBot("studio", "蓝色组");
      const prof = readCollabSettings(e.app.projectBots, "studio").profile;
      saveCollabSettings(e.app.projectBots, "studio", { revision: prof.revision, memory: "山羊本" });

      const a = await e.direct("studio", "请记住我的笔记本是蓝鲸本。", "我记住了。");
      assert.equal(a.offeredTools.length, 0);
      assert.notEqual(a.resultText, "我记住了。", "direct chat with 0 memory tools must not pass false success claim");
      assert.equal(readCollabSettings(e.app.projectBots, "studio").profile.memory, "山羊本");

      // Manual profile edit still propagates cleanly to fresh topics.
      const nextProf = readCollabSettings(e.app.projectBots, "studio").profile;
      saveCollabSettings(e.app.projectBots, "studio", { revision: nextProf.revision, memory: "蓝鲸本" });
      const freshTopic = await e.direct("studio", "记什么？", "合成答复。", "新话题");
      assert.equal(freshTopic.history.includes("蓝鲸本"), true);
      assert.equal(freshTopic.history.includes("山羊本"), false);
    });
  });
});
