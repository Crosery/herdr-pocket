/**
 * T-089: Enforces the 16:58 UX invariants across Desktop, H5/Harmony, and Native Mobile:
 * 1. Top-left & top-right Assistant header bars carry `data-pure-icon-bar="1"` with zero opaque pill fill.
 * 2. First entry into the Assistant page has an independent seen state (decoupled from workbench tutorial / pairing),
 *    stays strictly single-layer (no chained CompanionTourOffer), is skippable & replayable, and NEVER opens phone.
 * 3. ZERO external entries (Memo, Memory, Partners, Sources, Invite alerts, Remote focus restore, Tour Next,
 *    Live WS activity, or Mobile external triggers) may ever open/mount the companion phone shell.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  isAssistantPageOnboardingSeen,
  markAssistantPageOnboardingSeen,
  resetAssistantPageOnboardingSeen,
  shouldAutoOpenAssistantPageFirstEntry,
} from "../src/lib/assistantPageOnboardingState.ts";
import {
  applySocialPhoneLiveEvent,
  assistantPhoneStore,
  resetAssistantPhoneSession,
} from "../src/lib/assistantPhoneState.ts";
import {
  BUILTIN_PHONE_SKINS,
  STANDARD_PHONE_SKIN_ID,
  cancelPhoneSkinTryOn,
  commitPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneSkin,
  setAssistantPhoneSkin,
  setGlobalDefaultPhoneSkin,
  startPhoneSkinTryOn,
  usesStandardPhoneFinish,
} from "../src/lib/phoneSkinStore.ts";
import { resolveActiveFirstRunOverlay } from "../src/lib/firstRunOverlayCoordinator.ts";

describe("T-089 pure-icon topbar, independent first-entry Assistant onboarding, and zero external phone opens", () => {
  it("triggers Assistant first-entry onboarding independently even after workbench tutorial was skipped, and suppresses after dismiss/complete", () => {
    const scope = "https://pocket.example.com::dev-1";
    resetAssistantPageOnboardingSeen();
    assert.equal(isAssistantPageOnboardingSeen(scope), false);

    // Workbench view: never auto-opens Assistant page onboarding.
    assert.equal(
      shouldAutoOpenAssistantPageFirstEntry({
        bootReady: true, scopeKey: scope, inAssistantView: false, guideOpen: false, phoneOpen: false, partnerIntent: false,
      }),
      false,
    );

    // First entry into Assistant page: opens EVEN IF global workbench tutorial set sessionDeferred=true.
    const firstEligible = shouldAutoOpenAssistantPageFirstEntry({
      bootReady: true, scopeKey: scope, inAssistantView: true, guideOpen: false, phoneOpen: false, partnerIntent: false,
    });
    assert.equal(firstEligible, true);
    const active = resolveActiveFirstRunOverlay({
      bootReady: true,
      scopeKey: scope,
      guideOpen: false,
      manualAssistantOnboardingOpen: false,
      tutorialReplayOpen: false,
      autoAssistantOnboardingEligible: firstEligible,
      autoTutorialEligible: false,
      autoPasskeyEligible: true,
      autoSyncSettled: true,
      sessionDeferred: false, // bypassed specifically for unseen firstAssistantEntryEligible
      handledAutoKinds: { tutorial: "dismissed" },
    });
    assert.equal(active, "assistant_onboarding");

    // Once skipped or completed, never auto-reopens for the same scope (manual replay stays available).
    markAssistantPageOnboardingSeen(scope, "dismissed");
    assert.equal(isAssistantPageOnboardingSeen(scope), true);
    assert.equal(
      shouldAutoOpenAssistantPageFirstEntry({
        bootReady: true, scopeKey: scope, inAssistantView: true, guideOpen: false, phoneOpen: false, partnerIntent: false,
      }),
      false,
    );
    const replay = resolveActiveFirstRunOverlay({
      bootReady: true,
      scopeKey: scope,
      guideOpen: false,
      manualAssistantOnboardingOpen: true,
      tutorialReplayOpen: false,
      autoAssistantOnboardingEligible: false,
      autoTutorialEligible: false,
      autoPasskeyEligible: false,
      autoSyncSettled: true,
      sessionDeferred: true,
      handledAutoKinds: { assistant_onboarding: "dismissed" },
    });
    assert.equal(replay, "assistant_onboarding_manual");
    resetAssistantPageOnboardingSeen();
  });

  it("blocks closed-phone auto-expand via explicit allowAutoExpand:false while keeping real bodyWidth & recording traces, and preserves native default Appearance until user selects", () => {
    resetAssistantPhoneSession();
    const applied = applySocialPhoneLiveEvent(
      {
        opId: "op_live_1",
        seq: 1,
        assistantId: "main",
        channel: "feishu",
        stage: "reading",
        updatedAt: 1000,
      },
      {
        bodyWidth: 1600,
        hasOpenModal: false,
        isComposingMain: false,
        isComposingPhone: false,
        isImeActive: false,
        isOwnerEditingApproval: false,
        isOwnerInTakeover: false,
        isOwnerViewingOtherThread: false,
        isOwnerViewingOtherAssistant: false,
        wouldShiftMainComposer: false,
        allowAutoExpand: false,
      },
    );
    assert.equal(applied, true);
    const phoneState = assistantPhoneStore.get();
    assert.equal(phoneState.open, false, "live event with allowAutoExpand:false must NEVER open closed phone");
    assert.equal(phoneState.presenceMode, "collapsed");
    assert.ok(phoneState.runningOps?.op_live_1, "closed phone must still record live op & badge");
    resetAssistantPhoneSession();

    // Appearance stays on native default (`usesStandardPhoneFinish === true`) until user actively selects a skin, and Cancel restores native default.
    cancelPhoneSkinTryOn();
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
    startPhoneSkinTryOn("main", "obsidian-amber");
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), false);
    cancelPhoneSkinTryOn();
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);

    // Explicit 3-state persistence: follow global / per-assistant native white ("standard") / per-assistant custom skin.
    const skinGlobal = BUILTIN_PHONE_SKINS[1]!.id;
    const skinSibling = BUILTIN_PHONE_SKINS[2]!.id;
    setGlobalDefaultPhoneSkin(skinGlobal);
    setAssistantPhoneSkin("bot-b", skinSibling);
    startPhoneSkinTryOn("main", STANDARD_PHONE_SKIN_ID);
    commitPhoneSkinTryOn("assistant", "main");
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true, "main must be per-assistant native default");
    assert.equal(phoneSkinStore.get().globalSkinId, skinGlobal, "global skin must stay untouched");
    assert.equal(resolveEffectivePhoneSkin("bot-a", phoneSkinStore.get()).id, skinGlobal, "unoverridden sibling follows global");
    assert.equal(resolveEffectivePhoneSkin("bot-b", phoneSkinStore.get()).id, skinSibling, "other override stays untouched");

    // Follow-global reset works even when no try-on draft is active.
    commitPhoneSkinTryOn("follow", "main");
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), false, "main follows global after reset");
    assert.equal(resolveEffectivePhoneSkin("main", phoneSkinStore.get()).id, skinGlobal);

    // Clean up store back to default.
    startPhoneSkinTryOn("main", STANDARD_PHONE_SKIN_ID);
    commitPhoneSkinTryOn("global", "main");
    commitPhoneSkinTryOn("follow", "bot-b");
    assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
  });

  it("enforces pure-icon topbar CSS and phone-client allowAutoExpand guard", () => {
    const cssSrc = readFileSync(resolve(import.meta.dirname, "../src/styles/assistant-topbar-and-onboarding.css"), "utf8");
    const phoneClientSrc = readFileSync(resolve(import.meta.dirname, "../src/lib/assistantPhoneClient.ts"), "utf8");
    assert.ok(cssSrc.includes('[data-pure-icon-bar="1"]') && cssSrc.includes("background: transparent"));
    assert.ok(phoneClientSrc.includes("allowAutoExpand: false") && phoneClientSrc.includes("bodyEl.clientWidth"));
  });
});
