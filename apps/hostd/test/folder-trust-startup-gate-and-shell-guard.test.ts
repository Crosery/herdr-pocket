import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { detectScreenInteraction } from "../src/hc.ts";
import { chooseVisible } from "../src/modelPicker.ts";
import { shouldRescanStartupIdleAgent } from "../src/host.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const CODEBUDDY_TRUST_SCREEN = [
  "→ codebuddy",
  "┌──────────────────────────────────────────────────────────────────────────────┐",
  "│ Do you trust the files in this folder?                                       │",
  "│                                                                              │",
  "│ /Users/demo/work_file/Taproom                                                │",
  "│                                                                              │",
  "│ CodeBuddy Code may read, write, or execute files contained in this directory.│",
  "│ This can pose security risks, so only use files and bash commands from       │",
  "│ trusted sources.                                                             │",
  "│                                                                              │",
  "│   > 1. Trust folder only (Taproom)                                           │",
  "│     2. Trust parent folder (work_file/**)                                    │",
  "│     3. Trust folder and all subdirectories (Taproom/**)                      │",
  "│     4. No, exit (escape)                                                     │",
  "│                                                                              │",
  "│ Enter to confirm · Esc to exit                                               │",
  "└──────────────────────────────────────────────────────────────────────────────┘",
].join("\n");

describe("Hostd folder-trust startup gate detection, non-destructive modelPicker Escape guard, and cold-start rescan", () => {
  test("detectScreenInteraction classifies multi-paragraph CodeBuddy folder-trust screen as kind=permission even when wrapped across >8 lines", () => {
    const wrappedNarrowScreen = [
      "┌──────────────────────────────────────┐",
      "│ Do you trust the files in this       │",
      "│ folder?                              │",
      "│ /Users/demo/work_file/Taproom        │",
      "│ CodeBuddy Code may read, write, or   │",
      "│ execute files contained in this      │",
      "│ directory.                           │",
      "│ This can pose security risks, so     │",
      "│ only use files and bash commands     │",
      "│ from trusted sources.                │",
      "│ Learn more in documentation          │",
      "│ > 1. Trust folder only (Taproom)     │",
      "│   2. Trust parent folder             │",
      "│   3. Trust folder and subdirectories │",
      "│   4. No, exit (escape)               │",
      "│ Enter to confirm · Esc to exit       │",
      "└──────────────────────────────────────┘",
    ].join("\n");

    const inter1 = detectScreenInteraction(CODEBUDDY_TRUST_SCREEN, { harness: "codebuddy" });
    assert.ok(inter1, "Must detect CodeBuddy folder trust modal");
    assert.equal(inter1.kind, "permission", "Folder trust modal must classify as permission");
    assert.equal(inter1.choices?.length, 4);

    const inter2 = detectScreenInteraction(wrappedNarrowScreen, { harness: "codebuddy" });
    assert.ok(inter2, "Must detect narrow-wrapped CodeBuddy folder trust modal");
    assert.equal(inter2.kind, "permission", "Narrow-wrapped folder trust choices must still classify as permission");
  });

  test("chooseVisible NEVER sends Esc keys when terminal is on a folder-trust / Esc-to-exit gate instead of a model picker", async () => {
    const sentKeys: string[][] = [];
    const origPerfNow = performance.now;
    let fakeNow = 1000;
    performance.now = () => {
      fakeNow += 1600;
      return fakeNow;
    };
    try {
      await assert.rejects(
        () =>
          chooseVisible(
            "model",
            "deepseek-v4.1-flash",
            async () => CODEBUDDY_TRUST_SCREEN,
            async (k) => {
              sentKeys.push(k);
            },
          ),
        /选择器/,
      );
    } finally {
      performance.now = origPerfNow;
    }

    assert.equal(
      sentKeys.some((batch) => batch.includes("esc")),
      false,
      "chooseVisible MUST NOT send Esc on a folder-trust dialog ('Esc to exit' would kill codebuddy back to zsh!)",
    );
  });

  test("PBT (300 runs): shouldRescanStartupIdleAgent keeps rescanning unsettled cold-start agents across identical rawSig until composer settles or window expires", () => {
    const genCase = makeGen((rng) => ({
      value: {
        hasSessionKey: rng.bool(),
        turn: rng.pick([0, 0, 1, 2]),
        prevSameSig: rng.bool(),
        prevSettled: rng.bool(),
        msSinceLastScan: rng.pick([50, 250, 550, 1200, 5000]),
        msSinceSpawn: rng.pick([100, 800, 4000, 14_500, 20_000]),
      },
      children: () => [],
    }));

    assertProperty(
      genCase,
      (c) => {
        const rescan = shouldRescanStartupIdleAgent({
          rawSig: "sig-1",
          hasSessionKey: c.hasSessionKey,
          turn: c.turn,
          nowMs: 50_000,
          recentSinceMs: 50_000 - c.msSinceSpawn,
          prevScan: c.prevSameSig
            ? { sig: "sig-1", settled: c.prevSettled, at: 50_000 - c.msSinceLastScan }
            : undefined,
        });

        if (c.msSinceSpawn > 15_000) {
          assert.equal(rescan, false, "Outside 15s recent window, idle periodic rescan stays quiet");
        } else if (!c.prevSameSig) {
          assert.equal(rescan, true, "Unscanned rawSig inside 15s window must always scan");
        } else if (!c.prevSettled && !c.hasSessionKey && c.turn === 0 && c.msSinceLastScan >= 450) {
          assert.equal(
            rescan,
            true,
            "Unbound cold-start agent whose first 20ms scan saw blank booting screen MUST rescan after >=450ms to catch late folder-trust TUI!",
          );
        } else if (c.prevSettled) {
          assert.equal(rescan, false, "Already-settled idle composer with unchanged rawSig must not rescan repeatedly");
        }
      },
      { name: "startup-idle-rescan-pbt", runs: 300 },
    );
  });
});
