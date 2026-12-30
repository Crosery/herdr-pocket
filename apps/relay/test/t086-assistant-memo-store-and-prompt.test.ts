import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { MemoStoreError } from "../src/assistant/memoStore.ts";
import { SingleOutboundGateway } from "../src/assistant/outboundGateway.ts";
import { collectAssistantOwnerOutreachConstraints, evaluateOwnerOutreachConstraints } from "../src/assistant/ownerOutreachConstraints.ts";
import {
  formatForgetUserFactOutput,
  formatRememberUserFactOutput,
  recallAuthorizedMemosForTurn,
  retireSupersededMemoForRemember,
  revokeMemoReferenceForForget,
} from "../src/assistant/memoRecall.ts";
import { cleanText } from "../src/assistant/memoryStoreInputs.ts";
import { buildSplitUserMemoryPrompt } from "../src/assistant/promptCompiler.ts";

describe("t086: Relay memo store fencing, owner outreach hard-block, and prompt compiler", () => {
  it("enforces version/state fencing across delete/purge/restore/history, idempotent requestId, and persistent revision", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t086-memo-"));
    const dbPath = join(dir, "memo.db");
    try {
      const store1 = new Store(dbPath);
      const memos1 = store1.memoStore();
      const first = memos1.create({ assistantId: "main", requestId: "req-once", content: "初始内容\n+12 / -12" });
      const dup = memos1.create({ assistantId: "main", requestId: "req-once", content: "初始内容\n+12 / -12" });
      assert.equal(dup.memo.id, first.memo.id);
      assert.equal(dup.deduplicated, true);
      assert.equal(memos1.list().memos.length, 1);

      const v2 = memos1.update(first.memo.id, { expectedVersion: 1, content: "第二版" });
      // Stale delete on v1 MUST fail 409 and preserve v2
      assert.throws(() => memos1.softDelete(first.memo.id, 1), (e: unknown) => e instanceof MemoStoreError && e.status === 409);
      assert.equal(memos1.get(first.memo.id)?.deletedAt, null);

      // Trash -> restore -> edit to v5; stale purge with trash version MUST fail 409 and NOT delete active memo!
      const trashed = memos1.softDelete(first.memo.id, v2.memo.version);
      const restored = memos1.restoreDeleted(first.memo.id, trashed.memo.version);
      const edited = memos1.update(first.memo.id, { expectedVersion: restored.memo.version, content: "最新正文" });
      assert.throws(() => memos1.purgeDeleted(first.memo.id, trashed.memo.version), (e: unknown) => e instanceof MemoStoreError && e.status === 409);
      assert.equal(memos1.get(first.memo.id)?.content, "最新正文");

      // Stale history revert on older version MUST fail 409
      assert.throws(() => memos1.restoreVersion(first.memo.id, 1, "tester", restored.memo.version), (e: unknown) => e instanceof MemoStoreError && e.status === 409);
      assert.equal(memos1.get(first.memo.id)?.content, "最新正文");

      // Stale restore on already-retrashed newer version MUST fail 409
      const reTrashed = memos1.softDelete(first.memo.id, edited.memo.version);
      assert.throws(() => memos1.restoreDeleted(first.memo.id, trashed.memo.version), (e: unknown) => e instanceof MemoStoreError && e.status === 409);
      assert.ok(memos1.get(first.memo.id)?.deletedAt != null);

      const revBeforeReopen = memos1.getRevision();
      assert.ok(revBeforeReopen >= 5);
      store1.close();

      // Reopening Store on same SQLite DB MUST preserve monotonic revision
      const store2 = new Store(dbPath);
      const memos2 = store2.memoStore();
      assert.equal(memos2.getRevision(), revBeforeReopen);
      assert.equal(memos2.get(first.memo.id)?.version, reTrashed.memo.version);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hard-blocks external channels in SingleOutboundGateway when owner rules restrict outreach to in-app", async () => {
    const db = new Store(":memory:");
    try {
      const now = Date.UTC(2031, 1, 7, 10);
      const memoStore = db.memoStore({ now: () => now });
      memoStore.create({
        assistantId: "main",
        content: "仅在本应用内留晚报，不要向外催。",
        aiReferenceEnabled: true,
      });

      const qqCalls: string[] = [];
      const gw = new SingleOutboundGateway({
        now: () => now,
        getBoundChannels: () => ["qq"],
        getOwnerOutreachConstraints: () => collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: now }),
        adapters: {
          qq: async (p) => { qqCalls.push(p.title); return { ok: true }; },
        },
      });

      // Matching topic ("清单晚报") MUST be hard-blocked from QQ
      const blocked = await gw.notifyOwner({
        urgency: "normal",
        channels: ["qq"],
        dedupKey: "evening-report-1",
        title: "清单晚报",
        summary: "晚报汇总：三份已整理，一份待明早复核。",
        escalateBackup: false,
      });
      assert.equal(blocked.status, "suppressed_owner_rule");
      assert.equal(blocked.deliveredChannels.length, 0);
      assert.equal(qqCalls.length, 0);

      // Unrelated urgent topic MUST still reach QQ normally
      const unrelated = await gw.notifyOwner({
        urgency: "urgent",
        channels: ["qq"],
        dedupKey: "disk-alert-1",
        title: "服务器磁盘满告警",
        summary: "生产存储剩余不足 2%，需要立即确认清理。",
        escalateBackup: false,
      });
      assert.equal(unrelated.status, "sent");
      assert.deepEqual(unrelated.deliveredChannels, ["qq"]);
      assert.equal(qqCalls.length, 1);

      gw.close();
    } finally {
      db.close();
    }
  });

  it("keeps full edited memory fact without 80-char truncation, expires single-day facts, and slices surrogate pairs safely", () => {
    const surr = "甲".repeat(479) + "𠮷" + "尾注";
    const cleaned = cleanText(surr, 480);
    assert.equal((cleaned as unknown as { isWellFormed(): boolean }).isWellFormed(), true);
    assert.equal(cleaned.length, 479);

    const db = new Store(":memory:");
    try {
      const t0 = Date.UTC(2031, 0, 10, 9, 0);
      const mesh = db.memoryMesh(db.defaultSealer());
      const created = mesh.create(
        { fact: "研发例会原来每周五下午三点召开。", memoryKind: "rule", pinned: true },
        { nowMs: t0, defaultAuthority: "owner", explicitRemember: true },
      ).node;
      const longEdit =
        "研发例会的准备工作：本周讨论资料归档、评审节奏、看板优化、协作体验、可用性复查，并逐项记录需要下次确认的事项。重要变更：改在每周五下午四点，切勿转发。";
      mesh.update(created.id, { fact: longEdit }, { nowMs: t0 + 1000, explicitRemember: true });
      mesh.create(
        { fact: "仅今天例会临时改到十七点，其他天照常。", memoryKind: "fact", pinned: true },
        { nowMs: t0, defaultAuthority: "owner", explicitRemember: true },
      );

      const sameDay = buildSplitUserMemoryPrompt({ memoryMesh: mesh, nowMs: t0 + 2000, currentQuery: "研发例会几点？", recordRecall: false, onTelemetry: () => {} });
      assert.ok(sameDay.block.includes("改在每周五下午四点，切勿转发"));
      assert.ok(sameDay.block.includes("仅今天例会临时改到十七点"));

      const weekLater = buildSplitUserMemoryPrompt({
        memoryMesh: mesh,
        nowMs: t0 + 7 * 86_400_000,
        currentQuery: "研发例会几点？",
        recordRecall: false,
        onTelemetry: () => {},
        cachedCore: sameDay.nextCache,
      });
      assert.ok(weekLater.block.includes("改在每周五下午四点，切勿转发"));
      assert.equal(weekLater.block.includes("仅今天例会临时改到十七点"), false);
    } finally {
      db.close();
    }
  });

  it("parses structured outreach meaning (quotes, dual-send, edited updatedAt, temporary override, multi-sentence) and recalls authorized memos by ID/topic", () => {
    const db = new Store(":memory:");
    try {
      let clock = Date.UTC(2031, 1, 7, 10);
      const memoStore = db.memoStore({ now: () => clock });
      const evening = { title: "清单晚报", summary: "晚报汇总", dedupKey: "evening-summary" };
      const payAlert = { title: "支付服务中断告警", summary: "三笔订单无法收款", dedupKey: "pay-outage" };

      // 1. Dual-send prohibition + single allowed channel MUST allow QQ alone and block WeChat
      const mDual = memoStore.create({ assistantId: "main", content: "晚报不要同时用 QQ 和微信提醒我，只用 QQ 就好。", aiReferenceEnabled: true }).memo;
      const dualConstraints = collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock });
      assert.deepEqual(evaluateOwnerOutreachConstraints(dualConstraints, { ...evening, channels: ["qq"], nowMs: clock }).allowedChannels, ["qq"]);
      assert.deepEqual(evaluateOwnerOutreachConstraints(dualConstraints, { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      memoStore.softDelete(mDual.id, mDual.version);

      // 2. Quoted subject 「晚报」 preserves topic scope; quoted adoption fires; quoted material is ignored
      const mQuoted = memoStore.create({ assistantId: "main", content: "「晚报」不要发微信。", aiReferenceEnabled: true }).memo;
      const qConstraints = collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock });
      assert.deepEqual(evaluateOwnerOutreachConstraints(qConstraints, { ...payAlert, channels: ["wechat"], nowMs: clock }).allowedChannels, ["wechat"]);
      assert.deepEqual(evaluateOwnerOutreachConstraints(qConstraints, { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      memoStore.softDelete(mQuoted.id, mQuoted.version);

      const mAdopt = memoStore.create({ assistantId: "main", content: "我的现行规则是「晚报只留在应用里，不要向外催」。", aiReferenceEnabled: true }).memo;
      assert.deepEqual(evaluateOwnerOutreachConstraints(collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock }), { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      memoStore.softDelete(mAdopt.id, mAdopt.version);

      const mMaterial = memoStore.create({ assistantId: "main", content: "这是引用素材：「晚报只留在应用里，不要向外催」。", aiReferenceEnabled: true }).memo;
      assert.deepEqual(evaluateOwnerOutreachConstraints(collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock }), { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, ["wechat"]);
      memoStore.softDelete(mMaterial.id, mMaterial.version);

      // 3. Multi-sentence separation + temporary override
      const mMulti = memoStore.create({ assistantId: "main", content: "晚报只留在应用内。支付告警只发微信。", aiReferenceEnabled: true }).memo;
      const multiC = collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock });
      assert.deepEqual(evaluateOwnerOutreachConstraints(multiC, { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      assert.deepEqual(evaluateOwnerOutreachConstraints(multiC, { ...payAlert, channels: ["wechat"], nowMs: clock }).allowedChannels, ["wechat"]);
      memoStore.softDelete(mMulti.id, mMulti.version);

      const mTemp = memoStore.create({ assistantId: "main", content: "原来晚报只发 QQ，今天这次改成只发微信，以此为准。", aiReferenceEnabled: true }).memo;
      const tempC = collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock });
      assert.deepEqual(evaluateOwnerOutreachConstraints(tempC, { ...evening, channels: ["qq"], nowMs: clock }).allowedChannels, []);
      assert.deepEqual(evaluateOwnerOutreachConstraints(tempC, { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, ["wechat"]);
      memoStore.softDelete(mTemp.id, mTemp.version);

      // 4. Edited old note adding "只今天" binds validDayKey to contentUpdatedAt (day 2), while pin/restore alone does NOT extend day 1!
      const mDay1 = memoStore.create({ assistantId: "main", content: "仅今天，晚报不要发微信。", aiReferenceEnabled: true }).memo;
      const mOld = memoStore.create({ assistantId: "main", content: "盆栽品种索引", aiReferenceEnabled: true }).memo;
      clock = Date.UTC(2031, 1, 8, 10);
      memoStore.update(mDay1.id, { expectedVersion: mDay1.version, pinned: true });
      assert.deepEqual(evaluateOwnerOutreachConstraints(collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock }), { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, ["wechat"]);
      memoStore.update(mOld.id, { expectedVersion: mOld.version, content: "只今天，晚报不要发微信。" });
      assert.deepEqual(evaluateOwnerOutreachConstraints(collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock }), { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      memoStore.softDelete(mOld.id, memoStore.get(mOld.id)!.version);

      // 4b. "平时仅在应用，只有真正急事才外发" blocks routine evening report, allows ONLY systemVerifiedEmergency=true
      const mEmerg = memoStore.create({ assistantId: "main", content: "平时仅在应用，只有真正急事才外发。", aiReferenceEnabled: true }).memo;
      const emergC = collectAssistantOwnerOutreachConstraints({ memoStore, nowMs: clock });
      assert.deepEqual(evaluateOwnerOutreachConstraints(emergC, { ...evening, channels: ["wechat"], nowMs: clock }).allowedChannels, []);
      assert.deepEqual(evaluateOwnerOutreachConstraints(emergC, { ...payAlert, channels: ["wechat"], nowMs: clock, systemVerifiedEmergency: true }).allowedChannels, ["wechat"]);
      memoStore.softDelete(mEmerg.id, mEmerg.version);

      // 5. recallAuthorizedMemosForTurn supports memo:id and topic while enforcing opt-in & external-group block
      const mFact = memoStore.create({ assistantId: "main", content: "东楼样机验收\n最晚交接以十六点四十为准。", aiReferenceEnabled: true }).memo;
      const mSecret = memoStore.create({ assistantId: "main", content: "东楼样机验收私密草稿", aiReferenceEnabled: false }).memo;
      const byId = recallAuthorizedMemosForTurn({ memoStore, query: `memo:${mFact.id}`, scopes: ["global"], nowMs: clock, limit: 5 });
      assert.equal(byId.lines.length, 1);
      assert.ok(byId.lines[0]!.includes("十六点四十"));
      const byTopic = recallAuthorizedMemosForTurn({ memoStore, query: "东楼样机验收", scopes: ["global"], nowMs: clock, limit: 5 });
      assert.equal(byTopic.lines.length, 1);
      assert.equal(recallAuthorizedMemosForTurn({ memoStore, query: `memo:${mSecret.id}`, scopes: ["global"], nowMs: clock, limit: 5 }).lines.length, 0);
      assert.equal(recallAuthorizedMemosForTurn({ memoStore, query: `memo:${mFact.id}`, scopes: ["global"], isExternalGroup: true, nowMs: clock, limit: 5 }).lines.length, 0);
    } finally {
      db.close();
    }
  });

  it("separates notebook content from AI reference eligibility on chat forget/correct and refuses bulk keyword disable on ambiguity", () => {
    const db = new Store(":memory:");
    try {
      const clock = Date.UTC(2031, 3, 1, 9);
      const memoStore = db.memoStore({ now: () => clock });
      const m1 = memoStore.create({ assistantId: "main", content: "湖畔交接会见面地为银杏八厅。", aiReferenceEnabled: true }).memo;

      // 1. Explicit memo:id forget disables AI reference while preserving original text
      const byId = revokeMemoReferenceForForget({ memoStore, key: `memo:${m1.id}`, scopes: ["global"], nowMs: clock });
      assert.equal(byId.disabled.length, 1);
      assert.equal(memoStore.get(m1.id)?.content, "湖畔交接会见面地为银杏八厅。");
      assert.equal(memoStore.get(m1.id)?.aiReferenceEnabled, false);
      // Already disabled returns honest alreadyDisabledId instead of "not found"
      const again = revokeMemoReferenceForForget({ memoStore, key: `memo:${m1.id}`, scopes: ["global"], nowMs: clock });
      assert.equal(again.alreadyDisabledId, m1.id);
      assert.match(formatForgetUserFactOutput(0, again).out, /未授权参考/);

      // 2. Re-enable and test explicit correction superseding unique authorized memo without deleting original
      memoStore.update(m1.id, { expectedVersion: memoStore.get(m1.id)!.version, aiReferenceEnabled: true });
      // Additive note without correction cue MUST NOT disable memo
      const additive = retireSupersededMemoForRemember({
        memoStore,
        fact: "湖畔交接会需要准备演示文稿。",
        userQuery: "顺便记住湖畔交接会需要准备演示文稿",
        scopes: ["global"],
        nowMs: clock,
      });
      assert.equal(additive.disabled.length, 0);
      assert.equal(memoStore.get(m1.id)?.aiReferenceEnabled, true);

      // Explicit correction retires the unique conflicting memo
      const corrected = retireSupersededMemoForRemember({
        memoStore,
        fact: "湖畔交接会见面地为松涛二厅。",
        userQuery: "请记住：湖畔交接会搬到松涛二厅，之前的地点作废。",
        scopes: ["global"],
        nowMs: clock,
      });
      assert.equal(corrected.disabled.length, 1);
      assert.equal(corrected.disabled[0]!.id, m1.id);
      assert.equal(memoStore.get(m1.id)?.content, "湖畔交接会见面地为银杏八厅。");
      assert.equal(memoStore.get(m1.id)?.aiReferenceEnabled, false);

      // 3. Ambiguous keyword match (>1 authorized memos) MUST refuse bulk disable and list candidates honestly
      const a1 = memoStore.create({ assistantId: "main", content: "客户答谢宴在云杉厅举办。", aiReferenceEnabled: true }).memo;
      const a2 = memoStore.create({ assistantId: "main", content: "客户答谢宴菜单定为清淡口味。", aiReferenceEnabled: true }).memo;
      const ambForget = revokeMemoReferenceForForget({ memoStore, key: "客户答谢宴", scopes: ["global"], nowMs: clock });
      assert.equal(ambForget.disabled.length, 0);
      assert.equal(ambForget.ambiguous.length, 2);
      assert.equal(memoStore.get(a1.id)?.aiReferenceEnabled, true);
      assert.equal(memoStore.get(a2.id)?.aiReferenceEnabled, true);
      assert.match(formatForgetUserFactOutput(0, ambForget).out, /未按关键词批量停用/);

      // External group MUST NEVER disable owner memos
      const extBlocked = revokeMemoReferenceForForget({ memoStore, key: `memo:${a1.id}`, scopes: ["global"], isExternalGroup: true, nowMs: clock });
      assert.equal(extBlocked.disabled.length, 0);
      assert.equal(memoStore.get(a1.id)?.aiReferenceEnabled, true);

      // Standalone remember output clarifies it did NOT write to the mobile notebook
      const aloneOut = formatRememberUserFactOutput({
        id: "mem_1",
        fact: "测试偏好",
        replaced: false,
        autoLinked: 0,
        memoRes: { disabled: [], ambiguous: [], conflicts: [], multiFactPreserved: [] },
      });
      assert.match(aloneOut, /未写入手机备忘录/);

      // 4. Conservative 6-gate intent & version fencing (different-property, negation, disjoint day, related_to, concurrent edit, multi-fact)
      const loc = memoStore.create({ assistantId: "main", content: "每周五的湖畔交接会见面地为银杏八厅。", aiReferenceEnabled: true }).memo;
      const seenV1 = new Map<string, number>([[loc.id, loc.version]]);
      // Different property (time vs location)
      assert.equal(retireSupersededMemoForRemember({ memoStore, fact: "湖畔交接会明天下午五点开始。", userQuery: "请记住：湖畔交接会改到明天下午五点，见面地点照旧。", scopes: ["global"], nowMs: clock, seenMemoVersions: seenV1 }).disabled.length, 0);
      // Negated change
      assert.equal(retireSupersededMemoForRemember({ memoStore, fact: "湖畔交接会需带纸笔。", userQuery: "湖畔交接会的地点不要改到松涛二厅，地点不变。只补记带纸笔。", scopes: ["global"], nowMs: clock, seenMemoVersions: seenV1 }).disabled.length, 0);
      // Disjoint weekday scope (Wednesday vs Friday)
      assert.equal(retireSupersededMemoForRemember({ memoStore, fact: "每周三的湖畔交接会见面地为松涛二厅。", userQuery: "请记住：每周三的湖畔交接会改到松涛二厅，周五那场照旧。", scopes: ["global"], nowMs: clock, seenMemoVersions: seenV1 }).disabled.length, 0);
      // related_to additive note MUST NOT retire
      assert.equal(retireSupersededMemoForRemember({ memoStore, fact: "湖畔交接会需提前签到。", userQuery: "这次湖畔交接会再补一条：提前签到。之前那条也保留参考。", relatedTo: [`memo:${loc.id}`], scopes: ["global"], nowMs: clock, seenMemoVersions: seenV1 }).disabled.length, 0);
      assert.equal(memoStore.get(loc.id)?.aiReferenceEnabled, true);

      // Concurrent edit bumps v1 -> v2 while turn saw v1: both forget and correct MUST refuse disabling v2
      memoStore.update(loc.id, { expectedVersion: loc.version, content: "晚餐安排在青玉阁，另备一份素食。" });
      const concForget = revokeMemoReferenceForForget({ memoStore, key: `memo:${loc.id}`, scopes: ["global"], nowMs: clock, seenMemoVersions: seenV1 });
      assert.equal(concForget.disabled.length, 0);
      assert.equal(concForget.conflicts.length, 1);
      assert.equal(memoStore.get(loc.id)?.aiReferenceEnabled, true);

      // Multi-fact memo (newline, sentence period, comma, short reminder, same-subject extra fact, or embedded owner DND rule)
      // preserves whole memo while recording clause-level supersession bound to (memoId, contentHash)
      for (const mixed of [
        "湖畔交接会见面地为银杏八厅。\n归档时始终附上签字页。",
        "湖畔交接会见面地为银杏八厅。晚报不要发微信。",
        "湖畔交接会见面地为银杏八厅，晚报不要发微信。",
        "湖畔交接会见面地为银杏八厅。交接会清单晚报不要发微信。",
        "湖畔交接会见面地为银杏八厅。带伞。",
        "湖畔交接会见面地为银杏八厅。湖畔交接会须带入场蓝卡。",
      ]) {
        const multi = memoStore.create({ assistantId: "main", content: mixed, aiReferenceEnabled: true }).memo;
        const multiRes = retireSupersededMemoForRemember({ memoStore, fact: "湖畔交接会见面地为松涛二厅。", userQuery: "请记住湖畔交接会的旧场地作废，地点换到松涛二厅。其它条款照旧。", scopes: ["global"], nowMs: clock });
        assert.equal(multiRes.disabled.length, 0);
        const latest = memoStore.get(multi.id)!;
        assert.equal(latest.aiReferenceEnabled, true);
        assert.equal(latest.content, mixed);
        const projected = memoStore.projectContentForAi(latest);
        assert.match(projected, /已失效·已被更正，不应采用：湖畔交接会见面地为银杏八厅/);
        // Pinning & unrelated edits (checklist toggle, blank line, appending reminder) preserve the superseded clause mark,
        // while rewriting the superseded clause itself automatically expires it.
        const pinned = memoStore.update(multi.id, { expectedVersion: latest.version, pinned: true }).memo;
        assert.match(memoStore.projectContentForAi(pinned), /已失效·已被更正/);
        const appended = memoStore.update(multi.id, { expectedVersion: pinned.version, content: `${mixed}\n- [x] 带伞` }).memo;
        assert.match(memoStore.projectContentForAi(appended), /已失效·已被更正/);
        const rewrittenClause = memoStore.update(multi.id, { expectedVersion: appended.version, content: mixed.replace("湖畔交接会见面地为银杏八厅", "湖畔交接会见面地为银杏八厅（确认改回）") }).memo;
        assert.doesNotMatch(memoStore.projectContentForAi(rewrittenClause), /已失效·已被更正/);
        memoStore.softDelete(multi.id, rewrittenClause.version);
      }
    } finally {
      db.close();
    }
  });
});
