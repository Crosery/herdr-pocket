/**
 * Regression & UX Guardrail Suite for Clean Tea House Copy, Universal Clickable Invite Links,
 * Compact Friend Add Card, Specialties Profile, and New Message Source Alert (`v0.3.43`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  buildTeaInviteUrl,
  buildTeaUniversalInviteUrl,
  parseTeaInviteLink,
} from "@herdr-pocket/protocol";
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

test("Tea House Desktop & Mobile UI contain ZERO crypto/fingerprint jargon and ship warm plain Chinese copy", () => {
  const desktopSurface = readFileSync(new URL("../src/components/TeaHouseSurface.tsx", import.meta.url), "utf8");
  const mobileView = readFileSync(new URL("../../mobile/src/components/MobileTeaHouseView.tsx", import.meta.url), "utf8");

  const forbiddenJargon = [
    "端到端加密",
    "指纹",
    "发送端到端加密消息",
    "输入端到端加密消息",
    "群发送者密钥",
    "双向公钥",
    "端到端加密握手",
    "茶会端到端加密",
  ];

  for (const term of forbiddenJargon) {
    assert.equal(
      desktopSurface.includes(term),
      false,
      `TeaHouseSurface.tsx must not contain engineering jargon: ${term}`,
    );
    assert.equal(
      mobileView.includes(term),
      false,
      `MobileTeaHouseView.tsx must not contain engineering jargon: ${term}`,
    );
  }

  // Required clean human copy
  assert.ok(desktopSurface.includes("发条消息给好友或对方小羊…"));
  assert.ok(mobileView.includes("发条消息给好友或对方小羊…"));
  assert.ok(desktopSurface.includes("点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊"));
  assert.ok(mobileView.includes("点一下「邀请好友」发个链接，对方打开 Herdr Pocket 就能加上你的小羊"));
  assert.ok(desktopSurface.includes("确认添加"));
  assert.ok(desktopSurface.includes("暂不添加"));

  // Brand hygiene + zero emoji check across updated files
  for (const rel of [
    "apps/desktop/src/components/TeaHouseSurface.tsx",
    "apps/desktop/src/lib/teaHouse.ts",
    "apps/desktop/src/styles/tea-house.css",
    "apps/mobile/src/components/MobileTeaHouseView.tsx",
    "apps/mobile/src/lib/teaHouse.ts",
    "apps/mobile/src/lib/teaHouseHelpers.ts",
  ]) {
    const src = readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
    assert.deepEqual(watchdog.scanBrandText(rel, src), [], `Brand hygiene finding in ${rel}`);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `Found forbidden emoji in ${rel}`);
  }
});

test("buildTeaUniversalInviteUrl & parseTeaInviteLink support https://, herdrpocket://, and herdr:// while preserving legacy buildTeaInviteUrl", () => {
  const token = "t_univ_invite_12345678";
  const key = "secretKeyFragment_987654321";

  // Existing legacy helper stays intact
  assert.equal(buildTeaInviteUrl(token, key), `herdr://tea/invite/${token}#k=${key}`);

  // Universal clickable URL for real HTTP(S) relays (with or without base path)
  const httpsUrl = buildTeaUniversalInviteUrl("https://pocket.example.com/", token, key);
  assert.equal(httpsUrl, `https://pocket.example.com/tea/invite/${token}#k=${key}`);
  const subPathUrl = buildTeaUniversalInviteUrl("https://pocket.example.com/sub/", token, key);
  assert.equal(subPathUrl, `https://pocket.example.com/sub/tea/invite/${token}#k=${key}`);

  // Offline / no-server fallback -> herdrpocket://
  const fallbackUrl = buildTeaUniversalInviteUrl(undefined, token, key);
  assert.equal(fallbackUrl, `herdrpocket://tea/invite/${token}#k=${key}`);

  // parseTeaInviteLink accepts ALL 3 schemes + ?teaInvite= + #tea= seamlessly
  const expected = { token, handshakeKey: key };
  assert.deepEqual(parseTeaInviteLink(httpsUrl), expected);
  assert.deepEqual(parseTeaInviteLink(subPathUrl), expected);
  assert.deepEqual(parseTeaInviteLink(fallbackUrl), expected);
  assert.deepEqual(parseTeaInviteLink(`herdr://tea/invite/${token}#k=${key}`), expected);
  assert.deepEqual(parseTeaInviteLink(`https://pocket.example.com/?teaInvite=${token}#k=${key}`), expected);
  assert.deepEqual(parseTeaInviteLink(`https://pocket.example.com/#tea=${token}&k=${key}`), expected);
});

test("TeaHouseFullStage & Compact Friend Add Card SSR render clean specialty profile, zero jargon, and incoming message alert state", async () => {
  const { TeaHouseFullStage, TeaHouseFriendConfirmModal } = await import("../src/components/TeaHouseSurface.tsx");
  const { ToastProvider } = await import("../src/components/PocketUI.tsx");
  const { updateAssistantSettings } = await import("../src/lib/assistant.ts");
  const { settingsStore } = await import("../src/lib/store.ts");
  const {
    dismissTeaIncomingAlert,
    ensureTeaHouseStarted,
    openTeaRoomFromAlert,
    stopTeaHouse,
    teaHouseStore,
    triggerDemoIncomingTeaInvite,
    updateTeaProfile,
  } = await import("../src/lib/teaHouse.ts");

  settingsStore.set({ server: "demo://local", deviceId: "desktop-clean-ui-test" });
  await updateAssistantSettings({ teaHouseEnabled: true });
  await ensureTeaHouseStarted();
  await updateTeaProfile({
    displayName: "林小羊",
    specialties: ["前端与交互", "部署与排障"],
    bio: "一起把产品做得更顺手",
  });

  const fullHtml = renderToStaticMarkup(
    createElement(
      ToastProvider,
      null,
      createElement(TeaHouseFullStage, { onShrinkToSideCard: () => {} }),
    ),
  );
  assert.ok(fullHtml.includes("林小羊"));
  assert.ok(fullHtml.includes("前端与交互"));
  assert.ok(fullHtml.includes("部署与排障"));
  assert.ok(fullHtml.includes("邀请好友"));
  assert.ok(fullHtml.includes("发条消息给好友或对方小羊…"));
  assert.equal(fullHtml.includes("端到端加密"), false);
  assert.equal(fullHtml.includes("指纹"), false);

  // Trigger compact Friend Add Card
  const pending = await triggerDemoIncomingTeaInvite();
  assert.equal(pending.preview.creator.displayName, "星野 · 团子");
  assert.ok((pending.preview.creator.specialties ?? []).length > 0);

  const confirmHtml = renderToStaticMarkup(
    createElement(ToastProvider, null, createElement(TeaHouseFriendConfirmModal)),
  );
  // PocketModal renders via Radix Portal on client; assert store state + component cleanliness
  assert.equal(confirmHtml.includes("端到端加密"), false);
  assert.equal(confirmHtml.includes("指纹"), false);
  assert.equal(teaHouseStore.get().confirmInvite?.preview.creator.displayName, "星野 · 团子");

  // New Message Source alert state & jump handler
  const firstRoom = teaHouseStore.get().rooms[0]!;
  teaHouseStore.set((prev) => ({
    ...prev,
    unreadByRoom: { [firstRoom.id]: 2 },
    latestIncomingAlert: {
      id: "msg_alert_1",
      roomId: firstRoom.id,
      roomTitle: firstRoom.title,
      senderName: firstRoom.title,
      preview: "你好，来聊一下新方案",
      createdAt: Date.now(),
    },
  }));
  assert.equal(teaHouseStore.get().latestIncomingAlert?.preview, "你好，来聊一下新方案");
  openTeaRoomFromAlert(firstRoom.id);
  assert.equal(teaHouseStore.get().latestIncomingAlert, null);
  assert.equal(teaHouseStore.get().unreadByRoom[firstRoom.id] ?? 0, 0);
  assert.equal(teaHouseStore.get().activeRoomId, firstRoom.id);
  dismissTeaIncomingAlert();

  await updateAssistantSettings({ teaHouseEnabled: false });
  stopTeaHouse();
});

test("App.tsx PocketAppShell places Tea House hooks strictly before early returns (prevents React #310)", () => {
  const appSrc = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const shellIdx = appSrc.indexOf("function PocketAppShell()");
  assert.ok(shellIdx > 0);
  const shellBody = appSrc.slice(shellIdx);
  const firstReturnIdx = shellBody.indexOf("return (");
  const teaHookIdx = shellBody.indexOf("teaHouseStore.use");
  const modeHookIdx = shellBody.indexOf("shellStore.use");
  assert.ok(teaHookIdx > 0 && teaHookIdx < firstReturnIdx, "teaHouseStore.use must be called before any early return");
  assert.ok(modeHookIdx > 0 && modeHookIdx < firstReturnIdx, "shellStore.use must be called before any early return");
});
