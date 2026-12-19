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

test("Wave 7 Track 2: clean assistant topbar (zero clutter), native side-card 茶会 row below 小羊的浏览器, 4 TYPE cards & real user profile", async () => {
  const { AssistantHeader } = await import("../src/components/PureAssistantStage.tsx");
  const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { assistantStore, updateAssistantSettings } = await import("../src/lib/assistant.ts");
  const { assistantAvatarStore } = await import("../src/lib/assistantAvatarStore.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const {
    ensureTeaHouseStarted,
    generateTeaInvite,
    openTeaSideThread,
    setTeaSideTab,
    stopTeaHouse,
    teaHouseStore,
    updateTeaProfile,
  } = await import("../src/lib/teaHouse.ts");

  settingsStore.set({ server: "demo://local", deviceId: "desktop-w7-test" });
  const noop = () => {};

  // 1. Clean AssistantHeader: empty .v3-asst-topbar-left, zero mode-switch-work / assistant-sources-open-btn / tea-dock-pill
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
  assert.ok(headerHtml.includes('<div class="v3-asst-topbar-left"></div>'));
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

  // 4. Switch side card to `茶会`: renders all 4 meaningful TYPE cards + real editable user profile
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

  const cardOnTeaHtml = renderToStaticMarkup(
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
  for (const marker of [
    "dot-teahouse-back-btn",
    "tea-side-panel",
    "tea-type-card-account",
    "我的账号",
    "南风茶客",
    "在线 · 专注开发中",
    "tea-account-fingerprint",
    "tea-side-vault-section",
    "tea-type-card-dm",
    "茶友私聊",
    "tea-type-card-groups",
    "茶桌群聊",
    "tea-group-epoch-badge",
    "tea-type-card-invite",
    "临时邀请与添加好友",
    "tea-side-invite-url",
    "tea-side-invite-countdown",
  ]) {
    assert.ok(cardOnTeaHtml.includes(marker), `Missing expected Tea House side-card marker: ${marker}`);
  }

  // 5. Clicking a friend enters inline E2EE chat card inside `#assistant-profile`
  const dmRoom = teaHouseStore.get().rooms.find((r) => r.kind === "dm")!;
  openTeaSideThread(dmRoom.id);
  const threadHtml = renderToStaticMarkup(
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
  assert.ok(threadHtml.includes("tea-side-thread"));
  assert.ok(threadHtml.includes("tea-side-thread-back-btn"));
  assert.ok(threadHtml.includes("tea-side-expand-full-btn"));
  assert.ok(threadHtml.includes("tea-side-input"));

  // 6. Clean empty state when zero real friends exist (never fake demo friends on real Relay!)
  openTeaSideThread(null);
  teaHouseStore.set((prev) => ({ ...prev, isDemoMode: false, peers: [], rooms: [] }));
  const emptyRealHtml = renderToStaticMarkup(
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
  assert.ok(emptyRealHtml.includes("tea-dm-empty"));
  assert.equal(emptyRealHtml.includes("林溪"), false);
  assert.equal(emptyRealHtml.includes("tea-side-demo-invite-btn"), false);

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
