/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.2` Track 11):
 * Mobile Tea Circle Avatar Live Sync & Deduplication:
 * 1. Pure view-model + live `useSettings` tests for `resolveMobileSyncedTeaSelfAvatar` &
 *    `isSafeMobileTeaAvatarDataUrl` (all 6 built-ins, live DIY rigs + OFF fallback, custom PNG data URLs,
 *    path-traversal defense on `liveAvatarRig.presetId`, and strict XSS rejection)
 * 2. Real React component tree rendering of the REAL compiled `<MobileTeaHouseView />` via
 *    `react-dom/server` (`renderToStaticMarkup`, ZERO `readFileSync("*.tsx")` regexes,
 *    ZERO dynamic `node:fs` evasion):
 *    - Renders real demo `useTeaHouse` state + `useSettings` across:
 *      (a) Built-in `kuro-cat` (verifies `posters/kuro-cat.webp` in header & `tea-account-avatar-picker`,
 *          ZERO `tea-account-avatar-option-*`, ZERO `accessibilityRole="radio"`, ZERO `xiaoyang-color` lock,
 *          and peers render their own avatars via `TEA_PROFILE_AVATAR_OPTIONS`)
 *      (b) Live switch to `shiba-dev` (verifies immediate update to `posters/shiba-dev.webp` + `元气柴犬`)
 *      (c) Live switch to 2.5D DIY rig (`live-rigs/snow-fox/preview.webp` + `动态助理形象`)
 *      (d) Toggling DIY OFF restores preserved `lastBuiltInCompanionId` (`posters/shiba-dev.webp`)
 *      (e) Incoming Friend Confirm Dialog renders peer's own avatar alongside synced self `posters/shiba-dev.webp`
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  registerMobileTeaRenderHooks,
  renderMobileElementToStaticMarkup,
} from "./_teaAvatarRenderHelper.mjs";

registerMobileTeaRenderHooks();

const { TEA_PROFILE_AVATAR_IDS, createDefaultLiveAvatarRig } = await import("@herdr-pocket/protocol");
const { useSettings } = await import("../src/lib/store.ts");
const { setTeaHouseEnabled } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");
const {
  TEA_PROFILE_AVATAR_OPTIONS,
  isSafeMobileTeaAvatarDataUrl,
  resolveMobileSyncedTeaSelfAvatar,
} = await import("../src/lib/teaHouseHelpers.ts");
const { MobileTeaHouseView } = await import("../src/components/MobileTeaHouseView.tsx");

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function renderMobileTeaView(): string {
  return renderMobileElementToStaticMarkup(MobileTeaHouseView, {
    padLeft: 16,
    padRight: 16,
    bottomPad: 24,
    onToast: () => {},
  });
}

describe("P0 Track 11: Mobile Tea Circle Avatar Live Sync & Deduplication", () => {
  test("1. resolveMobileSyncedTeaSelfAvatar follows all 6 built-in companions, live DIY rigs, and custom image data URLs while rejecting XSS URIs", () => {
    for (const id of TEA_PROFILE_AVATAR_IDS) {
      const resolved = resolveMobileSyncedTeaSelfAvatar({
        companionId: id,
        lastBuiltInCompanionId: "xiaoyang-color",
        liveAvatarDiyEnabled: false,
        liveAvatarRig: null,
      });
      assert.equal(resolved.sourceKind, "official");
      assert.equal(resolved.avatarId, id);
      assert.equal(resolved.builtInId, id);
      assert.ok(resolved.label.length > 0);
    }

    const customResolved = resolveMobileSyncedTeaSelfAvatar({
      companionId: "fox-architect",
      lastBuiltInCompanionId: "fox-architect",
      customAvatarDataUrl: VALID_PNG_DATA_URL,
    });
    assert.equal(customResolved.sourceKind, "custom");
    assert.equal(customResolved.customDataUrl, VALID_PNG_DATA_URL);
    assert.equal(customResolved.builtInId, "fox-architect");

    for (const unsafe of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "https://evil.example/avatar.png",
      "",
    ]) {
      assert.equal(isSafeMobileTeaAvatarDataUrl(unsafe), false, `Expected unsafe URI rejected: ${unsafe}`);
      const guarded = resolveMobileSyncedTeaSelfAvatar({
        companionId: "panda-ops",
        lastBuiltInCompanionId: "panda-ops",
        customAvatarDataUrl: unsafe,
      });
      assert.equal(guarded.sourceKind, "official");
      assert.equal(guarded.avatarId, "panda-ops");
      assert.equal(guarded.customDataUrl, undefined);
    }

    // [P1-1] Path-traversal defense: untrusted liveAvatarRig.presetId MUST fall back to allowlisted cloud-lamb
    const baseRig = createDefaultLiveAvatarRig("snow-fox");
    for (const traversalPreset of ["../../evil/path", "../etc/passwd", "foo/bar", "__proto__"]) {
      const safeLive = resolveMobileSyncedTeaSelfAvatar({
        companionId: baseRig.id,
        lastBuiltInCompanionId: "kuro-cat",
        liveAvatarDiyEnabled: true,
        liveAvatarRig: {
          ...baseRig,
          presetId: traversalPreset as typeof baseRig.presetId,
        },
      });
      assert.equal(safeLive.sourceKind, "live-diy");
      assert.equal(safeLive.liveAssetPath, "live-rigs/cloud-lamb/preview.webp");
      assert.equal(safeLive.liveAssetPath?.includes(".."), false);
    }

    assert.deepEqual(
      TEA_PROFILE_AVATAR_OPTIONS.map((o) => o.id),
      [...TEA_PROFILE_AVATAR_IDS],
    );
  });

  test("2. Real rendered <MobileTeaHouseView /> live-syncs built-in & DIY assistant avatars, removes 6-animal radio grid, and isolates peer avatars", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_mobile_t11_render",
      deviceName: "QA iPhone",
      companionId: "kuro-cat",
      liveAvatarDiyEnabled: false,
      liveAvatarRig: null,
    });

    await setTeaHouseEnabled(true);
    const ok = await useTeaHouse.getState().ensureInitialized();
    assert.equal(ok, true);

    // (a) Initial render with companionId = kuro-cat (NEVER hardcoded xiaoyang-color!)
    const htmlKuro = renderMobileTeaView();
    assert.ok(htmlKuro.includes('data-testid="tea-account-avatar-picker"'), "Synced avatar row must keep testID");
    assert.ok(htmlKuro.includes("已同步私人助理头像"));
    assert.ok(htmlKuro.includes("值守黑猫"));
    assert.ok(htmlKuro.includes("posters/kuro-cat.webp"), "Self avatar image must resolve to kuro-cat.webp");
    assert.ok(htmlKuro.includes("名片资料各端自动同步，头像与私人助理保持一致"));
    assert.equal(htmlKuro.includes("茶话会名片独立于助理设置"), false);
    assert.equal(htmlKuro.includes("tea-account-avatar-option-"), false, "Must render ZERO 6-animal radio options");
    assert.equal(htmlKuro.includes('data-a11y-role="radio"'), false, "Must render ZERO radio avatar selectors");
    // Peer rows still render each peer's own built-in avatar via TEA_PROFILE_AVATAR_OPTIONS
    assert.ok(htmlKuro.includes("posters/fox-architect.webp"), "Peer fox-architect avatar must still render");
    assert.ok(htmlKuro.includes("posters/shiba-dev.webp"), "Peer shiba-dev avatar must still render");
    assert.ok(htmlKuro.includes("posters/panda-ops.webp"), "Peer panda-ops avatar must still render");

    // Extract the exact account card slice to verify self avatar inside account card is kuro-cat (not xiaoyang-color)
    const accountIdx = htmlKuro.indexOf('data-testid="tea-card-account"');
    const dmIdx = htmlKuro.indexOf('data-testid="tea-card-dm"');
    assert.ok(accountIdx >= 0 && dmIdx > accountIdx);
    const accountSliceKuro = htmlKuro.slice(accountIdx, dmIdx);
    assert.ok(accountSliceKuro.includes("posters/kuro-cat.webp"));
    assert.equal(accountSliceKuro.includes("color-xiaoyang/default.webp"), false);

    // (b) Live switch assistant avatar to shiba-dev -> rendered <MobileTeaHouseView /> updates immediately
    useSettings.getState().set({ companionId: "shiba-dev" });
    const htmlShiba = renderMobileTeaView();
    const accountSliceShiba = htmlShiba.slice(
      htmlShiba.indexOf('data-testid="tea-card-account"'),
      htmlShiba.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceShiba.includes("posters/shiba-dev.webp"));
    assert.ok(accountSliceShiba.includes("元气柴犬"));
    assert.equal(accountSliceShiba.includes("posters/kuro-cat.webp"), false);

    // (c) Live switch to 2.5D DIY rig -> rendered <MobileTeaHouseView /> shows live rig preview
    const rig = createDefaultLiveAvatarRig("snow-fox");
    useSettings.getState().set({
      liveAvatarDiyEnabled: true,
      liveAvatarRig: rig,
      companionId: rig.id,
    });
    const htmlLive = renderMobileTeaView();
    const accountSliceLive = htmlLive.slice(
      htmlLive.indexOf('data-testid="tea-card-account"'),
      htmlLive.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceLive.includes("live-rigs/snow-fox/preview.webp"));
    assert.ok(accountSliceLive.includes("动态助理形象"));

    // (d) Turning Live DIY OFF restores preserved lastBuiltInCompanionId (shiba-dev, not xiaoyang-color)
    useSettings.getState().set({ liveAvatarDiyEnabled: false });
    const htmlRestored = renderMobileTeaView();
    const accountSliceRestored = htmlRestored.slice(
      htmlRestored.indexOf('data-testid="tea-card-account"'),
      htmlRestored.indexOf('data-testid="tea-card-dm"'),
    );
    assert.ok(accountSliceRestored.includes("posters/shiba-dev.webp"));
    assert.equal(accountSliceRestored.includes("color-xiaoyang/default.webp"), false);

    // (e) Incoming Friend Confirm Dialog renders both inviting peer avatar AND synced self shiba-dev avatar
    await useTeaHouse.getState().previewDemoIncomingInvite();
    const htmlConfirm = renderMobileTeaView();
    const modalIdx = htmlConfirm.indexOf('data-rn-modal="true"');
    assert.ok(modalIdx >= 0, "Friend confirmation modal must render when pendingInvitePreview is active");
    const confirmSlice = htmlConfirm.slice(modalIdx);
    assert.ok(confirmSlice.includes("星野 · 团子"));
    assert.ok(confirmSlice.includes("posters/shiba-dev.webp"), "Confirm dialog must display synced self shiba-dev avatar");
    assert.ok(confirmSlice.includes("posters/kuro-cat.webp"), "Confirm dialog must preserve inviting peer avatar");

    useTeaHouse.getState().dismissPendingInvite();
    await setTeaHouseEnabled(false);
    useTeaHouse.getState().reset();
  });
});
