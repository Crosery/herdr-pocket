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

test("Wave 7 Track 2: clean assistant topbar (zero clutter), native partner launcher opens the phone, 4 compatibility TYPE cards & real user profile", async () => {
  const { AssistantHeader } = await import("../src/components/PureAssistantStage.tsx");
  const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
  const { TeaHouseSideCardPanel } = await import("../src/components/TeaHouseSurface.tsx");
  const { AssistantPhonePartnerTab } = await import("../src/components/AssistantPhonePartnerTab.tsx");
  const { backInPhone, openPartnerPage, openPhone, resetPhoneNavigation } = await import("../src/lib/phoneNavigation.ts");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { assistantStore, updateAssistantSettings } = await import("../src/lib/assistant.ts");
  const { assistantAvatarStore } = await import("../src/lib/assistantAvatarStore.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const {
    ensureTeaHouseStarted,
    generateTeaInvite,
    openTeaSideThread,
    setTeaSideTab,
    setTeaSideExpanded,
    stopTeaHouse,
    teaHouseStore,
    updateTeaProfile,
  } = await import("../src/lib/teaHouse.ts");

  settingsStore.set({ server: "demo://local", deviceId: "desktop-w7-test" });
  const noop = () => {};

  // 1. Clean AssistantHeader: left navigation only, zero mode-switch-work / assistant-sources-open-btn / tea-dock-pill
  await updateAssistantSettings({ teaHouseEnabled: false });
  stopTeaHouse();
  const headerHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(AssistantHeader, {
        working: 3,
        blocked: 1,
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
  const [navigation, tools] = headerHtml.split('<div class="v3-asst-topbar-right">');
  assert.ok(navigation?.includes('<div class="v3-asst-topbar-left"><nav class="v3-asst-switcher"'));
  assert.ok(navigation?.endsWith("</nav></div>"));
  assert.equal(navigation?.match(/<button\b/g)?.length, 3);
  assert.equal(tools?.match(/<button\b/g)?.length, 5);
  assert.doesNotMatch(headerHtml, /radio-hud-readout|v3-asst-topbar-sep|assistant-teahouse-btn/);
  assert.equal(headerHtml.includes("mode-switch-work"), false);
  assert.equal(headerHtml.includes("assistant-sources-open-btn"), false);
  assert.equal(headerHtml.includes("工作页"), false);
  assert.equal(headerHtml.includes("个在跑"), false);
  assert.equal(headerHtml.includes("tea-dock-pill"), false);

  // 2. Default OFF: AssistantDotCompanionCard has ZERO Tea House mode tabs or footprint
  const cardOffHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(AssistantDotCompanionCard, {
        visible: true,
        onSelectSpace: noop,
        onOpenBrowserHub: noop,
        onClose: noop,
        onCall: noop,
      }),
    ),
  );
  assert.equal(cardOffHtml.includes("dot-card-mode-tabs"), false);
  assert.equal(cardOffHtml.includes("tea-type-card-account"), false);
  assert.equal(cardOffHtml.includes("茶会"), false);
  assert.equal(cardOffHtml.includes("dot-teahouse-row"), false);
  assert.equal(cardOffHtml.includes("assistant-phone-partners"), false);

  // 3. Turn ON Tea House: right side card keeps native header (ZERO segmented top bar) and places native 茶会 row below 小羊的浏览器
  await updateAssistantSettings({ teaHouseEnabled: true });
  const eng = await ensureTeaHouseStarted();
  assert.ok(eng);
  assert.equal(assistantStore.get().settings.teaHouseEnabled, true);

  const cardOnAssistantHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(AssistantDotCompanionCard, {
        visible: true,
        onSelectSpace: noop,
        onOpenBrowserHub: noop,
        onClose: noop,
        onCall: noop,
      }),
    ),
  );
  assert.equal(cardOnAssistantHtml.includes("dot-card-mode-tabs"), false, "Must NOT render segmented 助理|茶会 top tab bar");
  assert.equal(cardOnAssistantHtml.includes("dot-card-tab-assistant"), false);
  assert.equal(cardOnAssistantHtml.includes("dot-card-tab-teahouse"), false);
  assert.ok(cardOnAssistantHtml.includes("dot-teahouse-row"), "Must render native 茶会 row inside #assistant-profile");
  const browserIdx = cardOnAssistantHtml.indexOf("dot-browser-row");
  const teaRowIdx = cardOnAssistantHtml.indexOf("dot-teahouse-row");
  const devicesIdx = cardOnAssistantHtml.indexOf("v3-dot-device-section");
  assert.ok(browserIdx > 0 && teaRowIdx > browserIdx && devicesIdx > teaRowIdx, "茶会 row must sit directly below 小羊的浏览器 and above 设备");

  // 4. Native launcher opens the real partner page; never mount a duplicate roster inside the profile.
  assert.ok(cardOnAssistantHtml.includes("伙伴"));
  assert.equal(cardOnAssistantHtml.includes("tea-side-panel"), false);
  const renderPartners = () => renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(AssistantPhonePartnerTab)),
  );
  openPhone("partners");
  const partners = renderPartners();
  for (const marker of ["assistant-phone-partners", "phone-self-card", "phone-add-partner", "phone-contact-row", "phone-new-group"]) {
    assert.ok(partners.includes(marker), `Missing partner control: ${marker}`);
  }
  openPartnerPage({ kind: "self" });
  const editor = renderPartners();
  for (const marker of ["tea-account-editor", "tea-profile-name-input", "tea-profile-status-input", "phone-partner-back"]) {
    assert.ok(editor.includes(marker), `Missing editable owner profile: ${marker}`);
  }
  assert.ok(backInPhone());
  assert.ok(renderPartners().includes("assistant-phone-partners"));
  openPartnerPage({ kind: "add" });
  const add = renderPartners();
  assert.ok(add.includes("phone-new-invite") && add.includes("phone-demo-invite"));
  assert.ok(backInPhone());

  // Keep the exported side panel contract even though it is no longer mounted by the companion card.
  setTeaSideTab("teahouse");
  const updatedProfile = await updateTeaProfile({
    displayName: "南风茶客",
    statusText: "在线 · 专注开发中",
    avatarId: "fox-architect",
  });
  assert.equal(updatedProfile.displayName, "南风茶客");
  assert.equal(updatedProfile.statusText, "在线 · 专注开发中");
  assert.equal(updatedProfile.avatarId, "fox-architect");

  // Mutating assistant avatar/name MUST NOT overwrite the user's real Tea House profile
  assistantAvatarStore.set({ customName: "小羊助手改动" });
  assert.equal(teaHouseStore.get().identity?.displayName, "南风茶客");

  // Inline 15-min invite generation populates `#k=` URL inside the invite TYPE card
  const inlineInv = await generateTeaInvite("dm");
  assert.ok(inlineInv.url.includes("#k="));

  const renderSidePanel = () => renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(TeaHouseSideCardPanel, { onExpandFull: noop })),
  );
  const cardOnTeaHtml = renderSidePanel();
  for (const marker of [
    "tea-comp-tab-chats",
    "tea-comp-tab-contacts",
    "tea-comp-tab-card",
    "tea-side-toggle-wide-btn",
    "tea-self-avatar-pulse-btn",
    "tea-side-panel",
    "tea-type-card-account",
    "我的账号",
    "南风茶客",
    "在线 · 专注开发中",
    "tea-account-fingerprint",
    "tea-side-vault-section",
    "tea-type-card-dm",
    "好友消息",
    "tea-type-card-groups",
    "群聊",
    "tea-group-epoch-badge",
    "tea-type-card-invite",
    "临时邀请与添加好友",
    "tea-side-invite-url",
    "tea-side-invite-countdown",
  ]) {
    assert.ok(cardOnTeaHtml.includes(marker), `Missing expected Tea House side-card marker: ${marker}`);
  }

  // 5. The same real room is addressable via the phone and the standalone compatibility panel.
  const dmRoom = teaHouseStore.get().rooms.find((r) => r.kind === "dm")!;
  openPartnerPage({ kind: "room", id: dmRoom.id, from: "partners" });
  const room = renderPartners();
  for (const marker of ["phone-partner-room", "phone-partner-input", "phone-partner-send", "phone-partner-back", dmRoom.title]) {
    assert.ok(room.includes(marker), `Missing partner room control: ${marker}`);
  }
  assert.ok(backInPhone());
  setTeaSideExpanded(true);
  const wide = renderSidePanel();
  assert.ok(wide.includes("tea-side-panel is-wide") && wide.includes("tea-side-thread") && wide.includes("tea-side-roster-col"));
  setTeaSideExpanded(false);
  openTeaSideThread(dmRoom.id);
  const threadHtml = renderSidePanel();
  assert.ok(threadHtml.includes("tea-side-thread"));
  assert.ok(threadHtml.includes("tea-side-thread-back-btn"));
  assert.ok(threadHtml.includes("tea-side-expand-full-btn"));
  assert.ok(threadHtml.includes("tea-side-input"));

  // 6. Clean empty state when zero real friends exist (never fake demo friends on real Relay!)
  openTeaSideThread(null);
  teaHouseStore.set((prev) => ({ ...prev, isDemoMode: false, peers: [], rooms: [] }));
  const emptyRealHtml = renderSidePanel();
  assert.ok(emptyRealHtml.includes("tea-dm-empty"));
  assert.equal(emptyRealHtml.includes("林溪"), false);
  assert.equal(emptyRealHtml.includes("tea-side-demo-invite-btn"), false);

  const phoneEmpty = renderPartners();
  assert.ok(phoneEmpty.includes("phone-add-partner"));
  assert.equal(phoneEmpty.includes("phone-contact-row"), false);
  assert.equal(phoneEmpty.includes("林溪"), false);
  openPartnerPage({ kind: "add" });
  assert.equal(renderPartners().includes("phone-demo-invite"), false);
  resetPhoneNavigation();

  // Clean up to default OFF
  await updateAssistantSettings({ teaHouseEnabled: false });
  stopTeaHouse();
});

