/**
 * T-090 Permanent behavioral regressions for Toast overlay dodging & navigation dismissal:
 * - Transient informational toasts (`info` / `hangup` without action) dismiss immediately on modal
 *   stack changes, phone route transitions, and tab switches so stale status pills never cover
 *   modal/sheet bottom action bars.
 * - System / account / permission / storage-full error toasts (`tone: "error"`), warnings, and
 *   actionable toasts MUST remain visible across navigation.
 * - Whenever any modal or overlay is open, `.toast-viewport` switches to top-overlay placement
 *   (`has-open-overlay`, `top: ...; bottom: auto;`) so even preserved error toasts never occlude
 *   footer CTAs (`取消` / `仅此助理` / `设为默认`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  bindTransientToastNavigationSync,
  dismissTransientToasts,
  modalStackStore,
  overlayStore,
  registerOpenModal,
  subscribeTransientToastDismiss,
  unregisterOpenModal,
} from "../src/lib/overlayStore.ts";
import { openPhone, backInPhone, phoneNavigationStore, resetPhoneNavigation } from "../src/lib/phoneNavigation.ts";
import { assistantPhoneStore, resetAssistantPhoneSession } from "../src/lib/assistantPhoneState.ts";

describe("T-090 Toast overlay dodge & navigation dismissal", () => {
  test("modal stack open/close and in-phone route changes synchronously emit transient toast dismissal", () => {
    let dismissCount = 0;
    const unsub = subscribeTransientToastDismiss(() => {
      dismissCount += 1;
    });
    const unbindNav = bindTransientToastNavigationSync(phoneNavigationStore, assistantPhoneStore);
    try {
      registerOpenModal("pk-modal:test-onboarding");
      assert.equal(dismissCount, 1, "opening a modal must dismiss prior transient toasts");
      registerOpenModal("pk-modal:test-onboarding");
      assert.equal(dismissCount, 1, "re-registering the same top modal must be a no-op");
      unregisterOpenModal("pk-modal:test-onboarding");
      assert.equal(dismissCount, 2, "closing a modal must dismiss stale transient toasts");

      resetPhoneNavigation();
      resetAssistantPhoneSession();
      const beforeDress = dismissCount;
      openPhone("dress");
      assert.ok(dismissCount > beforeDress, "entering phone dress-up must dismiss stale toasts");
      const beforeBack = dismissCount;
      assert.equal(backInPhone(), true);
      assert.ok(dismissCount > beforeBack, "returning from phone dress-up must emit dismiss signal");

      const beforeDirect = dismissCount;
      dismissTransientToasts();
      assert.equal(dismissCount, beforeDirect + 1);
    } finally {
      unbindNav();
      unsub();
      modalStackStore.set({ stack: [] });
      overlayStore.set({ open: 0 });
      resetPhoneNavigation();
      resetAssistantPhoneSession();
    }
  });

  test("ToastProvider preserves error/warning/action toasts, toggles has-open-overlay, and CSS positions top-overlay after mobile media rule", () => {
    const pocketUi = readFileSync(new URL("../src/components/PocketUI.tsx", import.meta.url), "utf8");
    const dressUp = readFileSync(new URL("../src/components/PhoneDressUpStudio.tsx", import.meta.url), "utf8");
    const polishCss = readFileSync(new URL("../src/styles/ui-flagship-polish.css", import.meta.url), "utf8");

    assert.match(
      pocketUi,
      /t\.tone === "error" \|\| t\.tone === "warning" \|\| activeActionRef\.current\?\.toastId === t\.id/,
      "ToastProvider must preserve error, warning, and actionable toasts on transient dismissal",
    );
    assert.match(
      pocketUi,
      /has-open-overlay/,
      "ToastProvider must attach has-open-overlay when modal/overlay is open",
    );
    assert.match(
      pocketUi,
      /data-toast-placement=\{dodgeOverlay \? "top-overlay" : "default"\}/,
      "ToastProvider must expose deterministic top-overlay placement state",
    );

    // DressUp must exit dress route before emitting confirmation toast so the toast renders on messages
    // and then immediately clears if the user re-enters dress-up.
    const applyBlock = dressUp.slice(dressUp.indexOf("const applyAppearance"), dressUp.indexOf("const handleResetFollow"));
    assert.ok(
      applyBlock.indexOf("onDone?.()") > -1 && applyBlock.indexOf("onDone?.()") < applyBlock.indexOf("toast("),
      "PhoneDressUpStudio applyAppearance must call onDone?.() before toast(...)",
    );
    const resetBlock = dressUp.slice(dressUp.indexOf("const handleResetFollow"), dressUp.indexOf("const tabIcon"));
    assert.ok(
      resetBlock.indexOf("onDone?.()") > -1 && resetBlock.indexOf("onDone?.()") < resetBlock.indexOf("toast("),
      "PhoneDressUpStudio handleResetFollow must call onDone?.() before toast(...)",
    );

    // CSS rule must appear AFTER @media (max-width: 640px) and override bottom with top + bottom: auto.
    const mobileIdx = polishCss.indexOf("@media (max-width: 640px)");
    const overlayIdx = polishCss.indexOf(".toast-viewport.pk-toast-hud.has-open-overlay");
    assert.ok(mobileIdx > -1 && overlayIdx > mobileIdx, "has-open-overlay CSS must follow @media (max-width: 640px)");
    const overlayRule = polishCss.slice(overlayIdx, overlayIdx + 600);
    assert.match(overlayRule, /top:\s*calc\(/, "has-open-overlay must anchor toast at top safe area");
    assert.match(overlayRule, /bottom:\s*auto;/, "has-open-overlay must clear bottom positioning");
  });
});
