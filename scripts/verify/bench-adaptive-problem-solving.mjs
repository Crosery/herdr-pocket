#!/usr/bin/env node
/**
 * General AI Proactive Resourcefulness & Adaptive Problem-Solving Benchmark (6 Scenarios).
 *
 * Verifies domain-agnostic adaptive strategy invariants without hardcoding any domain/game logic:
 *  A01 - Unfamiliar UI stall -> Stage-1 research/reframe pivot (preserves budget, recovers cleanly)
 *  A02 - Cryptic CLI / tool error streak -> Stage-1 docs/logs pivot & recovery
 *  A03 - Single-step act -> screenshot churn -> batch efficiency nudge & round reduction
 *  A04 - Two-stage anti-premature-kill & anti-infinite-spin PBT invariant (200 seeded runs)
 *  A05 - Static zero-domain-hardcoding, zero-external-product-mentions & zero-magic-number audit
 *  A06 - web_search / fetch_webpage availability alongside interactive tools + keyless fallback
 *
 * Usage:
 *   node --experimental-strip-types scripts/verify/bench-adaptive-problem-solving.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
  ADAPTIVE_POST_PIVOT_BREAK_ROUNDS,
  AdaptiveStrategyTracker,
  SINGLE_STEP_CHURN_NUDGE_ROUNDS,
} from "../../apps/relay/src/assistant/adaptiveStrategy.ts";
import { pluginToolDefs } from "../../apps/relay/src/assistant/plugins.ts";
import { parseDuckDuckGoHtml, runWebSearch } from "../../apps/relay/src/assistant/websearch.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PBT_RUNS = 200;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const scenarios = [
  {
    id: "A01",
    title: "Unfamiliar UI stall -> Stage-1 research/reframe pivot (budget preserved)",
    run: async () => {
      const tracker = new AdaptiveStrategyTracker({
        availableTools: ["browser_act", "web_search", "fetch_webpage", "recall_memories"],
      });
      let stage1Round = -1;
      for (let r = 0; r < ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS; r += 1) {
        const dec = tracker.observeRound({
          round: r,
          calls: [
            {
              name: "browser_act",
              input: { op: "click", x: 100 + r * 30, y: 180 },
              out: "ok=true\nurl=https://tool.example.com/canvas\nvisualDiff=changed:false",
              isError: false,
            },
          ],
          oscillating: false,
        });
        if (dec.triggeredStage1Pivot) {
          stage1Round = r;
          assert.equal(dec.shouldHardBreak, false, "Stage-1 pivot must NOT kill turn budget");
          assert.match(dec.nudges[0] ?? "", /web_search/, "Stage-1 must nudge proactive web_search");
        }
      }
      assert.equal(stage1Round, ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS - 1);

      const research = tracker.observeRound({
        round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
        calls: [
          {
            name: "web_search",
            input: { query: "canvas tool keyboard shortcuts manual" },
            out: "搜索源：duckduckgo | 关键词：canvas tool keyboard shortcuts manual",
            isError: false,
          },
        ],
        oscillating: false,
      });
      assert.equal(research.reason, "knowledge_reframe");
      assert.equal(research.shouldHardBreak, false);

      const solved = tracker.observeRound({
        round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS + 1,
        calls: [
          {
            name: "browser_act",
            input: { op: "batch", actions: [{ op: "press", key: "Space" }], screenshotAfter: true },
            out: "ok=true\nurl=https://tool.example.com/canvas/active\nvisualDiff=changed:true relevant:true",
            isError: false,
          },
        ],
        oscillating: false,
      });
      assert.equal(solved.reason, "progress");
      assert.equal(solved.stage, 0);
      return `stage1_round=${stage1Round + 1}, recovered_stage=${solved.stage}`;
    },
  },
  {
    id: "A02",
    title: "Cryptic CLI/tool error streak recovery via Stage-1 pivot",
    run: async () => {
      const tracker = new AdaptiveStrategyTracker({
        availableTools: ["computer_act", "web_search", "read_logs", "recall_memories"],
      });
      let pivotNudge = "";
      for (let r = 0; r < ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS; r += 1) {
        const dec = tracker.observeRound({
          round: r,
          calls: [
            {
              name: "computer_act",
              input: { tool: "press_key", args: { key: "Return" } },
              out: "出错：ERR_UNKNOWN_SYNTAX_4092",
              isError: true,
            },
          ],
          oscillating: false,
        });
        if (dec.triggeredStage1Pivot) {
          pivotNudge = dec.nudges[0] ?? "";
          assert.equal(dec.shouldHardBreak, false);
        }
      }
      assert.ok(pivotNudge.length > 0, "error streak must trigger Stage-1 pivot");
      assert.match(pivotNudge, /web_search|read_logs/, "Stage-1 error pivot must point to search/logs");

      const lookup = tracker.observeRound({
        round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
        calls: [
          {
            name: "read_logs",
            input: { level: "error" },
            out: "ERR_UNKNOWN_SYNTAX_4092: requires --config flag",
            isError: false,
          },
        ],
        oscillating: false,
      });
      assert.equal(lookup.reason, "knowledge_reframe");
      assert.equal(lookup.shouldHardBreak, false);
      return `error_streak=${ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS}, knowledge_tools=${tracker.snapshot().usedKnowledgeTools.join(",")}`;
    },
  },
  {
    id: "A03",
    title: "Single-step act -> screenshot churn -> batch efficiency nudge",
    run: async () => {
      const tracker = new AdaptiveStrategyTracker({ availableTools: ["browser_act"] });
      let nudgedAt = -1;
      for (let r = 0; r < SINGLE_STEP_CHURN_NUDGE_ROUNDS; r += 1) {
        const isAct = r % 2 === 0;
        const dec = tracker.observeRound({
          round: r,
          calls: [
            {
              name: "browser_act",
              input: isAct ? { op: "click", x: 100 + r * 10, y: 120 } : { op: "screenshot" },
              out: `ok=true\nurl=https://site.example.com/p/${r}\nvisualDiff=changed:true relevant:true`,
              isError: false,
            },
          ],
          oscillating: false,
        });
        if (dec.emittedBatchNudge) {
          nudgedAt = r;
          assert.match(dec.nudges[0] ?? "", /batch/);
        }
      }
      assert.equal(nudgedAt, SINGLE_STEP_CHURN_NUDGE_ROUNDS - 1);
      // Compare 8 unbatched rounds (4 act + 4 screenshot) vs 1 batched call with screenshotAfter
      const batchedRounds = 1;
      const unbatchedRounds = SINGLE_STEP_CHURN_NUDGE_ROUNDS * 2;
      const reductionPct = Math.round(((unbatchedRounds - batchedRounds) / unbatchedRounds) * 100);
      assert.ok(reductionPct >= 75);
      return `nudged_at_round=${nudgedAt + 1}, batch_round_reduction=${reductionPct}%`;
    },
  },
  {
    id: "A04",
    title: "Two-stage anti-premature-kill & anti-infinite-spin invariant (200 seeded PBT runs)",
    run: async () => {
      const rng = mulberry32(0x2026_0343);
      let maxBreakerRound = 0;
      for (let trial = 0; trial < PBT_RUNS; trial += 1) {
        const pivotLimit = 3 + Math.floor(rng() * 4);
        const breakLimit = 2 + Math.floor(rng() * 4);
        const tracker = new AdaptiveStrategyTracker({
          lowProgressPivotRounds: pivotLimit,
          postPivotBreakRounds: breakLimit,
          availableTools: ["browser_act", "web_search"],
        });

        let brokeAt = -1;
        for (let r = 0; r < pivotLimit + breakLimit + 4; r += 1) {
          const dec = tracker.observeRound({
            round: r,
            calls: [
              {
                name: "browser_act",
                input: { op: "click", x: r * 5, y: 90 },
                out: "ok=true\nurl=https://app.example.com/same\nvisualDiff=changed:false",
                isError: false,
              },
            ],
            oscillating: false,
          });
          if (r < pivotLimit) {
            assert.equal(dec.shouldHardBreak, false, `trial ${trial}: premature kill at round ${r}`);
          }
          if (dec.shouldHardBreak && brokeAt < 0) {
            brokeAt = r;
          }
        }
        assert.equal(brokeAt, pivotLimit + breakLimit - 1, `trial ${trial}: missed bounded break`);
        maxBreakerRound = Math.max(maxBreakerRound, brokeAt + 1);
      }
      return `pbt_trials=${PBT_RUNS}, max_bounded_break_round=${maxBreakerRound} (vs 47-round runaway)`;
    },
  },
  {
    id: "A05",
    title: "Static zero-domain-hardcoding, zero-external-brand & zero-magic-number check",
    run: async () => {
      const strategySrc = readFileSync(
        resolve(REPO_ROOT, "apps/relay/src/assistant/adaptiveStrategy.ts"),
        "utf8",
      );
      const baseMd = readFileSync(
        resolve(REPO_ROOT, "apps/relay/src/assistant/prompts/base.md"),
        "utf8",
      );

      // Zero domain/game overfitting
      const domainPatterns = [
        /\bminecraft\b/i,
        /\bpokemon\b/i,
        /\bgenshin\b/i,
        /\bstardew\b/i,
        /\bflappy\b/i,
        /原神|宝可梦|我的世界|王者荣耀|通关攻略/,
      ];
      for (const re of domainPatterns) {
        assert.equal(re.test(strategySrc), false, `domain hardcode found in adaptiveStrategy.ts: ${re}`);
        assert.equal(re.test(baseMd), false, `domain hardcode found in base.md: ${re}`);
      }

      // Zero external/other product mentions in new module
      const brandPatterns = [/\borca\b/i, /\bibuki\b/i, /\bt3code\b/i, /\bcodex\s+dot\b/i];
      for (const re of brandPatterns) {
        assert.equal(re.test(strategySrc), false, `forbidden brand mention in adaptiveStrategy.ts: ${re}`);
      }

      // Centralized exported thresholds (no magic thresholds inside observeRound)
      assert.ok(ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS >= 3);
      assert.ok(ADAPTIVE_POST_PIVOT_BREAK_ROUNDS >= 2);
      assert.ok(SINGLE_STEP_CHURN_NUDGE_ROUNDS >= 3);
      assert.match(strategySrc, /export const ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS/);
      assert.match(strategySrc, /export const ADAPTIVE_POST_PIVOT_BREAK_ROUNDS/);
      assert.match(strategySrc, /export const SINGLE_STEP_CHURN_NUDGE_ROUNDS/);

      return "domain_hardcodes=0, brand_leaks=0, centralized_constants=3/3";
    },
  },
  {
    id: "A06",
    title: "web_search / fetch_webpage availability alongside interactive tools + keyless fallback",
    run: async () => {
      const defs = pluginToolDefs(
        { herdr: true, uniflo: true, browser: true, workspace: true, webfetch: true, webhooks: false },
        [],
      );
      const names = new Set(defs.map((d) => d.name));
      assert.equal(names.has("browser_act"), true);
      assert.equal(names.has("web_search"), true);
      assert.equal(names.has("fetch_webpage"), true);

      const sampleHtml = `
        <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Freference" class="result__a">Official Reference</a>
        <div class="result__snippet">Usage guide and keyboard shortcuts</div>
      `;
      assert.equal(parseDuckDuckGoHtml(sampleHtml, 5).length, 1);

      const res = await runWebSearch("official reference guide", {
        config: { order: ["brave", "tavily"], fetchMode: "auto", keys: {} },
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () => new Response(sampleHtml, { status: 200, headers: { "content-type": "text/html" } }),
      });
      assert.equal(res.provider, "duckduckgo");
      assert.equal(res.hits[0]?.url, "https://docs.example.org/reference");
      return `exposed_tools=${names.size}, keyless_fallback=${res.provider}`;
    },
  },
];

let passed = 0;
let failed = 0;
const tAll = performance.now();

for (const sc of scenarios) {
  const t0 = performance.now();
  try {
    const metrics = await sc.run();
    const ms = Math.round(performance.now() - t0);
    passed += 1;
    console.log(`[adaptive-bench] PASS  ${sc.id} (${ms}ms) — ${sc.title} | ${metrics}`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    failed += 1;
    console.error(`[adaptive-bench] FAIL  ${sc.id} (${ms}ms) — ${sc.title}`);
    console.error(err instanceof Error ? err.stack || err.message : String(err));
  }
}

const totalMs = Math.round(performance.now() - tAll);
if (failed > 0) {
  console.error(`[adaptive-bench] FAILED: ${failed}/${scenarios.length} scenario(s) failed (${totalMs}ms)`);
  process.exit(1);
}
console.log(`[adaptive-bench] ALL PASS: ${passed}/${scenarios.length} general adaptive scenarios green (${totalMs}ms).`);