test("Wave 7 Track 2 structural guardrails: zero floating dock pill, zero :has(), zero emojis, zero native form chrome, 0 brand findings", () => {
  const stageSrc = readFileSync(new URL("../src/components/PureAssistantStage.tsx", import.meta.url), "utf8");
  const surfaceSrc = readFileSync(new URL("../src/components/TeaHouseSurface.tsx", import.meta.url), "utf8");
  const inlineSrc = readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("../src/styles/tea-house.css", import.meta.url), "utf8");

  assert.equal(stageSrc.includes("TeaHouseFloatOverlay"), false);
  assert.equal(stageSrc.includes("has-tea-float"), false);
  assert.equal(stageSrc.includes("mode-switch-work"), false);
  assert.equal(stageSrc.includes("assistant-sources-open-btn"), false);
  assert.equal(surfaceSrc.includes("tea-dock-pill"), false);
  assert.equal(surfaceSrc.includes("tea-float-panel"), false);
  assert.equal(cssSrc.includes(".tea-dock"), false);
  assert.equal(cssSrc.includes(".tea-float"), false);
  assert.equal(cssSrc.includes(":has("), false);
  assert.equal(/<select\b|<input\b[^>]+type=["']checkbox|window\.confirm/.test(surfaceSrc), false);

  for (const [rel, src] of [
    ["apps/desktop/src/components/PureAssistantStage.tsx", stageSrc],
    ["apps/desktop/src/components/TeaHouseSurface.tsx", surfaceSrc],
    ["apps/desktop/src/components/AssistantInlineWorkspace.tsx", inlineSrc],
    ["apps/desktop/src/styles/tea-house.css", cssSrc],
  ] as const) {
    assert.deepEqual(watchdog.scanBrandText(rel, src), [], `Brand leak in ${rel}`);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `Forbidden emoji in ${rel}`);
  }
});
