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

  it("enforces pure-icon topbar hooks and blocks all external phone-open bypasses across Desktop, H5/Harmony, and Mobile", () => {
    const stageSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PureAssistantStage.tsx"), "utf8");
    const cssSrc = readFileSync(resolve(import.meta.dirname, "../src/styles/assistant-topbar-and-onboarding.css"), "utf8");
    const onbSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantOnboardingModal.tsx"), "utf8");
    const phoneClientSrc = readFileSync(resolve(import.meta.dirname, "../src/lib/assistantPhoneClient.ts"), "utf8");
    const phoneSurfSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantPhoneSurface.tsx"), "utf8");
    const tourSrc = readFileSync(resolve(import.meta.dirname, "../src/components/CompanionPhoneTour.tsx"), "utf8");
    const shellSrc = readFileSync(resolve(import.meta.dirname, "../src/mobile/MobileAppShell.tsx"), "utf8");
    const rnIndexSrc = readFileSync(resolve(import.meta.dirname, "../../mobile/src/app/(tabs)/index.tsx"), "utf8");
    const rnHeaderSrc = readFileSync(resolve(import.meta.dirname, "../../mobile/src/components/MobileDefaultHomeHeader.tsx"), "utf8");
    const rnOnbSrc = readFileSync(resolve(import.meta.dirname, "../../mobile/src/components/MobileAssistantOnboardingModal.tsx"), "utf8");
    const rnHubSrc = readFileSync(resolve(import.meta.dirname, "../../mobile/src/components/experimental/ExperimentalAssistantHub.tsx"), "utf8");

    // 1. Pure-icon hooks + stylesheet import
    assert.ok(stageSrc.includes('data-pure-icon-bar="1"'));
    assert.ok(stageSrc.includes("../styles/assistant-topbar-and-onboarding.css"));
    assert.ok(onbSrc.includes("../styles/assistant-topbar-and-onboarding.css"));
    assert.ok(cssSrc.includes('[data-pure-icon-bar="1"]') && cssSrc.includes("background: transparent"));

    // 2. Single-layer onboarding never chains CompanionTourOffer or auto-launches mobile phone
    assert.equal(onbSrc.includes("setOfferPhone(true)"), false);
    assert.equal(rnOnbSrc.includes("requestPendingMobilePhoneLaunch("), false);

    // 3. Desktop external entries render standalone drawers and NEVER call openPhone/launchPhoneSection externally
    assert.ok(stageSrc.includes("<AssistantStandaloneMemoPanel"));
    assert.ok(stageSrc.includes("<AssistantStandaloneSourcesPanel"));
    assert.ok(stageSrc.includes("<AssistantStandalonePartnersPanel"));
    assert.equal(stageSrc.includes('openPhone("partners")'), false);
    assert.equal(stageSrc.includes('launchPhoneSection("subscriptions"'), false);
    assert.ok(phoneClientSrc.includes("allowAutoExpand: false") && phoneClientSrc.includes("bodyEl.clientWidth"));
    assert.ok(phoneSurfSrc.includes("if (!phone.open || !teaEnabled"));
    assert.ok(tourSrc.includes("else if (assistantPhoneStore.get().open) openPhone(\"messages\")") && !tourSrc.includes('function presentRail() {\n  openPhone("messages")'));

    // 4. H5 Default + Harmony external Memo uses standalone PocketModal, never launchPhoneSection
    assert.ok(shellSrc.includes("mobile-web-standalone-memo-modal"));
    assert.equal(shellSrc.includes('if (isH5WebRuntime()) launchPhoneSection("memo"'), false);

    // 5. Native Mobile external Memo opens MobileStandaloneMemoModal (never MobileAssistantPhoneSheet), fixes label, removes external dressup phone launch
    assert.ok(rnIndexSrc.includes("<MobileStandaloneMemoModal"));
    assert.equal(rnIndexSrc.includes('handleOpenDefaultPhone({ tab: "memo"'), false);
    assert.ok(rnHeaderSrc.includes('accessibilityLabel="备忘录"'));
    assert.equal(rnHubSrc.includes('tab: "dressup"'), false);

    // 6. 17:01 In-phone 4-equal bottom bar, memo icon left of palette (no list row), single-row filter, real native default Appearance, and right-card order
    const navSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PhoneNavigationBar.tsx"), "utf8");
    const hdrSrc = readFileSync(resolve(import.meta.dirname, "../src/components/RadioPhoneHeader.tsx"), "utf8");
    const inboxSrc = readFileSync(resolve(import.meta.dirname, "../src/components/RadioPhoneInbox.tsx"), "utf8");
    const dressSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PhoneDressUpStudio.tsx"), "utf8");
    const stageViewSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PhoneSkinStageView.tsx"), "utf8");
    const inlineWsSrc = readFileSync(resolve(import.meta.dirname, "../src/components/AssistantInlineWorkspace.tsx"), "utf8");
    const rnDirSrc = readFileSync(resolve(import.meta.dirname, "../../mobile/src/components/MobilePhoneDirectoryPane.tsx"), "utf8");
    assert.ok(navSrc.includes('["journal", "动态"') && navSrc.includes('["messages", "消息"') && navSrc.includes('["partners", "伙伴"') && navSrc.includes('["sources", "来源"'));
    assert.ok(rnDirSrc.includes('["messages", "partners", "activity", "sources"]'));
    assert.ok(hdrSrc.indexOf("phone-open-memo-entry") > 0 && hdrSrc.indexOf("phone-open-memo-entry") < hdrSrc.indexOf("assistant-phone-skin-btn"));
    assert.equal(phoneSurfSrc.includes("随手记与笔记"), false);
    assert.ok(inboxSrc.includes("phone-filter-toggle") && !inboxSrc.includes('["updates", "动态"]'));
    assert.equal(dressSrc.includes("startPhoneSkinTryOn(assistantId, effective.id)"), false, "Appearance must NOT auto-start AT-01 try-on on mount");
    assert.ok(stageViewSrc.includes("dressup-skin-standard") && !stageViewSrc.includes("LOOK //") && !stageViewSrc.includes("候选包清单对齐了"));
    assert.ok(inlineWsSrc.indexOf("<CompanionUtilityRows") < inlineWsSrc.indexOf("<BotTeamRosterSection"));
  });
});
