/**
 * Deterministic tests for the left-docked Assistant Phone ("助理的手机") geometry solver,
 * idempotent approval execution, takeover persistence across close/reopen, and main-chat isolation.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyAssistantPhonePreviewSeed,
  applySocialPhoneLiveEvent,
  assistantPhoneStore,
  clearAssistantPhonePreviewSeed,
  completeAssistantPhoneReceiptHold,
  computeAssistantPhoneLayout,
  countOnlinePhoneAccounts,
  deriveLivePhoneThreadsFromItems,
  extractSocialPhoneAccounts,
  makePhoneIsolationKey,
  pinAssistantPhone,
  resolveAssistantPhoneApproval,
  setAssistantPhoneHoverPaused,
  setAssistantPhoneOpen,
  toggleAssistantPhoneTakeover,
  type AssistantPhoneThread,
  type AssistantPhoneWakeGuards,
} from "../src/lib/assistantPhoneState";
import { computeStageAnchorFit } from "../src/lib/assistantStageState";
import {
  clearAssistantPhoneSkinOverride,
  DEFAULT_PHONE_SKIN_ID,
  resolveEffectivePhoneSkin,
  setAssistantPhoneSkin,
  setGlobalDefaultPhoneSkin,
  setTryOnPhoneSkin,
  uninstallPhoneSkin,
} from "../src/lib/phoneSkinStore";

const CLEAR_WAKE_GUARDS: AssistantPhoneWakeGuards = {
  bodyWidth: 1200,
  hasOpenModal: false,
  isComposingMain: false,
  isImeActive: false,
  isOwnerEditingApproval: false,
  isOwnerInTakeover: false,
  isOwnerViewingOtherThread: false,
  isOwnerViewingOtherAssistant: false,
  wouldShiftMainComposer: false,
};

function sampleThread(): AssistantPhoneThread {
  return {
    id: "th_feishu_1",
    assistantId: "main",
    channel: "feishu",
    channelLabel: "飞书",
    title: "研发同步群",
    chatType: "group",
    avatarInitial: "研",
    timeLabel: "15:20",
    senderSummary: "林川",
    snippet: "确认下今晚是否切新包",
    unreadCount: 2,
    status: "pending_approval",
    takenOver: false,
    messages: [
      { id: "m1", senderKind: "external", senderName: "林川", text: "确认下今晚是否切新包？", timeLabel: "15:20" },
    ],
    pendingApproval: {
      approvalId: "apr_1",
      version: 1,
      expiresAtLabel: "10 分钟内有效",
      identityLine: "将以「小羊」身份发送至「飞书 · 研发同步群」",
      draftText: "今晚先不切，等实机验收完明早通知。",
      reason: "涉及对外发布时间承诺，需你确认",
    },
  };
}

describe("Assistant Phone geometry & state invariants", () => {
  test("computes zero-shift on ultrawide, exact clearance on wide, right-rail yield on tight dual-rail, and modal on narrow", () => {
    const closed = computeAssistantPhoneLayout(1200, 0, false);
    assert.equal(closed.mode, "closed");
    assert.equal(closed.padLeft, 0);

    // Ultrawide: natural margin (1600 - 720) / 2 = 440 >= 344 -> 0px shift to center chat.
    const ultrawide = computeAssistantPhoneLayout(1600, 0, true);
    assert.equal(ultrawide.mode, "docked");
    assert.equal(ultrawide.phoneWidth, 316);
    assert.equal(ultrawide.padLeft, 0);
    assert.equal(ultrawide.shouldYieldRightRail, false);

    // Wide (1440 window minus 280 sidebar = 1160): reserves left clearance cleanly without yielding.
    const wide = computeAssistantPhoneLayout(1160, 0, true);
    assert.equal(wide.mode, "docked");
    assert.equal(wide.phoneWidth, 296);
    assert.equal(wide.padLeft, 324);
    assert.equal(wide.shouldYieldRightRail, false);

    // Tight dual-rail (1160 with 516 drawer): remaining 320 < 440 -> yields right rail cleanly.
    const tight = computeAssistantPhoneLayout(1160, 516, true);
    assert.equal(tight.mode, "docked");
    assert.equal(tight.shouldYieldRightRail, true);

    // Medium/narrow (< 820 body width): left-anchored PocketModal.
    const narrow = computeAssistantPhoneLayout(760, 0, true);
    assert.equal(narrow.mode, "modal");
    assert.equal(narrow.padLeft, 0);
    assert.ok(narrow.phoneWidth >= 268 && narrow.phoneWidth <= 336);
  });

  test("approval resolution is strictly idempotent and closing phone preserves active owner takeover", () => {
    clearAssistantPhonePreviewSeed();
    try {
      applyAssistantPhonePreviewSeed({
        open: true,
        activeAssistantId: "main",
        threads: [sampleThread()],
      });

      const first = resolveAssistantPhoneApproval("th_feishu_1", "apr_1", "approved");
      const second = resolveAssistantPhoneApproval("th_feishu_1", "apr_1", "approved");
      assert.equal(first, true);
      assert.equal(second, false);

      const afterApprove = assistantPhoneStore.get().threads[0]!;
      assert.equal(afterApprove.messages.length, 2);
      assert.equal(afterApprove.pendingApproval?.resolved, "approved");

      // Closing the phone must NEVER release an active owner takeover.
      toggleAssistantPhoneTakeover("th_feishu_1");
      assert.equal(assistantPhoneStore.get().threads[0]!.takenOver, true);
      setAssistantPhoneOpen(false);
      assert.equal(assistantPhoneStore.get().open, false);
      assert.equal(assistantPhoneStore.get().threads[0]!.takenOver, true);
      setAssistantPhoneOpen(true);
      assert.equal(assistantPhoneStore.get().threads[0]!.takenOver, true);
    } finally {
      clearAssistantPhonePreviewSeed();
    }
  });

  test("dual-rail anchor fit accounts for left phone width alongside right rail", () => {
    assert.equal(computeStageAnchorFit(1440, "none", undefined, 344), "full");
    assert.equal(computeStageAnchorFit(920, "none", undefined, 324), "compact");
    assert.equal(computeStageAnchorFit(1160, "drawer", undefined, 324), "compact");
    assert.equal(computeStageAnchorFit(1040, "drawer", undefined, 324), "compact-safe");
  });

  test("extractSocialPhoneAccounts reports honest liveState and preserves pure-image messages", () => {
    const accounts = extractSocialPhoneAccounts(
      [
        { id: "c1", kind: "feishu", label: "研发飞书", enabled: true, liveState: "connected", botName: "小羊研发号" },
        { id: "c2", kind: "wechat", label: "微信备用", enabled: true },
        { id: "c3", kind: "qq", label: "QQ 暂停", enabled: false, liveState: "connected" },
      ],
      "main",
      [],
    );
    assert.equal(countOnlinePhoneAccounts(accounts), 1);
    assert.equal(accounts[0]!.liveState, "connected");
    assert.equal(accounts[1]!.liveState, "unknown");
    assert.equal(accounts[2]!.liveState, "paused");

    const threads = deriveLivePhoneThreadsFromItems(
      [
        {
          id: "img_only_1",
          role: "user",
          text: "",
          ts: 1_735_000_000_000,
          origin: { channel: "feishu", sender: "林川", threadId: "room_1", chatType: "group" },
          attachments: [{ id: "att1", kind: "image", url: "https://pocket.example.com/a.png", width: 800, height: 600 }],
        } as unknown as Parameters<typeof deriveLivePhoneThreadsFromItems>[0][number],
      ],
      "main",
      "小羊",
    );
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.snippet, "[图片]");
    assert.equal(threads[0]!.messages[0]!.attachments?.length, 1);
    assert.equal(deriveLivePhoneThreadsFromItems([], "bot_other", "糯米").length, 0);
  });

  test("live AI-using-phone choreography deduplicates (opId, seq), obeys guardrails, and holds/settles cleanly", () => {
    clearAssistantPhonePreviewSeed();
    try {
      applyAssistantPhonePreviewSeed({ open: false, activeAssistantId: "main", threads: [sampleThread()] });

      // Blocked when user is typing in main chat -> updates liveActivity & tab only, never auto-opens.
      const blocked = applySocialPhoneLiveEvent(
        { opId: "op1", seq: 1, turnId: "t1", assistantId: "main", threadId: "th_feishu_1", stage: "reading", statusText: "正在查看 · 研发同步群", updatedAt: 1 },
        { ...CLEAR_WAKE_GUARDS, isComposingMain: true },
      );
      assert.equal(blocked, true);
      assert.equal(assistantPhoneStore.get().open, false);

      // Duplicate or out-of-order seq is strictly rejected.
      assert.equal(
        applySocialPhoneLiveEvent(
          { opId: "op1", seq: 1, turnId: "t1", assistantId: "main", threadId: "th_feishu_1", stage: "drafting", statusText: "拟稿中", updatedAt: 2 },
          CLEAR_WAKE_GUARDS,
        ),
        false,
      );

      // Clear guards allow auto_preview -> receipt_hold -> settle (unless hovered or pinned).
      assert.equal(
        applySocialPhoneLiveEvent(
          { opId: "op1", seq: 2, turnId: "t1", assistantId: "main", threadId: "th_feishu_1", stage: "drafting", statusText: "拟稿中", updatedAt: 3 },
          CLEAR_WAKE_GUARDS,
        ),
        true,
      );
      assert.equal(assistantPhoneStore.get().open, true);
      assert.equal(assistantPhoneStore.get().presenceMode, "auto_preview");

      applySocialPhoneLiveEvent(
        { opId: "op1", seq: 3, turnId: "t1", assistantId: "main", threadId: "th_feishu_1", stage: "sent", statusText: "已发出", updatedAt: 4 },
        CLEAR_WAKE_GUARDS,
      );
      assert.equal(assistantPhoneStore.get().presenceMode, "receipt_hold");

      // Hover pauses settle; unhover lets settle close back to collapsed.
      setAssistantPhoneHoverPaused(true);
      completeAssistantPhoneReceiptHold();
      assert.equal(assistantPhoneStore.get().open, true);
      setAssistantPhoneHoverPaused(false);
      completeAssistantPhoneReceiptHold();
      assert.equal(assistantPhoneStore.get().open, false);

      // Manual close suppresses re-pop for the same turnId.
      applySocialPhoneLiveEvent(
        { opId: "op2", seq: 1, turnId: "t2", assistantId: "main", threadId: "th_feishu_1", stage: "reading", statusText: "正在查看", updatedAt: 5 },
        CLEAR_WAKE_GUARDS,
      );
      assert.equal(assistantPhoneStore.get().open, true);
      pinAssistantPhone();
      assert.equal(assistantPhoneStore.get().presenceMode, "pinned");
      setAssistantPhoneOpen(false, "manual");
      applySocialPhoneLiveEvent(
        { opId: "op2", seq: 2, turnId: "t2", assistantId: "main", threadId: "th_feishu_1", stage: "drafting", statusText: "拟稿中", updatedAt: 6 },
        CLEAR_WAKE_GUARDS,
      );
      assert.equal(assistantPhoneStore.get().open, false);

      // Isolation keys strictly separate assistants & bindings.
      const k1 = makePhoneIsolationKey({ assistantId: "main", bindingId: "b1", threadId: "r1" });
      const k2 = makePhoneIsolationKey({ assistantId: "bot_pm", bindingId: "b1", threadId: "r1" });
      assert.notEqual(k1, k2);
    } finally {
      clearAssistantPhonePreviewSeed();
    }
  });

  test("phone skin resolution enforces try-on > assistant override > global default > built-in fallback", () => {
    setGlobalDefaultPhoneSkin("warm-terracotta");
    setAssistantPhoneSkin("bot_pm", "midnight-bamboo");
    assert.equal(resolveEffectivePhoneSkin("main").id, "warm-terracotta");
    assert.equal(resolveEffectivePhoneSkin("bot_pm").id, "midnight-bamboo");

    setTryOnPhoneSkin("starlight-brass");
    assert.equal(resolveEffectivePhoneSkin("bot_pm").id, "starlight-brass");
    setTryOnPhoneSkin(null);
    assert.equal(resolveEffectivePhoneSkin("bot_pm").id, "midnight-bamboo");

    clearAssistantPhoneSkinOverride("bot_pm");
    assert.equal(resolveEffectivePhoneSkin("bot_pm").id, "warm-terracotta");

    uninstallPhoneSkin("warm-terracotta");
    assert.equal(resolveEffectivePhoneSkin("main").id, DEFAULT_PHONE_SKIN_ID);
    setGlobalDefaultPhoneSkin(DEFAULT_PHONE_SKIN_ID);
  });
});
