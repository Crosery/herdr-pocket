import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as watchdog from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

test("Tea House Desktop default-OFF zero footprint, fixed three-column header with phone-only partners, and ExperimentalPane switch", async () => {
  const { AssistantHeader } = await import("../src/components/PureAssistantStage.tsx");
  const { PhoneNavigationBar } = await import("../src/components/PhoneNavigationBar.tsx");
  const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { assistantStore, updateAssistantSettings } = await import("../src/lib/assistant.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const {
    acceptPendingTeaInvite,
    applyTeaVaultSyncKey,
    createTeaGroup,
    ensureTeaHouseStarted,
    getOrCreateLocalTeaVaultSyncKey,
    maskTeaVaultSyncKey,
    openTeaInviteModal,
    selectPinnedTeaPeers,
    sendTeaMessage,
    stopTeaHouse,
    teaHouseStore,
    triggerDemoIncomingTeaInvite,
  } = await import("../src/lib/teaHouse.ts");

  settingsStore.set({ server: "demo://local", deviceId: "desktop-test-pc" });
  const noop = () => {};

  // 1. Default OFF: zero Tea House footprint in header & store
  assert.notEqual(assistantStore.get().settings.teaHouseEnabled, true);
  const offHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(AssistantHeader, {
        working: 1,
        blocked: 0,
        drawer: null,
        showCard: false,
        toggleCard: noop,
        selectSpace: noop,
        openSources: noop,
        openTasks: noop,
        onCall: noop,
        onClear: noop,
      }),
    ),
  );
  const assertHeader = (html: string) => {
    assert.ok(html.includes('class="v3-asst-switcher"'));
    const tabs = html.split("<nav")[1]!.split("</nav>")[0]!;
    assert.deepEqual(tabs.split("<button").slice(1).map(button => button.split('aria-label="')[1]?.split('"')[0]),
      ["对话", "备忘录", "能力"]);
    assert.equal(html.includes("assistant-teahouse-btn"), false);
    assert.equal(html.includes("tea-tab-dot"), false);
  };
  assertHeader(offHtml);
  const phoneNav = (partners: boolean, unread: number) => renderToStaticMarkup(createElement(
    PhoneNavigationBar, { route: partners ? "partners" : "messages", partners, unread },
  ));
  assert.equal(phoneNav(false, 0).includes("assistant-phone-tab-partners"), false);
  assert.equal(offHtml.includes("茶会"), false);

  // Engine stays completely inert when OFF
  assert.equal(await ensureTeaHouseStarted(), null);
  assert.equal(teaHouseStore.get().ready, false);

  // ExperimentalPane exposes the default-OFF Tea House toggle switch
  const expHtml = renderToStaticMarkup(createElement(ToastProvider, null, createElement(ExperimentalPane)));
  assert.ok(expHtml.includes("exp-tea-house-switch"));
  assert.ok(expHtml.includes("伙伴（实验性）"));

  // 2. Enabling partners adds a phone destination, never a second desktop entry.
  const savedOn = await updateAssistantSettings({ teaHouseEnabled: true });
  assert.equal(savedOn.teaHouseEnabled, true);
  assert.equal(assistantStore.get().settings.teaHouseEnabled, true);

  const onHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(AssistantHeader, {
        working: 1,
        blocked: 0,
        drawer: null,
        showCard: false,
        toggleCard: noop,
        selectSpace: noop,
        openSources: noop,
        openTasks: noop,
        onCall: noop,
        onClear: noop,
      }),
    ),
  );
  assertHeader(onHtml);
  const phone = phoneNav(savedOn.teaHouseEnabled === true, 3);
  assert.equal(phone.split("assistant-phone-tab-partners").length, 2);
  assert.ok(phone.includes('aria-current="page"'));
  assert.ok(phone.includes(">伙伴</span>"));
  assert.ok(phone.includes('class="ap-nav-count">3</span>'));

  // Initialize E2EE Demo Tea House engine
  const eng = await ensureTeaHouseStarted();
  assert.ok(eng);
  const st = teaHouseStore.get();
  assert.equal(st.ready, true);
  assert.ok(st.identity?.fingerprint);
  assert.equal(st.peers.length, 3);
  assert.equal(st.rooms.length, 4);

  // Pinned strip strictly excludes self identity (zero duplicate self avatar)
  const pinnedWithSelf = selectPinnedTeaPeers(
    [
      {
        peerIdentityId: st.identity!.identityId,
        displayName: "自己",
        signPublicKey: st.identity!.signPublicKey,
        dhPublicKey: st.identity!.dhPublicKey,
        fingerprint: st.identity!.fingerprint,
        pinned: true,
        status: "在线",
        createdAt: 0,
        updatedAt: 0,
      },
      ...st.peers,
    ],
    st.identity!.identityId,
  );
  assert.equal(pinnedWithSelf.some((p) => p.peerIdentityId === st.identity!.identityId), false);
  assert.equal(pinnedWithSelf.length, 3);

  // Send encrypted DM message
  const dmRoom = st.rooms.find((r) => r.kind === "dm")!;
  const sentDm = await sendTeaMessage(dmRoom.id, "桌面端测试私聊密文");
  assert.equal(sentDm.verified, true);
  assert.equal(sentDm.text, "桌面端测试私聊密文");

  // Create new encrypted group
  const newGrp = await createTeaGroup("茶会测试桌", [st.peers[0]!.peerIdentityId, st.peers[1]!.peerIdentityId]);
  assert.equal(newGrp.kind, "group");
  assert.equal(newGrp.title, "茶会测试桌");
  const sentGrp = await sendTeaMessage(newGrp.id, "桌面端群聊加密验证");
  assert.equal(sentGrp.verified, true);

  // Ephemeral invite creation puts handshake key in #fragment
  await openTeaInviteModal("dm");
  const invUrl = teaHouseStore.get().activeInvite?.url ?? "";
  assert.ok(invUrl.includes("#k="), `Expected #k= fragment in invite URL: ${invUrl}`);

  // Incoming demo invite preview + accept
  const pending = await triggerDemoIncomingTeaInvite();
  assert.equal(pending.preview.creator.displayName, "星野 · 团子");
  const accepted = await acceptPendingTeaInvite();
  assert.equal(accepted.peer.displayName, "星野 · 团子");

  // Zero-knowledge vault sync key must NEVER derive from serverUrl and must reject public URL defaults
  const realKey = getOrCreateLocalTeaVaultSyncKey("https://pocket.example.com", false);
  assert.equal(realKey.includes("pocket.example.com"), false);
  assert.equal(/^herdr-tea-vault-default::/i.test(realKey), false);
  assert.ok(realKey.length >= 40);
  assert.ok(maskTeaVaultSyncKey(realKey).includes("••••••"));
  await assert.rejects(
    () => applyTeaVaultSyncKey("herdr-tea-vault-default::https://pocket.example.com"),
    /禁止使用/,
  );
  await assert.rejects(() => applyTeaVaultSyncKey("short"), /8 个字符/);

  // 3. Toggle OFF -> completely tears down Tea House state
  await updateAssistantSettings({ teaHouseEnabled: false });
  stopTeaHouse();
  assert.equal(assistantStore.get().settings.teaHouseEnabled, false);
  assert.equal(teaHouseStore.get().ready, false);
  assert.equal(await ensureTeaHouseStarted(), null);
});

