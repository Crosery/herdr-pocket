/**
 * T-088: Re-projects earlier `recall_memories` `tool_result` blocks by `(tool_use_id, memoId, version)`
 * before subsequent model rounds or compaction when the owner edits, disables, deletes, or expires a memo
 * mid-turn — preserving unrelated memos, user prose, and non-recall tool results untouched.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as drain } from "node:timers/promises";
import { Store } from "../src/store.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { AssistantAttachmentStore } from "../src/assistant/attachments.ts";
import { handleAssistantMessagesHttp } from "../src/assistant/queueHttp.ts";
import { AssistantMemoStore } from "../src/assistant/memoStore.ts";
import { recallAuthorizedMemosForTurn, reprojectRecallToolMessages, type RecallToolProjection } from "../src/assistant/memoRecall.ts";
import {
  ASSISTANT_MEMO_MAX_REVISIONS,
  deriveMemoTitleAndExcerpt,
  searchAssistantMemos,
  toggleMemoChecklistLine,
  type AssistantMemoRecord,
} from "@herdr-pocket/protocol";

describe("T-088 memo recall tool_result mid-turn re-projection", () => {
  it("re-projects edited memos and drops disabled/deleted/expired memos while keeping unrelated memos and user text intact", () => {
    const db = new DatabaseSync(":memory:");
    let now = 1_760_000_000_000;
    const store = new AssistantMemoStore(db, { now: () => now });
    const mTicket = store.create({
      assistantId: "main",
      content: "夜场取票点在南门二号窗。",
      aiReferenceEnabled: true,
      expiresAt: now + 60_000,
    }).memo;
    const mIdCard = store.create({
      assistantId: "main",
      content: "夜场取票必须带本人身份证原件。",
      aiReferenceEnabled: true,
    }).memo;

    const first = recallAuthorizedMemosForTurn({
      memoStore: store,
      query: "夜场取票",
      assistantId: "main",
      nowMs: now,
      limit: 6,
    });
    assert.equal(first.entries.length, 2);
    const headerStatsSuffix = "引擎 lexical，0.10ms";
    const ledger = new Map<string, RecallToolProjection>([[
      "call_recall_1",
      { query: "夜场取票", assistantId: "main", headerStatsSuffix, meshLines: [], memoEntries: first.entries },
    ]]);
    const baseMessages = [
      { role: "user", content: "帮我确认夜场取票点（之前听说是南门二号窗）。" },
      { role: "assistant", content: [{ type: "tool_use", id: "call_recall_1", name: "recall_memories", input: { query: "夜场取票" } }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_recall_1", content: `联想到 2 条记忆（${headerStatsSuffix}）：\n${first.lines.join("\n")}` },
          { type: "tool_result", tool_use_id: "call_write_other", content: "write_ok: 南门二号窗已登记" },
        ],
      },
    ];

    // 1) Owner edits ticket pickup address v1 -> v2 mid-turn: old address gone from call_recall_1, new address present, unrelated ID card & user prose & other tool_result untouched.
    const updated = store.update(mTicket.id, { content: "夜场取票点改为北广场五号亭。", expectedVersion: mTicket.version });
    assert.equal(updated.memo.version, 2);
    const afterEdit = reprojectRecallToolMessages(baseMessages, ledger, store, now);
    const editBlocks = afterEdit[2]!.content as Array<{ tool_use_id: string; content: string }>;
    assert.equal(editBlocks[0]!.content.includes("南门二号窗"), false, "edited memo must not repeat old address");
    assert.equal(editBlocks[0]!.content.includes("北广场五号亭"), true, "edited memo must project new v2 address");
    assert.equal(editBlocks[0]!.content.includes("身份证原件"), true, "unrelated memo must stay intact");
    assert.equal(editBlocks[1]!.content, "write_ok: 南门二号窗已登记", "non-recall tool result must stay untouched");
    assert.equal(afterEdit[0]!.content, baseMessages[0]!.content, "user text must stay untouched");

    // 2) Owner disables AI reference: ticket memo dropped, unrelated ID card remains.
    assert.equal(store.update(mTicket.id, { aiReferenceEnabled: false, expectedVersion: 2 }).memo.version, 3);
    const afterDisable = reprojectRecallToolMessages(baseMessages, ledger, store, now);
    const disBlocks = afterDisable[2]!.content as Array<{ tool_use_id: string; content: string }>;
    assert.equal(disBlocks[0]!.content.includes("北广场五号亭"), false);
    assert.equal(disBlocks[0]!.content.includes("南门二号窗"), false);
    assert.equal(disBlocks[0]!.content.includes("身份证原件"), true);

    // 3) Re-enable then delete: dropped again.
    assert.equal(store.update(mTicket.id, { aiReferenceEnabled: true, expectedVersion: 3 }).memo.version, 4);
    assert.equal(store.softDelete(mTicket.id, 4).memo.version, 5);
    const afterDel = reprojectRecallToolMessages(baseMessages, ledger, store, now);
    const delBlocks = afterDel[2]!.content as Array<{ tool_use_id: string; content: string }>;
    assert.equal(delBlocks[0]!.content.includes("北广场五号亭"), false);
    assert.equal(delBlocks[0]!.content.includes("身份证原件"), true);

    // 4) Restore then advance clock past expiresAt: expired memo dropped, unrelated non-expiring memo remains.
    assert.equal(store.restoreDeleted(mTicket.id, 5).memo.version, 6);
    now += 120_000;
    const afterExp = reprojectRecallToolMessages(baseMessages, ledger, store, now);
    const expBlocks = afterExp[2]!.content as Array<{ tool_use_id: string; content: string }>;
    assert.equal(expBlocks[0]!.content.includes("北广场五号亭"), false);
    assert.equal(expBlocks[0]!.content.includes("身份证原件"), true);
  });

  it("end-to-end Assistant multi-round loop re-projects earlier recall tool_result before 3rd model request across replace/disable/trash/expiry", async () => {
    const modes = ["unchanged", "unrelated", "replace", "disable", "trash", "expiry"] as const;
    const before = "南门二号窗";
    const after = "北广场五号亭";
    const sibling = "带本人身份证";
    const mark = (s: string) => [s.includes(before), s.includes(after), s.includes(sibling)].map(Number).join("");

    for (const mode of modes) {
      let clock = 1_760_000_000_000;
      const store = new Store(":memory:");
      const sealer = store.defaultSealer();
      const attachments = new AssistantAttachmentStore({ store, dbPath: ":memory:" });
      const logs: Array<{ sys: string; messages: string; rr: Array<{ ref: string; data: string }> }> = [];
      let app!: Assistant;
      let origId = "";
      let origVer = 1;
      let secondId = "";
      let secondVer = 1;

      const llm = async (req: { system: string; messages: Array<{ role: string; content: unknown }> }) => {
        const rr = req.messages
          .flatMap((x) => (Array.isArray(x.content) ? (x.content as Array<Record<string, unknown>>) : []))
          .filter((x) => x.type === "tool_result")
          .map((x) => ({ ref: String(x.tool_use_id), data: mark(String(x.content)) }));
        logs.push({ sys: mark(req.system), messages: mark(JSON.stringify(req.messages)), rr });
        if (logs.length === 1) {
          return { model: "fixture", stopReason: "tool_use" as const, content: [{ type: "tool_use" as const, id: "call_1", name: "recall_memories", input: { query: "夜场取票" } }] };
        }
        if (logs.length === 2) {
          const ms = (app as unknown as { memoStore: AssistantMemoStore }).memoStore;
          if (mode === "replace") ms.update(origId, { expectedVersion: origVer, content: `夜场取票：改到${after}领票。` });
          if (mode === "unrelated") ms.update(secondId, { expectedVersion: secondVer, pinned: true });
          if (mode === "disable") ms.update(origId, { expectedVersion: origVer, aiReferenceEnabled: false });
          if (mode === "trash") ms.softDelete(origId, origVer);
          if (mode === "expiry") {
            ms.update(origId, { expectedVersion: origVer, expiresAt: clock + 10 });
            clock += 20;
          }
          return { model: "fixture", stopReason: "tool_use" as const, content: [{ type: "tool_use" as const, id: "call_2", name: "recall_memories", input: { query: "夜场取票地点和证件" } }] };
        }
        return { model: "fixture", stopReason: "end_turn" as const, content: [{ type: "text" as const, text: "已确认最新信息。" }] };
      };

      app = new Assistant({
        attachments,
        connectors: [],
        outboundAdapters: {},
        autoFailover: false,
        store,
        sealer,
        memoryMesh: store.memoryMesh(sealer),
        workspace: store.workspace(sealer),
        now: () => clock,
        host: { agents: () => [], devices: () => [], logs: () => [], call: async () => { throw new Error("disabled"); }, log: () => {}, toViewers: () => {} },
        llm,
        subAssistant: { enabled: false, autoMemory: false, autoWake: false, autoCalendar: false },
        subLlm: llm,
      });

      try {
        const ms = (app as unknown as { memoStore: AssistantMemoStore; chain: Promise<unknown> });
        const m1 = ms.memoStore.create({ assistantId: "main", content: `夜场取票：到${before}领票。`, aiReferenceEnabled: true }).memo;
        const m2 = ms.memoStore.create({ assistantId: "main", content: `夜场取票：${sibling}。`, aiReferenceEnabled: true }).memo;
        origId = m1.id; origVer = m1.version;
        secondId = m2.id; secondVer = m2.version;

        let httpStatus = 0;
        await handleAssistantMessagesHttp({
          req: {} as never,
          res: {} as never,
          auth: { id: "v1", name: "test" } as never,
          assistant: app,
          attachments,
          readJson: async () => ({ text: "夜场取票去哪里，需要带什么？" }),
          sendJson: (_r, s) => { httpStatus = s; },
          recheckViewer: () => {},
          resolveSourceDevice: () => undefined,
        });
        await ms.chain;
        await drain();
        await ms.chain;

        assert.equal(httpStatus, 200, `mode=${mode} httpStatus`);
        assert.equal(logs.length, 3, `mode=${mode} round count`);
        const expected = mode === "unchanged" || mode === "unrelated" ? "101" : mode === "replace" ? "011" : "001";
        const round3 = logs[2]!;
        assert.equal(round3.sys, expected, `mode=${mode} round3.sys`);
        assert.equal(round3.messages, expected, `mode=${mode} round3.messages`);
        assert.equal(round3.rr.find((r) => r.ref === "call_1")?.data, expected, `mode=${mode} call_1 reprojected`);
        assert.equal(round3.rr.find((r) => r.ref === "call_2")?.data, expected, `mode=${mode} call_2 latest`);
      } finally {
        app.close();
        attachments.close();
        store.close();
      }
    }
  });

  it("ranks AI memo chronology by contentUpdatedAt with explicit UTC seconds while preserving UI pin/updatedAt ordering", () => {
    const modes = ["no-change", "new-pin", "edit-old-text", "old-pin", "old-pin-off", "old-authorize-again", "old-restored", "old-refresh-expiry"] as const;
    const q = "灯塔社周会现在改在哪里开？";
    for (const mode of modes) {
      let now = Date.parse("2026-12-30T09:10:00+08:00");
      const db = new DatabaseSync(":memory:");
      const store = new AssistantMemoStore(db, { now: () => now });
      const oldMemo = store.create({ assistantId: "main", content: "灯塔社周会：这周改在银杉厅。", aiReferenceEnabled: true }).memo;
      now = Date.parse("2026-12-30T09:30:15+08:00");
      const curMemo = store.create({ assistantId: "main", content: "灯塔社周会：这周改在青禾厅。", aiReferenceEnabled: true }).memo;
      now = Date.parse("2026-12-30T10:00:45+08:00");
      if (mode === "new-pin") store.update(curMemo.id, { expectedVersion: curMemo.version, pinned: true });
      if (mode === "edit-old-text") store.update(oldMemo.id, { expectedVersion: oldMemo.version, content: "灯塔社周会：这周改在海鸥厅。" });
      if (mode === "old-pin") store.update(oldMemo.id, { expectedVersion: oldMemo.version, pinned: true });
      if (mode === "old-pin-off") {
        const p = store.update(oldMemo.id, { expectedVersion: oldMemo.version, pinned: true }).memo;
        store.update(p.id, { expectedVersion: p.version, pinned: false });
      }
      if (mode === "old-authorize-again") {
        const d = store.update(oldMemo.id, { expectedVersion: oldMemo.version, aiReferenceEnabled: false }).memo;
        store.update(d.id, { expectedVersion: d.version, aiReferenceEnabled: true });
      }
      if (mode === "old-restored") {
        const del = store.softDelete(oldMemo.id, oldMemo.version).memo;
        store.restoreDeleted(oldMemo.id, del.version);
      }
      if (mode === "old-refresh-expiry") {
        store.update(oldMemo.id, { expectedVersion: oldMemo.version, expiresAt: Date.parse("2027-01-01T00:00:00+08:00") });
      }

      const expectVenue = mode === "edit-old-text" ? "海鸥厅" : "青禾厅";
      const top = store.listReferenceableForAssistant({ assistantId: "main", query: q, limit: 1 });
      assert.equal(top.length, 1, `mode=${mode}`);
      assert.ok(top[0]!.content.includes(expectVenue), `mode=${mode} top1 should be ${expectVenue}, got ${top[0]!.content}`);

      const recalled = recallAuthorizedMemosForTurn({ memoStore: store, assistantId: "main", query: q, nowMs: now, limit: 1 });
      assert.equal(recalled.lines.length, 1, `mode=${mode}`);
      assert.ok(recalled.lines[0]!.includes(expectVenue), `mode=${mode} recall top1 should be ${expectVenue}`);
      assert.match(recalled.lines[0]!, /正文更新:2026-12-30T\d{2}:\d{2}:\d{2}Z/, `mode=${mode} explicit UTC seconds timestamp`);

      // UI list MUST still honor user's pin ordering when old-pin is active.
      if (mode === "old-pin") {
        const uiList = store.list({ assistantId: "main" }).memos;
        assert.equal(uiList[0]!.id, oldMemo.id, "UI list must still keep user-pinned memo first");
      }
    }
  });

  it("uses code-point-safe 6000 budget when re-projecting emoji-heavy multi-memo tool_result without surrogate splits", () => {
    const db = new DatabaseSync(":memory:");
    const now = 1_760_000_000_000;
    const store = new AssistantMemoStore(db, { now: () => now });
    const marks = ["🌱", "茶🌱", "🎵山海", "木🪴"];
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const m = marks[i % marks.length]!;
      const memo = store.create({
        assistantId: "main",
        content: `试映通行安排：清单${i + 1}。${m.repeat(220)}。侧门领取蓝色通行牌。`,
        aiReferenceEnabled: true,
      }).memo;
      ids.push(memo.id);
    }
    const first = recallAuthorizedMemosForTurn({ memoStore: store, query: "试映通行安排", assistantId: "main", nowMs: now, limit: 8 });
    assert.equal(first.entries.length, 8);
    const ledger = new Map<string, RecallToolProjection>([[
      "call_emoji",
      { query: "试映通行安排", assistantId: "main", headerStatsSuffix: "引擎 lexical，0.10ms", meshLines: [], memoEntries: first.entries },
    ]]);
    const msgs = [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_emoji", content: "stale" }] },
    ];
    const reprojected = reprojectRecallToolMessages(msgs, ledger, store, now);
    const out = (reprojected[0]!.content as Array<{ content: string }>)[0]!.content;
    const isWellFormed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed();
    assert.equal(isWellFormed(out), true, "reprojected emoji tool_result must be well-formed UTF-16");
    for (const id of ids) {
      assert.equal(out.includes(id), true, `memo ${id} within 6000 code points must not be truncated`);
    }
    // Also verify clipping >6000 code points of astral emoji stays well-formed.
    const huge = store.create({
      assistantId: "main",
      content: `超长图谱：${"🌱".repeat(6500)}`,
      aiReferenceEnabled: true,
    }).memo;
    const hugeEntries = [{ memoId: huge.id, version: huge.version, maxChars: 6500, line: "" }];
    const hugeLedger = new Map<string, RecallToolProjection>([[
      "call_huge",
      { query: "超长图谱", assistantId: "main", headerStatsSuffix: "引擎 lexical，0.10ms", meshLines: [], memoEntries: hugeEntries },
    ]]);
    const hugeOut = (reprojectRecallToolMessages(
      [{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_huge", content: "stale" }] }],
      hugeLedger,
      store,
      now,
    )[0]!.content as Array<{ content: string }>)[0]!.content;
    assert.equal(isWellFormed(hugeOut), true, "over-6000 code point emoji clip must remain well-formed");
    assert.ok(Array.from(hugeOut).length <= 6001);
  });

  it("preserves clause-level fact chronology across checklist/reorder/blank-line/unrelated edits and respects genuine edits & manual reverts", () => {
    const specs = [
      { subject: "小满读书会", topic: "地点", q: "小满读书会现在在哪儿开？", vals: ["石竹厅", "芦苇厅", "山楂厅"], suffix: "- [ ] 记得带上借书证" },
      { subject: "新年彩排", topic: "集合时间", q: "新年彩排最新集合时间是几点？", vals: ["八点半", "九点半", "十点半"], suffix: "- [ ] 带条红围巾" },
    ];
    const changes = ["control", "pin", "check", "add-line", "edit-other", "reorder", "blank-line", "change-fact", "change-and-check", "manual-revert"] as const;
    for (const spec of specs) {
      const mkBody = (idx: number) => `${spec.subject}\n${spec.topic}：${spec.vals[idx]}。\n${spec.suffix}`;
      for (const change of changes) {
        let now = Date.parse("2026-12-30T09:10:00+08:00");
        const db = new DatabaseSync(":memory:");
        const store = new AssistantMemoStore(db, { now: () => now });
        let earlier = store.create({ assistantId: "main", content: mkBody(0), aiReferenceEnabled: true }).memo;
        now = Date.parse("2026-12-30T09:30:00+08:00");
        const newer = store.create({ assistantId: "main", content: mkBody(1), aiReferenceEnabled: true }).memo;
        now = Date.parse("2026-12-30T10:00:00+08:00");
        const upd = (patch: Parameters<AssistantMemoStore["update"]>[1]) => {
          earlier = store.update(earlier.id, { expectedVersion: earlier.version, ...patch }).memo;
        };
        if (change === "pin") upd({ pinned: true });
        if (change === "check") upd({ content: toggleMemoChecklistLine(earlier.content, 2) });
        if (change === "add-line") upd({ content: `${earlier.content}\n- [ ] 装好保温杯` });
        if (change === "edit-other") upd({ content: earlier.content.replace(spec.suffix, "- [ ] 记得带点水") });
        if (change === "reorder") {
          const [a, b, c] = earlier.content.split("\n");
          upd({ content: [a, c, b].join("\n") });
        }
        if (change === "blank-line") upd({ content: earlier.content.replace("\n", "\n\n") });
        if (change === "change-fact") upd({ content: mkBody(2) });
        if (change === "change-and-check") upd({ content: toggleMemoChecklistLine(mkBody(2), 2) });
        if (change === "manual-revert") {
          now = Date.parse("2026-12-30T09:20:00+08:00");
          upd({ content: mkBody(2) });
          now = Date.parse("2026-12-30T10:00:00+08:00");
          upd({ content: mkBody(0) });
        }

        const expectedVal = change === "manual-revert" ? spec.vals[0]! : change.startsWith("change-") ? spec.vals[2]! : spec.vals[1]!;
        const top = store.listReferenceableForAssistant({ assistantId: "main", query: spec.q, limit: 1 });
        assert.ok(top[0]?.content.includes(expectedVal), `spec=${spec.topic} change=${change} direct expected=${expectedVal} got=${top[0]?.content}`);
        const rec = recallAuthorizedMemosForTurn({ memoStore: store, assistantId: "main", query: spec.q, nowMs: now, limit: 1 });
        assert.ok(rec.lines[0]?.includes(expectedVal), `spec=${spec.topic} change=${change} recall expected=${expectedVal} got=${rec.lines[0]}`);
        assert.equal(store.get(newer.id)?.content, mkBody(1));
      }
    }
  });

  it("keeps bounded ASCII code preview excerpts on exact matches and never splits astral surrogate pairs in titles or snippets", () => {
    const isWellFormed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed();
    const wrap = (content: string): AssistantMemoRecord => ({
      id: "memo-preview", assistantId: "main", content, title: "", pinned: false, deletedAt: null,
      aiReferenceEnabled: true, aiScope: "assistant", version: 1, previousVersions: [], createdAt: 1, updatedAt: 1,
    });
    const filler = "排练结束后清点道具和服装。".repeat(16);
    for (const [word, wrong] of [["L-19", "L-190"], ["B36", "B36A"], ["K8", "LK8"], ["007", "9007"]] as const) {
      const goal = `${word}：在青石门取件。`;
      const other = `${wrong}：在东门取件。`;
      assert.equal(searchAssistantMemos([wrap(other)], word, { assistantId: "main" }).length, 0);
      const longHit = searchAssistantMemos([wrap(`${other}\n${filler}\n${goal}`)], word, { assistantId: "main" });
      assert.equal(longHit.length, 1);
      assert.equal(longHit[0]!.excerpt.includes("青石门"), true, `${word} long preview must center on exact ${word}, got: ${longHit[0]!.excerpt}`);
    }
    const cap = deriveMemoTitleAndExcerpt("文".repeat(150)).title.length;
    const trim = deriveMemoTitleAndExcerpt(`题\n${"文".repeat(200)}`).excerpt.replace(/…$/, "").length;
    for (const ch of ["𠮷", "🧭"]) {
      const needle = "集合入口";
      for (const [body, q] of [
        [`${"青".repeat(cap - 1)}${ch}集合。`, ""],
        [`纸条\n${"青".repeat(trim - 1)}${ch}集合。`, ""],
        [`${"青".repeat(34)}${ch}${"茶".repeat(23)}${needle}`, needle],
        [`${needle}${"青".repeat(trim - needle.length - 1)}${ch}集合`, needle],
      ] as const) {
        const hit = searchAssistantMemos([wrap(body)], q)[0];
        assert.ok(hit);
        assert.equal(hit.memo.content, body);
        assert.equal(isWellFormed(hit.title), true);
        assert.equal(isWellFormed(hit.excerpt), true);
      }
    }
  });

  it("persists clause-level fact timestamps past ASSISTANT_MEMO_MAX_REVISIONS edits, ignores checkbox-only toggles, and isolates inline/plain side edits for direct & natural queries", () => {
    const specs = [
      { title: "海棠写生课", topic: "上课地点", alias: "应该去哪上课？", goals: ["木棉馆", "红杉馆", "石榴馆"], extra: "别忘带铅笔" },
      { title: "冬季排练", topic: "集合时间", alias: "要几点到？", goals: ["八点整", "九点整", "十点整"], extra: "记得装好胸牌" },
    ];
    const fmtBody = (s: (typeof specs)[number], idx: number, fmt: "mixed" | "checklist" | "plain" | "inline") => {
      const tag = `${s.topic}：${s.goals[idx]}。`;
      if (fmt === "checklist") return [s.title, `- [ ] ${tag}`, `- [ ] ${s.extra}`].join("\n");
      if (fmt === "inline") return [`${s.title}：${tag}`, `${s.extra}。`].join("\n");
      if (fmt === "plain") return [s.title, tag, `${s.extra}。`].join("\n");
      return [s.title, tag, `- [ ] ${s.extra}`].join("\n");
    };
    const modes = [
      "last-at-cap", "one-more", "two-more", "after-limit-edit",
      "checked-latest", "check-only", "plain-side", "inline-side", "uncheck-recent", "manual-revert",
    ] as const;

    const ref = Date.parse("2026-12-30T09:00:00+08:00");
    for (const s of specs) {
      for (const mode of modes) {
        const fmt = mode.startsWith("check") || mode === "uncheck-recent"
          ? "checklist" : mode === "plain-side" ? "plain" : mode === "inline-side" ? "inline" : "mixed";
        for (const wording of ["direct", "natural"] as const) {
          let now = ref + 5 * 60_000;
          const db = new DatabaseSync(":memory:");
          const store = new AssistantMemoStore(db, { now: () => now });
          let a = store.create({ assistantId: "main", content: fmtBody(s, 0, fmt), aiReferenceEnabled: true }).memo;
          now = ref + 10 * 60_000;
          const b = store.create({ assistantId: "main", content: fmtBody(s, 1, fmt), aiReferenceEnabled: true }).memo;
          let step = 0;
          const write = (content: string) => {
            now = ref + 20 * 60_000 + ++step * 1_000;
            a = store.update(a.id, { content, expectedVersion: a.version }).memo;
          };
          const toggleCount = mode === "last-at-cap" ? ASSISTANT_MEMO_MAX_REVISIONS
            : mode === "one-more" || mode === "after-limit-edit" ? ASSISTANT_MEMO_MAX_REVISIONS + 1
            : mode === "two-more" ? ASSISTANT_MEMO_MAX_REVISIONS + 2 : 0;
          for (let i = 0; i < toggleCount; i++) write(toggleMemoChecklistLine(a.content, 2));

          let expected = 1;
          if (mode === "after-limit-edit" || mode === "checked-latest") {
            write(a.content.replace(s.goals[0]!, s.goals[2]!));
            expected = 2;
          } else if (mode === "manual-revert") {
            write(a.content.replace(s.goals[0]!, s.goals[2]!));
            write(a.content.replace(s.goals[2]!, s.goals[0]!));
            expected = 0;
          } else if (mode === "check-only") {
            write(toggleMemoChecklistLine(a.content, 1));
          } else if (mode === "uncheck-recent") {
            write(toggleMemoChecklistLine(a.content.replace(s.goals[0]!, s.goals[2]!), 1));
            write(toggleMemoChecklistLine(a.content, 1));
            expected = 2;
          } else if (mode === "plain-side" || mode === "inline-side") {
            write(a.content.replace(s.extra, "记得带杯水"));
          }

          const query = `${s.title}${wording === "direct" ? `的${s.topic}是什么？` : s.alias}`;
          const top = store.listReferenceableForAssistant({ assistantId: "main", query, limit: 1 });
          assert.ok(top[0]?.content.includes(s.goals[expected]!), `topic=${s.topic} mode=${mode} wording=${wording} direct expected=${s.goals[expected]} got=${top[0]?.content}`);
          const rec = recallAuthorizedMemosForTurn({ memoStore: store, assistantId: "main", query, nowMs: ref + 45 * 60_000, limit: 1 });
          assert.ok(rec.lines[0]?.includes(s.goals[expected]!), `topic=${s.topic} mode=${mode} wording=${wording} recall expected=${s.goals[expected]} got=${rec.lines[0]}`);
          assert.equal(store.get(b.id)?.content, fmtBody(s, 1, fmt));
          db.close();
        }
      }
    }

    // Legacy row without `clause_times_json` seamlessly migrates its pre-cap clause timestamps on edit #13.
    {
      let now = ref + 5 * 60_000;
      const db = new DatabaseSync(":memory:");
      const store = new AssistantMemoStore(db, { now: () => now });
      let a = store.create({ assistantId: "main", content: "图书馆读书会：集合时间：八点整。\n- [ ] 别忘带书签", aiReferenceEnabled: true }).memo;
      now = ref + 10 * 60_000;
      store.create({ assistantId: "main", content: "图书馆读书会：集合时间：九点整。\n- [ ] 别忘带书签", aiReferenceEnabled: true });
      for (let i = 1; i <= ASSISTANT_MEMO_MAX_REVISIONS; i++) {
        now = ref + 20 * 60_000 + i * 1_000;
        a = store.update(a.id, { content: toggleMemoChecklistLine(a.content, 1), expectedVersion: a.version }).memo;
      }
      // Simulate a pre-migration row at cap (clause_times_json = NULL while v1 is still in previousVersions), then apply edit #13!
      db.prepare("UPDATE assistant_memos SET clause_times_json = NULL WHERE id = ?").run(a.id);
      now = ref + 20 * 60_000 + 20_000;
      a = store.update(a.id, { content: toggleMemoChecklistLine(a.content, 1), expectedVersion: a.version }).memo;
      const top = store.listReferenceableForAssistant({ assistantId: "main", query: "图书馆读书会要几点到？", limit: 1 });
      assert.ok(top[0]?.content.includes("九点整"), `migrated legacy row must preserve original clause time past cap, got=${top[0]?.content}`);
      db.close();
    }
  });
});
