import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import type { AssistantItem, AssistantMemoryNode } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const {
  acquireAssistantWatch,
  acquireAssistantWatchPause,
  assistantStore,
  upsertAssistantItem,
} = await import("../src/lib/assistant.ts");
const {
  detectDuplicateMemoryClusters,
  normalizeForSimilarity,
} = await import("../src/views/settings/AssistantMemoryStudio.tsx");
const { allocateUniqueMemoDraftKey } = await import("../src/lib/phoneMemoStore.ts");
const { backInPhone, openPhone, phoneNavigationStore } = await import("../src/lib/phoneNavigation.ts");

function makeMem(id: string, fact: string, scope?: string): AssistantMemoryNode {
  return {
    id,
    fact,
    summary: fact.slice(0, 24),
    category: "规则",
    tags: [],
    validity: "current",
    authority: "owner",
    tier: "hot",
    temporalKind: "stable_preference",
    pinned: false,
    attention: 1,
    confidence: 1,
    sourceCount: 1,
    version: 1,
    recallCount: 0,
    updatedAt: 1,
    createdAt: 1,
    ...(scope ? { scope } : {}),
  };
}

describe("t086: Desktop memo dedup guard, watch occlusion pause, tour & journal linkage", () => {
  it("never collapses distinct signs (+12/-12), distinct times (三点/四点), or 480-char tail diffs as duplicates", () => {
    assert.notEqual(normalizeForSimilarity(makeMem("s1", "校准值设为 +12")), normalizeForSimilarity(makeMem("s2", "校准值设为 -12")));
    assert.notEqual(normalizeForSimilarity(makeMem("s3", "每周五三点开会")), normalizeForSimilarity(makeMem("s4", "每周五四点开会")));
    const prefix = "项目发布检查项：".repeat(58);
    const clusters = detectDuplicateMemoryClusters([
      makeMem("a1", "北厂校准值设为 +12"),
      makeMem("a2", "北厂校准值设为 -12"),
      makeMem("b1", "研发例会每周五三点召开"),
      makeMem("b2", "研发例会每周五四点召开"),
      makeMem("c1", `${prefix}周三发布`),
      makeMem("c2", `${prefix}周四发布`),
      // Exact punctuation-only duplicate in same scope MUST still be detected
      makeMem("d1", "下午三点以后不喝咖啡，改喝温白开水。"),
      makeMem("d2", "下午三点以后不喝咖啡改喝温白开水"),
    ]);
    assert.equal(clusters.length, 1);
    assert.deepEqual(
      [clusters[0]!.primary.id, ...clusters[0]!.duplicates.map((m) => m.id)].sort(),
      ["d1", "d2"],
    );
  });

  it("pauses assistant unread clearing while any modal/overlay holds a watch-pause lease and clears on release", () => {
    assistantStore.set({
      items: [{ id: "base-1", role: "assistant", text: "你好", ts: 1000 }],
      unread: 0,
      unreadNoticeIds: [],
      loaded: true,
      ready: true,
    });
    const releaseWatch = acquireAssistantWatch();
    const releasePause = acquireAssistantWatchPause();
    try {
      const notice: AssistantItem = {
        id: "item-n-occ",
        role: "notice",
        text: "覆盖层下新到达的提醒",
        ts: 2000,
        incidentKey: "inc-occ",
        notice: {
          id: "n-occ",
          ts: 2000,
          incidentKey: "inc-occ",
          title: "待确认",
          body: "覆盖层下新到达的提醒",
          kind: "reminder",
          urgency: "normal",
          urgent: false,
          verdict: "ok",
          triageTier: 1,
        },
      };
      upsertAssistantItem(notice);
      // While occluded by modal / phone / settings, unread notice MUST stay unread (badge = 1)
      assert.deepEqual(assistantStore.get().unreadNoticeIds, ["item-n-occ"]);
      assert.equal(assistantStore.get().unread, 1);
    } finally {
      releasePause();
    }
    // Once occlusion clears while main chat is visibly mounted, unread reconciles to 0
    assert.deepEqual(assistantStore.get().unreadNoticeIds, []);
    assert.equal(assistantStore.get().unread, 0);
    releaseWatch();
  });

  it("wires CompanionPhoneTour contacts->partners flow, right-bar memories->phone memo, and journal tab branch", () => {
    const tourSrc = readFileSync(resolve(import.meta.dirname, "../src/components/CompanionPhoneTour.tsx"), "utf8");
    const stageSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PureAssistantStage.tsx"), "utf8");
    const surfaceSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneSurface.tsx"), "utf8");
    const pocketUiSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PocketUI.tsx"), "utf8");

    const navSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PhoneNavigationBar.tsx"), "utf8");
    const phoneCss = readFileSync(resolve(import.meta.dirname, "../src/styles/assistant-phone.css"), "utf8");

    assert.ok(tourSrc.includes("partnerTab"));
    assert.ok(navSrc.includes("assistant-phone-tab-"));
    assert.ok(phoneCss.includes("flex: 1 1 0;"));
    assert.ok(stageSrc.includes('launchPhoneSection("memo"'));
    assert.ok(surfaceSrc.includes('route === "journal"'));
    assert.ok(surfaceSrc.includes("<AssistantPhoneJournalTab"));
    assert.ok(surfaceSrc.includes('route === "memo"'));
    assert.ok(pocketUiSrc.includes("acquireAssistantWatchPause"));
  });

  it("allocates collision-free draft keys across cold restarts and makes openPhone('memo') reversible via backInPhone", () => {
    const existing: Record<string, boolean> = { new: true, "new#1": true };
    const k1 = allocateUniqueMemoDraftKey(existing);
    assert.notEqual(k1, "new");
    assert.notEqual(k1, "new#1");
    existing[k1] = true;
    const k2 = allocateUniqueMemoDraftKey(existing);
    assert.notEqual(k2, k1);

    openPhone("messages", "main");
    assert.equal(phoneNavigationStore.get().route, "messages");
    openPhone("memo", "main");
    assert.equal(phoneNavigationStore.get().route, "memo");
    assert.equal(backInPhone(), true);
    assert.equal(phoneNavigationStore.get().route, "messages");

    // Thread drafting indicator uses a single calm, steady status without bouncing dots (`ap-calm-dot` / `.ap-drafting-wave`).
    const threadPaneSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneThreadPane.tsx"), "utf8");
    const phoneCss = readFileSync(resolve(import.meta.dirname, "../src/styles/assistant-phone.css"), "utf8");
    assert.equal(phoneCss.includes("ap-calm-dot"), false);
    assert.equal(phoneCss.includes("ap-drafting-wave"), false);
    assert.equal(threadPaneSrc.includes("ap-drafting-wave"), false);
    assert.ok(threadPaneSrc.includes('role="status"'));
    assert.ok(threadPaneSrc.includes("assistant-phone-drafting-bubble"));
  });

  it("recalls natural colonless, mid-sentence, comma, and line-4 memos without K7/K70 or generic false hits", async () => {
    const { searchAssistantMemos, selectAssistantReferenceableMemos } = await import("@herdr-pocket/protocol");
    const mk = (id: string, content: string, extra?: Partial<{ assistantId: string; aiReferenceEnabled: boolean; updatedAt: number }>) => ({
      id,
      assistantId: extra?.assistantId ?? "main",
      content,
      title: content.split("\n")[0] ?? "",
      pinned: false,
      aiReferenceEnabled: extra?.aiReferenceEnabled ?? true,
      aiScope: "assistant" as const,
      version: 1,
      previousVersions: [],
      createdAt: 1000,
      updatedAt: extra?.updatedAt ?? 1000,
      deletedAt: null,
    });
    const memos = [
      mk("m-tuantuan", "团团早晚各喂两勺。", { updatedAt: 1001 }),
      mk("m-bluebook", "周三顺路去书房拿蓝本交给物业，别忘带门卡。", { updatedAt: 1002 }),
      mk("m-jersey", "周末去球场，新球衣放玄关鞋柜最上层。", { updatedAt: 1003 }),
      mk("m-aning", "周末采买清单：\n- [ ] 买牛奶\n- [ ] 交水电费\n- [ ] 取干洗\n- [ ] 阿宁只喝无糖美式", { updatedAt: 1004 }),
      mk("m-k7", "实验室备件放在K7柜右侧。", { updatedAt: 1005 }),
      mk("m-k70", "大件工具全部在K70库房。", { updatedAt: 1006 }),
      mk("m-noise1", "周二下午和财务对账。", { updatedAt: 1007 }),
      mk("m-noise2", "周五上午整理季度复盘材料。", { updatedAt: 1008 }),
      mk("m-disabled", "团团禁用备忘不应命中。", { aiReferenceEnabled: false, updatedAt: 1009 }),
      mk("m-other", "团团其他助理备忘不应串入。", { assistantId: "other", updatedAt: 1010 }),
    ];

    const checkHit = (q: string, expectedId: string, forbiddenId?: string) => {
      const strict = selectAssistantReferenceableMemos(memos, { assistantId: "main", nowMs: 2000, query: q, strictQueryMatch: true, limit: 6 });
      assert.equal(strict[0]?.id, expectedId, `strict recall for "${q}" should rank ${expectedId} first`);
      assert.equal(strict.some((m) => m.id === "m-disabled" || m.id === "m-other"), false);
      if (forbiddenId) assert.equal(strict.some((m) => m.id === forbiddenId), false, `"${q}" must not hit ${forbiddenId}`);
      const search = searchAssistantMemos(memos.filter((m) => m.aiReferenceEnabled), q, { assistantId: "main" });
      assert.equal(search[0]?.memo.id, expectedId, `authorized search for "${q}" should rank ${expectedId} first`);
      const userSearch = searchAssistantMemos(memos, q, { assistantId: "main" });
      assert.ok(userSearch.some((h) => h.memo.id === expectedId), `user notebook search for "${q}" should include ${expectedId}`);
      assert.equal(userSearch.some((h) => h.memo.id === "m-other"), false);
    };

    checkHit("团团一顿吃多少？", "m-tuantuan");
    checkHit("蓝本放在哪里了？", "m-bluebook");
    checkHit("球衣放在哪了？", "m-jersey");
    checkHit("阿宁爱喝什么？", "m-aning");
    checkHit("K7放在哪？", "m-k7", "m-k70");

    // memo-semantic492: recurring entity across 4..8 notes is NEVER dropped; hyphenated/alnum codes obey strict boundary (L-19 != L-190, Z806 != Z806A);
    // long-memo excerpt prioritizes middle target sentence ahead of unrelated later correction sentences.
    const { buildBudgetedMemoExcerpt } = await import("@herdr-pocket/protocol");
    const recurring = [
      mk("t1", "团团早晚各喂两勺。", { updatedAt: 1001 }),
      mk("t2", "团团疫苗三月复查。", { updatedAt: 1002 }),
      mk("t3", "团团寄养找小满。", { updatedAt: 1003 }),
      mk("t4", "团团剪指甲周日去。", { updatedAt: 1004 }),
      mk("t5", "L-190 备件放在二号架。", { updatedAt: 1005 }),
      mk("t6", "Z806A 样品交测试间。", { updatedAt: 1006 }),
      mk("t7", "普通杂项笔记甲。", { updatedAt: 1007 }),
      mk("t8", "普通杂项笔记乙。", { updatedAt: 1008 }),
    ];
    const recHits = selectAssistantReferenceableMemos(recurring, { assistantId: "main", nowMs: 2000, query: "团团一顿吃多少？", strictQueryMatch: true, limit: 8 });
    assert.ok(recHits.some((m) => m.id === "t1"), "recurring entity across 4/8 notes must still recall t1");
    assert.equal(selectAssistantReferenceableMemos(recurring, { assistantId: "main", nowMs: 2000, query: "L-19 在哪里", strictQueryMatch: true, limit: 8 }).length, 0, "L-19 must NOT match L-190");
    assert.equal(selectAssistantReferenceableMemos(recurring, { assistantId: "main", nowMs: 2000, query: "Z806 放哪", strictQueryMatch: true, limit: 8 }).length, 0, "Z806 must NOT match Z806A");

    const filler = "常规日常记录段落，仅用于拉长正文长度测试摘录窗口，无具体物品编号。".repeat(25);
    const longMemo = `家庭备忘总览。\n${filler}\n团团早晚各喂两勺猫粮，晚间加半罐冻干。\n${filler}\n物业缴费改期到下周三，以此为准。\n健身房营业时间改为十点，最终以此为准。\n结尾补充说明。`;
    const ex = buildBudgetedMemoExcerpt(longMemo, "团团一顿吃多少？", 700);
    assert.ok(ex.text.includes("团团早晚各喂两勺猫粮"), "middle query-matching sentence must NOT be crowded out by unrelated corrections");

    for (const genericQ of ["今天有什么提醒？", "最近有什么安排？", "明天下午怎么办？"]) {
      const strict = selectAssistantReferenceableMemos(memos, { assistantId: "main", nowMs: 2000, query: genericQ, strictQueryMatch: true, limit: 6 });
      assert.equal(strict.length, 0, `generic query "${genericQ}" must not falsely recall unrelated notes`);
    }
  });

  it("enforces two-step delete/purge guards, read-only trash expansion, calm staging, and spacious activity filters", () => {
    const listSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneMemoList.tsx"), "utf8");
    const tabSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneMemoTab.tsx"), "utf8");
    const journalSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneJournalTab.tsx"), "utf8");
    assert.ok(listSrc.includes("删除这条本地未同步草稿后无法恢复"));
    assert.ok(listSrc.includes("将永久删除这条及历史，无法恢复"));
    assert.ok(listSrc.includes("phone-memo-trash-body-"));
    assert.ok(listSrc.includes("phone-memo-retry-load"));
    assert.ok(listSrc.includes("coldLoadFailed"));
    assert.ok(tabSrc.includes("showUnsyncedErrorBanner"));
    assert.ok(tabSrc.includes("stageOnly"));
    assert.ok(journalSrc.includes('flexDirection: "column"') && journalSrc.includes('flexShrink: 0, whiteSpace: "nowrap"'));
  });

  it("boots isolated desktop trial with canonical DEMO_URL (never hardcoded mock://demo) and connects demo welcome + list", async () => {
    const { DEMO_URL, isMockServer } = await import("../src/lib/mock.ts");
    const { startRelayLink, stopRelayLink } = await import("../src/lib/relay.ts");
    const { liveStore, settingsStore } = await import("../src/lib/store.ts");
    const appSrc = readFileSync(resolve(import.meta.dirname, "../src/App.tsx"), "utf8");
    assert.equal(appSrc.includes("mock://demo"), false, "desktop App.tsx must NEVER hardcode mock://demo");
    assert.ok(appSrc.includes("startRelayLink(DEMO_URL,"), "desktop trial boot must import and pass canonical DEMO_URL");
    assert.equal(isMockServer(DEMO_URL), true);
    assert.equal(isMockServer("mock://demo"), false);

    stopRelayLink();
    settingsStore.set({ server: DEMO_URL, deviceId: "trial-local", deviceName: "本地隔离试用" });
    startRelayLink(DEMO_URL, "trial-demo-token");
    await new Promise((r) => setTimeout(r, 40));
    const snap = liveStore.get();
    assert.equal(snap.link, "online", "DEMO_URL must connect mockApi cleanly");
    assert.ok(Object.keys(snap.agents).length > 0, "demo agent list must populate on first trial boot");
    stopRelayLink();

    // Desktop empty-stack memo -> memories -> Back/Esc returns via goBack() & uses honest all-memories title + plain paired copy.
    const stageSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PureAssistantStage.tsx"), "utf8");
    const mobileSetSrc = readFileSync(resolve(import.meta.dirname, "../src/mobile/MobileSettingsTab.tsx"), "utf8");
    assert.ok(stageSrc.includes('if (activeSpace === "memories" && memoGraphReturn) return "备忘录";'));
    assert.ok(stageSrc.includes("handleBackClick()"), "Escape in AssistantDrawer must invoke handleBackClick");
    assert.ok(stageSrc.includes('memories: "全部助理记忆"'));
    assert.ok(mobileSetSrc.includes('"全部助理记忆"'));
    assert.equal(appSrc.includes("防漂移身份"), false);
  });
});
