import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_MEMO_MAX_CONTENT_CHARS,
  buildBudgetedMemoExcerpt,
  createMemoDraftFlightTracker,
  deriveMemoTitleAndExcerpt,
  extractMemoSalientSubjects,
  formatAssistantReferenceMemosPrompt,
  searchAssistantMemos,
  selectAssistantReferenceableMemos,
  toggleMemoChecklistLine,
  validateAssistantMemoContent,
  type AssistantMemoRecord,
} from "../src/index.ts";

function makeMemo(overrides: Partial<AssistantMemoRecord> & { id: string; content: string }): AssistantMemoRecord {
  const { title } = deriveMemoTitleAndExcerpt(overrides.content);
  return {
    assistantId: "main",
    title,
    pinned: false,
    aiReferenceEnabled: false,
    aiScope: "assistant",
    version: 1,
    previousVersions: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAt: null,
    ...overrides,
  };
}

describe("t086: Companion Phone Memo protocol contract", () => {
  it("preserves verbatim content up to 32K (emojis, signs, surrogate pairs) and rejects overflow without truncation", () => {
    const sample = "每周五研发例会\n- [ ] 带样品 🧪\n- [x] 校准 +12 / -12\n尾注：𠮷。";
    const ok = validateAssistantMemoContent(sample);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.content, sample);

    const exact = "文".repeat(ASSISTANT_MEMO_MAX_CONTENT_CHARS - 2) + "𠮷";
    assert.equal(exact.length, ASSISTANT_MEMO_MAX_CONTENT_CHARS);
    assert.equal(validateAssistantMemoContent(exact).ok, true);

    const over = validateAssistantMemoContent(exact + "。");
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.code, "too_long");

    const blank = validateAssistantMemoContent("   \n\t ");
    assert.equal(blank.ok, false);
    if (!blank.ok) assert.equal(blank.code, "empty");
  });

  it("toggles checklist lines without altering surrounding content", () => {
    const src = "购物清单\n- [ ] 牛奶\n- [x] 咖啡";
    const toggled = toggleMemoChecklistLine(src, 1);
    assert.equal(toggled, "购物清单\n- [x] 牛奶\n- [x] 咖啡");
    assert.equal(toggleMemoChecklistLine(toggled, 2), "购物清单\n- [x] 牛奶\n- [ ] 咖啡");
  });

  it("searches accurately without hardcoded synonym pollution and builds tail excerpts", () => {
    const memos = [
      makeMemo({ id: "m1", content: "下班提醒带走牛奶" }),
      makeMemo({ id: "m2", content: "下周演讲格式" }),
      makeMemo({ id: "m3", content: "今晚超市购物清单" }),
      makeMemo({ id: "m4", content: "项目守则\n" + "春昼云雾".repeat(40) + "\n交接会周五下午四点，带伞。" }),
    ];
    assert.equal(searchAssistantMemos(memos, "会议").length, 0);
    assert.equal(searchAssistantMemos(memos, "不要").length, 0);
    assert.equal(searchAssistantMemos(memos, "快递").length, 0);

    const tailHits = searchAssistantMemos(memos, "交接会");
    assert.equal(tailHits.length, 1);
    assert.equal(tailHits[0]!.memo.id, "m4");
    assert.ok(tailHits[0]!.excerpt.includes("交接会"));
  });

  it("enforces owner opt-in, scope, expiry, external-group isolation, query ranking, and prompt budget", () => {
    const now = 1_750_000_000_000;
    const target = makeMemo({
      id: "older-target",
      content: "东楼样机验收的最晚交接时间是十六点四十。",
      aiReferenceEnabled: true,
      updatedAt: now - 50_000,
    });
    const defaultOff = makeMemo({
      id: "off",
      content: "东楼样机验收私密随手记",
      aiReferenceEnabled: false,
      updatedAt: now,
    });
    const expired = makeMemo({
      id: "exp",
      content: "东楼样机验收旧过期通知",
      aiReferenceEnabled: true,
      expiresAt: now,
      updatedAt: now,
    });
    const noise = Array.from({ length: 14 }, (_, i) =>
      makeMemo({ id: `n-${i}`, content: `无关杂记编号${i}：今天天气晴朗适合散步`, aiReferenceEnabled: true, updatedAt: now - 1000 + i }),
    );
    const all = [target, defaultOff, expired, ...noise];

    // External group and external speaker MUST get zero owner memos
    assert.equal(selectAssistantReferenceableMemos(all, { assistantId: "main", nowMs: now, isExternalGroup: true, query: "东楼样机验收" }).length, 0);
    assert.equal(selectAssistantReferenceableMemos(all, { assistantId: "main", nowMs: now, speakerRole: "external", query: "东楼样机验收" }).length, 0);

    // Owner query MUST surface older relevant memo #1 without crowding from 14 newer unrelated memos
    const selected = selectAssistantReferenceableMemos(all, {
      assistantId: "main",
      nowMs: now,
      speakerRole: "owner",
      query: "东楼样机验收最晚几点交接？",
    });
    assert.equal(selected.length, 1);
    assert.equal(selected[0]!.id, "older-target");

    // Multiple 32K memos MUST be strictly bounded in prompt output while keeping target tail intact
    const bigMemos = Array.from({ length: 5 }, (_, i) =>
      makeMemo({
        id: `big-${i}`,
        content: `东楼样机验收记录${i}\n` + "核对样品序号及清单。".repeat(3000) + "重要变更：改到十六点四十，切勿转发。",
        aiReferenceEnabled: true,
        updatedAt: now + i,
      }),
    );
    const prompt = formatAssistantReferenceMemosPrompt(bigMemos, { query: "东楼样机验收最晚几点？" });
    assert.ok(prompt.length < 5_500, `prompt should stay budgeted, got ${prompt.length}`);
    assert.ok(prompt.includes("十六点四十"));
    assert.ok(prompt.includes("切勿转发"));
  });

  it("prioritizes middle query/correction lines over earlier superseded text and never splits emoji surrogate pairs", () => {
    const title = "东楼样机验收：准备清单与现场记录";
    const oldPlan = "原计划十四点三十。";
    const pad = Array.from({ length: 36 }, (_, i) => `准备事项${i + 1}：备齐资料、核对配件与清单，在记录单留档。`).join("\n");
    const fact = "东楼样机验收单约定的最晚交接时间以十六点四十为准。";
    const suffix = Array.from({ length: 40 }, (_, i) => `复盘附件${i + 1}：签名领取完成，耗材按序放回仓库。`).join("\n");
    const middleDoc = [title, oldPlan, pad, fact, suffix].join("\n");

    const excerpt = buildBudgetedMemoExcerpt(middleDoc, "东楼样机验收最晚几点交接？", 1200);
    assert.equal(excerpt.truncated, true);
    assert.ok(excerpt.text.includes("十六点四十"), "middle authoritative time must survive budget");
    assert.equal(excerpt.text.includes("十四点三十"), false, "superseded early time must not crowd out middle correction");

    const emojiDoc = [`${title}\n${"甲".repeat(519 - title.length - 1)}🧪`, pad, fact, suffix].join("\n");
    const emojiExcerpt = buildBudgetedMemoExcerpt(emojiDoc, "东楼样机验收最晚几点交接？", 1200);
    assert.equal((emojiExcerpt.text as unknown as { isWellFormed(): boolean }).isWellFormed(), true);
    assert.ok(emojiExcerpt.text.includes("十六点四十"));
  });

  it("extracts salient short subjects for auto-recall and strict tool recall without generic-word false positives", () => {
    const noise = [
      "百叶窗下午拉上",
      "花束周五送给林老师",
      "东楼仓库的垫子按颜色排",
      "读书会签到后领号码牌",
      "二楼物料交给策展人",
      "蓝箱装着毛巾",
      "长裙挂进次卧柜子",
    ].map((content, idx) => makeMemo({ id: `n-${idx}`, content, aiReferenceEnabled: true, updatedAt: 100 + idx }));
    const target = makeMemo({ id: "pet", content: "阿柴：早晚各喂两勺。", aiReferenceEnabled: true, updatedAt: 50 });
    const all = [target, ...noise];

    assert.deepEqual(extractMemoSalientSubjects(target.content), ["阿柴"]);
    assert.deepEqual(extractMemoSalientSubjects("提醒：今天下午把门锁好"), []);
    assert.deepEqual(extractMemoSalientSubjects("2026-12-30：周五去开会"), []);

    const autoPicked = selectAssistantReferenceableMemos(all, {
      assistantId: "main",
      nowMs: 1_700_000_000_000,
      query: "阿柴一顿吃多少？",
    });
    assert.deepEqual(autoPicked.map((m) => m.id), ["pet"]);

    const strictPicked = selectAssistantReferenceableMemos(all, {
      assistantId: "main",
      nowMs: 1_700_000_000_000,
      query: "帮我查下备忘录：阿柴一顿吃多少？",
      strictQueryMatch: true,
    });
    assert.deepEqual(strictPicked.map((m) => m.id), ["pet"]);

    const unrelated = selectAssistantReferenceableMemos(all, {
      assistantId: "main",
      nowMs: 1_700_000_000_000,
      query: "周末要不要出去散步？",
      strictQueryMatch: true,
    });
    assert.deepEqual(unrelated, []);
  });

  it("tracks strictly causal own PATCH settlements without ever jumping across an unrecorded remote edit", () => {
    const tracker = createMemoDraftFlightTracker<{ ok: true }>();
    const v2 = makeMemo({ id: "m1", content: "甲", version: 2 });
    tracker.recordPatchSettlement("s1|d1|main", "m1", 1, v2);

    const own = tracker.resolveCausalPatch("s1|d1|main", "m1", 1);
    assert.equal(own?.toVersion, 2);
    assert.equal(own?.syncedContent, "甲");
    // Remote edit bumped v2 -> v3 outside this tracker: causal resolution MUST stop at v2 and NEVER see v3.
    assert.equal(tracker.resolveCausalPatch("s1|d1|main", "m1", 2), undefined);

    tracker.clearScope("s1|d1|main");
    assert.equal(tracker.resolveCausalPatch("s1|d1|main", "m1", 1), undefined);
  });
});
