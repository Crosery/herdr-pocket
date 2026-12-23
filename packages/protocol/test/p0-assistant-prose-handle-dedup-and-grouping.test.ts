import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  QUIET_NOTICE_GROUP_MIN_RUN,
  groupQuietBackgroundNotices,
  isActionableUnreadNotice,
  isQuietBackgroundNoticeItem,
  resolveNoticeVisualTone,
  stripLeadingDuplicateAnchorPrefix,
  type AssistantItem,
  type Notice,
  type NoticeKind,
  type NoticeVerdict,
} from "../src/index.ts";

function makeNoticeItem(
  id: string,
  ts: number,
  opts: {
    role?: AssistantItem["role"];
    triageTier?: 0 | 1 | 2;
    itemTriageTier?: 0 | 1 | 2;
    urgent?: boolean;
    kind?: NoticeKind;
    verdict?: NoticeVerdict;
    acknowledged?: boolean;
    withAction?: boolean;
  } = {},
): AssistantItem {
  const notice: Notice = {
    id: `n-${id}`,
    ts,
    kind: opts.kind ?? "done",
    title: `Notice ${id}`,
    body: `后台巡检记录 ${id} 运行正常`,
    verdict: opts.verdict ?? "running",
    presentation: "inline_prose",
    triageTier: opts.triageTier,
    urgent: opts.urgent,
    acknowledged: opts.acknowledged,
  };
  return {
    id,
    ts,
    role: opts.role ?? "notice",
    text: notice.body,
    triageTier: opts.itemTriageTier,
    notice: (opts.role ?? "notice") === "notice" ? notice : undefined,
    action: opts.withAction
      ? {
          id: `act-${id}`,
          kind: "send",
          agent: "host/hc:1",
          summary: "确认操作",
          state: "pending",
        }
      : undefined,
  };
}

