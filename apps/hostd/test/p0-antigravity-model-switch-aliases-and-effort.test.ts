/**
 * Permanent P0 Regression Suite:
 * Antigravity / Gemini model-switch picker alias propagation, folded thinking-level
 * suppression of bogus `/effort`, and high-load progressive screen polling confirmation.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  buildModelPickerAliases,
  pollPostSwitchScreen,
  POST_SWITCH_POLL_INTERVALS_MS,
  resolveFoldedThinkingSwitch,
} from "../src/modelSwitchPlan.ts";
import { parseAgyModelsText, setAgentModelAndThinking } from "../src/models.ts";

const AGY_CATALOG = parseAgyModelsText(
  [
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  ].join("\n"),
);

const BASE_AGY_AGENT: Agent = {
  key: "dev-1/hc:agy-1",
  deviceId: "dev-1",
  source: "hc",
  localId: "agy-1",
  harness: "antigravity",
  model: "gemini-4-neon-high",
  status: "idle",
  isShell: false,
  updatedAt: Date.now(),
};

function makePickerScreen(rows: readonly string[], selectedIdx: number): string {
  return [
    "Select Model",
    ...rows.map((label, idx) => `${idx === selectedIdx ? "❯ " : "  "}${idx + 1}. ${label}`),
  ].join("\n");
}

describe("buildModelPickerAliases & resolveFoldedThinkingSwitch", () => {
  test("builds version-stripped aliases and catalog display names for Antigravity/Gemini models", () => {
    const neonXhigh = buildModelPickerAliases({
      harness: "antigravity",
      modelId: "gemini-4-neon-xhigh",
      catalog: AGY_CATALOG,
    });
    assert.ok(neonXhigh.includes("Gemini Neon (XHigh)"), `missing version-stripped display alias: ${JSON.stringify(neonXhigh)}`);
    assert.ok(neonXhigh.includes("gemini-neon-xhigh"), `missing version-stripped slug alias: ${JSON.stringify(neonXhigh)}`);
    assert.ok(neonXhigh.includes("Gemini 4 Neon (XHigh)"), `missing catalog label alias: ${JSON.stringify(neonXhigh)}`);

    const carbonHigh = buildModelPickerAliases({
      harness: "antigravity",
      modelId: "gemini-4-carbon-high",
      catalog: AGY_CATALOG,
    });
    assert.ok(carbonHigh.includes("Gemini Carbon (High)"), `missing Carbon display alias: ${JSON.stringify(carbonHigh)}`);
    assert.ok(carbonHigh.includes("gemini-carbon-high"), `missing Carbon slug alias: ${JSON.stringify(carbonHigh)}`);

    const orch = buildModelPickerAliases({
      harness: "antigravity",
      modelId: "gemini-pro-orchestrator",
      catalog: AGY_CATALOG,
    });
    assert.ok(orch.includes("Orchestrator (Carbon)"), `missing Orchestrator (Carbon) alias: ${JSON.stringify(orch)}`);

    // Works even when catalog is empty (cold start before catalog scan).
    const coldNeon = buildModelPickerAliases({ harness: "antigravity", modelId: "gemini-4-neon-xhigh" });
    assert.ok(coldNeon.includes("Gemini Neon (XHigh)"));
    assert.ok(coldNeon.includes("gemini-neon-xhigh"));
  });

  test("suppresses independent effectiveThinkingLevel when Antigravity or Gemini folds effort into modelId", () => {
    const agyExplicit = resolveFoldedThinkingSwitch({
      hNorm: "antigravity",
      rawModelId: "gemini-4-neon-xhigh",
      resolvedModelId: "gemini-4-neon-xhigh",
      thinkingLevel: "xhigh",
    });
    assert.equal(agyExplicit.effectiveThinkingLevel, undefined);
    assert.equal(agyExplicit.foldedThinkingIntoModelId, true);
    assert.equal(agyExplicit.allowBlindLegacyEffortFallback, false);

    const agyImplicit = resolveFoldedThinkingSwitch({
      hNorm: "antigravity",
      rawModelId: undefined,
      resolvedModelId: "gemini-4-neon-xhigh",
      thinkingLevel: "xhigh",
    });
    assert.equal(agyImplicit.effectiveThinkingLevel, undefined);
    assert.equal(agyImplicit.foldedThinkingIntoModelId, true);
    assert.equal(agyImplicit.allowBlindLegacyEffortFallback, true);

    const geminiFolded = resolveFoldedThinkingSwitch({
      hNorm: "gemini",
      rawModelId: undefined,
      resolvedModelId: "gemini-3.8-flash-high",
      thinkingLevel: "high",
    });
    assert.equal(geminiFolded.effectiveThinkingLevel, undefined);
    assert.equal(geminiFolded.foldedThinkingIntoModelId, true);

    // Non-folded harnesses (e.g. Claude) retain independent thinkingLevel.
    const claudeUnfolded = resolveFoldedThinkingSwitch({
      hNorm: "claude",
      rawModelId: "claude-opus-5-5",
      resolvedModelId: "claude-opus-5-5",
      thinkingLevel: "xhigh",
    });
    assert.equal(claudeUnfolded.effectiveThinkingLevel, "xhigh");
    assert.equal(claudeUnfolded.foldedThinkingIntoModelId, false);
  });
});

describe("setAgentModelAndThinking live picker alias matching & zero bogus /effort", () => {
  test("selects version-stripped Antigravity picker rows (Gemini Neon (XHigh), Gemini Carbon (High), Orchestrator (Carbon))", async () => {
    const pickerRows = [
      "Gemini Neon (High)",
      "Gemini Neon (XHigh)",
      "Gemini Carbon (High)",
      "Orchestrator (Carbon)",
      "Orchestrator (Neon)",
    ];

    for (const scenario of [
      { modelId: "gemini-4-neon-xhigh", expectedRowIdx: 1, expectedThinking: "xhigh" },
      { modelId: "gemini-4-carbon-high", expectedRowIdx: 2, expectedThinking: "high" },
      { modelId: "gemini-pro-orchestrator", expectedRowIdx: 3, expectedThinking: undefined },
    ]) {
      let panelOpen = false;
      let cursor = 0;
      let confirmedRow = -1;
      const sent: string[] = [];

      const res = await setAgentModelAndThinking(
        BASE_AGY_AGENT,
        { modelId: scenario.modelId },
        {
          agyCatalog: AGY_CATALOG,
          hc: {
            input: async () => {},
            send: async (_addr, line) => {
              sent.push(line);
              if (line.startsWith("/model ")) panelOpen = true;
            },
            keys: async (_addr, keys) => {
              for (const k of keys) {
                if (k === "down") cursor = Math.min(pickerRows.length - 1, cursor + 1);
                else if (k === "up") cursor = Math.max(0, cursor - 1);
                else if (k === "enter") {
                  confirmedRow = cursor;
                  panelOpen = false;
                }
              }
            },
            snapshotText: async () => (panelOpen ? makePickerScreen(pickerRows, cursor) : "antigravity ready > "),
          },
        },
      );

      assert.deepEqual(sent, [`/model ${scenario.modelId}`]);
      assert.equal(confirmedRow, scenario.expectedRowIdx, `expected picker row ${scenario.expectedRowIdx} for ${scenario.modelId}`);
      assert.equal(res.currentModel, scenario.modelId);
      assert.equal(res.currentThinking, scenario.expectedThinking);
      assert.match(res.note ?? "", /选择器/);
    }
  });

  test("folded thinking level sends 0 bogus /effort, unblocks picker fallback, and preserves currentThinking", async () => {
    const pickerRows = ["Gemini Neon (Low)", "Gemini Neon (Medium)", "Gemini Neon (High)", "Gemini Neon (XHigh)"];

    // 1. Explicit { modelId, thinkingLevel } (Desktop & Mobile UI thinking switch flow)
    {
      let panelOpen = false;
      let cursor = 0;
      let confirmedRow = -1;
      const sent: string[] = [];

      const res = await setAgentModelAndThinking(
        BASE_AGY_AGENT,
        { modelId: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" },
        {
          agyCatalog: AGY_CATALOG,
          hc: {
            input: async () => {},
            send: async (_addr, line) => {
              sent.push(line);
              if (line.startsWith("/model ")) panelOpen = true;
            },
            keys: async (_addr, keys) => {
              for (const k of keys) {
                if (k === "down") cursor += 1;
                else if (k === "enter") {
                  confirmedRow = cursor;
                  panelOpen = false;
                }
              }
            },
            snapshotText: async () => (panelOpen ? makePickerScreen(pickerRows, cursor) : "antigravity ready > "),
          },
        },
      );

      assert.deepEqual(sent, ["/model gemini-4-neon-xhigh"]);
      assert.equal(sent.some((c) => c.startsWith("/effort")), false, "must NEVER send bogus /effort after folded model switch");
      assert.equal(confirmedRow, 3);
      assert.equal(res.currentModel, "gemini-4-neon-xhigh");
      assert.equal(res.currentThinking, "xhigh");
    }

    // 2. Implicit { thinkingLevel: "xhigh" } on real Antigravity TUI that opens picker panel
    {
      let panelOpen = false;
      let cursor = 2;
      let confirmedRow = -1;
      const sent: string[] = [];

      const res = await setAgentModelAndThinking(
        BASE_AGY_AGENT,
        { thinkingLevel: "xhigh" },
        {
          agyCatalog: AGY_CATALOG,
          hc: {
            input: async () => {},
            send: async (_addr, line) => {
              sent.push(line);
              if (line.startsWith("/model ")) panelOpen = true;
            },
            keys: async (_addr, keys) => {
              for (const k of keys) {
                if (k === "down") cursor += 1;
                else if (k === "enter") {
                  confirmedRow = cursor;
                  panelOpen = false;
                }
              }
            },
            snapshotText: async () => (panelOpen ? makePickerScreen(pickerRows, cursor) : "antigravity ready > "),
          },
        },
      );

      assert.deepEqual(sent, ["/model gemini-4-neon-xhigh"]);
      assert.equal(sent.some((c) => c.startsWith("/effort")), false, "picker fallback must short-circuit with 0 /effort");
      assert.equal(confirmedRow, 3);
      assert.equal(res.currentModel, "gemini-4-neon-xhigh");
      assert.equal(res.currentThinking, "xhigh");
    }

    // 3. Real readable Antigravity terminal switching directly without opening a panel -> still 0 /effort
    {
      const sent: string[] = [];
      let switched = false;
      const res = await setAgentModelAndThinking(
        BASE_AGY_AGENT,
        { thinkingLevel: "low" },
        {
          agyCatalog: AGY_CATALOG,
          hc: {
            input: async () => {},
            send: async (_addr, line) => {
              sent.push(line);
              if (line === "/model gemini-4-neon-low") switched = true;
            },
            keys: async () => {},
            snapshotText: async () => (switched ? "Switched model to Gemini Neon (Low)\nantigravity ready > " : "antigravity ready > "),
          },
        },
      );
      assert.deepEqual(sent, ["/model gemini-4-neon-low"]);
      assert.equal(res.currentModel, "gemini-4-neon-low");
      assert.equal(res.currentThinking, "low");
    }

    // 4. Gemini folded effort-suffixed switch opening picker -> enters picker fallback instead of throwing
    {
      const geminiRows = ["Gemini 3.8 Flash (Low)", "Gemini 3.8 Flash (High)"];
      let panelOpen = false;
      let cursor = 0;
      let confirmedRow = -1;
      const sent: string[] = [];

      const res = await setAgentModelAndThinking(
        { ...BASE_AGY_AGENT, harness: "gemini", model: "gemini-3.8-flash-low" },
        { thinkingLevel: "high" },
        {
          hc: {
            input: async () => {},
            send: async (_addr, line) => {
              sent.push(line);
              if (line.startsWith("/model set ")) panelOpen = true;
            },
            keys: async (_addr, keys) => {
              for (const k of keys) {
                if (k === "down") cursor += 1;
                else if (k === "enter") {
                  confirmedRow = cursor;
                  panelOpen = false;
                }
              }
            },
            snapshotText: async () => (panelOpen ? makePickerScreen(geminiRows, cursor) : "gemini ready > "),
          },
        },
      );
      assert.deepEqual(sent, ["/model set gemini-3.8-flash-high"]);
      assert.equal(confirmedRow, 1);
      assert.equal(res.currentModel, "gemini-3.8-flash-high");
      assert.equal(res.currentThinking, "high");
    }
  });

  test("progressive post-switch polling catches late high-load picker repaints past 320ms and aborts early on errors", async () => {
    assert.ok(POST_SWITCH_POLL_INTERVALS_MS.length >= 4);
    const totalBudget = POST_SWITCH_POLL_INTERVALS_MS.reduce((s, v) => s + v, 0);
    assert.ok(totalBudget >= 1_000, `expected progressive polling budget >= 1000ms, got ${totalBudget}`);

    // Late picker appears only on probe 4 (simulating heavy CPU load > 600ms)
    let readCount = 0;
    const waited: number[] = [];
    const latePanel = await pollPostSwitchScreen({
      beforeScreen: "antigravity ready > ",
      readSnapshot: async () => {
        readCount += 1;
        if (readCount < 4) return "antigravity ready > \n/model gemini-4-neon-xhigh";
        return makePickerScreen(["Gemini Neon (High)", "Gemini Neon (XHigh)"], 0);
      },
      endsInPanel: (s) => s.includes("Select Model"),
      isCommandErrorOutput: () => false,
      waitFn: async (ms) => {
        waited.push(ms);
      },
    });
    assert.equal(latePanel.openedPanel, true);
    assert.equal(latePanel.probes, 4);
    assert.deepEqual(waited, [...POST_SWITCH_POLL_INTERVALS_MS.slice(0, 4)]);

    // Command error detected immediately on probe 1, skipping non-error echoed command line 1
    const errWaited: number[] = [];
    const errPoll = await pollPostSwitchScreen({
      beforeScreen: "antigravity ready > ",
      readSnapshot: async () => "antigravity ready > \n/model bogus-id\nUnknown model: bogus-id",
      endsInPanel: () => false,
      isCommandErrorOutput: (txt) => /unknown model/i.test(txt),
      waitFn: async (ms) => {
        errWaited.push(ms);
      },
    });
    assert.equal(errPoll.openedPanel, false);
    assert.equal(errPoll.probes, 1);
    assert.equal(errPoll.errorLine, "Unknown model: bogus-id", "must report the real error line instead of echoed slash command");
    assert.deepEqual(errWaited, [POST_SWITCH_POLL_INTERVALS_MS[0]]);
  });

  test("dual-row picker menu (Gemini 2.5 Pro + Gemini Pro) disambiguates via version-preserving priority aliases", async () => {
    const dualRows = ["Gemini Pro", "Gemini 2.5 Pro", "Gemini 2.5 Flash"];
    const catalog = [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "gemini", source: "catalog" as const },
      { id: "gemini-pro", label: "Gemini Pro", provider: "gemini", source: "catalog" as const },
    ];
    let panelOpen = false;
    let cursor = 0;
    let confirmedRow = -1;

    const res = await setAgentModelAndThinking(
      { ...BASE_AGY_AGENT, harness: "antigravity", model: "gemini-pro" },
      { modelId: "gemini-2.5-pro" },
      {
        agyCatalog: catalog,
        hc: {
          input: async () => {},
          send: async (_addr, line) => {
            if (line.startsWith("/model ")) panelOpen = true;
          },
          keys: async (_addr, keys) => {
            for (const k of keys) {
              if (k === "down") cursor = Math.min(dualRows.length - 1, cursor + 1);
              else if (k === "up") cursor = Math.max(0, cursor - 1);
              else if (k === "enter") {
                confirmedRow = cursor;
                panelOpen = false;
              }
            }
          },
          snapshotText: async () => (panelOpen ? makePickerScreen(dualRows, cursor) : "antigravity ready > "),
        },
      },
    );
    assert.equal(confirmedRow, 1, "must uniquely pick 'Gemini 2.5 Pro' instead of failing ambiguity against 'Gemini Pro'");
    assert.equal(res.currentModel, "gemini-2.5-pro");

    // Verify high-priority versioned alias precedes version-stripped fallback alias
    const aliases = buildModelPickerAliases({ harness: "antigravity", modelId: "gemini-2.5-pro", catalog });
    const verIdx = aliases.indexOf("Gemini 2.5 Pro");
    const strippedIdx = aliases.indexOf("Gemini Pro");
    assert.ok(verIdx >= 0 && strippedIdx > verIdx, `versioned alias must precede stripped alias: ${JSON.stringify(aliases)}`);
  });
});
