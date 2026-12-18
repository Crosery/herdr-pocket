import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_ONBOARDING_FLOW_VERSION,
  ASSISTANT_ONBOARDING_STATUSES,
  ASSISTANT_ONBOARDING_STEPS,
  FEATURE_ANNOUNCEMENT_OUTCOMES,
  MAX_FEATURE_ANNOUNCEMENT_RECEIPTS,
  applyAssistantOnboardingPatch,
  createDefaultUserLifecycleState,
  isValidFeatureAnnouncementId,
  recordFeatureAnnouncementReceipt,
  sanitizeFeatureAnnouncementReceipt,
  sanitizeUserLifecycleState,
  shouldEnterAssistantOnboarding,
  type AssistantOnboardingPatch,
  type UserLifecycleState,
} from "../src/index.ts";
import { seeded } from "../../../tests/_seed.ts";

describe("Assistant onboarding lifecycle protocol & deterministic state machine", () => {
  test("shouldEnterAssistantOnboarding covers new users, existing users, mid-flow, completed, skipped, and future versions", () => {
    assert.equal(ASSISTANT_ONBOARDING_FLOW_VERSION, 1);
    assert.equal(shouldEnterAssistantOnboarding(undefined), true);
    assert.equal(shouldEnterAssistantOnboarding(null), true);

    // Default state (brand-new or upgraded legacy user with completedVersion=0) enters once
    const def = createDefaultUserLifecycleState();
    assert.equal(def.onboarding.flowVersion, 1);
    assert.equal(def.onboarding.completedVersion, 0);
    assert.equal(def.onboarding.status, "pending");
    assert.deepEqual(def.announcements, {});
    assert.equal(shouldEnterAssistantOnboarding(def.onboarding), true);

    // Mid-flow states still require entering onboarding
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 0, status: "in_progress" }), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 0, status: "completed" }), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 0, status: "skipped" }), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "pending" }), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "in_progress" }), true);

    // Settled states at current flow version NEVER re-enter
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "completed" }), false);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "skipped" }), false);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 2, status: "completed" }), false);

    // Future flow version bump (v2) cleanly re-enrolls v1-completed users once
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "completed" }, 2), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 1, status: "skipped" }, 2), true);
    assert.equal(shouldEnterAssistantOnboarding({ completedVersion: 2, status: "completed" }, 2), false);
  });

  test("zero magic time windows: lifecycle decision is invariant across +/-24h and +/-1y clock shifts", () => {
    const baseNow = Date.UTC(2026, 11, 18, 12, 0, 0);
    const extremeOffsets = [
      -365 * 86_400_000,
      -86_400_000,
      -10_000,
      0,
      10_000,
      86_400_000,
      365 * 86_400_000,
    ];
    for (const offset of extremeOffsets) {
      const ts = Math.max(0, baseNow + offset);
      const completed = applyAssistantOnboardingPatch(
        createDefaultUserLifecycleState(),
        { status: "completed", lastStep: "ready", chosenMode: "acp" },
        { by: "Desktop", now: ts },
      );
      assert.equal(shouldEnterAssistantOnboarding(completed.onboarding), false);
      const pending = applyAssistantOnboardingPatch(
        completed,
        { reset: true },
        { by: "Desktop", now: ts },
      );
      assert.equal(shouldEnterAssistantOnboarding(pending.onboarding), true);
    }
  });

  test("announcements ledger enforces strict validation, prototype-pollution defense, and 64-entry bound", () => {
    for (const badId of ["", " ", "__proto__", "prototype", "constructor", "../escape", "bad id", "a".repeat(65)]) {
      assert.equal(isValidFeatureAnnouncementId(badId), false, `expected "${badId}" to be rejected`);
      assert.equal(
        sanitizeFeatureAnnouncementReceipt(badId, { version: 1, outcome: "seen", updatedAt: 100 }),
        null,
      );
    }

    assert.equal(sanitizeFeatureAnnouncementReceipt("valid-1", { version: 0, outcome: "seen", updatedAt: 100 }), null);
    assert.equal(sanitizeFeatureAnnouncementReceipt("valid-1", { version: -1, outcome: "seen", updatedAt: 100 }), null);
    assert.equal(sanitizeFeatureAnnouncementReceipt("valid-1", { version: 1.5, outcome: "seen", updatedAt: 100 }), null);
    assert.equal(sanitizeFeatureAnnouncementReceipt("valid-1", { version: 1, outcome: "clicked", updatedAt: 100 }), null);
    assert.equal(sanitizeFeatureAnnouncementReceipt("valid-1", { version: 1, outcome: "seen", updatedAt: -5 }), null);

    let state = createDefaultUserLifecycleState();
    for (let i = 1; i <= MAX_FEATURE_ANNOUNCEMENT_RECEIPTS + 36; i++) {
      const next = recordFeatureAnnouncementReceipt(
        state,
        { id: `announce-${String(i).padStart(3, "0")}`, version: 1, outcome: FEATURE_ANNOUNCEMENT_OUTCOMES[i % 3]! },
        { by: "Mac", now: 1_000_000 + i * 100 },
      );
      assert.ok(next, `insert #${i} must succeed`);
      state = next;
      assert.ok(
        Object.keys(state.announcements).length <= MAX_FEATURE_ANNOUNCEMENT_RECEIPTS,
        "announcements map must never exceed 64 entries",
      );
    }
    assert.equal(Object.keys(state.announcements).length, MAX_FEATURE_ANNOUNCEMENT_RECEIPTS);
    // Newest entry retained; oldest evicted cleanly
    assert.ok(state.announcements["announce-100"]);
    assert.equal(state.announcements["announce-001"], undefined);

    // Sanitizer also caps oversized raw storage objects and drops poisoned keys
    const oversized: Record<string, unknown> = {};
    for (let i = 0; i < 90; i++) {
      oversized[`k-${i}`] = { version: 1, outcome: "seen", updatedAt: i * 10 };
    }
    oversized["__proto__"] = { version: 1, outcome: "seen", updatedAt: 999999 };
    oversized["bad key"] = { version: 1, outcome: "seen", updatedAt: 999999 };
    const sanitized = sanitizeUserLifecycleState({
      onboarding: { flowVersion: 1, completedVersion: 999, status: "completed", lastStep: "ready" },
      announcements: oversized,
    });
    assert.equal(sanitized.onboarding.completedVersion, 1, "completedVersion must be clamped to flowVersion");
    assert.equal(Object.keys(sanitized.announcements).length, MAX_FEATURE_ANNOUNCEMENT_RECEIPTS);
    assert.equal(Object.hasOwn(sanitized.announcements, "__proto__"), false);
    assert.equal(Object.hasOwn(sanitized.announcements, "bad key"), false);
  });

  test("PBT (500 sequences): settled onboarding never regresses without explicit reset", () => {
    const pick = seeded(20261218);
    for (let run = 0; run < 500; run++) {
      let state: UserLifecycleState = createDefaultUserLifecycleState();
      let settled = false;
      const steps = 1 + pick(18);
      for (let s = 0; s < steps; s++) {
        const doReset = pick(12) === 0;
        const patch: AssistantOnboardingPatch = doReset
          ? { reset: true }
          : {
              ...(pick(2) === 0 ? { status: ASSISTANT_ONBOARDING_STATUSES[pick(ASSISTANT_ONBOARDING_STATUSES.length)]! } : {}),
              ...(pick(2) === 0 ? { lastStep: ASSISTANT_ONBOARDING_STEPS[pick(ASSISTANT_ONBOARDING_STEPS.length)]! } : {}),
              ...(pick(2) === 0 ? { chosenMode: pick(2) === 0 ? "acp" : "model" } : {}),
            };
        const next = applyAssistantOnboardingPatch(state, patch, {
          by: `device-${pick(4)}`,
          now: 1_700_000_000_000 + run * 10_000 + s * 50,
        });
        if (doReset) {
          assert.equal(shouldEnterAssistantOnboarding(next.onboarding), true);
          assert.equal(next.onboarding.completedVersion, 0);
          settled = false;
        } else {
          if (settled) {
            assert.equal(
              shouldEnterAssistantOnboarding(next.onboarding),
              false,
              `run=${run} step=${s}: settled onboarding regressed after patch ${JSON.stringify(patch)}`,
            );
            assert.ok(next.onboarding.completedVersion >= ASSISTANT_ONBOARDING_FLOW_VERSION);
          }
          if (patch.status === "completed" || patch.status === "skipped") {
            assert.equal(shouldEnterAssistantOnboarding(next.onboarding), false);
            settled = true;
          }
        }
        state = next;
      }
    }
  });
});
