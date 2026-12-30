import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Agent } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if ((url.endsWith(".tsx") || url.endsWith(".ts")) && !url.includes("/node_modules/") && !url.endsWith("alertSound.test.ts")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const {
  BUILTIN_CHIMES,
  FALLBACK_WEB_CATALOG,
  buildSoundSelectOptions,
  clampAlertVolume,
  resolveSoundIdForCategory,
  resetSoundCatalogCacheForTest,
} = await import("../src/lib/alertSound.ts");
const { createAttentionTracker, reconcileAttentionSnapshot } = await import("../src/lib/attentionCenter.ts");
const { NotificationsPane } = await import("../src/views/settings/Panes.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

function makeAgent(patch: Partial<Agent> & Pick<Agent, "key">): Agent {
  return {
    deviceId: "d1",
    source: "hc",
    localId: patch.key,
    harness: "claude-code",
    status: "idle",
    updatedAt: 1000,
    ...patch,
  };
}

test("resolveSoundIdForCategory resolves platform defaults for macOS, Windows, Linux, and Web while honoring explicit choices", () => {
  resetSoundCatalogCacheForTest();
  const autoSettings = {
    alertSoundBlocked: "auto",
    alertSoundDone: "auto",
    alertSoundError: "auto",
  };

  const macCatalog = {
    platform: "macos" as const,
    systemSounds: [
      { id: "system:Glass", name: "Glass", label: "Glass · 清脆玻璃", source: "macos" as const },
      { id: "system:Pop", name: "Pop", label: "Pop · 轻快气泡", source: "macos" as const },
      { id: "system:Basso", name: "Basso", label: "Basso · 低沉警示", source: "macos" as const },
    ],
    defaultBlocked: "system:Glass",
    defaultDone: "system:Pop",
    defaultError: "system:Basso",
  };
  assert.equal(resolveSoundIdForCategory("blocked", macCatalog, autoSettings), "system:Glass");
  assert.equal(resolveSoundIdForCategory("done", macCatalog, autoSettings), "system:Pop");
  assert.equal(resolveSoundIdForCategory("error", macCatalog, autoSettings), "system:Basso");

  const winCatalog = {
    platform: "windows" as const,
    systemSounds: [
      { id: "system:Windows Notify Messaging", name: "Windows Notify Messaging", label: "Windows Notify Messaging · 即时消息", source: "windows" as const },
      { id: "system:Windows Notify System Generic", name: "Windows Notify System Generic", label: "Windows Notify System Generic · 系统通用通知", source: "windows" as const },
      { id: "system:Windows Exclamation", name: "Windows Exclamation", label: "Windows Exclamation · 警示提示", source: "windows" as const },
    ],
    defaultBlocked: "system:Windows Notify Messaging",
    defaultDone: "system:Windows Notify System Generic",
    defaultError: "system:Windows Exclamation",
  };
  assert.equal(resolveSoundIdForCategory("blocked", winCatalog, autoSettings), "system:Windows Notify Messaging");
  assert.equal(resolveSoundIdForCategory("done", winCatalog, autoSettings), "system:Windows Notify System Generic");
  assert.equal(resolveSoundIdForCategory("error", winCatalog, autoSettings), "system:Windows Exclamation");

  const linuxCatalog = {
    platform: "linux" as const,
    systemSounds: [
      { id: "system:message-new-instant", name: "message-new-instant", label: "message-new-instant · 即时消息", source: "linux" as const },
      { id: "system:complete", name: "complete", label: "complete · 任务完成", source: "linux" as const },
      { id: "system:dialog-error", name: "dialog-error", label: "dialog-error · 异常警报", source: "linux" as const },
    ],
    defaultBlocked: "system:message-new-instant",
    defaultDone: "system:complete",
    defaultError: "system:dialog-error",
  };
  assert.equal(resolveSoundIdForCategory("blocked", linuxCatalog, autoSettings), "system:message-new-instant");
  assert.equal(resolveSoundIdForCategory("done", linuxCatalog, autoSettings), "system:complete");
  assert.equal(resolveSoundIdForCategory("error", linuxCatalog, autoSettings), "system:dialog-error");

  assert.equal(resolveSoundIdForCategory("blocked", FALLBACK_WEB_CATALOG, autoSettings), "chime:ding");
  assert.equal(resolveSoundIdForCategory("done", FALLBACK_WEB_CATALOG, autoSettings), "chime:two-tone");
  assert.equal(resolveSoundIdForCategory("error", FALLBACK_WEB_CATALOG, autoSettings), "chime:beep");

  // Legacy chime IDs transparently map to the new 9-tone Orca-parity IDs
  const legacySettings = {
    alertSoundBlocked: "chime:bright",
    alertSoundDone: "chime:soft",
    alertSoundError: "chime:alert",
  };
  assert.equal(resolveSoundIdForCategory("blocked", FALLBACK_WEB_CATALOG, legacySettings), "chime:ding");
  assert.equal(resolveSoundIdForCategory("done", FALLBACK_WEB_CATALOG, legacySettings), "chime:two-tone");
  assert.equal(resolveSoundIdForCategory("error", FALLBACK_WEB_CATALOG, legacySettings), "chime:beep");

  const customSettings = {
    alertSoundBlocked: "system:Hero",
    alertSoundDone: "chime:sonar",
    alertSoundError: "none",
  };
  assert.equal(resolveSoundIdForCategory("blocked", macCatalog, customSettings), "system:Hero");
  assert.equal(resolveSoundIdForCategory("done", macCatalog, customSettings), "chime:sonar");
  assert.equal(resolveSoundIdForCategory("error", macCatalog, customSettings), "none");
});

test("buildSoundSelectOptions groups system sounds cleanly without duplicates or emojis", () => {
  const macCatalog = {
    platform: "macos" as const,
    systemSounds: [
      { id: "system:Glass", name: "Glass", label: "Glass · 清脆玻璃", source: "macos" as const },
      { id: "system:Hero", name: "Hero", label: "Hero · 明亮和弦", source: "macos" as const },
    ],
    defaultBlocked: "system:Glass",
    defaultDone: "system:Hero",
    defaultError: "system:Glass",
  };
  const opts = buildSoundSelectOptions(macCatalog);
  const values = opts.map((o) => o.value);
  assert.equal(new Set(values).size, values.length, "option values must be unique");
  assert.equal(opts[0]?.value, "system:default");
  assert.equal(opts[1]?.value, "none");
  assert.ok(opts.some((o) => o.value === "system:Glass" && o.group === "macOS 系统提示音" && o.badge === "macOS"));
  assert.ok(opts.some((o) => o.value === "chime:sonar" && o.group === "内置跨端铃声" && o.badge === "精选"));
  assert.equal(BUILTIN_CHIMES.length, 9, "expected all 9 Orca-parity built-in tones");
  assert.equal(
    opts.filter((o) => o.group === "内置跨端铃声").length,
    BUILTIN_CHIMES.length,
  );
  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  for (const o of opts) {
    assert.equal(emojiRe.test(o.label), false, `unexpected emoji in ${o.label}`);
  }
  assert.equal(clampAlertVolume(undefined), 0.75);
  assert.equal(clampAlertVolume(-2), 0.05);
  assert.equal(clampAlertVolume(5), 1);
});

test("reconcileAttentionSnapshot emits systemAlerts for approval, error, and short completed background tasks", () => {
  const tracker = createAttentionTracker();
  const seed = reconcileAttentionSnapshot(
    tracker,
    [],
    [
      makeAgent({ key: "d1/a1", status: "working", statusSince: 10_000 }),
      makeAgent({ key: "d1/a2", status: "working", statusSince: 10_000 }),
      makeAgent({ key: "d1/a3", status: "working", statusSince: 10_000 }),
    ],
    new Set(),
    false,
    11_000,
  );
  assert.equal(seed.systemAlerts.length, 0);

  const next = reconcileAttentionSnapshot(
    tracker,
    seed.items,
    [
      makeAgent({
        key: "d1/a1",
        status: "blocked",
        statusKind: "permission",
        statusNote: "Allow bash?",
        interaction: { kind: "permission", source: "terminal", prompt: "Allow bash?" },
      }),
      makeAgent({ key: "d1/a2", status: "idle", errored: true, statusNote: "API 502" }),
      makeAgent({ key: "d1/a3", status: "done", updatedAt: 22_000 }),
    ],
    new Set(),
    false,
    22_000,
  );
  assert.deepEqual(
    next.systemAlerts.map((a) => [a.item.agentKey, a.category]),
    [
      ["d1/a1", "approval"],
      ["d1/a2", "error"],
      ["d1/a3", "completed"],
    ],
  );
  assert.equal(next.systemAlerts[2]!.elapsedMs, 12_000);
});

test("NotificationsPane renders visualized Orca-parity sound gallery with waveform bars, 9 tones, custom audio, and zero emojis", () => {
  const html = renderToStaticMarkup(
    React.createElement(ToastProvider, null, React.createElement(NotificationsPane)),
  );
  assert.match(html, /通知与提示音/);
  assert.match(html, /窗口聚焦时静默系统通知/);
  assert.match(html, /data-testid="notification-sound-studio"/);
  assert.match(html, /审批 \/ 提问/);
  assert.match(html, /任务完成/);
  assert.match(html, /异常报错/);
  assert.match(html, /双音和鸣/);
  assert.match(html, /声纳回响/);
  assert.match(html, /水滴气泡/);
  assert.match(html, /清脆叮咚/);
  assert.match(html, /自定义音频/);
  assert.match(html, /class="sf-sound-wave"/);
  assert.match(html, /class="sf-sound-bar"/);
  assert.match(html, /发一条试试/);
  // Valid ARIA: zero nested buttons inside sf-sound-card-main
  assert.match(html, /<\/button><button[^>]*class="pk-icon-btn sm sf-sound-play-btn"/);
  assert.equal(/<input[^>]+type="range"/i.test(html), false, "must use segmented control instead of range slider");
  const emojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  assert.equal(emojiRe.test(html), false, "NotificationsPane must not render emojis");

  const testDir = dirname(fileURLToPath(import.meta.url));
  const alertSoundSrc = readFileSync(resolve(testDir, "../src/lib/alertSound.ts"), "utf8");
  const gallerySrc = readFileSync(resolve(testDir, "../src/components/NotificationSoundGallery.tsx"), "utf8");
  assert.equal(emojiRe.test(alertSoundSrc), false, "alertSound.ts must not contain emojis");
  assert.equal(emojiRe.test(gallerySrc), false, "NotificationSoundGallery.tsx must not contain emojis");
});

test("relayNoticeSoundCategory, cross-channel dedup, and skipDedup vs forceForeground behave accurately", async () => {
  const { relayNoticeSoundCategory } = await import("../src/lib/alertSound.ts");
  const {
    isAgentAlertRecentlyNotified,
    markAgentAlertNotified,
    pushSystemNotification,
    resetNotificationDedupForTest,
  } = await import("../src/lib/bridge.ts");

  assert.equal(relayNoticeSoundCategory({ kind: "done", verdict: "ok" }), "done");
  assert.equal(relayNoticeSoundCategory({ kind: "reminder", verdict: "ok" }), "done");
  assert.equal(relayNoticeSoundCategory({ kind: "done", verdict: "failed" }), "error");
  assert.equal(relayNoticeSoundCategory({ kind: "done", verdict: "decide" }), "blocked");
  assert.equal(relayNoticeSoundCategory({ kind: "blocked" }), "blocked");
  assert.equal(relayNoticeSoundCategory({ kind: "reminder" }), "blocked");

  resetNotificationDedupForTest();
  assert.equal(isAgentAlertRecentlyNotified("h1/hc:a1", "done", 90_000, 10_000), false);
  markAgentAlertNotified("h1/hc:a1", "done", 10_000);
  assert.equal(isAgentAlertRecentlyNotified("h1/hc:a1", "done", 90_000, 80_000), true);
  assert.equal(isAgentAlertRecentlyNotified("h1/hc:a1", "blocked", 90_000, 80_000), false);
  assert.equal(isAgentAlertRecentlyNotified("h1/hc:a1", "done", 90_000, 105_000), false);

  // forceForeground=true MUST still deduplicate rapid duplicates unless skipDedup=true
  const first = await pushSystemNotification("T", "B", { dedupKey: "k1", forceForeground: true });
  assert.equal(first.deduped, undefined);
  const second = await pushSystemNotification("T", "B", { dedupKey: "k1", forceForeground: true });
  assert.equal(second.deduped, true);
  const forcedTest = await pushSystemNotification("T", "B", {
    dedupKey: "k1",
    forceForeground: true,
    skipDedup: true,
  });
  assert.equal(forcedTest.deduped, undefined);

  // Fallback sound MUST still play via WebAudio when OS/browser notification permission is denied,
  // and MUST NOT double-play when Web Notification succeeds with system:default.
  const { notifyWithSelectedSound } = await import("../src/lib/alertSound.ts");
  let oscStartCount = 0;
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    createOscillator() {
      return {
        type: "sine",
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {
          oscStartCount += 1;
        },
        stop() {},
      };
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
  }
  const origWindow = (globalThis as any).window;
  const origNotification = (globalThis as any).Notification;
  try {
    (globalThis as any).window = { AudioContext: FakeAudioContext };
    (globalThis as any).Notification = Object.assign(
      function FakeNotif() {},
      { permission: "denied", requestPermission: async () => "denied" },
    );
    resetNotificationDedupForTest();
    const deniedRes = await notifyWithSelectedSound("Alert", "Need approval", {
      category: "blocked",
      soundId: "chime:bright",
      playSound: true,
      skipDedup: true,
    });
    assert.equal(deniedRes.status, "denied");
    assert.ok(oscStartCount > 0, "fallback WebAudio chime must still play when notification is denied");

    oscStartCount = 0;
    (globalThis as any).Notification = Object.assign(
      function FakeNotif() {},
      { permission: "granted", requestPermission: async () => "granted" },
    );
    const grantedDefault = await notifyWithSelectedSound("Alert", "Default sound", {
      category: "blocked",
      soundId: "system:default",
      playSound: true,
      skipDedup: true,
    });
    assert.equal(grantedDefault.ok, true);
    assert.equal(grantedDefault.soundPlayed, true);
    assert.equal(oscStartCount, 0, "Web Notification with system:default must not double-play WebAudio");
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).Notification = origNotification;
  }
});
