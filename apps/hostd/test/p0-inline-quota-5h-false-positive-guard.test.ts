/**
 * Permanent regression & PBT suite for TICK-B6-4:
 * Eliminates 5h quota / rate-limit false positives in `detectScreenInlineQuotaError`:
 * 1. Exact `2026-12-22 11:24:11` `t5dt` Swarm subagent third-party 5h limit screen;
 * 2. `"Switch to Gemini models"` / `"Switch to Gemini mode"` recovery-clause misattribution;
 * 3. Post-recovery completed progress/tool lines (`Thought for`, `Ran`, `Used`, `Edited`, `Read`, `Wrote`, `SwarmWait`) stopping upward error scan;
 * 4. Active Gemini composer footer (`Gemini Helium/Neon/Carbon/Hydrogen/Pro/Flash`) vetoing stale third-party limits;
 * 5. Zero false negatives on genuine active parent-agent 5h / weekly / Google AI Ultra / third-party quota exhaustion.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detectScreenInlineQuotaError } from "../src/hc.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("TICK-B6-4: Hostd 5h inline quota / rate-limit false-positive guards", () => {
  test("rejects exact 11:24:11 t5dt Swarm worker & subagent third-party 5h limit notifications on healthy parent coordinator", () => {
    const t5dtSwarmWorkerScreen = [
      "● Swarm(track-1, track-2)  Running · 14 posts",
      "  ⎿ Error from Swarm Worker (track-1): 5-hour third-party usage limit reached. Switch to Gemini mode",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 22% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(t5dtSwarmWorkerScreen, { harness: "antigravity" }),
      null,
      "Swarm worker 5h third-party error must never mark healthy parent coordinator errored",
    );

    const wrappedSwarmWorkerScreen = [
      "● Used SwarmWait",
      "  ⎿ Error from Swarm Worker (qa-reviewer):",
      "    5-hour third-party usage limit reached. Switch to Gemini models.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Claude Opus 4.6 · 18% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(wrappedSwarmWorkerScreen, { harness: "antigravity" }),
      null,
      "multi-line Error from Swarm Worker must be rejected even on a non-Gemini parent footer",
    );

    const subagentErrorScreen = [
      "The subagent researcher encountered an error: 5-hour third-party usage limit reached. Switch to Gemini models.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Claude Sonnet 4.6 · 15% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(subagentErrorScreen, { harness: "antigravity" }),
      null,
      "subagent error notification must never attribute to parent agent",
    );

    const wrappedSubagentErrorScreen = [
      "The subagent builder-2 encountered an error:",
      "5-hour third-party usage limit reached. Switch to Gemini models.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Claude Sonnet 4.6 · 15% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(wrappedSubagentErrorScreen, { harness: "antigravity" }),
      null,
      "multi-line subagent error notification must be rejected",
    );

    const inlineSwarmCallError = [
      "● Swarm(track-3) · worker-3: 5-hour third-party usage limit reached. Switch to Gemini models.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Claude Sonnet 4.6 · 15% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(inlineSwarmCallError, { harness: "antigravity" }),
      null,
      "inline ● Swarm(...) worker error line must be rejected",
    );

    const treeChildUnderSwarm = [
      "● Swarm(track-2)",
      "  ⎿ 5-hour third-party usage limit reached. Switch to Gemini models.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Claude Sonnet 4.6 · 15% ctx · idle",
    ].join("\n");
    assert.equal(
      detectScreenInlineQuotaError(treeChildUnderSwarm, { harness: "antigravity" }),
      null,
      "tree-indented ⎿ child error under ● Swarm(...) must be rejected",
    );
  });

  test("stops upward scan when newer completed thought/tool activity lines appear below an earlier quota error", () => {
    const recoveryLines = [
      "○ Thought for 6s",
      "● Thought for 12s",
      "● Ran 2 commands",
      "○ Ran 1 command",
      "● Used SwarmWait",
      "● Used 3 tools",
      "● Edited apps/hostd/src/hc.ts",
      "● Read 4 files",
      "● Wrote packages/protocol/src/quotaSummary.ts",
      "● SwarmWait(worker-1)",
    ];

    for (const activityLine of recoveryLines) {
      const recoveredScreen = [
        "▲ You've reached your 5-hour quota limit. Resets in 2h.",
        activityLine,
        "──────────────────────────────────────────────────────────────",
        ">",
        "──────────────────────────────────────────────────────────────",
        "Claude Opus 4.6 · 20% ctx · idle",
      ].join("\n");
      assert.equal(
        detectScreenInlineQuotaError(recoveredScreen, { harness: "antigravity" }),
        null,
        `completed post-recovery activity line (${activityLine}) below error must stop upward scan`,
      );
    }

    // Directional check: activity lines ABOVE a fresh error MUST NOT suppress the fresh error!
    const errorAfterActivity = [
      "○ Thought for 6s",
      "● Ran 2 commands",
      "● Used SwarmWait",
      "▲ You've reached your 5-hour Gemini usage limit. Resets in 2h 15m.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 20% ctx · idle",
    ].join("\n");
    const detected = detectScreenInlineQuotaError(errorAfterActivity, { harness: "antigravity" });
    assert.ok(detected, "fresh parent error BELOW prior activity lines must still be detected");
    assert.equal(detected.kind, "quota");
    assert.equal(detected.providerHint, "Gemini");
    assert.equal(detected.resetText, "2h 15m");
  });

  test("strips Switch/Fallback recovery clauses so third-party limits NEVER misattribute to Gemini, and vetoes stale third-party errors on active Gemini footers", () => {
    // 1. Active Gemini footer vetoes stale third-party limit
    const geminiFooters = [
      "Gemini Helium (XHigh) · 22% ctx · idle",
      "Gemini 4 Neon (High) · 30% ctx · idle",
      "Gemini Neon · 18% ctx · done",
      "Gemini Carbon (Medium) · 12% ctx · idle",
      "Gemini Hydrogen (Low) · 40% ctx · reviewing",
      "Gemini 3 Pro · 10% ctx · idle",
      "Gemini 2.5 Flash · 15% ctx · idle",
      "gemini-4-neon-high · 24% ctx · idle",
      "gemini-3-pro · 12% ctx · idle",
      "gemini-2.5-flash · 16% ctx · idle",
      "gemini-helium-xhigh · 19% ctx · idle",
    ];
    for (const footer of geminiFooters) {
      const staleThirdPartyOnGemini = [
        "▲ 5-hour third-party usage limit reached. Switch to Gemini models.",
        "──────────────────────────────────────────────────────────────",
        ">",
        "──────────────────────────────────────────────────────────────",
        footer,
      ].join("\n");
      assert.equal(
        detectScreenInlineQuotaError(staleThirdPartyOnGemini, { harness: "antigravity" }),
        null,
        `stale third-party limit must be vetoed when active footer runs ${footer}`,
      );
    }

    // 2. Active third-party model (non-Gemini footer): MUST detect AND attribute to "第三方模型" (NEVER "Gemini"!)
    const thirdPartyVariants = [
      "▲ 5-hour third-party usage limit reached. Switch to Gemini models.",
      "▲ 5-hour third-party usage limit reached. Switch to Gemini mode",
      "▲ 5-hour third-party limit reached. Fallback to Gemini models to continue.",
      "▲ 3p usage limit reached. Try using Gemini models instead.",
    ];
    for (const headline of thirdPartyVariants) {
      const activeThirdPartyScreen = [
        headline,
        "──────────────────────────────────────────────────────────────",
        ">",
        "──────────────────────────────────────────────────────────────",
        "Claude Opus 4.6 (High) · 18% ctx · idle",
      ].join("\n");
      const err = detectScreenInlineQuotaError(activeThirdPartyScreen, { harness: "antigravity" });
      assert.ok(err, `genuine active third-party limit must still be detected: ${headline}`);
      assert.equal(err.kind, "quota");
      assert.equal(
        err.providerHint,
        "第三方模型",
        `must attribute third-party limit to 第三方模型 (never Gemini) for: ${headline}`,
      );
      assert.ok(
        err.statusNote.startsWith("第三方模型 额度已耗尽"),
        `statusNote must lead with 第三方模型 额度已耗尽, got: ${err.statusNote}`,
      );
      assert.equal(
        err.statusNote.startsWith("Gemini 额度已耗尽"),
        false,
        `statusNote must NEVER say Gemini 额度已耗尽: ${err.statusNote}`,
      );
    }
  });

  test("preserves 0 false negatives on genuine active parent-agent 5h / Google AI Ultra quota exhaustion including Swarm footer", () => {
    // 1. Genuine Gemini 5h limit on active Gemini Helium footer
    const genuineGemini5h = [
      "▲ You've reached your 5-hour Gemini usage limit. Resets in 1h 45m.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 25% ctx · idle",
    ].join("\n");
    const err1 = detectScreenInlineQuotaError(genuineGemini5h, { harness: "antigravity" });
    assert.ok(err1, "genuine Gemini 5h exhaustion must be detected");
    assert.equal(err1.kind, "quota");
    assert.equal(err1.providerHint, "Gemini");
    assert.equal(err1.resetText, "1h 45m");

    // 2. Parent ran a completed Swarm earlier, then parent ITSELF hits genuine 5h quota limit
    const genuineParentAfterSwarmDone = [
      "● Swarm(track-1)  Done · 5 posts",
      "▲ 5-hour usage limit reached. Resets in 35m.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 25% ctx · idle",
    ].join("\n");
    const err2 = detectScreenInlineQuotaError(genuineParentAfterSwarmDone, { harness: "antigravity" });
    assert.ok(err2, "genuine parent 5h limit right after completed Swarm summary must be detected");
    assert.equal(err2.kind, "quota");
    assert.equal(err2.resetText, "35m");

    // 3. Genuine Google AI Ultra exhaustion with Swarm footer BELOW composer (IMAGE_11 invariant)
    const genuineUltraWithSwarmFooter = [
      "▲ You've reached your Google AI Ultra quota limit. Resets Dec 25 at 11:25 AM.",
      "Add AI credits:",
      "https://antigravity.google/g1-credits?email=dev@example.com",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "● Swarm(track-1, track-2)  Done · 40 posts · alt+s board · alt+x dismiss",
      "Gemini Helium (XHigh) · 25% ctx · idle",
    ].join("\n");
    const err3 = detectScreenInlineQuotaError(genuineUltraWithSwarmFooter, { harness: "antigravity" });
    assert.ok(err3, "genuine Google AI Ultra quota exhaustion with Swarm footer below composer must be detected");
    assert.equal(err3.kind, "quota");
    assert.equal(err3.providerHint, "Google AI Ultra");
    assert.equal(err3.resetText, "Dec 25 at 11:25 AM");
    assert.equal(err3.statusNote.includes("dev@example.com"), false);
  });

  test("credits lookback accurately computes match length (upMatch[0].length) for both quoted citations and apostrophe-containing headlines above Add AI credits", () => {
    // 1. Backtick-enclosed quota citation above `Add AI credits:` must NOT be promoted to kind=quota.
    const quotedAboveCredits = [
      "Note: `You've reached your Google AI Ultra quota limit.` is only a quoted reference.",
      "▲ Add AI credits: insufficient credits on current account.",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 20% ctx · idle",
    ].join("\n");
    const quotedErr = detectScreenInlineQuotaError(quotedAboveCredits, { harness: "antigravity" });
    assert.ok(quotedErr, "genuine credits banner must still be detected");
    assert.equal(
      quotedErr.kind,
      "credits",
      "backtick-enclosed quota citation above Add AI credits must NOT be promoted to kind=quota",
    );
    assert.equal(
      quotedErr.providerHint,
      "Antigravity",
      "backtick-enclosed Google AI Ultra line must NOT hijack providerHint via lookback",
    );

    // 2. Mutant killer for `upMatch.length` vs `upMatch[0].length`:
    //    When a real unquoted quota headline containing `You've` follows an apostrophe (`Don't`),
    //    buggy `upMatch.length === 1` falsely sees the `'` inside `You've` as a closing single quote
    //    and suppresses promotion; exact `upMatch[0].length` properly promotes it to kind=quota!
    const apostropheHeadlineAboveCredits = [
      "▲ Don't retry yet — You've reached your Google AI Ultra quota limit. Resets Dec 25 at 11:25 AM.",
      "Add AI credits:",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Gemini Helium (XHigh) · 20% ctx · idle",
    ].join("\n");
    const promotedErr = detectScreenInlineQuotaError(apostropheHeadlineAboveCredits, { harness: "antigravity" });
    assert.ok(promotedErr, "unquoted headline with apostrophe above Add AI credits must promote cleanly");
    assert.equal(promotedErr.kind, "quota", "must promote primary quota headline using upMatch[0].length");
    assert.equal(promotedErr.providerHint, "Google AI Ultra");
    assert.equal(promotedErr.resetText, "Dec 25 at 11:25 AM");
  });

  test("PBT (120 seeded deterministic trials): 0% false positives on Swarm/recovered/Gemini-footer screens and 0% false negatives on active parent 5h limits", () => {
    const rng = mulberry32(0xb64_5001);
    const workers = ["track-1", "track-2", "qa-reviewer", "researcher", "builder-3"];
    const activities = [
      "○ Thought for 3s",
      "● Ran 2 commands",
      "● Used SwarmWait",
      "● Edited src/main.ts",
      "● Read 2 files",
      "● Wrote docs/spec.md",
    ];
    const geminiModels = [
      "Gemini Helium (XHigh)",
      "Gemini 4 Neon (High)",
      "Gemini Carbon (Medium)",
      "Gemini Hydrogen (Low)",
      "Gemini 3 Pro",
      "Gemini 2.5 Flash",
    ];

    for (let trial = 0; trial < 120; trial += 1) {
      const worker = workers[Math.floor(rng() * workers.length)]!;
      const activity = activities[Math.floor(rng() * activities.length)]!;
      const gModel = geminiModels[Math.floor(rng() * geminiModels.length)]!;
      const mode = trial % 4;

      if (mode === 0) {
        // Subagent error -> MUST be null
        const screen = [
          `● Swarm(${worker})`,
          `  ⎿ Error from Swarm Worker (${worker}): 5-hour third-party usage limit reached. Switch to Gemini models.`,
          "──────────────────────────────────────────────────",
          ">",
          "──────────────────────────────────────────────────",
          `${gModel} · 20% ctx · idle`,
        ].join("\n");
        assert.equal(detectScreenInlineQuotaError(screen, { harness: "antigravity" }), null, `trial ${trial} FP`);
      } else if (mode === 1) {
        // Post-recovery activity -> MUST be null
        const screen = [
          "▲ 5-hour usage limit reached. Resets in 1h.",
          activity,
          "──────────────────────────────────────────────────",
          ">",
          "──────────────────────────────────────────────────",
          "Claude Opus 4.6 · 20% ctx · idle",
        ].join("\n");
        assert.equal(detectScreenInlineQuotaError(screen, { harness: "antigravity" }), null, `trial ${trial} FP`);
      } else if (mode === 2) {
        // Stale third-party error on active Gemini footer -> MUST be null
        const screen = [
          "▲ 5-hour third-party usage limit reached. Switch to Gemini mode",
          "──────────────────────────────────────────────────",
          ">",
          "──────────────────────────────────────────────────",
          `${gModel} · 20% ctx · idle`,
        ].join("\n");
        assert.equal(detectScreenInlineQuotaError(screen, { harness: "antigravity" }), null, `trial ${trial} FP`);
      } else {
        // Genuine active parent 5h exhaustion -> MUST detect
        const isThirdPartyActive = rng() < 0.5;
        const screen = [
          activity,
          isThirdPartyActive
            ? "▲ 5-hour third-party usage limit reached. Switch to Gemini models."
            : "▲ You've reached your 5-hour Gemini usage limit. Resets in 2h.",
          "──────────────────────────────────────────────────",
          ">",
          "──────────────────────────────────────────────────",
          isThirdPartyActive ? "Claude Opus 4.6 · 20% ctx · idle" : `${gModel} · 20% ctx · idle`,
        ].join("\n");
        const detected = detectScreenInlineQuotaError(screen, { harness: "antigravity" });
        assert.ok(detected, `trial ${trial} FN`);
        assert.equal(detected.kind, "quota");
        assert.equal(detected.providerHint, isThirdPartyActive ? "第三方模型" : "Gemini");
      }
    }
  });
});
