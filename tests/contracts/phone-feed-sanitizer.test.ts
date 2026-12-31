/**
 * Regression + 200-round seeded PBT tests for the 3-gate companion phone feed purifier:
 * - Gate 1: `stripRawToolCallJson`, `sanitizeAssistantNoticePayload`, `formatCalendarBriefingNoticeBody`, `splitCalendarNoticeBodyAndDetails`
 * - Gate 2: `workActivity`, `projectWorkEntryToFeedCard`, `filterPhoneFeedCards`, `groupPhoneFeedByTime`
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  filterPhoneFeedCards,
  groupPhoneFeedByTime,
  humanizeAgentRuntimeDetail,
  projectWorkEntryToFeedCard,
  sanitizeAssistantNoticePayload,
  stripRawToolCallJson,
  type AssistantItem,
  type Device,
} from "../../packages/protocol/src/index.ts";
import { workActivity, type ActivityContext, type WorkEntry } from "../../packages/protocol/src/phoneWorkActivity.ts";
import {
  formatCalendarBriefingNoticeBody,
  splitCalendarNoticeBodyAndDetails,
} from "../../apps/relay/src/assistant/quietRuns.ts";

function makePrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe("Phone Feed 3-Gate Water Purifier (Regression + Seeded PBT)", () => {
  test("strips truncated and complete raw tool_calls JSON envelopes and downgrades empty briefings", () => {
    const truncated = '{"tool_calls":[{"name":"browser_ac';
    const res1 = sanitizeAssistantNoticePayload(truncated, { taskTitle: "日历任务 · 晚报：刷推特" });
    assert.equal(res1.degraded, true);
    assert.equal(res1.strippedToolCall, true);
    assert.equal(res1.text.includes("tool_calls"), false);
    assert.equal(res1.text.includes("browser_ac"), false);
    assert.match(res1.text, /晚报：刷推特/);
    assert.match(res1.text, /浏览器/);

    const completeFenced =
      '```json\n{"tool_calls":[{"name":"web_search","arguments":{"q":"ai news"}}]}\n```';
    const res2 = sanitizeAssistantNoticePayload(completeFenced, { taskTitle: "每日科技简报" });
    assert.equal(res2.degraded, true);
    assert.equal(res2.strippedToolCall, true);
    assert.equal(res2.text.includes("tool_calls"), false);
    assert.match(res2.text, /联网搜索/);

    const mixedProse =
      '今日重点更新已完成整理。\n{"tool_calls":[{"name":"browser_act","arguments":{"op":"click"}}]}\n<hc from="t2">internal</hc>';
    const res3 = sanitizeAssistantNoticePayload(mixedProse, { taskTitle: "巡检" });
    assert.equal(res3.degraded, false);
    assert.equal(res3.text, "今日重点更新已完成整理。");

    // Regression: >100-char preceding JSON fields ("role"/"thought"/"content") before "tool_calls" or singular "tool_call"
    const longThought = "需要依次检查多个页面的登录态、时间线更新与核心告警指标，并确认上下文没有遗漏任何关键条目再执行浏览器抓取动作。".repeat(2);
    const longPrefixComplete = `{"role":"assistant","thought":"${longThought}","tool_calls":[{"name":"browser_act","arguments":{"op":"open"}}]}`;
    const resLong1 = sanitizeAssistantNoticePayload(longPrefixComplete, { taskTitle: "晚报巡检" });
    assert.equal(resLong1.degraded, true);
    assert.equal(resLong1.strippedToolCall, true);
    assert.equal(resLong1.text.includes('"role"'), false);
    assert.equal(resLong1.text.includes('"thought"'), false);
    assert.equal(resLong1.text.includes("tool_calls"), false);
    assert.match(resLong1.text, /浏览器/);

    const longPrefixTruncated = `{"role":"assistant","content":"${longThought}","tool_call":{"name":"web_search","arguments":{"q":"relea`;
    const resLong2 = sanitizeAssistantNoticePayload(longPrefixTruncated, { taskTitle: "热点追踪" });
    assert.equal(resLong2.degraded, true);
    assert.equal(resLong2.strippedToolCall, true);
    assert.equal(resLong2.text.includes('"role"'), false);
    assert.equal(resLong2.text.includes('"content"'), false);
    assert.equal(resLong2.text.includes("tool_call"), false);
    assert.match(resLong2.text, /联网搜索/);

    // Prose containing unmatched quotes before a long JSON envelope must survive intact while stripping the JSON
    const proseWithQuote = `已收到通知 "状态更新\n{"role":"assistant","thought":"${longThought}","tool_calls":[{"name":"browser_act"}]}`;
    const resLong3 = sanitizeAssistantNoticePayload(proseWithQuote, { taskTitle: "状态" });
    assert.equal(resLong3.degraded, false);
    assert.equal(resLong3.text, '已收到通知 "状态更新');
  });

  test("quietRuns formatCalendarBriefingNoticeBody & splitCalendarNoticeBodyAndDetails never leak raw tool_calls", () => {
    const dirty = '{"tool_calls":[{"name":"browser_act","arguments":{"url":"https://example.com"}}]}';
    assert.equal(formatCalendarBriefingNoticeBody(dirty), "");
    assert.deepEqual(splitCalendarNoticeBodyAndDetails(dirty), { body: "" });

    const validMarkdown = "导语摘要\n\n1. **重点完成**\n2. `status_ok`";
    assert.equal(formatCalendarBriefingNoticeBody(validMarkdown), validMarkdown);
    assert.deepEqual(splitCalendarNoticeBodyAndDetails("第一行摘要\n第二行详情"), {
      body: "第一行摘要",
      details: "第二行详情",
    });
  });

  test("workActivity + projectWorkEntryToFeedCard purify raw notice JSON and raw harness/process logs", () => {
    const host: Device = { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 100 };
    const viewer: Device = { id: "v1", name: "随身端", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 100 };
    const ctx: ActivityContext = {
      server: "https://pocket.example.com",
      deviceId: viewer.id,
      self: viewer,
      hasSnapshot: true,
      link: "online",
      devices: { h1: host, v1: viewer },
      agents: {
        h1: [
          {
            key: "h1/herdr:a1",
            deviceId: "h1",
            source: "herdr",
            localId: "a1",
            name: "Action required | Initialize RK3576 vocal tuning",
            harness: "antigravity",
            status: "working",
            subagentsWorking: 2,
            where: "实时修音 / 调试",
            updatedAt: 1_767_200_000_000,
            statusSince: 1_767_200_000_000,
            runtime: {
              processes: [
                { pid: 10, name: "agy" },
                { pid: 11, name: "Python" },
                { pid: 12, name: "node" },
              ],
            },
          } as ActivityContext["agents"][string][number],
        ],
      },
    };

    const dirtyNoticeItem: AssistantItem = {
      id: "it-dirty",
      ts: 1_767_200_050_000,
      role: "notice",
      text: '{"tool_calls":[{"name":"browser_act"}]}',
      notice: {
        id: "n-dirty",
        ts: 1_767_200_050_000,
        kind: "reminder",
        taskId: "t-evening",
        verdict: "ok",
        title: "日历任务 · 晚报：刷推特",
        body: '{"tool_calls":[{"name":"browser_ac',
      },
    };

    const rows: WorkEntry[] = [];
    workActivity({ context: ctx, assistantName: "小羊", items: [dirtyNoticeItem] }, (r) => rows.push(r));
    assert.equal(rows.length, 2);

    const cards = rows.map((r) => projectWorkEntryToFeedCard(r, "小羊"));
    for (const card of cards) {
      assert.equal(card.summary.includes("tool_calls"), false);
      assert.equal(card.summary.includes("antigravity"), false);
      assert.equal(card.summary.includes("进程 agy"), false);
    }

    const noticeCard = cards.find((c) => c.noticeId === "n-dirty")!;
    assert.equal(noticeCard.kind, "work_alert");
    assert.equal(noticeCard.statusChip.label, "执行中断");
    assert.equal(noticeCard.title, "晚报：刷推特");

    const agentCard = cards.find((c) => c.title.includes("RK3576"))!;
    assert.equal(agentCard.kind, "work_progress");
    assert.match(agentCard.summary, /2 个子任务/);
  });

  test("200-round seeded PBT guarantees zero tool_calls, XML tags, or process leaks", () => {
    const rand = makePrng(0x5eed2026);
    const tools = ["browser_act", "web_search", "computer_act", "terminal_exec", "memo_save"];
    const wrappers = [
      (t: string) => `{"tool_calls":[{"name":"${t}","arguments":{"x":1}}]}`,
      (t: string) => `{"tool_calls":[{"name":"${t.slice(0, 6)}`,
      (t: string) => "```json\n" + `{"tool_calls":[{"name":"${t}"}]}` + "\n```",
      (t: string) => "```json\n" + `{"tool_calls":[{"name":"${t}"`,
      (t: string) => `<hc from="t1">${t}</hc><tool_call>${t}</tool_call>`,
    ];
    const proseSamples = [
      "",
      "  ",
      "已完成本周发布检查，无阻塞项。",
      "发现 2 个需要你确认的构建告警。",
    ];

    for (let i = 0; i < 200; i += 1) {
      const tool = tools[Math.floor(rand() * tools.length)]!;
      const wrap = wrappers[Math.floor(rand() * wrappers.length)]!;
      const prose = proseSamples[Math.floor(rand() * proseSamples.length)]!;
      const payload = rand() > 0.5 ? `${prose}\n${wrap(tool)}` : `${wrap(tool)}\n${prose}`;

      const stripped = stripRawToolCallJson(payload);
      assert.equal(stripped.text.includes('"tool_calls"'), false, `iteration ${i}`);
      assert.equal(/<(?:hc|tool_call|system)\b/i.test(stripped.text), false, `iteration ${i}`);

      const sanitized = sanitizeAssistantNoticePayload(payload, { taskTitle: `任务-${i}` });
      assert.equal(sanitized.text.includes('"tool_calls"'), false, `iteration ${i}`);
      assert.ok(sanitized.text.length >= 4, `iteration ${i} must produce readable text`);
      if (!prose.trim()) {
        assert.equal(sanitized.degraded, true, `empty prose at iteration ${i} must degrade`);
      }
    }

    const humanized = humanizeAgentRuntimeDetail({
      status: "working",
      toolText: "正在调用 browser_act",
      hasProcesses: true,
    });
    assert.match(humanized, /浏览器/);
    assert.equal(humanized.includes("browser_act"), false);
  });

  test("filterPhoneFeedCards excludes owner_action from default 'all' and groupPhoneFeedByTime buckets accurately", () => {
    const now = new Date(2026, 11, 31, 18, 0, 0).getTime();
    const todayTs = new Date(2026, 11, 31, 10, 0, 0).getTime();
    const yesterdayTs = new Date(2026, 11, 30, 15, 0, 0).getTime();
    const earlierTs = new Date(2026, 11, 25, 12, 0, 0).getTime();

    const cards = [
      projectWorkEntryToFeedCard(
        { id: "w1", at: todayTs, category: "work", title: "今天进展", status: "进行中", source: "MacBook", detail: "推进中" },
        "小羊",
      ),
      projectWorkEntryToFeedCard(
        { id: "m1", at: todayTs, category: "mine", title: "切换项目", status: "切换项目", source: "MacBook", detail: "" },
        "小羊",
      ),
      projectWorkEntryToFeedCard(
        { id: "w2", at: yesterdayTs, category: "work", title: "昨日错误", status: "遇到错误", source: "MacBook", detail: "构建失败" },
        "小羊",
      ),
      projectWorkEntryToFeedCard(
        { id: "w3", at: earlierTs, category: "work", title: "上周任务", status: "任务完成", source: "MacBook", detail: "已完成" },
        "小羊",
      ),
    ];

    const allDefault = filterPhoneFeedCards(cards, "all");
    assert.equal(allDefault.some((c) => c.kind === "owner_action"), false);
    assert.equal(allDefault.length, 3);
    assert.equal(filterPhoneFeedCards(cards, "mine").length, 1);
    assert.equal(filterPhoneFeedCards(cards, "alerts").length, 1);

    const sections = groupPhoneFeedByTime(allDefault, now);
    assert.deepEqual(
      sections.map((s) => s.label),
      ["今天", "昨天", "更早"],
    );
  });
});
