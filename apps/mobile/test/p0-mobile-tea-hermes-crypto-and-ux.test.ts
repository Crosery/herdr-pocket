/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.4` Track 4):
 * Mobile Tea House Real-Device Hermes CSPRNG Fix (`expo-crypto`) & Conversation-First UX Overhaul.
 *
 * 1. Real Hermes runtime simulation (`globalThis.crypto` shadowed to `undefined`):
 *    - Verifies `apps/mobile/src/lib/teaHouse.ts` and `apps/mobile/src/app/_layout.tsx` load
 *      `cryptoPolyfill` strictly as their first side-effect import BEFORE `@herdr-pocket/protocol`.
 *    - Injects a real OS-CSPRNG-backed `expo-crypto` provider, runs `installMobileCryptoPolyfill()`,
 *      and executes the FULL real `TeaHouseEngine` cryptographic lifecycle (Ed25519 + X25519 identity
 *      keygen, PBKDF2-HMAC-SHA256 + AES-256-GCM vault seal/unseal, ephemeral `#k=` invite link
 *      generation & single-use accept, 1v1 DM & Group Sender-Key encrypt/decrypt) proving ZERO
 *      `crypto.getRandomValues is unavailable` errors.
 *    - Adversarial fail-closed verification: when `globalThis.crypto` AND native CSPRNG are absent
 *      or throwing, `installMobileCryptoPolyfill()` and `useTeaHouse.ensureInitialized()` MUST fail
 *      closed with explicit errors and invoke `Math.random()` ZERO times.
 * 2. Real compiled `<ThemeRoot><MobileTeaHouseView /></ThemeRoot>` rendering (Light & Dark themes):
 *    - When `ready && !vaultLocked`: compact top identity bar (`~60px`, avatar + E2EE online dot +
 *      `+ 加好友` + `名片 / 同步`) appears above immediately-visible `茶友私聊` and `茶桌群聊`
 *      (`+ 新建茶桌群`), while the `我的账号` editor body is collapsed by default, with ZERO red
 *      `crypto.getRandomValues` error banner.
 *    - Real click on `名片 / 同步` (`tea-account-toggle-btn`) expands `tea-account-editor-body`
 *      and a second click collapses it back (bidirectional 1-click toggle).
 *    - Real `vaultLocked === true` state automatically expands unlock/init guidance (both empty-shell
 *      one-click init and populated-vault inline sync-key unlock).
 *    - Real in-room E2EE chat view renders crisp Light/Dark bubbles, `小羊代问` assistant-consult
 *      badge, 1-tap `一键分享` / `扫码入座` actions, and 1-click return to roster.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  clearRouterPushes,
  clearSharedPayloads,
  clickRenderedLabel,
  clickRenderedTestId,
  createOsCsprngProvider,
  getLoadedModuleTrace,
  getRouterPushes,
  getSharedPayloads,
  getTopLevelImportSpecifiers,
  registerMobileTeaHermesHooks,
  renderThemedMobileTeaHouse,
  setHermesNativeCryptoProviders,
  withShadowedGlobalCrypto,
} from "./_teaHermesRenderHelper.mjs";

registerMobileTeaHermesHooks();

// Dynamically boot `teaHouse.ts` while `globalThis.crypto` is shadowed to `undefined` (exact Hermes
// boot condition) to prove the side-effect import `import "./cryptoPolyfill"` installs WebCrypto
// BEFORE `@herdr-pocket/protocol` loads.
const bootObservation = await withShadowedGlobalCrypto(async () => {
  const hadCryptoBefore = typeof globalThis.crypto?.getRandomValues === "function";
  const teaHouseMod = await import("../src/lib/teaHouse.ts");
  const hasCryptoAfter = typeof globalThis.crypto?.getRandomValues === "function";
  const probe = new Uint8Array(32);
  if (hasCryptoAfter) {
    globalThis.crypto.getRandomValues(probe);
  }
  return { hadCryptoBefore, hasCryptoAfter, probeNonZero: probe.some((b) => b !== 0), teaHouseMod };
});

