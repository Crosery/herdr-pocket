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

  test("CSS positions top-overlay toast viewport after mobile media rule", () => {
    const polishCss = readFileSync(new URL("../src/styles/ui-flagship-polish.css", import.meta.url), "utf8");
    // CSS rule must appear AFTER @media (max-width: 640px) and override bottom with top + bottom: auto.
    const mobileIdx = polishCss.indexOf("@media (max-width: 640px)");
    const overlayIdx = polishCss.indexOf(".toast-viewport.pk-toast-hud.has-open-overlay");
    assert.ok(mobileIdx > -1 && overlayIdx > mobileIdx, "has-open-overlay CSS must follow @media (max-width: 640px)");
    const overlayRule = polishCss.slice(overlayIdx, overlayIdx + 600);
    assert.match(overlayRule, /top:\s*calc\(/, "has-open-overlay must anchor toast at top safe area");
    assert.match(overlayRule, /bottom:\s*auto;/, "has-open-overlay must clear bottom positioning");
  });
});