test("Tea House Desktop CSS & TSX adhere strictly to zero :has(), zero emojis, and brand hygiene", () => {
  const css = readFileSync(new URL("../src/styles/tea-house.css", import.meta.url), "utf8");
  assert.equal(css.includes(":has("), false, "tea-house.css must NEVER use :has()");

  for (const rel of [
    "apps/desktop/src/lib/teaHouse.ts",
    "apps/desktop/src/components/TeaHouseSurface.tsx",
    "apps/desktop/src/styles/tea-house.css",
    "apps/desktop/src/components/PureAssistantStage.tsx",
    "apps/desktop/src/views/settings/ExperimentalPane.tsx",
    "apps/desktop/src/mobile/MobileAppShell.tsx",
  ]) {
    const src = readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
    const findings = watchdog.scanBrandText(rel, src);
    assert.deepEqual(findings, [], `Brand hygiene finding in ${rel}: ${JSON.stringify(findings)}`);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `Found forbidden emoji in ${rel}`);
  }

  // Verify Desktop E2EE modal exposes vault sync key copy/reveal/unlock controls & zero public URL default derivation
  const surfaceSrc = readFileSync(new URL("../src/components/TeaHouseSurface.tsx", import.meta.url), "utf8");
  assert.ok(surfaceSrc.includes("tea-vault-sync-section"));
  assert.ok(surfaceSrc.includes("tea-copy-vault-key-btn"));
  assert.ok(surfaceSrc.includes("tea-vault-key-input"));
  assert.ok(surfaceSrc.includes("tea-apply-vault-key-btn"));
  const libSrc = readFileSync(new URL("../src/lib/teaHouse.ts", import.meta.url), "utf8");
  assert.equal(libSrc.includes("deriveDefaultTeaPairSecret"), false);
});