const cryptoPolyfillMod = await import("../src/lib/cryptoPolyfill.ts");
const protocolMod = await import("@herdr-pocket/protocol");
const { useSettings } = await import("../src/lib/store.ts");
const { setTeaHouseEnabled, useAssistant } = await import("../src/lib/assistant.ts");
const {
  TEA_CARD_TEST_IDS,
  TEA_UX_TEST_IDS,
  shouldExpandTeaAccountPanel,
} = await import("../src/lib/teaHouseHelpers.ts");
const { ThemeRoot } = await import("../src/theme/theme.tsx");
const { MobileTeaHouseView } = await import("../src/components/MobileTeaHouseView.tsx");

const { installMobileCryptoPolyfill, MOBILE_CRYPTO_MAX_CHUNK_BYTES } = cryptoPolyfillMod;
const { useTeaHouse } = bootObservation.teaHouseMod;
const {
  TEA_DEFAULT_ACCOUNT_ID,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  openTeaDeviceVault,
  parseTeaInviteLink,
  sealTeaDeviceVault,
  teaRandomBytes,
} = protocolMod;

function renderMobileTea(themeMode: "light" | "dark"): string {
  useSettings.getState().set({ themeMode });
  return renderThemedMobileTeaHouse(ThemeRoot, MobileTeaHouseView, {
    padLeft: 16,
    padRight: 16,
    bottomPad: 24,
    onToast: () => {},
  });
}

