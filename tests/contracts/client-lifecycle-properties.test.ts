import test from "node:test";
import assert from "node:assert/strict";
import { seeded } from "../_seed.ts";
import {
  shouldSuppressAskFallback,
  shouldMarkAskCallSubmitted,
  canonicalUnifloHarnessId,
  HARNESS_REGISTRY,
} from "../../packages/protocol/src/index.ts";
import { ALL_GROUPS, groupMatchesPath } from "../../scripts/detect-release-channels.mjs";

// Shared clients are deliberately outside the root workspace: use its existing alias hook for this import.
import "../../scripts/verify/workspace-resolve-hook.mjs";
const { createInitialMobileSessionState, resolveMobileSessionTransition, resolveMobileQuerySessionSync } =
  await import("../../apps/mobile/src/lib/chatSessionState.ts");

test("replaying the same session snapshot converges; a stopped agent cannot hydrate a cached conversation", () => {
  const pick = seeded(357);
  const initial = createInitialMobileSessionState({
    agentKey: "a",
    program: undefined,
    agentSessionKey: undefined,
    exitedToShell: false,
  });
  let state = initial.sessionState,
    ended = initial.sessionEnded,
    cleared = initial.sessionCleared;
  for (let i = 0; i < 1200; i++) {
    const stopped = pick(4) === 0,
      key = stopped ? undefined : `s-${pick(10)}`;
    const input = {
      agentKey: `a-${pick(3)}`,
      agentSessionKey: key,
      exitedToShell: stopped,
      program: stopped ? "shell" : `pid:${1 + pick(5)}`,
    };
    const r = resolveMobileSessionTransition(state, ended, input, cleared);
    state = r.nextState;
    ended = r.nextEnded;
    cleared = r.nextCleared;
    const fixed = resolveMobileSessionTransition(state, ended, input, cleared);
    assert.ok(!fixed.stateChanged && !fixed.endedChanged && !fixed.clearedChanged);
    const page = resolveMobileQuerySessionSync({
      agentKey: input.agentKey,
      session: key,
      hasSession: !stopped,
      shellExited: stopped,
      queryData: { sessionKey: key ?? "stale", events: [] },
    });
    if (stopped) {
      assert.equal(page.pageEvents, undefined);
      assert.equal(page.sessionSwitchedByPage, false);
    } else assert.equal(page.effectiveSession, key);
  }
});

test("final Ask submission suppresses only its own fallback across arbitrary question counts and harness aliases", () => {
  const pick = seeded(733);
  for (const entry of HARNESS_REGISTRY)
    for (let i = 0; i < 24; i++) {
      const alias = entry.aliases[pick(entry.aliases.length)] ?? entry.id;
      assert.equal(canonicalUnifloHarnessId(`  ${alias.toUpperCase()}  `), entry.id);
      const total = 1 + pick(20),
        id = `${entry.id}/${i}`,
        ctx = { callId: id, choiceLines: [], hasQuestionInteraction: false };
      assert.equal(
        shouldMarkAskCallSubmitted("select", {
          multiSelect: false,
          totalQuestions: total,
          currentQuestionIndex: total - 1,
        }),
        true
      );
      if (total > 1)
        assert.equal(
          shouldMarkAskCallSubmitted("select", {
            multiSelect: false,
            totalQuestions: total,
            currentQuestionIndex: pick(total - 1),
          }),
          false
        );
      assert.equal(shouldSuppressAskFallback({ ...ctx, submittedCallId: id }), true);
      assert.equal(shouldSuppressAskFallback({ ...ctx, submittedCallId: `${id}-old` }), false);
    }
});

test("shared source changes select all package release channels; Desktop public assets reach Harmony but not Expo", () => {
  const pick = seeded(444);
  for (let i = 0; i < 200; i++) {
    const leaf = `group-${pick(42)}/asset-${i}.ts`;
    for (const group of ALL_GROUPS) {
      assert.ok(groupMatchesPath(group, `packages/protocol/src/${leaf}`));
      assert.equal(groupMatchesPath(group, `apps/desktop/public/${leaf}`), ["harmony", "desktop"].includes(group));
    }
  }
});
