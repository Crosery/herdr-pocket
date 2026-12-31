/**
 * Deterministic unit + 300-round seeded PBT tests for single-assistant multi-session
 * hot/cold ranking (`packages/protocol/src/assistantThreads.ts`).
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  HOT_THREAD_CAP,
  HOT_THREAD_WINDOW_MS,
  THREAD_HEAT_HALF_LIFE_MS,
  computeAssistantThreadHeat,
  deriveAssistantThreadPreview,
  deriveAssistantThreadTitle,
  filterAssistantThreads,
  rankAssistantThreads,
  type AssistantThreadRecord,
  type AssistantThreadStatus,
  type AssistantThreadTier,
} from "../../packages/protocol/src/index.ts";

function makePrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const TIER_ORDER: Record<AssistantThreadTier, number> = {
  pinned: 0,
  live: 1,
  hot: 2,
  cold: 3,
  archived: 4,
};

describe("Single-assistant multi-session deterministic hot/cold ranking (300-round PBT)", () => {
  test("heat formula follows 24h half-life decay and engagement boost monotonically", () => {
    const now = 1_767_200_000_000;
    const hNow = computeAssistantThreadHeat({ lastActiveAt: now, messageCount: 0, recentTurns7d: 0 }, now);
    const h24 = computeAssistantThreadHeat(
      { lastActiveAt: now - THREAD_HEAT_HALF_LIFE_MS, messageCount: 0, recentTurns7d: 0 },
      now,
    );
    const hEngaged = computeAssistantThreadHeat({ lastActiveAt: now, messageCount: 20, recentTurns7d: 20 }, now);

    assert.ok(Math.abs(hNow - 1) < 1e-9);
    assert.ok(Math.abs(h24 - 0.5) < 1e-9);
    assert.ok(hEngaged > hNow);
  });

  test("300 randomized trials satisfy strict total order: pinned > live > hot(<=6 & <=48h) > cold > archived", () => {
    const rand = makePrng(0xb32_cafe);
    const now = 1_767_200_000_000;
    const statuses: AssistantThreadStatus[] = ["idle", "idle", "idle", "running", "needs_you", "archived"];

    for (let trial = 0; trial < 300; trial += 1) {
      const count = 1 + Math.floor(rand() * 24);
      const threads: AssistantThreadRecord[] = [];
      for (let i = 0; i < count; i += 1) {
        const status = statuses[Math.floor(rand() * statuses.length)]!;
        const ageHours = rand() < 0.55 ? rand() * 46 : 49 + rand() * 240;
        const lastActiveAt = Math.floor(now - ageHours * 3_600_000);
        const pinned = status !== "archived" && rand() < 0.18;
        threads.push({
          id: `thr_${trial}_${i}`,
          assistantId: "main",
          title: `话题 ${i}`,
          preview: `摘要 ${i}`,
          pinned,
          status,
          unreadCount: Math.floor(rand() * 4),
          messageCount: Math.floor(rand() * 40),
          recentTurns7d: Math.floor(rand() * 35),
          lastActiveAt,
          createdAt: lastActiveAt - 60_000,
        });
      }

      const ranked = rankAssistantThreads(threads, now);

      // 1. Permutation preservation
      assert.equal(ranked.ordered.length, threads.length);
      assert.equal(new Set(ranked.ordered.map((t) => t.id)).size, threads.length);

      // 2. Bucket sizes & invariants
      assert.ok(ranked.hot.length <= HOT_THREAD_CAP, `trial ${trial}: hot exceeded cap`);
      for (const h of ranked.hot) {
        assert.ok(now - h.lastActiveAt <= HOT_THREAD_WINDOW_MS, `trial ${trial}: hot exceeded 48h window`);
        assert.equal(h.pinned, false);
        assert.equal(h.status, "idle");
      }

      // 3. Hot bucket monotonic non-increasing heatScore
      for (let k = 1; k < ranked.hot.length; k += 1) {
        assert.ok(
          ranked.hot[k - 1]!.heatScore >= ranked.hot[k]!.heatScore - 1e-12,
          `trial ${trial}: hot not sorted by heatScore`,
        );
      }

      // 4. Global ordered tier monotonicity: pinned(0) <= live(1) <= hot(2) <= cold(3) <= archived(4)
      for (let k = 1; k < ranked.ordered.length; k += 1) {
        assert.ok(
          TIER_ORDER[ranked.ordered[k - 1]!.tier] <= TIER_ORDER[ranked.ordered[k]!.tier],
          `trial ${trial}: tier order violated`,
        );
      }

      // 5. Determinism across repeated runs
      const ranked2 = rankAssistantThreads(threads, now);
      assert.deepEqual(
        ranked.ordered.map((t) => [t.id, t.tier]),
        ranked2.ordered.map((t) => [t.id, t.tier]),
      );
    }
  });

  test("filterAssistantThreads recalls cold & archived threads and strips raw tool JSON from previews", () => {
    const now = 1_767_200_000_000;
    const threads: AssistantThreadRecord[] = [
      {
        id: "t_hot",
        assistantId: "main",
        title: "今日排障",
        preview: "热聊摘要",
        pinned: false,
        status: "idle",
        unreadCount: 0,
        messageCount: 4,
        lastActiveAt: now - 10_000,
        createdAt: now - 60_000,
      },
      {
        id: "t_cold",
        assistantId: "main",
        title: "旧版架构方案",
        preview: "上周整理的网络拓扑",
        pinned: false,
        status: "idle",
        unreadCount: 0,
        messageCount: 2,
        lastActiveAt: now - 72 * 3_600_000,
        createdAt: now - 73 * 3_600_000,
      },
      {
        id: "t_arch",
        assistantId: "main",
        title: "已完结季度复盘",
        preview: "归档里程碑总结",
        pinned: false,
        status: "archived",
        unreadCount: 0,
        messageCount: 10,
        lastActiveAt: now - 120 * 3_600_000,
        createdAt: now - 130 * 3_600_000,
      },
    ];
    const ranked = rankAssistantThreads(threads, now);
    assert.equal(ranked.hot.length, 1);
    assert.equal(ranked.cold.length, 1);
    assert.equal(ranked.archived.length, 1);

    assert.deepEqual(
      filterAssistantThreads(ranked.ordered, "拓扑").map((t) => t.id),
      ["t_cold"],
    );
    assert.deepEqual(
      filterAssistantThreads(ranked.ordered, "复盘").map((t) => t.id),
      ["t_arch"],
    );

    assert.equal(deriveAssistantThreadPreview('{"tool_calls":[{"name":"browser_act"}]}'), "暂无消息预览");
    assert.equal(deriveAssistantThreadTitle('{"tool_calls":[{"name":"browser_act"}]} 排查发布问题'), "排查发布问题");
  });
});
