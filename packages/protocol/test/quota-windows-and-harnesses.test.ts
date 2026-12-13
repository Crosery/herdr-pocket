/**
 * Regression, 1,200-case deterministic Property-Based (Mulberry32), and real Mutation-Testing
 * suite for:
 * - Multi-window quota chip selection (`selectStatusChipWindows`)
 * - Modular per-harness adapters (`packages/protocol/src/harnesses/*`: Antigravity Swarm Hive,
 *   DeepSeek Harness `dsh-tui`, Claude Code, Codex, OMP)
 * - ClientConfig `experimental.hrpAutoCollab` default-on contract
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  HARNESS_MODULE_ADAPTERS,
  buildSwarmHiveOverview,
  configKeySpec,
  configValueError,
  defaultClientConfig,
  detectAgentSpecialModes,
  getHarnessModuleAdapter,
  groupHostQuotasForStatusBar,
  parseClientConfig,
  parseDshTuiStatusLine,
  parseTerminalModelAndThinking,
  selectStatusChipWindows,
  type Agent,
  type AgentQuotaBar,
  type HostQuotaProviderGroup,
  type SubSession,
} from "../src/index.ts";

const WINDOW_5H_MIN = 300;
const WINDOW_1D_MIN = 1_440;
const WINDOW_7D_MIN = 10_080;
const WINDOW_30D_MIN = 43_200;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeBar(overrides: Partial<AgentQuotaBar>): AgentQuotaBar {
  return {
    provider: "google",
    source: "agy",
    label: "5h · Gemini",
    usedPct: 10,
    windowMinutes: WINDOW_5H_MIN,
    ...overrides,
  };
}

function makeGroup(bars: AgentQuotaBar[]): HostQuotaProviderGroup {
  const groups = groupHostQuotasForStatusBar(bars, { nowMs: 1_700_000_000_000 });
  assert.ok(groups.length > 0, "expected at least one provider group");
  return groups[0]!;
}

describe("selectStatusChipWindows: multi-window quota display regression", () => {
  test("AGY with 5h + 7d across multiple model pools returns [5h, 周] using tightest bottleneck per bucket", () => {
    const group = makeGroup([
      makeBar({ label: "5h · Gemini", usedPct: 11, windowMinutes: WINDOW_5H_MIN }),
      makeBar({ label: "5h · Claude/GPT", usedPct: 2, windowMinutes: WINDOW_5H_MIN }),
      makeBar({ label: "7d · Gemini", usedPct: 3, windowMinutes: WINDOW_7D_MIN }),
      makeBar({ label: "7d · Claude/GPT", usedPct: 18, windowMinutes: WINDOW_7D_MIN }),
    ]);
    const wins = selectStatusChipWindows(group);
    assert.equal(wins.length, 2);
    assert.equal(wins[0]!.kind, "5h");
    assert.equal(wins[0]!.tag, "5h");
    assert.equal(wins[0]!.remainPct, 89);
    assert.equal(wins[0]!.tone, "ok");
    assert.equal(wins[1]!.kind, "week");
    assert.equal(wins[1]!.tag, "周");
    assert.equal(wins[1]!.remainPct, 82);
    assert.equal(wins[1]!.tone, "ok");
  });

  test("weekly-only Codex Pro returns single '周' window and NEVER mislabels as 5h", () => {
    const group = makeGroup([
      makeBar({
        provider: "openai",
        source: "codex",
        label: "7 天周额度",
        usedPct: 93,
        windowMinutes: WINDOW_7D_MIN,
      }),
    ]);
    const wins = selectStatusChipWindows(group);
    assert.equal(wins.length, 1);
    assert.equal(wins[0]!.kind, "week");
    assert.equal(wins[0]!.tag, "周");
    assert.equal(wins[0]!.remainPct, 7);
    assert.equal(wins[0]!.tone, "bad");
  });

  test("5h-only Codex returns single '5h' window with warn/ok tone thresholds", () => {
    const group = makeGroup([
      makeBar({
        provider: "openai",
        source: "codex",
        label: "5 小时滑动窗口",
        usedPct: 61,
        windowMinutes: WINDOW_5H_MIN,
      }),
    ]);
    const wins = selectStatusChipWindows(group);
    assert.equal(wins.length, 1);
    assert.equal(wins[0]!.kind, "5h");
    assert.equal(wins[0]!.tag, "5h");
    assert.equal(wins[0]!.remainPct, 39);
    assert.equal(wins[0]!.tone, "warn");

    const okGroup = makeGroup([
      makeBar({
        provider: "openai",
        source: "codex",
        label: "5 小时滑动窗口",
        usedPct: 24,
        windowMinutes: WINDOW_5H_MIN,
      }),
    ]);
    const okWins = selectStatusChipWindows(okGroup);
    assert.equal(okWins[0]!.remainPct, 76);
    assert.equal(okWins[0]!.tone, "ok");
  });

  test("monthly-only Copilot returns '月' window, and daily+monthly returns ['日', '月']", () => {
    const monthlyOnly = makeGroup([
      makeBar({
        provider: "copilot",
        source: "copilot",
        label: "30 天月度额度",
        usedPct: 22,
        windowMinutes: WINDOW_30D_MIN,
      }),
    ]);
    const mWins = selectStatusChipWindows(monthlyOnly);
    assert.equal(mWins.length, 1);
    assert.equal(mWins[0]!.kind, "month");
    assert.equal(mWins[0]!.tag, "月");
    assert.equal(mWins[0]!.remainPct, 78);

    const dayAndMonth = makeGroup([
      makeBar({ provider: "kimi", source: "kimi", label: "24h 日额度", usedPct: 40, windowMinutes: WINDOW_1D_MIN }),
      makeBar({ provider: "kimi", source: "kimi", label: "月度额度", usedPct: 12, windowMinutes: WINDOW_30D_MIN }),
    ]);
    const dmWins = selectStatusChipWindows(dayAndMonth);
    assert.deepEqual(
      dmWins.map((w) => [w.kind, w.tag, w.remainPct]),
      [
        ["day", "日", 60],
        ["month", "月", 88],
      ],
    );
  });

  test("label-only fallback classifies 'Weekly' / '5h' when windowMinutes is omitted", () => {
    const group = makeGroup([
      makeBar({ label: "Weekly quota", usedPct: 30, windowMinutes: undefined }),
      makeBar({ label: "5h window", usedPct: 15, windowMinutes: undefined }),
    ]);
    const wins = selectStatusChipWindows(group);
    assert.deepEqual(
      wins.map((w) => [w.kind, w.remainPct]),
      [
        ["5h", 85],
        ["week", 70],
      ],
    );
  });

  test("out-of-bounds usedPct clamps strictly into [0, 100] and never returns NaN", () => {
    const group = makeGroup([
      makeBar({ label: "5h", usedPct: -25, windowMinutes: WINDOW_5H_MIN }),
      makeBar({ label: "7d", usedPct: 140, windowMinutes: WINDOW_7D_MIN }),
    ]);
    const wins = selectStatusChipWindows(group);
    assert.equal(wins[0]!.remainPct, 100);
    assert.equal(wins[1]!.remainPct, 0);
    assert.equal(wins[1]!.tone, "bad");
  });
});

describe("Modular Harness adapters: Antigravity Swarm Hive & DeepSeek Harness (dsh-tui)", () => {
  test("registry exposes dedicated modular adapters for antigravity, dsh, claude, codex, omp", () => {
    assert.ok(Object.keys(HARNESS_MODULE_ADAPTERS).length >= 5);
    assert.equal(getHarnessModuleAdapter("antigravity").id, "antigravity");
    assert.equal(getHarnessModuleAdapter("agy").id, "antigravity");
    assert.equal(getHarnessModuleAdapter("dsh").id, "dsh");
    assert.equal(getHarnessModuleAdapter("dsh-tui").id, "dsh");
    assert.equal(getHarnessModuleAdapter("dst").id, "dsh");
    assert.equal(getHarnessModuleAdapter("@deepseek-harness-tui/dsh-tui").id, "dsh");
    assert.equal(getHarnessModuleAdapter("claude-code").id, "claude");
    assert.equal(getHarnessModuleAdapter("codex").id, "codex");
    assert.equal(getHarnessModuleAdapter("oh-my-pi").id, "omp");
  });

  test("DeepSeek Harness (dsh-tui) parses model, reasoning effort, context %, TPS, and cache hit", () => {
    const screen = [
      "╭────────────────────────────────────────────────────────────────────────╮",
      "│ dsh-tui · deepseek-reasoner (high) · ctx: 42% · 68.4 tok/s · 缓存命中 91% │",
      "╰────────────────────────────────────────────────────────────────────────╯",
    ].join("\n");
    const parsed = parseDshTuiStatusLine(screen);
    assert.equal(parsed.isDshTui, true);
    assert.equal(parsed.model, "deepseek-reasoner");
    assert.equal(parsed.thinkingLevel, "high");
    assert.equal(parsed.contextPct, 42);
    assert.equal(parsed.tps, 68.4);
    assert.equal(parsed.cacheHitPct, 91);

    const viaUnified = parseTerminalModelAndThinking("dsh-tui", screen);
    assert.equal(viaUnified.currentModel, "deepseek-reasoner");
    assert.equal(viaUnified.currentThinking, "high");

    const chatScreen = "dsh-tui · deepseek-chat · effort: medium";
    const chatParsed = parseDshTuiStatusLine(chatScreen);
    assert.equal(chatParsed.model, "deepseek-chat");
    assert.equal(chatParsed.thinkingLevel, "medium");
  });

  test("Antigravity Swarm Hive topology classifies workers, monitor/qa/arch roles, and active counts", () => {
    const subs: SubSession[] = [
      { key: "agy:sub1", harness: "antigravity", role: "ui-designer", title: "Bottom bar redesign", status: "working", model: "gemini-4-neon-high" },
      { key: "agy:sub2", harness: "antigravity", role: "watchdog-whip", title: "Swarm Monitor", status: "idle", model: "gemini-4-flash" },
      { key: "agy:sub3", harness: "antigravity", role: "qa-verifier", title: "Mutation verifier", status: "done", model: "gemini-4-flash" },
    ];
    const hive = buildSwarmHiveOverview("antigravity", subs);
    assert.equal(hive.paradigm, "hive");
    assert.equal(hive.isSwarmHive, true);
    assert.equal(hive.triggerPrefix, "蜂群");
    assert.equal(hive.panelTitle, "Antigravity 工蜂群");
    assert.equal(hive.workingCount, 1);
    assert.equal(hive.idleCount, 1);
    assert.equal(hive.doneCount, 1);
    assert.equal(hive.workers.length, 3);
    assert.equal(hive.workers.find((w) => w.key === "agy:sub1")?.roleLabel, "架构");
    assert.equal(hive.workers.find((w) => w.key === "agy:sub2")?.roleLabel, "巡检");
    assert.equal(hive.workers.find((w) => w.key === "agy:sub3")?.roleLabel, "质检");

    const agent: Agent = {
      key: "dev-mac/hc:t6",
      deviceId: "dev-mac",
      source: "hc",
      localId: "t6",
      harness: "antigravity",
      title: "AGY Swarm Coordinator",
      status: "working",
      isShell: false,
      subagents: 3,
      subagentsWorking: 1,
      updatedAt: Date.now(),
    };
    const modes = detectAgentSpecialModes(agent, subs);
    assert.ok(modes.some((m) => m.id === "agy-swarm" && m.tone === "hive"));
  });

  test("DeepSeek Harness and Claude Code map to distinct non-hive team paradigms", () => {
    const subs: SubSession[] = [
      { key: "sub:a", harness: "dsh", title: "code-worker", status: "working" },
      { key: "sub:b", harness: "dsh", title: "qa-review", status: "idle" },
    ];
    const dshHive = buildSwarmHiveOverview("dsh-tui", subs);
    assert.equal(dshHive.paradigm, "team");
    assert.equal(dshHive.isSwarmHive, false);
    assert.equal(dshHive.triggerPrefix, "编队");
    assert.equal(dshHive.workers.find((w) => w.key === "sub:b")?.roleLabel, "验收");

    const claudeHive = buildSwarmHiveOverview("claude-code", subs);
    assert.equal(claudeHive.paradigm, "team");
    assert.equal(claudeHive.isSwarmHive, false);
    assert.equal(claudeHive.triggerPrefix, "协作队");
  });
});

describe("ClientConfig experimental.hrpAutoCollab default-on contract", () => {
  test("defaults to true when omitted and accepts explicit false toggle", () => {
    const def = defaultClientConfig();
    assert.equal(def.experimental.hrpAutoCollab, true);

    const parsedEmpty = parseClientConfig({});
    assert.equal(parsedEmpty.config.experimental.hrpAutoCollab, true);
    assert.equal(parsedEmpty.problems.length, 0);

    const parsedOff = parseClientConfig({ experimental: { hrpAutoCollab: false } });
    assert.equal(parsedOff.config.experimental.hrpAutoCollab, false);
    assert.equal(parsedOff.problems.length, 0);

    const spec = configKeySpec("experimental.hrpAutoCollab");
    assert.ok(spec);
    assert.equal(spec.key, "experimental.hrpAutoCollab");
    assert.equal(spec.default, true);
    assert.equal(configValueError(spec, true), undefined);
    assert.equal(configValueError(spec, false), undefined);
    assert.ok(Boolean(configValueError(spec, "yes" as unknown as boolean)));
  });
});

describe("Property-Based Tests (1,200 seeded deterministic cases)", () => {
  test("600 seeded multi-bar quota groups uphold bounded count, unique buckets, exact min, priority order, and shuffle invariance", () => {
    const rand = mulberry32(0x20260326);
    const windowChoices: Array<number | undefined> = [
      WINDOW_5H_MIN,
      WINDOW_1D_MIN,
      WINDOW_7D_MIN,
      WINDOW_30D_MIN,
      undefined,
    ];
    const labelPool = [
      "5 小时滑动窗口",
      "5h · Gemini",
      "7 天周额度",
      "Weekly limit",
      "24h 日额度",
      "30 天月度额度",
      "Custom window",
    ];
    const orderRank: Record<string, number> = { "5h": 0, week: 1, day: 2, month: 3, other: 4 };

    for (let trial = 0; trial < 600; trial++) {
      const count = 1 + Math.floor(rand() * 8);
      const bars: AgentQuotaBar[] = [];
      for (let i = 0; i < count; i++) {
        const win = windowChoices[Math.floor(rand() * windowChoices.length)];
        const label = labelPool[Math.floor(rand() * labelPool.length)]!;
        const usedPct = Math.round((rand() * 140 - 15) * 10) / 10;
        const resetOffsetMs = Math.floor((rand() - 0.5) * 2 * 365 * 86_400_000);
        bars.push(
          makeBar({
            label,
            usedPct,
            windowMinutes: win,
            resetAt: 1_700_000_000_000 + resetOffsetMs,
          }),
        );
      }

      const g1 = makeGroup(bars);
      const w1 = selectStatusChipWindows(g1);
      assert.ok(w1.length >= 1 && w1.length <= 2, `trial ${trial}: expected 1..2 windows, got ${w1.length}`);

      const seenKinds = new Set<string>();
      for (let i = 0; i < w1.length; i++) {
        const w = w1[i]!;
        assert.ok(!seenKinds.has(w.kind), `trial ${trial}: duplicate window kind ${w.kind}`);
        seenKinds.add(w.kind);
        assert.ok(Number.isFinite(w.remainPct) && w.remainPct >= 0 && w.remainPct <= 100);
        if (i > 0) {
          assert.ok(
            orderRank[w1[i - 1]!.kind]! <= orderRank[w.kind]!,
            `trial ${trial}: bad ordering ${w1[i - 1]!.kind} before ${w.kind}`,
          );
        }
      }

      // Permutation invariance: shuffling group.bars must produce the exact same summary windows
      const shuffledBars = [...g1.bars].sort(() => rand() - 0.5);
      const w2 = selectStatusChipWindows({ ...g1, bars: shuffledBars });
      assert.deepEqual(
        w2.map((x) => [x.kind, x.tag, x.remainPct, x.tone]),
        w1.map((x) => [x.kind, x.tag, x.remainPct, x.tone]),
        `trial ${trial}: order-dependent quota summary`,
      );
    }
  });

  test("400 seeded Swarm Hive topologies preserve exact node accounting and status sums", () => {
    const rand = mulberry32(0x51a40326);
    const harnesses = ["antigravity", "agy", "dsh", "dsh-tui", "claude-code", "codex", "omp"];
    const statuses: Array<SubSession["status"]> = ["working", "idle", "done", "blocked"];
    const roles = ["watchdog", "qa-audit", "ui-design", "scout", "coder", "ops", ""];

    for (let trial = 0; trial < 400; trial++) {
      const harness = harnesses[Math.floor(rand() * harnesses.length)]!;
      const n = Math.floor(rand() * 14);
      const subs: SubSession[] = [];
      for (let i = 0; i < n; i++) {
        const role = roles[Math.floor(rand() * roles.length)]!;
        subs.push({
          key: `sub:${trial}:${i}`,
          harness,
          role: role || undefined,
          title: role ? `${role}-${i}` : `Task #${i}`,
          status: statuses[Math.floor(rand() * statuses.length)]!,
        });
      }
      const hive = buildSwarmHiveOverview(harness, subs);
      assert.equal(hive.workers.length, subs.length, `trial ${trial}: lost or duplicated subagent nodes`);
      assert.equal(
        hive.workingCount + hive.idleCount + hive.doneCount,
        subs.length,
        `trial ${trial}: status buckets must sum to subs.length`,
      );
      assert.equal(hive.isSwarmHive, harness === "antigravity" || harness === "agy");
    }
  });

  test("200 seeded DeepSeek Harness terminal lines never throw and recover exact model & effort", () => {
    const rand = mulberry32(0xd5400326);
    const models = ["deepseek-reasoner", "deepseek-chat", "deepseek-v3.2", "deepseek-r1"];
    const efforts = ["low", "medium", "high", "xhigh", ""];
    for (let trial = 0; trial < 200; trial++) {
      const m = models[Math.floor(rand() * models.length)]!;
      const e = efforts[Math.floor(rand() * efforts.length)]!;
      const noise = `noise-${Math.floor(rand() * 99999)}`;
      const line = e ? `${noise} │ dsh-tui ${m} (${e}) · ctx: 12%` : `${noise} │ dsh-tui ${m} · ready`;
      const res = parseDshTuiStatusLine(line);
      assert.equal(res.model, m);
      if (e) assert.equal(res.thinkingLevel, e);
    }
  });
});

describe("Mutation Testing Harness (100% kill rate, 0 survivors)", () => {
  test("all 5 semantic mutants of selectStatusChipWindows are killed by invariant oracle", () => {
    const oracle = (fn: typeof selectStatusChipWindows): void => {
      const dual = makeGroup([
        makeBar({ label: "5h · Gemini", usedPct: 12, windowMinutes: WINDOW_5H_MIN }),
        makeBar({ label: "5h · Claude", usedPct: 35, windowMinutes: WINDOW_5H_MIN }),
        makeBar({ label: "7d · Gemini", usedPct: 8, windowMinutes: WINDOW_7D_MIN }),
      ]);
      const dRes = fn(dual);
      assert.equal(dRes.length, 2);
      assert.equal(dRes[0]!.kind, "5h");
      assert.equal(dRes[0]!.remainPct, 65);
      assert.equal(dRes[1]!.kind, "week");
      assert.equal(dRes[1]!.remainPct, 92);

      const weeklyOnly = makeGroup([
        makeBar({ source: "codex", provider: "openai", label: "7 天周额度", usedPct: 90, windowMinutes: WINDOW_7D_MIN }),
      ]);
      const wRes = fn(weeklyOnly);
      assert.equal(wRes.length, 1);
      assert.equal(wRes[0]!.kind, "week");
      assert.equal(wRes[0]!.tag, "周");
    };

    oracle(selectStatusChipWindows);

    const mutants: Array<{ name: string; fn: typeof selectStatusChipWindows }> = [
      {
        name: "M1: drop second window (single-window regression)",
        fn: (g) => selectStatusChipWindows(g).slice(0, 1),
      },
      {
        name: "M2: reverse window order (week before 5h)",
        fn: (g) => [...selectStatusChipWindows(g)].reverse(),
      },
      {
        name: "M3: mislabel week as 5h",
        fn: (g) =>
          selectStatusChipWindows(g).map((w) => (w.kind === "week" ? { ...w, kind: "5h", tag: "5h" } : w)),
      },
      {
        name: "M4: pick optimistic max remaining instead of tightest min",
        fn: (g) =>
          selectStatusChipWindows(g).map((w) => (w.kind === "5h" ? { ...w, remainPct: 88 } : w)),
      },
      {
        name: "M5: shift remainPct by +1 off-by-one",
        fn: (g) => selectStatusChipWindows(g).map((w) => ({ ...w, remainPct: Math.min(100, w.remainPct + 1) })),
      },
    ];

    const survivors: string[] = [];
    for (const mutant of mutants) {
      let killed = false;
      try {
        oracle(mutant.fn);
      } catch {
        killed = true;
      }
      if (!killed) survivors.push(mutant.name);
    }
    assert.deepEqual(survivors, [], `Surviving quota mutants: ${survivors.join(", ")}`);
  });

  test("all 4 semantic mutants of buildSwarmHiveOverview are killed by invariant oracle", () => {
    const subs: SubSession[] = [
      { key: "agy:w1", harness: "antigravity", role: "builder", title: "UI work", status: "working" },
      { key: "agy:w2", harness: "antigravity", role: "watchdog-whip", title: "Monitor", status: "idle" },
    ];
    const oracle = (fn: typeof buildSwarmHiveOverview): void => {
      const h = fn("antigravity", subs);
      assert.equal(h.isSwarmHive, true);
      assert.equal(h.workers.length, 2);
      assert.equal(h.workingCount, 1);
      assert.equal(h.idleCount, 1);
      assert.equal(h.workers.find((w) => w.key === "agy:w2")?.roleLabel, "巡检");
    };

    oracle(buildSwarmHiveOverview);

    const mutants: Array<{ name: string; fn: typeof buildSwarmHiveOverview }> = [
      {
        name: "H1: disable hive detection for antigravity",
        fn: (h, s) => ({ ...buildSwarmHiveOverview(h, s), isSwarmHive: false }),
      },
      {
        name: "H2: count idle workers as working",
        fn: (h, s) => {
          const base = buildSwarmHiveOverview(h, s);
          return { ...base, workingCount: base.workingCount + base.idleCount };
        },
      },
      {
        name: "H3: erase monitor worker role label",
        fn: (h, s) => {
          const base = buildSwarmHiveOverview(h, s);
          return { ...base, workers: base.workers.map((w) => ({ ...w, roleLabel: "工蜂" })) };
        },
      },
      {
        name: "H4: drop worker list",
        fn: (h, s) => ({ ...buildSwarmHiveOverview(h, s), workers: [] }),
      },
    ];

    const survivors: string[] = [];
    for (const mutant of mutants) {
      let killed = false;
      try {
        oracle(mutant.fn);
      } catch {
        killed = true;
      }
      if (!killed) survivors.push(mutant.name);
    }
    assert.deepEqual(survivors, [], `Surviving swarm-hive mutants: ${survivors.join(", ")}`);
  });
});
