import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ACTION_CHAIN_API_TIMEOUT_MS,
  ACTION_CHAIN_DEFAULT_MAX_STEPS,
  ACTION_CHAIN_MAX_ACTIONS,
  ACTION_CHAIN_MAX_CANDIDATES,
  ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH,
  ACTION_CHAIN_MAX_MICRO_BATCH_STEPS,
  ActionChainValidationError,
  DEFAULT_BROWSER_ACTION_CHAIN_PRESETS,
  DEFAULT_DESKTOP_ACTION_CHAIN_PRESETS,
  sanitizeDecisionBackendConfig,
  validateAndNormalizeActionChainParams,
} from "../src/actionChain.ts";

/** Deterministic Mulberry32 PRNG (no unseeded Math.random()). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Action-Chain 2-parameter schema validator & sanitizer", () => {
  test("accepts minimal string goal and populates desktop-first presets by default", () => {
    const normalized = validateAndNormalizeActionChainParams({
      goal: "Export the current design as PNG",
    });
    assert.equal(normalized.goal.objective, "Export the current design as PNG");
    assert.equal(normalized.target.mode, "desktop");
    assert.equal(normalized.budgets.maxSteps, ACTION_CHAIN_DEFAULT_MAX_STEPS);
    assert.equal(normalized.budgets.apiTimeoutMs, ACTION_CHAIN_API_TIMEOUT_MS);
    assert.equal(normalized.actions.length, DEFAULT_DESKTOP_ACTION_CHAIN_PRESETS.length);
    assert.equal(normalized.goal.safetyPolicy.blockDestructive, true);
    assert.equal(normalized.goal.safetyPolicy.mouseWinsAbort, true);
    assert.equal(normalized.goal.safetyPolicy.requireWindowFocusMatch, true);
    assert.equal(ACTION_CHAIN_MAX_CANDIDATES, 23);
  });

  test("populates browser presets when target.mode === 'browser' and actions omitted", () => {
    const normalized = validateAndNormalizeActionChainParams({
      goal: { objective: "Open release notes", verifyExpect: { urlContains: "/releases" } },
      target: { mode: "browser" },
    });
    assert.equal(normalized.target.mode, "browser");
    assert.equal(normalized.actions.length, DEFAULT_BROWSER_ACTION_CHAIN_PRESETS.length);
    assert.equal(normalized.goal.verifyExpect?.urlContains, "/releases");
  });

  test("accepts caller-authored custom actions with atomic microBatch and textSlots", () => {
    const normalized = validateAndNormalizeActionChainParams({
      goal: {
        objective: "Fill title and submit form",
        doneCriteria: "Toast says Saved",
        antiCriteria: "Dialog still open",
        textSlots: { title: "强化学习动作链" },
        maxSteps: 8,
      },
      actions: [
        {
          id: "focus_title",
          kind: "desktop_click",
          label: "Click title input",
          targetMode: "ax_ref",
        },
        {
          id: "fill_and_submit",
          kind: "batch",
          label: "Fill title and press Return",
          targetMode: "ax_ref",
          slotKey: "title",
          microBatch: [
            { actionId: "focus_title" },
            { kind: "desktop_type", slotKey: "title" },
            { kind: "desktop_hotkey", key: "Return" },
          ],
        },
        {
          id: "danger_delete",
          kind: "desktop_click",
          label: "Delete project",
          risky: true,
        },
      ],
    });
    assert.equal(normalized.actions.length, 3);
    assert.equal(normalized.actions[1]!.microBatch?.length, 3);
    assert.equal(normalized.actions[2]!.risky, true);
    assert.equal(normalized.goal.textSlots.title, "强化学习动作链");
  });

  test("rejects malformed goals, reserved/duplicate IDs, and over-limit action vocabularies", () => {
    assert.throws(
      () => validateAndNormalizeActionChainParams({ goal: "   " }),
      ActionChainValidationError,
    );
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "Test",
          actions: [{ id: "none", kind: "desktop_click", label: "Reserved" }],
        }),
      ActionChainValidationError,
    );
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "Test",
          actions: [
            { id: "dup", kind: "desktop_click", label: "First" },
            { id: "dup", kind: "desktop_hotkey", label: "Second" },
          ],
        }),
      ActionChainValidationError,
    );
    const tooMany = Array.from({ length: ACTION_CHAIN_MAX_ACTIONS + 1 }, (_, i) => ({
      id: `act_${i}`,
      kind: "desktop_click" as const,
      label: `Action ${i}`,
    }));
    assert.throws(
      () => validateAndNormalizeActionChainParams({ goal: "Test", actions: tooMany }),
      ActionChainValidationError,
    );
  });

  test("rejects cyclic microBatch references (self-cycle, 2-cycle) and excessive nesting depth", () => {
    // Self cycle
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "Test",
          actions: [
            {
              id: "self_loop",
              kind: "batch",
              label: "Self loop",
              microBatch: [{ actionId: "self_loop" }],
            },
          ],
        }),
      /cyclic microBatch reference/i,
    );

    // 2-node mutual cycle
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "Test",
          actions: [
            { id: "a", kind: "batch", label: "A", microBatch: [{ actionId: "b" }] },
            { id: "b", kind: "batch", label: "B", microBatch: [{ actionId: "a" }] },
          ],
        }),
      /cyclic microBatch reference/i,
    );

    // Exceeds nesting depth
    const deepActions = [
      { id: "leaf", kind: "desktop_hotkey" as const, label: "Leaf", key: "Return" },
      { id: "b1", kind: "batch" as const, label: "B1", microBatch: [{ actionId: "leaf" }] },
      { id: "b2", kind: "batch" as const, label: "B2", microBatch: [{ actionId: "b1" }] },
      { id: "b3", kind: "batch" as const, label: "B3", microBatch: [{ actionId: "b2" }] },
    ];
    assert.equal(ACTION_CHAIN_MAX_MICRO_BATCH_DEPTH, 2);
    assert.throws(
      () => validateAndNormalizeActionChainParams({ goal: "Test", actions: deepActions }),
      /maximum nesting depth/i,
    );

    // Too many microBatch sub-steps
    const overBatch = Array.from({ length: ACTION_CHAIN_MAX_MICRO_BATCH_STEPS + 1 }, () => ({
      kind: "desktop_hotkey" as const,
      key: "Tab",
    }));
    assert.throws(
      () =>
        validateAndNormalizeActionChainParams({
          goal: "Test",
          actions: [{ id: "big", kind: "batch", label: "Big", microBatch: overBatch }],
        }),
      /maximum microBatch steps/i,
    );
  });

  test("rejects embedded URL credentials and raw secrets in backend config", () => {
    assert.throws(
      () =>
        sanitizeDecisionBackendConfig(
          { provider: "systemone", baseUrl: "https://user:pass@decision.example.com" },
          { strict: true },
        ),
      /credentials/i,
    );
    assert.throws(
      () =>
        sanitizeDecisionBackendConfig(
          { provider: "openai_json", baseUrl: "https://decision.example.com", apiKeyEnv: "sk-live-secret-token" },
          { strict: true },
        ),
      /environment variable name/i,
    );
    const clean = sanitizeDecisionBackendConfig(
      {
        provider: "systemone",
        baseUrl: "https://decision.example.com/",
        model: "decision-4b",
        apiKeyEnv: "DECISION_API_KEY",
        apiTimeoutMs: 2500,
        thinkMode: "auto",
        gate: 0.75,
      },
      { strict: true },
    );
    assert.deepEqual(clean, {
      provider: "systemone",
      baseUrl: "https://decision.example.com",
      model: "decision-4b",
      apiKeyEnv: "DECISION_API_KEY",
      apiTimeoutMs: 2500,
      thinkMode: "auto",
      gate: 0.75,
    });
  });

  test("seeded property-based test: sanitizer idempotence across 200 randomized configs", () => {
    const rng = createSeededRng(20261219);
    const providers = ["systemone", "openai_json", "gemini_decisions", "mock", "invalid_provider"] as const;
    const thinkModes = ["never", "auto", "always", "bogus"] as const;

    for (let i = 0; i < 200; i += 1) {
      const provider = providers[Math.floor(rng() * providers.length)]!;
      const thinkMode = thinkModes[Math.floor(rng() * thinkModes.length)]!;
      const raw = {
        provider,
        baseUrl: rng() > 0.2 ? `https://decision-${i}.example.com` : "ftp://bad.example.com",
        model: `model-${i}`,
        apiKeyEnv: rng() > 0.3 ? `DECISION_KEY_${i}` : "bad-raw-secret",
        apiTimeoutMs: Math.floor((rng() - 0.1) * 40_000),
        thinkMode,
        gate: rng() * 1.4 - 0.2,
        bypassProxy: rng() > 0.5,
      };
      const once = sanitizeDecisionBackendConfig(raw);
      const twice = sanitizeDecisionBackendConfig(once);
      assert.deepEqual(twice, once, `Sanitizer must be idempotent at trial ${i}`);
      if (once) {
        if (once.apiKeyEnv !== undefined) {
          assert.match(once.apiKeyEnv, /^[A-Z][A-Z0-9_]{1,63}$/);
        }
        if (once.gate !== undefined) {
          assert.ok(once.gate >= 0.05 && once.gate <= 0.99);
        }
      }
    }
  });
});
