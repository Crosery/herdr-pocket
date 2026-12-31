import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { TURN_DIFF_MINUS_SIGN } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import {
  computeDesktopTurnDiffByAnchorRow,
  computeDesktopTurnDiffMap,
  desktopChangeKindLabel,
} from "../src/lib/turnDiffModel.ts";
import {
  buildFileLineQuotePayload,
  computeSafeCodeFence,
  formatFileLineQuoteRef,
  mergeQuoteIntoComposerDraft,
} from "../src/lib/fileLineQuote.ts";
import {
  appendComposerDraftText,
  getComposerDraft,
  resetComposerDraftsForTest,
  setComposerDraftText,
  subscribeComposerDrafts,
} from "../src/lib/composerDrafts.ts";
import type { ChatRow } from "../src/lib/chatFold.ts";
import {
  computeBusyHoldBackoffMs,
  detectRateLimitResetHint,
  SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS,
  SCHEDULED_RESEND_SAFETY_BUFFER_MS,
  ScheduledResendController,
  type ScheduledResendEntry,
} from "../src/lib/scheduledResend.ts";
import { buildTurnQuickReplies, MAX_QUICK_REPLY_CHIPS } from "../src/lib/turnQuickReplies.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

describe("Desktop b32 chat craft (turn diff, line quote, quick replies, scheduled resend)", () => {
  test("1. turnDiffModel computes zero-RPC turn diffs and anchor row mappings accurately", () => {
    const rows: ChatRow[] = [
      { kind: "user", id: "u1", text: "Fix parser bug", ts: 1, attachedLines: [], attachedCount: 0 },
      {
        kind: "activity_group",
        id: "ag1",
        ts: 2,
        endTs: 3,
        tools: [
          {
            id: "t1",
            callId: "c1",
            name: "edit_file",
            category: "edit",
            input: { file_path: "src/parser.ts", old_string: "return 0;", new_string: "const v = 1;\nreturn v;" },
            summary: "edit src/parser.ts",
            ts: 2,
            running: false,
            isError: false,
          },
          {
            id: "t2",
            callId: "c2",
            name: "write_file",
            category: "edit",
            input: { path: "src/parser.test.ts", content: "assert(true);\nassert(1 === 1);\n" },
            summary: "write src/parser.test.ts",
            ts: 3,
            running: false,
            isError: false,
          },
        ],
        thoughts: [],
        notes: [],
        entries: [],
        running: false,
        failedCount: 0,
        headline: "修改 2 处",
        detailLine: "",
        series: [],
      },
      { kind: "assistant", id: "a1", text: "已修复解析逻辑并补充测试。", ts: 4 },
      { kind: "user", id: "u2", text: "Explain it", ts: 5, attachedLines: [], attachedCount: 0 },
      { kind: "assistant", id: "a2", text: "核心改动在 parser.ts。", ts: 6 },
    ];

    const byTurn = computeDesktopTurnDiffMap(rows);
    assert.equal(byTurn.size, 1);
    const diff1 = byTurn.get("u1");
    assert.ok(diff1);
    assert.equal(diff1.fileCount, 2);
    assert.equal(diff1.added, 4);
    assert.equal(diff1.deleted, 1);

    const byAnchor = computeDesktopTurnDiffByAnchorRow(rows);
    assert.equal(byAnchor.get("a1")?.fileCount, 2);
    assert.equal(byAnchor.has("a2"), false);
    assert.equal(desktopChangeKindLabel("added"), "新增");
    assert.equal(desktopChangeKindLabel("modified"), "修改");
    assert.equal(desktopChangeKindLabel("deleted"), "删除");
  });

  test("2. fileLineQuote formats @path:Lstart-Lend and appends to composer draft without overwriting", () => {
    assert.equal(formatFileLineQuoteRef("./src/app.ts", 12, 28), "@src/app.ts:L12-L28");
    assert.equal(formatFileLineQuoteRef("src\\nested\\file.ts", 7, 7), "@src/nested/file.ts:L7");

    const built = buildFileLineQuotePayload({
      filePath: "src/app.ts",
      startLine: 12,
      endLine: 14,
      selectedText: "const a = 1;\nconst b = 2;\nreturn a + b;",
    });
    assert.equal(built.ref, "@src/app.ts:L12-L14");
    assert.ok(built.payload.startsWith("@src/app.ts:L12-L14\n```"));

    // CommonMark dynamic backtick fencing handles snippets containing BOTH ``` and ~~~~ and longer runs.
    const mixedMarkdown = "```ts\nconst x = 1;\n```\n~~~~\n````md\nnested\n````\n~~~~";
    assert.equal(computeSafeCodeFence(mixedMarkdown), "`````");
    const fenced = buildFileLineQuotePayload({
      filePath: "README.md",
      startLine: 1,
      endLine: 8,
      selectedText: mixedMarkdown,
    });
    assert.ok(fenced.payload.startsWith("@README.md:L1-L8\n`````\n"));
    assert.ok(fenced.payload.endsWith("\n`````"));

    // Draft merge never overwrites existing user draft.
    const merged = mergeQuoteIntoComposerDraft("请帮我看一下这段逻辑：", built.payload);
    assert.ok(merged.startsWith("请帮我看一下这段逻辑：\n\n@src/app.ts:L12-L14"));

    // Live composerDrafts store notifies listeners and preserves existing text across multiple quotes.
    resetComposerDraftsForTest();
    let notifyCount = 0;
    const unsub = subscribeComposerDrafts(() => {
      notifyCount += 1;
    });
    try {
      setComposerDraftText("local/hc:a1", "已有草稿内容");
      appendComposerDraftText("local/hc:a1", built.payload);
      const afterFirst = getComposerDraft("local/hc:a1").text;
      assert.ok(afterFirst.includes("已有草稿内容"));
      assert.ok(afterFirst.includes("@src/app.ts:L12-L14"));
      assert.equal(notifyCount, 1);

      const second = buildFileLineQuotePayload({
        filePath: "src/b.ts",
        startLine: 5,
        endLine: 5,
        selectedText: "const z = 9;",
      });
      appendComposerDraftText("local/hc:a1", second.payload);
      const afterSecond = getComposerDraft("local/hc:a1").text;
      assert.ok(afterSecond.includes("已有草稿内容"));
      assert.ok(afterSecond.includes("@src/app.ts:L12-L14"));
      assert.ok(afterSecond.includes("@src/b.ts:L5"));
      assert.equal(notifyCount, 2);
    } finally {
      unsub();
      resetComposerDraftsForTest();
    }
  });

  test("3. turnQuickReplies generates 0-3 contextual chips locally with zero emoji and respects busy/questionDeck suppression", () => {
    assert.deepEqual(buildTurnQuickReplies({ lastAssistantText: "是否继续执行？", isWorking: true }), []);
    assert.deepEqual(buildTurnQuickReplies({ lastAssistantText: "是否继续执行？", hasQuestionDeck: true }), []);

    const confirmChips = buildTurnQuickReplies({ lastAssistantText: "我已经准备好了迁移脚本，是否继续执行？" });
    assert.ok(confirmChips.length >= 1 && confirmChips.length <= MAX_QUICK_REPLY_CHIPS);
    assert.equal(confirmChips[0]?.category, "confirm");
    for (const c of confirmChips) {
      assert.equal(EMOJI_RE.test(c.label), false);
      assert.equal(EMOJI_RE.test(c.prompt), false);
    }

    const errorChips = buildTurnQuickReplies({
      lastAssistantText: "pnpm test 运行失败，共有 2 failed 测试用例报错。",
    });
    assert.ok(errorChips.length >= 1 && errorChips.length <= MAX_QUICK_REPLY_CHIPS);
    assert.equal(errorChips[0]?.category, "fix");

    const verifyChips = buildTurnQuickReplies({
      lastAssistantText: "已完成目标模块的改动。",
      hasCodeChanges: true,
    });
    assert.ok(verifyChips.length >= 1 && verifyChips.length <= MAX_QUICK_REPLY_CHIPS);
    assert.equal(verifyChips[0]?.category, "verify");

    const optionChips = buildTurnQuickReplies({
      lastAssistantText: "我有两个建议方案：\n方案 A：保持兼容\n方案 B：全面重构\n你更倾向哪一个？",
    });
    assert.ok(optionChips.length >= 2 && optionChips.length <= MAX_QUICK_REPLY_CHIPS);
    assert.equal(optionChips[0]?.category, "option");
  });

  test("4. scheduledResend parses reset hints, holds with backoff when busy, cancels cleanly, and never double-sends", async () => {
    const baseNow = Date.UTC(2026, 5, 1, 10, 0, 0);

    const h1 = detectRateLimitResetHint("Rate limit reached. Resets in 14m.", baseNow);
    assert.ok(h1);
    assert.equal(h1.delayMs, 14 * 60_000);

    const h2 = detectRateLimitResetHint("额度用尽，约 1 小时 20 分钟后重置", baseNow);
    assert.ok(h2);
    assert.equal(h2.delayMs, 80 * 60_000);

    const h3 = detectRateLimitResetHint("429 Too Many Requests retry_after_ms=90000", baseNow);
    assert.ok(h3);
    assert.equal(h3.delayMs, 90_000);

    const h4 = detectRateLimitResetHint("Quota limit reached, reset_at: 2026-06-01T10:30:00Z", baseNow);
    assert.ok(h4);
    assert.equal(h4.delayMs, 30 * 60_000);

    assert.equal(detectRateLimitResetHint("Build finished in 14m.", baseNow), null);

    assert.equal(computeBusyHoldBackoffMs(1), SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS);
    assert.equal(computeBusyHoldBackoffMs(2), SCHEDULED_RESEND_BUSY_HOLD_RETRY_MS * 2);
    assert.ok(computeBusyHoldBackoffMs(10) >= computeBusyHoldBackoffMs(2));

    let now = baseNow;
    let timerSeq = 1;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const setTimer = (fn: () => void, ms: number) => {
      const id = timerSeq++;
      timers.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const flushDueTimers = async () => {
      const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        t.fn();
        await Promise.resolve();
      }
    };

    let busy = true;
    const sent: Array<{ key: string; prompt: string }> = [];
    const states: Array<ScheduledResendEntry["status"] | "null"> = [];

    const ctrl = new ScheduledResendController({
      isBusy: () => busy,
      send: async (key, prompt) => {
        sent.push({ key, prompt });
      },
      now: () => now,
      setTimer,
      clearTimer,
      onChange: (entry) => states.push(entry ? entry.status : "null"),
    });

    const entry = ctrl.schedule({ agentKey: "local/hc:a1", resetAtMs: now + 10_000, prompt: "继续跑测试" });
    assert.equal(entry.status, "scheduled");
    assert.equal(entry.dueAtMs, now + 10_000 + SCHEDULED_RESEND_SAFETY_BUFFER_MS);

    now = entry.dueAtMs;
    await flushDueTimers();
    assert.equal(sent.length, 0);
    assert.equal(ctrl.get("local/hc:a1")?.status, "holding");
    assert.equal(ctrl.get("local/hc:a1")?.holdAttempts, 1);

    const nextCheck1 = ctrl.get("local/hc:a1")!.nextCheckAtMs;
    now = nextCheck1;
    await flushDueTimers();
    assert.equal(sent.length, 0);
    assert.equal(ctrl.get("local/hc:a1")?.holdAttempts, 2);
    const nextCheck2 = ctrl.get("local/hc:a1")!.nextCheckAtMs;
    assert.ok(nextCheck2 - now > nextCheck1 - entry.dueAtMs);

    busy = false;
    now = nextCheck2;
    await flushDueTimers();
    assert.deepEqual(sent, [{ key: "local/hc:a1", prompt: "继续跑测试" }]);
    assert.equal(ctrl.get("local/hc:a1"), null);

    // Racing triggerNow calls cannot double-send.
    ctrl.schedule({ agentKey: "local/hc:a2", resetAtMs: now + 5_000, prompt: "继续" });
    const [r1, r2] = await Promise.all([ctrl.triggerNow("local/hc:a2"), ctrl.triggerNow("local/hc:a2")]);
    assert.equal(Number(r1) + Number(r2), 1);
    assert.equal(sent.filter((s) => s.key === "local/hc:a2").length, 1);

    // 1-click cancel clears pending timer and prevents dispatch.
    ctrl.schedule({ agentKey: "local/hc:a3", resetAtMs: now + 5_000, prompt: "不该发送" });
    assert.equal(ctrl.cancel("local/hc:a3"), true);
    now += 60_000;
    await flushDueTimers();
    assert.equal(sent.filter((s) => s.key === "local/hc:a3").length, 0);
    assert.ok(states.includes("holding"));
    assert.ok(states.includes("sent"));

    // Agent-switch isolation: cancelling old agentKey + verifying activeAgentKey prevents A from firing into B.
    let activeKey = "local/hc:agentA";
    const scopedSent: Array<{ target: string; prompt: string }> = [];
    let bannerForActive: ScheduledResendEntry | null = null;
    const scopedCtrl = new ScheduledResendController({
      isBusy: (key) => key !== activeKey,
      send: (key, prompt) => {
        if (key !== activeKey) return;
        scopedSent.push({ target: key, prompt });
      },
      now: () => now,
      setTimer,
      clearTimer,
      onChange: (entry, key) => {
        if (key !== activeKey) return;
        bannerForActive = entry;
      },
    });
    scopedCtrl.schedule({ agentKey: "local/hc:agentA", resetAtMs: now + 4_000, prompt: "A 的续发" });
    assert.equal(bannerForActive?.agentKey, "local/hc:agentA");

    // Simulate component switching from agentA -> agentB (cleanup cancels agentA).
    const prevKey = activeKey;
    activeKey = "local/hc:agentB";
    scopedCtrl.cancel(prevKey);
    bannerForActive = scopedCtrl.get(activeKey);
    assert.equal(bannerForActive, null);

    now += 30_000;
    await flushDueTimers();
    assert.deepEqual(scopedSent, [], "cancelled agentA timer must never fire into agentB");
    assert.equal(bannerForActive, null, "agentA state must never overwrite agentB banner");
    scopedCtrl.dispose();

    ctrl.dispose();
  });

  const browserEntry = String.raw`
import { createElement as h, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Provider } from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { TurnDiffBadgeWithDrawer } from "/src/components/TurnDiffBadgeDrawer.tsx";
import { FileLineQuoteAction } from "/src/components/FileLineQuoteAction.tsx";
import { QuickReplyChipsBar } from "/src/components/QuickReplyChipsBar.tsx";
import { ScheduledResendBanner } from "/src/components/ScheduledResendBanner.tsx";
import { appendComposerDraftText, getComposerDraft, resetComposerDraftsForTest, setComposerDraftText } from "/src/lib/composerDrafts.ts";
import { buildTurnQuickReplies } from "/src/lib/turnQuickReplies.ts";
import { detectRateLimitResetHint } from "/src/lib/scheduledResend.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/chat-craft.css";

const root = createRoot(document.getElementById("test"));
window.__craftState = {
  quotedRef: "",
  draftAfterQuote: "",
  selectedChip: "",
  armed: false,
  cancelled: false,
};

function Harness() {
  const boxRef = useRef(null);
  const [armedEntry, setArmedEntry] = useState(null);
  const [chipsVisible, setChipsVisible] = useState(true);
  const nowMs = Date.UTC(2026, 5, 1, 10, 0, 0);
  const hint = detectRateLimitResetHint("Rate limit reached. Resets in 14m.", nowMs);
  const chips = chipsVisible ? buildTurnQuickReplies({ lastAssistantText: "变更已准备就绪，是否继续执行？" }) : [];
  const summary = {
    turnId: "u1",
    fileCount: 2,
    added: 4,
    deleted: 1,
    hasChanges: true,
    files: [
      {
        path: "src/parser.ts",
        displayName: "parser.ts",
        kind: "modified",
        added: 2,
        deleted: 1,
        hunks: [
          { kind: "del", text: "return 0;" },
          { kind: "add", text: "const v = 1;" },
          { kind: "add", text: "return v;" },
        ],
        truncatedLines: 0,
      },
      {
        path: "src/parser.test.ts",
        displayName: "parser.test.ts",
        kind: "added",
        added: 2,
        deleted: 0,
        hunks: [{ kind: "add", text: "assert(true);" }],
        truncatedLines: 0,
      },
    ],
  };

  return h(
    Provider,
    null,
    h(
      ToastProvider,
      null,
      h(
        "div",
        { style: { padding: 24, display: "flex", flexDirection: "column", gap: 16, position: "relative", minHeight: 360 } },
        h(TurnDiffBadgeWithDrawer, { summary, turnLabel: "第 1 轮" }),
        h(
          "div",
          { ref: boxRef, style: { position: "relative", height: 120, border: "1px solid var(--divider)", borderRadius: 10, padding: 12 } },
          h("div", { "data-cv-line": "1" }, "const a = 1;"),
          h("div", { "data-cv-line": "2" }, "const b = 2;"),
          h(FileLineQuoteAction, {
            filePath: "src/app.ts",
            lines: ["const a = 1;", "const b = 2;"],
            lineSelection: { startLine: 1, endLine: 2 },
            containerRef: boxRef,
            onQuoteToChat: (q) => {
              appendComposerDraftText("local/hc:demo", q.payload);
              window.__craftState.quotedRef = q.ref;
              window.__craftState.draftAfterQuote = getComposerDraft("local/hc:demo").text;
            },
          }),
        ),
        h(ScheduledResendBanner, {
          hint,
          entry: armedEntry,
          nowMs,
          onSchedule: (hItem) => {
            window.__craftState.armed = true;
            setArmedEntry({
              scheduleId: 1,
              agentKey: "local/hc:demo",
              prompt: "继续",
              dueAtMs: hItem.resetAtMs,
              createdAtMs: nowMs,
              status: "holding",
              holdAttempts: 1,
              nextCheckAtMs: nowMs + 3000,
            });
          },
          onTriggerNow: () => {},
          onCancel: () => {
            window.__craftState.cancelled = true;
            setArmedEntry(null);
          },
        }),
        h(QuickReplyChipsBar, {
          chips,
          onSelect: (chip) => {
            window.__craftState.selectedChip = chip.id;
          },
          onDismiss: () => setChipsVisible(false),
        }),
      ),
    ),
  );
}

window.mountCraft = () => {
  resetComposerDraftsForTest();
  setComposerDraftText("local/hc:demo", "原有草稿：");
  window.__craftState = { quotedRef: "", draftAfterQuote: "", selectedChip: "", armed: false, cancelled: false };
  flushSync(() => root.render(h(Harness)));
};
window.run = window.mountCraft;
`;

  test("5. real browser Light + Dark: interactive turn diff drawer, line quote, quick replies, scheduled resend (0 clip, 0 occlusion, 0 emoji)", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: browserEntry,
        entries: [
          "src/components/TurnDiffBadgeDrawer.tsx",
          "src/components/FileLineQuoteAction.tsx",
          "src/components/QuickReplyChipsBar.tsx",
          "src/components/ScheduledResendBanner.tsx",
        ],
      },
      async (page) => {
        await page.setViewport(1280, 820);
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`document.documentElement.dataset.theme = "${theme}"`);
          await page.evalJson(`mountCraft()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="turn-diff-badge"]') && document.querySelector('[data-testid="file-line-quote-btn"]'))`);

          // Verify zero clipping, zero occlusion, zero Emoji across all interactive buttons.
          const geom = await page.evalJson(`(() => {
            const buttons = Array.from(document.querySelectorAll('button'));
            const clipped = [];
            const occluded = [];
            for (const b of buttons) {
              const r = b.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) continue;
              if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight) {
                clipped.push(b.getAttribute('data-testid') || b.textContent?.trim() || 'btn');
              }
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              if (!hit || (!b.contains(hit) && !hit.contains(b))) {
                occluded.push((b.getAttribute('data-testid') || 'btn') + '<-' + (hit?.className || hit?.tagName));
              }
            }
            return { clipped, occluded, text: document.body.textContent || "" };
          })()`);

          assert.deepEqual(geom.clipped, [], `${theme}: zero clipped controls`);
          assert.deepEqual(geom.occluded, [], `${theme}: zero occluded controls`);
          assert.equal(EMOJI_RE.test(geom.text), false, `${theme}: zero emoji`);
          assert.ok(geom.text.includes(`+4${TURN_DIFF_MINUS_SIGN}1`) || (geom.text.includes("+4") && geom.text.includes(`${TURN_DIFF_MINUS_SIGN}1`)));

          // 1. Open and close TurnDiffDrawer (bidirectional reversibility).
          await page.evalJson(`document.querySelector('[data-testid="turn-diff-badge"]').click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="turn-diff-drawer"]'))`);
          const drawerFiles = await page.evalJson(`document.querySelectorAll('[data-testid="turn-diff-file-card"]').length`);
          assert.equal(drawerFiles, 2, `${theme}: drawer displays all 2 changed files`);
          await page.evalJson(`document.querySelector('[data-testid="turn-diff-drawer-close"]').click()`);
          await page.waitFor(`!document.querySelector('[data-testid="turn-diff-drawer"]')`);

          // 2. Quote to chat preserves existing draft.
          await page.evalJson(`document.querySelector('[data-testid="file-line-quote-btn"]').click()`);
          const craftAfterQuote = await page.evalJson(`window.__craftState`);
          assert.equal(craftAfterQuote.quotedRef, "@src/app.ts:L1-L2");
          assert.ok(craftAfterQuote.draftAfterQuote.includes("原有草稿："));
          assert.ok(craftAfterQuote.draftAfterQuote.includes("@src/app.ts:L1-L2"));

          // 3. Click quick-reply chip.
          await page.evalJson(`document.querySelector('[data-testid="quick-reply-chip-confirm-proceed"]').click()`);
          assert.equal(await page.evalJson(`window.__craftState.selectedChip`), "confirm-proceed");

          // 4. Arm scheduled resend and 1-click cancel.
          await page.evalJson(`document.querySelector('[data-testid="scheduled-resend-arm-btn"]').click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="scheduled-resend-banner"][data-state="holding"]'))`);
          await page.evalJson(`document.querySelector('[data-testid="scheduled-resend-cancel-btn"]').click()`);
          await page.waitFor(`Boolean(document.querySelector('[data-testid="scheduled-resend-offer"]'))`);
          assert.equal(await page.evalJson(`window.__craftState.cancelled`), true);
        }
      },
    );
  });
});