describe("P0 Track 4: Mobile Tea House Hermes CSPRNG Polyfill & Conversation-First UX", () => {
  test("1. Boot order: _layout.tsx & teaHouse.ts load cryptoPolyfill FIRST and auto-install CSPRNG on Hermes before @herdr-pocket/protocol", () => {
    assert.equal(bootObservation.hadCryptoBefore, false, "Hermes boot test must start with crypto absent");
    assert.equal(bootObservation.hasCryptoAfter, true, "Importing teaHouse.ts must auto-install crypto.getRandomValues");
    assert.equal(bootObservation.probeNonZero, true, "Auto-installed CSPRNG must fill non-zero random bytes");

    // Verify runtime ESM load trace shows cryptoPolyfill evaluated strictly before @herdr-pocket/protocol
    const trace = getLoadedModuleTrace();
    const polyfillIdx = trace.findIndex((u) => u.includes("cryptoPolyfill.ts"));
    const protoIdx = trace.findIndex((u) => u.includes("packages/protocol/src/index.ts"));
    assert.ok(polyfillIdx >= 0, "Expected cryptoPolyfill.ts in module load trace");
    assert.ok(protoIdx >= 0, "Expected @herdr-pocket/protocol in module load trace");
    assert.ok(polyfillIdx < protoIdx, "cryptoPolyfill.ts MUST load strictly before @herdr-pocket/protocol");

    // Verify TypeScript AST first top-level import in both entry points
    const layoutImports = getTopLevelImportSpecifiers("src/app/_layout.tsx");
    assert.equal(layoutImports[0], "../lib/cryptoPolyfill", "_layout.tsx first import must be ../lib/cryptoPolyfill");

    const teaHouseImports = getTopLevelImportSpecifiers("src/lib/teaHouse.ts");
    assert.equal(teaHouseImports[0], "./cryptoPolyfill", "teaHouse.ts first import must be ./cryptoPolyfill");
    const teaProtoImportIdx = teaHouseImports.indexOf("@herdr-pocket/protocol");
    assert.ok(teaProtoImportIdx > 0, "teaHouse.ts must import @herdr-pocket/protocol after ./cryptoPolyfill");
  });

  test("2. Full real TeaHouseEngine E2EE lifecycle executes cleanly under shadowed Hermes globalThis.crypto = undefined", async () => {
    await withShadowedGlobalCrypto(async () => {
      assert.equal(globalThis.crypto, undefined);

      // (a) Primary first-party PocketNative.randomBytes path (zero extra npm deps)
      const { provider, stats } = createOsCsprngProvider({
        mode: "pocket-native",
        includeRandomUUID: false,
      });
      setHermesNativeCryptoProviders({ PocketNative: provider, ExpoCrypto: null });

      const res = installMobileCryptoPolyfill();
      assert.deepEqual(res, { installed: true, source: "pocket-native" });
      const installedCrypto = (globalThis as unknown as { crypto?: Crypto }).crypto;
      assert.equal(typeof installedCrypto?.getRandomValues, "function");
      assert.equal(typeof installedCrypto?.randomUUID, "function");

      // Idempotent second call detects already-installed WebCrypto
      const second = installMobileCryptoPolyfill();
      assert.deepEqual(second, { installed: false, source: "existing" });

      // (b) Optional ExpoCrypto.getRandomValues path on a separate target also works cleanly
      const expoTarget: Record<string, unknown> = {};
      const expoSim = createOsCsprngProvider({ mode: "expo-crypto", includeRandomUUID: true });
      const expoRes = installMobileCryptoPolyfill({ target: expoTarget, provider: expoSim.provider });
      assert.deepEqual(expoRes, { installed: true, source: "expo-crypto" });
      const expoProbe = new Uint8Array(32);
      (expoTarget.crypto as Crypto).getRandomValues(expoProbe);
      assert.equal(expoProbe.some((b) => b !== 0), true);
      assert.equal(expoSim.stats.calls, 1);

      // RFC 4122 v4 UUID fallback derived purely from OS CSPRNG randomBytes
      const uuidA = installedCrypto!.randomUUID();
      const uuidB = installedCrypto!.randomUUID();
      assert.match(uuidA, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.notEqual(uuidA, uuidB);

      // Direct cryptographic primitives: Ed25519+X25519 keygen & PBKDF2+AES-256-GCM vault round-trip
      const syncKey = generateTeaVaultSyncKey();
      assert.ok(syncKey.length >= 43);
      const idKeys = generateTeaIdentityKeys();
      assert.ok(idKeys.signPublicKey.length > 20);
      assert.ok(idKeys.dhPublicKey.length > 20);

      const sealed = await sealTeaDeviceVault(syncKey, TEA_DEFAULT_ACCOUNT_ID, idKeys, 1);
      const opened = await openTeaDeviceVault(syncKey, TEA_DEFAULT_ACCOUNT_ID, sealed);
      assert.ok(opened, "openTeaDeviceVault must decrypt sealed vault");
      assert.equal(opened.identityId, idKeys.identityId);
      assert.equal(opened.signPrivateKey, idKeys.signPrivateKey);
      assert.equal(opened.dhPrivateKey, idKeys.dhPrivateKey);

      // Full TeaHouseEngine store lifecycle under shadowed Hermes WebCrypto
      useTeaHouse.getState().reset();
      useSettings.getState().set({
        server: "mock://demo",
        deviceId: "dev_hermes_ios_e2ee",
        deviceName: "Hermes iPhone",
        companionId: "fox-architect",
      });
      await setTeaHouseEnabled(true);

      const initOk = await useTeaHouse.getState().ensureInitialized();
      assert.equal(initOk, true, "ensureInitialized must succeed under Hermes polyfill");
      assert.equal(useTeaHouse.getState().ready, true);
      assert.equal(useTeaHouse.getState().error, null);
      assert.ok(useTeaHouse.getState().identity?.fingerprint);

      // Create & parse ephemeral invite link
      const invite = await useTeaHouse.getState().createInvite("dm");
      const parsed = parseTeaInviteLink(invite.url);
      assert.equal(parsed?.token, invite.invite.token);
      assert.equal(parsed?.handshakeKey, invite.handshakeKey);

      // Accept incoming invite + send encrypted DM + create encrypted Group + send group message
      const incoming = await useTeaHouse.getState().previewDemoIncomingInvite();
      assert.equal(incoming.preview.creator.displayName, "星野 · 团子");
      const accepted = await useTeaHouse.getState().acceptPendingInvite();
      const sentDm = await useTeaHouse.getState().sendMessage(accepted.room.id, "Hermes 真机密文连通验证");
      assert.equal(sentDm.verified, true);
      assert.equal(sentDm.text, "Hermes 真机密文连通验证");

      const group = await useTeaHouse.getState().createGroup("Hermes 茶桌", [accepted.peer.identityId]);
      const sentGrp = await useTeaHouse.getState().sendMessage(group.id, "群聊端到端密钥验证");
      assert.equal(sentGrp.verified, true);
      assert.equal(sentGrp.text, "群聊端到端密钥验证");

      // Confirm OS CSPRNG provider actually served real cryptographic entropy
      assert.ok(stats.calls >= 10, `Expected real CSPRNG calls >= 10, got ${stats.calls}`);
      assert.ok(stats.totalBytes >= 256, `Expected real CSPRNG entropy >= 256 bytes, got ${stats.totalBytes}`);

      await setTeaHouseEnabled(false);
      useTeaHouse.getState().reset();
    });
  });

  test("3. Strict fail-closed security: missing/broken CSPRNG throws explicitly, NEVER calls Math.random(), and enforces WebCrypto input guards", async () => {
    const origMathRandom = Math.random;
    let mathRandomCalls = 0;
    Math.random = () => {
      mathRandomCalls += 1;
      throw new Error("SECURITY VIOLATION: Math.random() must NEVER be called by cryptoPolyfill");
    };

    try {
      await withShadowedGlobalCrypto(async () => {
        setHermesNativeCryptoProviders(null);

        // Missing provider -> strict fail-closed error, crypto stays absent
        assert.throws(
          () => installMobileCryptoPolyfill({ provider: null }),
          /unavailable|refusing insecure fallback/i,
        );
        assert.throws(
          () => installMobileCryptoPolyfill({ provider: {} }),
          /unavailable|refusing insecure fallback/i,
        );
        assert.throws(
          () => installMobileCryptoPolyfill(),
          /unavailable|refusing insecure fallback/i,
        );
        assert.equal(globalThis.crypto, undefined);
        assert.throws(() => teaRandomBytes(32), /crypto\.getRandomValues.*unavailable/i);

        // Store ensureInitialized also fails closed cleanly without calling Math.random()
        useTeaHouse.getState().reset();
        useSettings.getState().set({ server: "mock://demo", deviceId: "dev_hermes_fail_closed" });
        await setTeaHouseEnabled(true);
        const ok = await useTeaHouse.getState().ensureInitialized();
        assert.equal(ok, false);
        assert.equal(useTeaHouse.getState().ready, false);
        assert.match(useTeaHouse.getState().error ?? "", /unavailable|refusing insecure fallback/i);
        await setTeaHouseEnabled(false);
        useTeaHouse.getState().reset();

        // Throwing native CSPRNG propagates error fail-closed (never degrades to Math.random)
        const brokenTarget: Record<string, unknown> = {};
        installMobileCryptoPolyfill({
          target: brokenTarget,
          provider: {
            randomBytes() {
              throw new Error("OS SecRandomCopyBytes error -50");
            },
          },
        });
        const brokenCrypto = brokenTarget.crypto as Crypto;
        assert.throws(() => brokenCrypto.getRandomValues(new Uint8Array(16)), /SecRandomCopyBytes/);

        // Short native CSPRNG return fails closed instead of leaving trailing zero bytes
        const shortTarget: Record<string, unknown> = {};
        installMobileCryptoPolyfill({
          target: shortTarget,
          provider: {
            randomBytes() {
              return new Uint8Array(4);
            },
          },
        });
        assert.throws(
          () => (shortTarget.crypto as Crypto).getRandomValues(new Uint8Array(32)),
          /invalid byte length/i,
        );

        // Partial existing crypto object (no getRandomValues) gets patched cleanly & enforces guards
        const { provider } = createOsCsprngProvider({ mode: "pocket-native" });
        const partialTarget: Record<string, unknown> = { crypto: { existingMarker: true } };
        const patchRes = installMobileCryptoPolyfill({ target: partialTarget, provider });
        assert.deepEqual(patchRes, { installed: true, source: "pocket-native" });
        const patchedCrypto = partialTarget.crypto as Crypto & { existingMarker?: boolean };
        assert.equal(patchedCrypto.existingMarker, true);

        // Non-zero byteOffset subarray fills only the subarray slice without corrupting neighbors
        const backing = new Uint8Array(48);
        const slice = backing.subarray(16, 32);
        patchedCrypto.getRandomValues(slice);
        assert.equal(backing.subarray(0, 16).every((b) => b === 0), true);
        assert.equal(backing.subarray(32, 48).every((b) => b === 0), true);
        assert.equal(slice.some((b) => b !== 0), true);

        // Zero-length buffer succeeds cleanly; floats / DataView / oversized chunk reject
        const rawGetRandomValues = patchedCrypto.getRandomValues as unknown as (v: unknown) => unknown;
        assert.equal(patchedCrypto.getRandomValues(new Uint8Array(0)).byteLength, 0);
        assert.throws(() => rawGetRandomValues(new Float32Array(4)), TypeError);
        assert.throws(() => rawGetRandomValues(new DataView(new ArrayBuffer(8))), TypeError);
        assert.throws(
          () => patchedCrypto.getRandomValues(new Uint8Array(MOBILE_CRYPTO_MAX_CHUNK_BYTES + 1)),
          RangeError,
        );
      });

      assert.equal(mathRandomCalls, 0, "Math.random() must be invoked ZERO times");
    } finally {
      Math.random = origMathRandom;
      setHermesNativeCryptoProviders({
        PocketNative: createOsCsprngProvider({ mode: "pocket-native" }).provider,
        ExpoCrypto: null,
      });
    }
  });

  test("4. shouldExpandTeaAccountPanel collapses by default when ready && !vaultLocked and auto-expands on vaultLocked", () => {
    assert.equal(shouldExpandTeaAccountPanel({ ready: true, vaultLocked: false, userExpanded: false }), false);
    assert.equal(shouldExpandTeaAccountPanel({ ready: true, vaultLocked: false, userExpanded: true }), true);
    assert.equal(shouldExpandTeaAccountPanel({ ready: false, vaultLocked: true, userExpanded: false }), true);
    assert.equal(shouldExpandTeaAccountPanel({ ready: true, vaultLocked: true, userExpanded: false }), true);
    assert.equal(shouldExpandTeaAccountPanel({ ready: false, vaultLocked: false, userExpanded: false }), false);
    assert.equal(shouldExpandTeaAccountPanel({ ready: false, vaultLocked: false, userExpanded: true }), true);
  });

  test("5. Real compiled <MobileTeaHouseView /> (Light & Dark): conversation-first above-the-fold layout, collapsed account editor, zero red crypto error", async () => {
    await withShadowedGlobalCrypto(async () => {
      const { provider } = createOsCsprngProvider({ mode: "pocket-native" });
      setHermesNativeCryptoProviders({ PocketNative: provider, ExpoCrypto: null });
      installMobileCryptoPolyfill();

      useTeaHouse.getState().reset();
      useSettings.getState().set({
        server: "mock://demo",
        deviceId: "dev_hermes_ux_first_screen",
        deviceName: "测试手机",
        companionId: "shiba-dev",
        liveAvatarDiyEnabled: false,
        themeMode: "light",
      });
      await setTeaHouseEnabled(true);
      assert.equal(await useTeaHouse.getState().ensureInitialized(), true);
      assert.equal(useTeaHouse.getState().error, null);

      const lightHtml = renderMobileTea("light");
      const darkHtml = renderMobileTea("dark");

      for (const [label, html] of [
        ["Light", lightHtml],
        ["Dark", darkHtml],
      ] as const) {
        // ZERO crypto.getRandomValues red error banner
        assert.equal(html.includes("crypto.getRandomValues"), false, `${label}: must not render crypto error`);
        assert.equal(html.includes("重试连接"), false, `${label}: must not render transport error retry banner`);

        // Compact top identity bar with online dot + quick actions
        assert.ok(html.includes(`data-testid="${TEA_CARD_TEST_IDS.account}"`), `${label}: missing account header`);
        assert.ok(html.includes(`data-testid="${TEA_UX_TEST_IDS.identityOnlineDot}"`), `${label}: missing online dot`);
        assert.ok(html.includes(`data-testid="${TEA_UX_TEST_IDS.quickAddFriend}"`), `${label}: missing + 加好友`);
        assert.ok(html.includes("+ 加好友"), `${label}: missing + 加好友 text`);
        assert.ok(html.includes(`data-testid="${TEA_UX_TEST_IDS.accountToggle}"`), `${label}: missing 名片 / 同步`);
        assert.ok(html.includes("名片 / 同步"), `${label}: missing 名片 / 同步 text`);
        assert.ok(html.includes('data-a11y-expanded="false"'), `${label}: toggle must report collapsed state`);

        // Heavy profile editor is collapsed by default when ready && !vaultLocked
        assert.equal(
          html.includes(`data-testid="${TEA_UX_TEST_IDS.accountEditorBody}"`),
          false,
          `${label}: account editor body must be collapsed by default`,
        );
        assert.equal(
          html.includes('data-testid="tea-account-display-name-input"'),
          false,
          `${label}: display name form input must not occupy first screen when collapsed`,
        );
        assert.equal(
          html.includes('data-testid="tea-account-save-btn"'),
          false,
          `${label}: save profile button must not occupy first screen when collapsed`,
        );

        // First-screen conversations immediately visible right below compact identity bar
        const accountIdx = html.indexOf(`data-testid="${TEA_CARD_TEST_IDS.account}"`);
        const dmIdx = html.indexOf(`data-testid="${TEA_CARD_TEST_IDS.dm}"`);
        const groupIdx = html.indexOf(`data-testid="${TEA_CARD_TEST_IDS.group}"`);
        const inviteIdx = html.indexOf(`data-testid="${TEA_CARD_TEST_IDS.invite}"`);
        assert.ok(accountIdx >= 0 && dmIdx > accountIdx && groupIdx > dmIdx && inviteIdx > groupIdx);
        assert.ok(html.includes("茶友私聊"), `${label}: missing 茶友私聊 heading`);
        assert.ok(html.includes("茶桌群聊"), `${label}: missing 茶桌群聊 heading`);
        assert.ok(html.includes("+ 新建茶桌群"), `${label}: missing 1-tap + 新建茶桌群 button`);
        assert.ok(html.includes("posters/fox-architect.webp"), `${label}: peer avatars must be visible on first screen`);
      }

      // Light & Dark palettes produce distinct surface/ink colors
      assert.ok(lightHtml.includes('data-bg="#ffffff"'), "Light theme must use crisp #ffffff card surface");
      assert.ok(darkHtml.includes('data-bg="#111114"'), "Dark theme must use #111114 card surface");
      assert.ok(darkHtml.includes('data-color="#f4f4f5"'), "Dark theme must use #f4f4f5 primary ink");

      await setTeaHouseEnabled(false);
      useTeaHouse.getState().reset();
    });
  });

  test("6. Real bidirectional 1-click toggle on 名片 / 同步 expands & collapses 我的账号, and 一键分享 / 扫码入座 wire cleanly", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_hermes_ux_toggle",
      companionId: "kuro-cat",
      themeMode: "light",
    });
    await setTeaHouseEnabled(true);
    assert.equal(await useTeaHouse.getState().ensureInitialized(), true);

    // 1. Initially collapsed
    const beforeHtml = renderMobileTea("light");
    assert.equal(beforeHtml.includes(`data-testid="${TEA_UX_TEST_IDS.accountEditorBody}"`), false);

    // 2. Real click on 名片 / 同步 -> expands full 我的账号 editor & vault panel
    await clickRenderedTestId(TEA_UX_TEST_IDS.accountToggle);
    assert.equal(useTeaHouse.getState().accountEditorExpanded, true);
    const expandedHtml = renderMobileTea("light");
    assert.ok(expandedHtml.includes(`data-testid="${TEA_UX_TEST_IDS.accountEditorBody}"`));
    assert.ok(expandedHtml.includes('data-a11y-expanded="true"'));
    assert.ok(expandedHtml.includes('data-testid="tea-account-display-name-input"'));
    assert.ok(expandedHtml.includes('data-testid="tea-account-status-input"'));
    assert.ok(expandedHtml.includes('data-testid="tea-account-save-btn"'));
    assert.ok(expandedHtml.includes('data-testid="tea-account-vault-panel"'));

    // 3. Real second click on 名片 / 同步 -> collapses back cleanly (bidirectional)
    await clickRenderedTestId(TEA_UX_TEST_IDS.accountToggle);
    assert.equal(useTeaHouse.getState().accountEditorExpanded, false);
    const collapsedAgainHtml = renderMobileTea("light");
    assert.equal(collapsedAgainHtml.includes(`data-testid="${TEA_UX_TEST_IDS.accountEditorBody}"`), false);
    assert.ok(collapsedAgainHtml.includes('data-a11y-expanded="false"'));

    // 4. Generate invite -> verify 一键分享 triggers Share.share & 扫码入座 navigates to /scan
    const created = await useTeaHouse.getState().createInvite("dm");
    clearSharedPayloads();
    clearRouterPushes();
    const inviteHtml = renderMobileTea("light");
    assert.ok(inviteHtml.includes(`data-testid="${TEA_UX_TEST_IDS.inviteShare}"`));
    assert.ok(inviteHtml.includes(`data-testid="${TEA_UX_TEST_IDS.inviteScan}"`));

    await clickRenderedLabel("一键分享");
    const shared = getSharedPayloads();
    assert.equal(shared.length, 1);
    assert.ok(shared[0]?.message?.includes(created.url));

    await clickRenderedLabel("扫码入座");
    assert.deepEqual(getRouterPushes(), ["/scan"]);

    await setTeaHouseEnabled(false);
    useTeaHouse.getState().reset();
  });

  test("7. vaultLocked === true auto-expands unlock & init guidance (empty-shell & populated vault) with zero red error banner", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "https://relay.example.com", deviceId: "dev_locked_ux" });
    useAssistant.setState({ teaHouseEnabled: true });

    try {
      // (a) Empty-shell locked vault -> auto-expands 1-click init guide
      useTeaHouse.setState({
        ready: false,
        initializing: false,
        vaultLocked: true,
        error: "多端同步密钥待解锁",
        vaultMeta: {
          hasSocialData: false,
          peerCount: 0,
          roomCount: 0,
          groupCount: 0,
          messageCount: 0,
          boundDeviceNames: ["我的 Mac"],
        },
      });
      const emptyShellHtml = renderMobileTea("light");
      assert.ok(emptyShellHtml.includes('data-testid="tea-mobile-vault-guide"'));
      assert.ok(emptyShellHtml.includes('data-testid="tea-mobile-one-click-init-btn"'));
      assert.ok(emptyShellHtml.includes("一键初始化茶话会"));
      assert.equal(emptyShellHtml.includes("重试连接"), false, "vaultLocked must not show generic transport error banner");

      // (b) Populated locked vault -> auto-expands inline sync-key unlock input + dual choice
      useTeaHouse.setState({
        vaultLocked: true,
        vaultMeta: {
          hasSocialData: true,
          peerCount: 3,
          roomCount: 4,
          groupCount: 1,
          messageCount: 12,
          boundDeviceNames: ["我的 Mac"],
        },
      });
      const populatedDarkHtml = renderMobileTea("dark");
      assert.ok(populatedDarkHtml.includes('data-testid="tea-mobile-vault-guide"'));
      assert.ok(populatedDarkHtml.includes('data-testid="tea-mobile-vault-inline-unlock"'));
      assert.ok(populatedDarkHtml.includes("立即解锁多端同步"));
      assert.ok(populatedDarkHtml.includes("输入多端同步密钥"));
      assert.ok(populatedDarkHtml.includes("在本机重新初始化"));
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
    }
  });

  test("8. In-room E2EE chat view renders Light/Dark bubbles, 小羊代问 consult badge, and 1-click return to roster", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_hermes_ux_room",
      companionId: "panda-ops",
    });
    await setTeaHouseEnabled(true);
    assert.equal(await useTeaHouse.getState().ensureInitialized(), true);

    const dmRoom = useTeaHouse.getState().rooms.find((r) => r.kind === "dm");
    assert.ok(dmRoom, "Expected at least one demo DM room");

    // Enter DM room via real rendered row click
    renderMobileTea("light");
    await clickRenderedTestId(`tea-dm-row-${dmRoom.id}`);
    assert.equal(useTeaHouse.getState().activeRoomId, dmRoom.id);

    // Send both normal E2EE message and assistant-consult message
    await useTeaHouse.getState().sendMessage(dmRoom.id, "明暗双主题气泡验证消息");
    await useTeaHouse.getState().sendMessage(dmRoom.id, "【小羊请教】请帮忙确认发布脚本参数");

    const lightRoomHtml = renderMobileTea("light");
    const darkRoomHtml = renderMobileTea("dark");

    for (const [label, html] of [
      ["Light", lightRoomHtml],
      ["Dark", darkRoomHtml],
    ] as const) {
      assert.ok(html.includes('data-testid="tea-chat-back-btn"'), `${label}: missing 1-click back button`);
      assert.ok(html.includes("明暗双主题气泡验证消息"), `${label}: missing regular bubble text`);
      assert.ok(
        html.includes(`data-testid="${TEA_UX_TEST_IDS.assistantConsultBadge}"`),
        `${label}: missing 小羊代问 consult badge`,
      );
      assert.ok(html.includes("小羊代问"), `${label}: missing 小羊代问 label`);
    }
    assert.ok(lightRoomHtml.includes('data-bg="#18181b"'), "Light outgoing bubble must use crisp high-contrast primary");
    assert.ok(darkRoomHtml.includes('data-bg="#fafafa"'), "Dark outgoing bubble must use crisp high-contrast primary");

    // 1-click return to roster (bidirectional navigation)
    await clickRenderedTestId("tea-chat-back-btn");
    assert.equal(useTeaHouse.getState().activeRoomId, null);

    await setTeaHouseEnabled(false);
    useTeaHouse.getState().reset();
  });
});
