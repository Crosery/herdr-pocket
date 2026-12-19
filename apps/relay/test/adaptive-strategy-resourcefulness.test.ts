import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
  ADAPTIVE_POST_PIVOT_BREAK_ROUNDS,
  AdaptiveStrategyTracker,
  SINGLE_STEP_CHURN_NUDGE_ROUNDS,
} from "../src/assistant/adaptiveStrategy.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import type { Llm } from "../src/assistant/llm.ts";
import { parseDuckDuckGoHtml, runWebSearch } from "../src/assistant/websearch.ts";
import type { AssistantItem, Device } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";

const PBT_TRIALS = 200;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createTestAssistant(
  llm: Llm,
  browserHandler: (params: Record<string, unknown>) => Record<string, unknown>,
) {
  const dir = mkdtempSync(join(tmpdir(), "hp-adaptive-strategy-"));
  const store = new Store(join(dir, "relay.db"));
  const now = Date.now();
  const devices: Device[] = [
    { id: "dev-1", name: "Workstation", kind: "host", platform: "darwin", online: true, createdAt: now, lastSeenAt: now },
  ];
  const host: AssistantHost = {
    devices: () => devices,
    agents: () => [],
    call: async (_deviceId, method, params) => {
      if (method === "browser.act") {
        return browserHandler(params as Record<string, unknown>) as never;
      }
      return { ok: true } as never;
    },
    toViewers: () => {},
    log: () => {},
  };
  const assistant = new Assistant({
    store,
    host,
    llm,
    confirm: "never",
    promptEpoch: 0,
  });
  assistant.updateSettings(
    {
      plugins: {
        herdr: true,
        uniflo: true,
        browser: true,
        workspace: true,
        webfetch: true,
        webhooks: false,
      },
    },
    "test",
  );
  return {
    assistant,
    cleanup: () => {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runAssistantChat(assistant: Assistant, prompt: string): Promise<AssistantItem> {
  assistant.say(prompt);
  await new Promise((r) => setTimeout(r, 20));
  while (assistant.state().busy) await new Promise((r) => setTimeout(r, 10));
  return assistant.state().items.filter((x) => x.role === "assistant").pop()!;
}

describe("AdaptiveStrategyTracker: domain-agnostic two-stage escalation, churn nudge & progress reset", () => {
  test("Stage-1 pivot triggers after low-progress streak WITHOUT cutting budget and suggests research/reframe tools", () => {
    const tracker = new AdaptiveStrategyTracker({
      availableTools: ["browser_act", "web_search", "fetch_webpage", "recall_memories"],
    });

    for (let r = 0; r < ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS - 1; r += 1) {
      const dec = tracker.observeRound({
        round: r,
        calls: [
          {
            name: "browser_act",
            input: { op: "click", x: 100 + r * 20, y: 200 },
            out: "ok=true\nurl=https://app.example.com/workspace\nvisualDiff=changed:false",
            isError: false,
          },
        ],
        oscillating: false,
      });
      assert.equal(dec.stage, 0);
      assert.equal(dec.shouldHardBreak, false);
      assert.equal(dec.triggeredStage1Pivot, false);
    }

    const pivotDec = tracker.observeRound({
      round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS - 1,
      calls: [
        {
          name: "browser_act",
          input: { op: "click", x: 250, y: 200 },
          out: "ok=true\nurl=https://app.example.com/workspace\nvisualDiff=changed:false",
          isError: false,
        },
      ],
      oscillating: false,
    });
    assert.equal(pivotDec.stage, 1);
    assert.equal(pivotDec.triggeredStage1Pivot, true);
    assert.equal(pivotDec.shouldHardBreak, false, "Stage-1 pivot must preserve turn budget");
    assert.equal(pivotDec.reason, "stage1_low_progress_pivot");
    assert.equal(pivotDec.nudges.length, 1);
    assert.match(pivotDec.nudges[0]!, /web_search/);
    assert.match(pivotDec.nudges[0]!, /batch/);

    // Stepping back to web_search resets low-progress streak and records knowledge tool usage
    const searchDec = tracker.observeRound({
      round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS,
      calls: [
        {
          name: "web_search",
          input: { query: "app workspace keyboard shortcuts documentation" },
          out: "搜索源：duckduckgo | 关键词：app workspace keyboard shortcuts documentation",
          isError: false,
        },
      ],
      oscillating: false,
    });
    assert.equal(searchDec.reason, "knowledge_reframe");
    assert.equal(searchDec.shouldHardBreak, false);
    assert.deepEqual(tracker.snapshot().usedKnowledgeTools, ["web_search"]);

    // Verified progress after researching resets stage cleanly back to 0
    const progressDec = tracker.observeRound({
      round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS + 1,
      calls: [
        {
          name: "browser_act",
          input: { op: "batch", actions: [{ op: "press", key: "Control+k" }], screenshotAfter: true },
          out: "ok=true\nurl=https://app.example.com/workspace/settings\nvisualDiff=changed:true relevant:true",
          isError: false,
        },
      ],
      oscillating: false,
    });
    assert.equal(progressDec.reason, "progress");
    assert.equal(progressDec.stage, 0);
    assert.equal(progressDec.shouldHardBreak, false);
    assert.equal(tracker.snapshot().pivotStage, 0);
  });

  test("Stage-2 circuit breaker engages ONLY after Stage-1 pivot fails to yield progress or oscillation persists", () => {
    const tracker = new AdaptiveStrategyTracker({
      availableTools: ["browser_act", "web_search"],
    });

    // First oscillation triggers Stage 1 (budget preserved)
    const firstOsc = tracker.observeRound({
      round: 2,
      calls: [
        {
          name: "browser_act",
          input: { op: "snapshot" },
          out: "ok=true\nurl=https://app.example.com/same",
          isError: false,
        },
      ],
      oscillating: true,
      oscillationKind: "identical_streak",
      oscillationPeriod: 1,
    });
    assert.equal(firstOsc.stage, 1);
    assert.equal(firstOsc.triggeredStage1Pivot, true);
    assert.equal(firstOsc.shouldHardBreak, false);
    assert.match(firstOsc.nudges[0]!, /同样的操作已连续重复 3 次/);

    // Persistent oscillation on the very next round triggers Stage 2 hard break
    const secondOsc = tracker.observeRound({
      round: 3,
      calls: [
        {
          name: "browser_act",
          input: { op: "snapshot" },
          out: "ok=true\nurl=https://app.example.com/same",
          isError: false,
        },
      ],
      oscillating: true,
      oscillationKind: "identical_streak",
      oscillationPeriod: 1,
    });
    assert.equal(secondOsc.stage, 2);
    assert.equal(secondOsc.triggeredStage2Break, true);
    assert.equal(secondOsc.shouldHardBreak, true);
    assert.equal(secondOsc.reason, "stage2_post_pivot_oscillation");

    // Non-oscillating low-progress streak also hits Stage 2 after post-pivot budget
    const tracker2 = new AdaptiveStrategyTracker({ availableTools: ["browser_act"] });
    for (let i = 0; i < ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS; i += 1) {
      tracker2.observeRound({
        round: i,
        calls: [{ name: "browser_act", input: { op: "click", x: i * 10, y: 50 }, out: "ok=true", isError: false }],
        oscillating: false,
      });
    }
    assert.equal(tracker2.snapshot().pivotStage, 1);
    for (let j = 0; j < ADAPTIVE_POST_PIVOT_BREAK_ROUNDS - 1; j += 1) {
      const mid = tracker2.observeRound({
        round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS + j,
        calls: [{ name: "browser_act", input: { op: "click", x: 50 + j * 10, y: 50 }, out: "ok=true", isError: false }],
        oscillating: false,
      });
      assert.equal(mid.shouldHardBreak, false);
    }
    const hardBreak = tracker2.observeRound({
      round: ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS + ADAPTIVE_POST_PIVOT_BREAK_ROUNDS - 1,
      calls: [{ name: "browser_act", input: { op: "click", x: 120, y: 50 }, out: "ok=true", isError: false }],
      oscillating: false,
    });
    assert.equal(hardBreak.stage, 2);
    assert.equal(hardBreak.shouldHardBreak, true);
    assert.equal(hardBreak.reason, "stage2_post_pivot_stall");
  });

  test("single-step act -> screenshot churn emits batch efficiency nudge and resets when batch/screenshotAfter is used", () => {
    const tracker = new AdaptiveStrategyTracker({ availableTools: ["browser_act"] });
    let sawNudge = false;
    for (let r = 0; r < SINGLE_STEP_CHURN_NUDGE_ROUNDS; r += 1) {
      const isAction = r % 2 === 0;
      const dec = tracker.observeRound({
        round: r,
        calls: [
          {
            name: "browser_act",
            input: isAction ? { op: "click", x: 100 + r * 5, y: 120 } : { op: "screenshot" },
            out: `ok=true\nurl=https://app.example.com/step-${r}\nvisualDiff=changed:true relevant:true`,
            isError: false,
          },
        ],
        oscillating: false,
      });
      if (dec.emittedBatchNudge) {
        sawNudge = true;
        assert.match(dec.nudges[0]!, /batch/);
        assert.match(dec.nudges[0]!, /screenshotAfter/);
        assert.equal(dec.shouldHardBreak, false);
      }
    }
    assert.equal(sawNudge, true, "single-step act -> screenshot churn must emit batching nudge");

    // Using batch + screenshotAfter keeps singleStepChurnRounds at 0
    tracker.observeRound({
      round: SINGLE_STEP_CHURN_NUDGE_ROUNDS,
      calls: [
        {
          name: "browser_act",
          input: { op: "batch", actions: [{ op: "click", target: "@e1" }], screenshotAfter: true },
          out: "ok=true\nvisualDiff=changed:true relevant:true",
          isError: false,
        },
      ],
      oscillating: false,
    });
    assert.equal(tracker.snapshot().singleStepChurnRounds, 0);
  });

  test("PBT (200 seeded runs): two-stage invariants uphold anti-premature-kill and bounded termination", () => {
    const rng = mulberry32(0x0343_b007);
    for (let trial = 0; trial < PBT_TRIALS; trial += 1) {
      const pivotAt = 2 + Math.floor(rng() * 5);
      const breakAt = 2 + Math.floor(rng() * 4);
      const tracker = new AdaptiveStrategyTracker({
        lowProgressPivotRounds: pivotAt,
        postPivotBreakRounds: breakAt,
        availableTools: ["browser_act", "web_search", "fetch_webpage", "recall_memories"],
      });

      // Pure stall must NEVER hard-break before pivotAt + breakAt rounds, and MUST hard-break by pivotAt + breakAt
      let hardBrokenAt = -1;
      let stage1At = -1;
      for (let r = 0; r < pivotAt + breakAt + 3; r += 1) {
        const dec = tracker.observeRound({
          round: r,
          calls: [
            {
              name: "browser_act",
              input: { op: "click", x: r * 7, y: 100 },
              out: "ok=true\nurl=https://app.example.com/stuck\nvisualDiff=changed:false",
              isError: false,
            },
          ],
          oscillating: false,
        });
        if (dec.triggeredStage1Pivot && stage1At < 0) stage1At = r;
        if (dec.shouldHardBreak && hardBrokenAt < 0) hardBrokenAt = r;
      }
      assert.equal(stage1At, pivotAt - 1, `trial ${trial}: Stage 1 must trigger at exact threshold`);
      assert.equal(
        hardBrokenAt,
        pivotAt + breakAt - 1,
        `trial ${trial}: Stage 2 must trigger strictly after post-pivot budget`,
      );
    }
  });

  test("zero domain overfitting: adaptiveStrategy.ts and base.md stay completely domain-agnostic", () => {
    const strategySrc = readFileSync(new URL("../src/assistant/adaptiveStrategy.ts", import.meta.url), "utf8");
    const basePrompt = readFileSync(new URL("../src/assistant/prompts/base.md", import.meta.url), "utf8");

    const forbiddenDomainTerms = [
      /\bminecraft\b/i,
      /\bpokemon\b/i,
      /\bgenshin\b/i,
      /\bstardew\b/i,
      /\bchess\.com\b/i,
      /\bpoker\b/i,
      /\bflappy\b/i,
      /原神|宝可梦|我的世界|王者荣耀|通关秘籍/,
    ];
    for (const re of forbiddenDomainTerms) {
      assert.equal(re.test(strategySrc), false, `adaptiveStrategy.ts must not contain domain-specific term ${re}`);
      assert.equal(re.test(basePrompt), false, `base.md must not contain domain-specific term ${re}`);
    }
    assert.match(basePrompt, /web_search/, "base.md should mention general web_search lookup when stuck");
  });

  test("websearch.ts falls back to keyless DuckDuckGo when custom order has zero configured keys and parses href-before-class HTML", async () => {
    const ddgHtml = `
      <a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.org%2Fcli" class="result__a">CLI Reference Guide</a>
      <span class="result__snippet">Complete flags and troubleshooting guide</span>
    `;
    const parsed = parseDuckDuckGoHtml(ddgHtml, 5);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.url, "https://docs.example.org/cli");
    assert.equal(parsed[0]!.title, "CLI Reference Guide");
    assert.equal(parsed[0]!.snippet, "Complete flags and troubleshooting guide");

    const res = await runWebSearch("cli flag error", {
      config: { order: ["brave", "exa"], fetchMode: "auto", keys: {} },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetchImpl: async () => new Response(ddgHtml, { status: 200, headers: { "content-type": "text/html" } }),
    });
    assert.equal(res.provider, "duckduckgo");
    assert.equal(res.hits.length, 1);
  });

  test("end-to-end Assistant turn exposes web_search + fetch_webpage alongside browser_act and fires Stage-1 pivot cleanly", async () => {
    let round = 0;
    let sawWebSearchTool = false;
    let sawFetchTool = false;
    let sawStage1Checkpoint = false;

    const llm: Llm = async (req) => {
      const toolNames = (req.tools ?? []).map((t) => t.name);
      if (toolNames.includes("web_search")) sawWebSearchTool = true;
      if (toolNames.includes("fetch_webpage")) sawFetchTool = true;
      const last = req.messages[req.messages.length - 1]!;
      const txt = Array.isArray(last.content)
        ? last.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")
        : String(last.content);
      if (txt.includes("策略切换检查点")) sawStage1Checkpoint = true;

      round += 1;
      if (round <= ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS) {
        return {
          model: "test-adaptive",
          stopReason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: `c_${round}`,
              name: "browser_act",
              input: { op: "click", x: 80 + round * 15, y: 120, spaceId: "sp-1" },
            },
          ],
        };
      }
      return {
        model: "test-adaptive",
        stopReason: "end_turn",
        content: [{ type: "text", text: "刚查清操作方式并处理好了。" }],
      };
    };

    const { assistant, cleanup } = createTestAssistant(llm, () => ({
      ok: true,
      spaceId: "sp-1",
      url: "https://app.example.com/tool",
      visualDiff: { changed: false, relevant: false },
    }));

    try {
      const reply = await runAssistantChat(assistant, "帮我在浏览器里操作一下这个新工具");
      assert.equal(sawWebSearchTool, true, "web_search must be exposed alongside browser_act");
      assert.equal(sawFetchTool, true, "fetch_webpage must be exposed alongside browser_act");
      assert.equal(sawStage1Checkpoint, true, "Stage-1 metacognitive pivot must fire after low-progress streak");
      assert.match(reply.text, /查清/);
    } finally {
      cleanup();
    }
  });
});
