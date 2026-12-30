/**
 * T-090 Permanent behavioral regressions for Desktop/Web Phone Skin cold persistence,
 * per-viewer isolation, zero-write try-on preview/cancel, and pure-icon desktop polish.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  cancelPhoneSkinTryOn,
  commitPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneSkin,
  STANDARD_PHONE_SKIN_ID,
  startPhoneSkinTryOn,
  usesStandardPhoneFinish,
} from "../src/lib/phoneSkinStore.ts";
import { settingsStore } from "../src/lib/store.ts";

function installTrackedLocalStorage() {
  const disk = new Map<string, string>();
  const events: Array<{ op: "get" | "set" | "remove"; key: string }> = [];
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => { events.push({ op: "get", key: k }); return disk.get(k) ?? null; },
      setItem: (k: string, v: string) => { events.push({ op: "set", key: k }); disk.set(k, String(v)); },
      removeItem: (k: string) => { events.push({ op: "remove", key: k }); disk.delete(k); },
      clear: () => { disk.clear(); },
      get length() { return disk.size; },
      key: (i: number) => Array.from(disk.keys())[i] ?? null,
    },
  });
  return { disk, events };
}

describe("T-090 Desktop Phone Skin cold persistence and viewer isolation", () => {
  test("persists global warm skin + per-assistant standard override and follow reset across viewer reloads with zero writes on try-on", () => {
    const { disk, events } = installTrackedLocalStorage();
    const prevSettings = settingsStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: "https://a.pocket.example.com", deviceId: "viewer-a" });

      // 1) Try-on preview & cancel writes 0 times to localStorage
      const writesBeforeTryOn = events.filter((e) => e.op === "set").length;
      startPhoneSkinTryOn("main", "mist-porcelain");
      assert.equal(resolveEffectivePhoneSkin("main", phoneSkinStore.get()).id, "mist-porcelain");
      cancelPhoneSkinTryOn();
      assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
      assert.equal(events.filter((e) => e.op === "set").length, writesBeforeTryOn);

      // 2) Set global warm-terracotta, then explicitly apply "standard" ONLY to "main"
      startPhoneSkinTryOn("main", "warm-terracotta");
      commitPhoneSkinTryOn("global", "main");
      assert.equal(resolveEffectivePhoneSkin("other", phoneSkinStore.get()).id, "warm-terracotta");

      startPhoneSkinTryOn("main", STANDARD_PHONE_SKIN_ID);
      commitPhoneSkinTryOn("assistant", "main");
      assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
      assert.equal(phoneSkinStore.get().perAssistantSkinId.main, STANDARD_PHONE_SKIN_ID);
      assert.equal(resolveEffectivePhoneSkin("other", phoneSkinStore.get()).id, "warm-terracotta");

      // 3) Switch to Viewer B -> clean factory default, zero leakage from Viewer A
      settingsStore.set({ ...prevSettings, server: "https://b.pocket.example.com", deviceId: "viewer-b" });
      assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
      assert.equal(usesStandardPhoneFinish("other", phoneSkinStore.get()), true);
      startPhoneSkinTryOn("main", "midnight-bamboo");
      commitPhoneSkinTryOn("assistant", "main");
      assert.equal(resolveEffectivePhoneSkin("main", phoneSkinStore.get()).id, "midnight-bamboo");

      // 4) Switch back to Viewer A (simulating cold hydration from localStorage) -> "standard" override survives!
      settingsStore.set({ ...prevSettings, server: "https://a.pocket.example.com", deviceId: "viewer-a" });
      assert.equal(phoneSkinStore.get().globalSkinId, "warm-terracotta");
      assert.equal(phoneSkinStore.get().perAssistantSkinId.main, STANDARD_PHONE_SKIN_ID);
      assert.equal(usesStandardPhoneFinish("main", phoneSkinStore.get()), true);
      assert.equal(resolveEffectivePhoneSkin("other", phoneSkinStore.get()).id, "warm-terracotta");
      assert.equal(disk.size, 2);

      // 5) Reset "main" back to follow global -> persists across viewer reload
      commitPhoneSkinTryOn("follow", "main");
      assert.equal(phoneSkinStore.get().perAssistantSkinId.main, undefined);
      assert.equal(resolveEffectivePhoneSkin("main", phoneSkinStore.get()).id, "warm-terracotta");

      settingsStore.set({ ...prevSettings, server: "https://b.pocket.example.com", deviceId: "viewer-b" });
      settingsStore.set({ ...prevSettings, server: "https://a.pocket.example.com", deviceId: "viewer-a" });
      assert.equal(phoneSkinStore.get().perAssistantSkinId.main, undefined);
      assert.equal(resolveEffectivePhoneSkin("main", phoneSkinStore.get()).id, "warm-terracotta");
    } finally {
      settingsStore.set(prevSettings);
    }
  });

  test("desktop phone key uses pure-icon transparent chrome, atma up stays nowrap, and 0-host empty state avoids fake claims", () => {
    const css = readFileSync(new URL("../src/styles/assistant-topbar-and-onboarding.css", import.meta.url), "utf8");
    assert.match(css, /\.v3-assistant-stage\.is-centered-dot \.v3-asst-body > \.asst-party-rail\s*\{[\s\S]*?border:\s*1px solid transparent;[\s\S]*?background:\s*transparent;[\s\S]*?box-shadow:\s*none;/);

    const sidebar = readFileSync(new URL("../src/shell/ShellSidebar.tsx", import.meta.url), "utf8");
    assert.match(sidebar, /whiteSpace:\s*"nowrap"[\s\S]*?>atma up</);

    const view = readFileSync(new URL("../src/views/AssistantView.tsx", import.meta.url), "utf8");
    assert.match(view, /!hasPairedHost[\s\S]*?尚未连接电脑/);
    assert.match(view, /stageState\.kind === "no_model_empty" && !primaryModel \? null/);
  });

  test("returns false on localStorage write failure so UI never fakes persisted success", () => {
    const prevSettings = settingsStore.get();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => { throw new Error("QuotaExceededError"); },
        removeItem: () => {},
        clear: () => {},
        length: 0,
        key: () => null,
      },
    });
    try {
      settingsStore.set({ ...prevSettings, server: "https://full.pocket.example.com", deviceId: "viewer-full" });
      startPhoneSkinTryOn("main", "mist-porcelain");
      assert.equal(commitPhoneSkinTryOn("assistant", "main"), false);
    } finally {
      settingsStore.set(prevSettings);
    }
  });
});