describe("P0 Assistant Prose: stripLeadingDuplicateAnchorPrefix", () => {
  test("strips all 10+ real screenshot double-prefix stutter patterns while preserving meaningful verbs & particles", () => {
    const cases: Array<{ prose: string; label: string; expected: string; desc: string }> = [
      {
        prose: "Colleagu 继续只读监听，暂时不用管",
        label: "Colleagu",
        expected: "继续只读监听，暂时不用管",
        desc: "truncated Colleagu + space + verb 继续",
      },
      {
        prose: "Colleague 继续只读监听，暂时不用管",
        label: "Colleague",
        expected: "继续只读监听，暂时不用管",
        desc: "whole-word Colleague + space",
      },
      {
        prose: "AI Real-在等你确认是否切流",
        label: "AI Real-",
        expected: "在等你确认是否切流",
        desc: "truncated hyphenated AI Real- immediately followed by 在",
      },
      {
        prose: "AI Real-time 在等你确认是否切流",
        label: "AI Real-time",
        expected: "在等你确认是否切流",
        desc: "full AI Real-time + space + 在",
      },
      {
        prose: "AI Real-在等你确认是否切流",
        label: "AI Real-time",
        expected: "在等你确认是否切流",
        desc: "legacy 8-char truncated prose paired with whole-word AI Real-time anchor",
      },
      {
        prose: "VOD开发完成H5改造",
        label: "VOD开发",
        expected: "完成H5改造",
        desc: "CJK-ending VOD开发 directly glued to verb 完成",
      },
      {
        prose: "VOD开发完成H5改造",
        label: "VOD开发 性能压测",
        expected: "完成H5改造",
        desc: "multi-segment anchor VOD开发 性能压测 matches first segment VOD开发",
      },
      {
        prose: "VOD开发 性能压测：已完成压测回归",
        label: "VOD开发 性能压测",
        expected: "已完成压测回归",
        desc: "full multi-segment anchor + CJK colon connector",
      },
      {
        prose: "PartyOS：已完成编译构建",
        label: "PartyOS",
        expected: "已完成编译构建",
        desc: "ASCII handle + fullwidth colon connector + 已",
      },
      {
        prose: "PartyOS: 已完成编译构建",
        label: "PartyOS",
        expected: "已完成编译构建",
        desc: "ASCII handle + ASCII colon connector",
      },
      {
        prose: "Monitor 查到异常需要你看一下",
        label: "Monitor",
        expected: "查到异常需要你看一下",
        desc: "Monitor + space + verb 查到",
      },
      {
        prose: "Monitor — 没有发现新的报错",
        label: "Monitor",
        expected: "没有发现新的报错",
        desc: "em-dash connector + 没有 preserved",
      },
      {
        prose: "Monitor – 的日志出现重试",
        label: "Monitor",
        expected: "的日志出现重试",
        desc: "en-dash connector + particle 的 preserved",
      },
      {
        prose: "Monitor - 后台任务仍在执行",
        label: "Monitor",
        expected: "后台任务仍在执行",
        desc: "hyphen connector",
      },
      {
        prose: "Monitor, 刚跑完定时巡检",
        label: "Monitor",
        expected: "刚跑完定时巡检",
        desc: "ASCII comma connector",
      },
      {
        prose: "Monitor、刚跑完定时巡检",
        label: "Monitor",
        expected: "刚跑完定时巡检",
        desc: "enumeration comma connector",
      },
      {
        prose: "Uniflo F 已修完等待复测",
        label: "Uniflo F",
        expected: "已修完等待复测",
        desc: "legacy truncated Uniflo F + space + 已",
      },
      {
        prose: "Uniflo 已修完等待复测",
        label: "Uniflo Fix",
        expected: "已修完等待复测",
        desc: "multi-word English anchor Uniflo Fix strips first word Uniflo cleanly",
      },
      {
        prose: "  monitor 查到两条新告警",
        label: "Monitor",
        expected: "查到两条新告警",
        desc: "case-insensitive match with leading whitespace",
      },
    ];

    for (const tc of cases) {
      assert.equal(
        stripLeadingDuplicateAnchorPrefix(tc.prose, tc.label),
        tc.expected,
        `case failed (${tc.desc}): prose=${JSON.stringify(tc.prose)} label=${JSON.stringify(tc.label)}`,
      );
    }
  });

  test("enforces >=4 visible character safety floor and strict Latin word-boundary guard", () => {
    // Short-body safety floor (< 4 remaining non-whitespace chars -> keep original prose intact)
    assert.equal(stripLeadingDuplicateAnchorPrefix("VOD开发 好了", "VOD开发"), "VOD开发 好了");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor", "Monitor"), "Monitor");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor OK!", "Monitor"), "Monitor OK!");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor：   已完成", "Monitor"), "Monitor：   已完成");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor：查到异常", "Monitor"), "查到异常");

    // Strict ASCII/Latin word, compound, filename & path boundary guard
    assert.equal(stripLeadingDuplicateAnchorPrefix("AirPods 已连上电脑", "AI"), "AirPods 已连上电脑");
    assert.equal(stripLeadingDuplicateAnchorPrefix("AirPods 已连上电脑", "AI Real-time"), "AirPods 已连上电脑");
    assert.equal(stripLeadingDuplicateAnchorPrefix("AI Real-time 在等你确认", "AI Real-"), "AI Real-time 在等你确认");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Colleague 继续只读监听", "Colleagu"), "Colleague 继续只读监听");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Golang 编译通过了", "Go"), "Golang 编译通过了");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor-v2 刚上线运行正常", "Monitor"), "Monitor-v2 刚上线运行正常");
    assert.equal(stripLeadingDuplicateAnchorPrefix("AI-Agent 已开始自动排查", "AI"), "AI-Agent 已开始自动排查");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor_v2 心跳检查通过", "Monitor"), "Monitor_v2 心跳检查通过");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor.ts 类型检查通过", "Monitor"), "Monitor.ts 类型检查通过");
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor/api 延迟恢复正常", "Monitor"), "Monitor/api 延迟恢复正常");
    // Space + hyphen connector and hyphen-ending legacy handle + CJK still strip cleanly
    assert.equal(stripLeadingDuplicateAnchorPrefix("Monitor - 后台任务仍在执行", "Monitor"), "后台任务仍在执行");
    assert.equal(stripLeadingDuplicateAnchorPrefix("AI Real-在等你确认", "AI Real-"), "在等你确认");

    // Strictly paired wrappers (`**...**`, `` `...` ``, `「...」`, `【...】`) strip cleanly while preserving whole-sentence bold
    assert.equal(stripLeadingDuplicateAnchorPrefix("**VOD开发** 已完成H5改造", "VOD开发"), "已完成H5改造");
    assert.equal(stripLeadingDuplicateAnchorPrefix("`Monitor` 查到两条新告警", "Monitor"), "查到两条新告警");
    assert.equal(stripLeadingDuplicateAnchorPrefix("「VOD开发」已完成H5改造", "VOD开发"), "已完成H5改造");
    assert.equal(stripLeadingDuplicateAnchorPrefix("【VOD开发】已完成H5改造", "VOD开发"), "已完成H5改造");
    assert.equal(stripLeadingDuplicateAnchorPrefix("**VOD开发**：已完成H5改造", "VOD开发 性能压测"), "已完成H5改造");
    assert.equal(stripLeadingDuplicateAnchorPrefix("**VOD开发已完成H5改造**", "VOD开发"), "**VOD开发已完成H5改造**");
    assert.equal(stripLeadingDuplicateAnchorPrefix("**VOD开发** 好了", "VOD开发"), "**VOD开发** 好了");

    // Unrelated prose or empty inputs stay untouched
    assert.equal(stripLeadingDuplicateAnchorPrefix("刚顺手把 3 项日常巡检都跑通收尾了", "日常巡检汇总"), "刚顺手把 3 项日常巡检都跑通收尾了");
    assert.equal(stripLeadingDuplicateAnchorPrefix("", "Monitor"), "");
    assert.equal(stripLeadingDuplicateAnchorPrefix("已同步完成", ""), "已同步完成");
  });
});

describe("P0 Assistant Prose: resolveNoticeVisualTone & groupQuietBackgroundNotices", () => {
  test("resolveNoticeVisualTone separates urgent, waiting, quiet (Tier 0 routine), and normal accurately", () => {
    const base: Notice = {
      id: "t1",
      ts: 1_700_000_000_000,
      kind: "done",
      title: "巡检",
      body: "后台运行正常",
      presentation: "inline_prose",
    };

    assert.equal(resolveNoticeVisualTone({ ...base, urgent: true, triageTier: 2, verdict: "ok" }), "urgent");
    assert.equal(resolveNoticeVisualTone({ ...base, urgent: false, triageTier: 0, verdict: "failed" }), "urgent");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "blocked", triageTier: 1, verdict: "ok" }), "waiting");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "decide" }), "waiting");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "running" }), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "paused" }), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "stopped" }), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "ok" }), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 0, verdict: "progress" }), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", verdict: "running" }, 0), "quiet");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "reminder", triageTier: 0, verdict: "ok" }), "normal");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", triageTier: 1, verdict: "ok" }), "normal");
    assert.equal(resolveNoticeVisualTone({ ...base, kind: "done", verdict: "ok" }), "normal");
  });

  test("groupQuietBackgroundNotices folds >= 3 consecutive Tier-0 routine notices, preserves < 3 individually, and NEVER folds actionable or conversation items", () => {
    assert.equal(QUIET_NOTICE_GROUP_MIN_RUN, 3);

    // 1-2 consecutive quiet notices stay individual (zero regression for 1-2 notice legacy views)
    const twoQuiet = [
      makeNoticeItem("q1", 1000, { triageTier: 0, verdict: "running" }),
      makeNoticeItem("q2", 2000, { triageTier: 0, verdict: "ok" }),
    ];
    const twoRes = groupQuietBackgroundNotices(twoQuiet);
    assert.equal(twoRes.length, 2);
    assert.equal(twoRes[0]?.kind, "item");
    assert.equal(twoRes[1]?.kind, "item");

    // >= 3 consecutive Tier-0 routine notices fold cleanly into 1 quiet_group, preserving order losslessly
    const mixed: AssistantItem[] = [
      makeNoticeItem("u1", 100, { role: "user", itemTriageTier: 0 }),
      makeNoticeItem("r1", 200, { triageTier: 0, verdict: "running" }),
      makeNoticeItem("r2", 300, { triageTier: 0, verdict: "paused" }),
      makeNoticeItem("r3", 400, { itemTriageTier: 0, verdict: "stopped" }),
      makeNoticeItem("r4", 500, { triageTier: 0, verdict: "progress" }),
      makeNoticeItem("rem", 600, { triageTier: 0, kind: "reminder", verdict: "ok" }),
      makeNoticeItem("blk", 700, { triageTier: 0, kind: "blocked", verdict: "paused" }),
      makeNoticeItem("dec", 800, { triageTier: 0, kind: "done", verdict: "decide" }),
      makeNoticeItem("fld", 900, { triageTier: 0, kind: "done", verdict: "failed" }),
      makeNoticeItem("urg", 1000, { triageTier: 0, kind: "done", verdict: "running", urgent: true }),
      makeNoticeItem("act", 1100, { triageTier: 0, verdict: "running", withAction: true }),
      makeNoticeItem("asst", 1200, { role: "assistant", itemTriageTier: 0 }),
      makeNoticeItem("b1", 1300, { triageTier: 0, verdict: "ok" }),
      makeNoticeItem("b2", 1400, { triageTier: 0, verdict: "running" }),
      makeNoticeItem("b3", 1500, { triageTier: 0, verdict: "paused" }),
      // Even acknowledged reminder/blocked/decide/failed must NEVER fold
      makeNoticeItem("ack-rem", 1600, { triageTier: 0, kind: "reminder", acknowledged: true }),
      makeNoticeItem("ack-blk", 1700, { triageTier: 0, kind: "blocked", acknowledged: true }),
      makeNoticeItem("ack-dec", 1800, { triageTier: 0, verdict: "decide", acknowledged: true }),
      makeNoticeItem("ack-fld", 1900, { triageTier: 0, verdict: "failed", acknowledged: true }),
    ];

    // Confirm single-source consistency with isActionableUnreadNotice for every quiet item
    for (const item of mixed) {
      if (isQuietBackgroundNoticeItem(item)) {
        assert.equal(isActionableUnreadNotice(item), false, `quiet item ${item.id} must not be actionable unread`);
      }
    }

    const grouped = groupQuietBackgroundNotices(mixed);
    assert.deepEqual(
      grouped.map((g) => (g.kind === "quiet_group" ? `GROUP(${g.items.map((x) => x.id).join(",")})` : g.item.id)),
      [
        "u1",
        "GROUP(r1,r2,r3,r4)",
        "rem",
        "blk",
        "dec",
        "fld",
        "urg",
        "act",
        "asst",
        "GROUP(b1,b2,b3)",
        "ack-rem",
        "ack-blk",
        "ack-dec",
        "ack-fld",
      ],
    );

    // Flattening back yields exact lossless original item sequence
    const flattened = grouped.flatMap((g) => (g.kind === "quiet_group" ? [...g.items] : [g.item]));
    assert.deepEqual(
      flattened.map((x) => x.id),
      mixed.map((x) => x.id),
    );

    // Stable key when a 5th quiet notice appends to the first group
    const extended = [...mixed.slice(0, 5), makeNoticeItem("r5", 550, { triageTier: 0, verdict: "ok" })];
    const g1 = groupQuietBackgroundNotices(mixed.slice(0, 5))[1]!;
    const g2 = groupQuietBackgroundNotices(extended)[1]!;
    assert.equal(g1.kind, "quiet_group");
    assert.equal(g2.kind, "quiet_group");
    assert.equal(g1.key, g2.key, "appending to a contiguous quiet run must keep group key stable");

    // Bare notice items without `item.notice` must NEVER enter a quiet_group (prevents silent drop on expand)
    const bareNoticeItems: AssistantItem[] = [1, 2, 3].map((idx) => ({
      id: `bare-${idx}`,
      ts: 2000 + idx,
      role: "notice",
      text: `裸巡检消息 ${idx}`,
      triageTier: 0,
      notice: undefined,
    }));
    for (const bare of bareNoticeItems) {
      assert.equal(isQuietBackgroundNoticeItem(bare), false, "notice item with notice: undefined must not be foldable");
    }
    const bareGrouped = groupQuietBackgroundNotices(bareNoticeItems);
    assert.equal(bareGrouped.length, 3);
    assert.ok(bareGrouped.every((e) => e.kind === "item"));
  });
});
