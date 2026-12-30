/**
 * T-090 Permanent behavioral regressions for Native Mobile Phone Skin AsyncStorage persistence,
 * per-viewer scoping, zero-write try-on preview/cancel, and pure-Node ESM safety.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  bindMobilePhoneSkinPersistence,
  resolveMobilePhoneAppearance,
  STANDARD_MOBILE_PHONE_SKIN_ID,
  useMobilePhoneSkins,
} from "../src/lib/mobilePhoneSkins.ts";

function createMockSettings(initial: { server: string; deviceId: string }) {
  let state = { ...initial };
  const listeners = new Set<(s: { server: string; deviceId: string }, p: { server: string; deviceId: string }) => void>();
  return {
    getState: () => state,
    setState: (next: { server: string; deviceId: string }) => {
      const prev = state;
      state = { ...next };
      for (const fn of listeners) fn(state, prev);
    },
    subscribe: (fn: (s: { server: string; deviceId: string }, p: { server: string; deviceId: string }) => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

describe("T-090 Mobile Phone Skin AsyncStorage persistence and viewer isolation", () => {
  test("persists explicit global/assistant/standard-only/follow across cold reload with zero writes on preview/cancel and strict viewer isolation", async () => {
    const disk = new Map<string, string>();
    const io: Array<{ op: "read" | "write"; key: string }> = [];
    const storage = {
      getItem: async (k: string) => { io.push({ op: "read", key: k }); return disk.get(k) ?? null; },
      setItem: async (k: string, v: string) => { io.push({ op: "write", key: k }); disk.set(k, v); },
    };
    const settings = createMockSettings({ server: "https://a.pocket.example.com", deviceId: "handset-a" });

    try {
      bindMobilePhoneSkinPersistence(storage, settings);
      await flushMicrotasks();

      // 1) Try-on preview & cancel produces 0 storage writes
      const writesBeforeTryOn = io.filter((e) => e.op === "write").length;
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "mist-porcelain" });
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).skin.id, "mist-porcelain");
      useMobilePhoneSkins.getState().cancelTryOn();
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).isFactoryDefault, true);
      assert.equal(io.filter((e) => e.op === "write").length, writesBeforeTryOn);

      // 2) Set global warm-terracotta + explicit per-assistant "standard" on main
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "warm-terracotta" });
      useMobilePhoneSkins.getState().commitTryOn("global");
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: STANDARD_MOBILE_PHONE_SKIN_ID });
      useMobilePhoneSkins.getState().commitTryOn("assistant");
      await flushMicrotasks();

      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.main, STANDARD_MOBILE_PHONE_SKIN_ID);
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).isFactoryDefault, true);
      assert.equal(resolveMobilePhoneAppearance("other", useMobilePhoneSkins.getState()).skin.id, "warm-terracotta");

      // 3) Viewer B starts fresh factory default and does not bleed into Viewer A
      settings.setState({ server: "https://b.pocket.example.com", deviceId: "handset-b" });
      await flushMicrotasks();
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).isFactoryDefault, true);
      assert.equal(resolveMobilePhoneAppearance("other", useMobilePhoneSkins.getState()).isFactoryDefault, true);

      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "midnight-bamboo" });
      useMobilePhoneSkins.getState().commitTryOn("assistant");
      await flushMicrotasks();

      // 4) Cold re-bind on Viewer A restores global warm + main explicit standard override
      settings.setState({ server: "https://a.pocket.example.com", deviceId: "handset-a" });
      bindMobilePhoneSkinPersistence(storage, settings);
      await flushMicrotasks();
      assert.equal(useMobilePhoneSkins.getState().globalSkinId, "warm-terracotta");
      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.main, STANDARD_MOBILE_PHONE_SKIN_ID);
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).isFactoryDefault, true);
      assert.equal(resolveMobilePhoneAppearance("other", useMobilePhoneSkins.getState()).skin.id, "warm-terracotta");

      // 5) Reset "main" to follow global -> persists across cold re-bind
      useMobilePhoneSkins.getState().clearAssistantSkin("main");
      await flushMicrotasks();
      bindMobilePhoneSkinPersistence(storage, settings);
      await flushMicrotasks();
      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.main, undefined);
      assert.equal(resolveMobilePhoneAppearance("main", useMobilePhoneSkins.getState()).skin.id, "warm-terracotta");
      assert.equal(disk.size, 2);
    } finally {
      bindMobilePhoneSkinPersistence(null, null);
    }
  });

  test("merges local commit deltas into slow initial AsyncStorage hydration without losing global/other overrides, preserves active try-on preview, and reports disk-full errors honestly", async () => {
    const disk = new Map<string, string>();
    const keyA = "herdr-pocket-mobile-phone-skins-v1:https://a.pocket.example.com|handset-slow";
    disk.set(keyA, JSON.stringify({ globalSkinChosen: true, globalSkinId: "warm-terracotta", perAssistantSkinId: { third: "midnight-bamboo" }, perAssistantCustom: {} }));
    let releaseRead!: () => void;
    let holdRead = new Promise<void>((r) => { releaseRead = r; });
    let failWrite = false;
    const storage = {
      getItem: async (k: string) => { await holdRead; return disk.get(k) ?? null; },
      setItem: async (k: string, v: string) => { if (failWrite) throw new Error("ENOSPC"); disk.set(k, v); },
    };
    const settings = createMockSettings({ server: "https://a.pocket.example.com", deviceId: "handset-slow" });

    try {
      // 1) Slow read + preview only -> late read MUST NOT wipe active try-on preview
      bindMobilePhoneSkinPersistence(storage, settings);
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "mist-porcelain" });
      releaseRead();
      await flushMicrotasks();
      assert.equal(useMobilePhoneSkins.getState().tryOnSkinId, "mist-porcelain");
      assert.equal(useMobilePhoneSkins.getState().globalSkinId, "warm-terracotta");
      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.third, "midnight-bamboo");
      useMobilePhoneSkins.getState().cancelTryOn();

      // 2) Slow read + commit main only -> late read merges global & third instead of wiping them
      holdRead = new Promise<void>((r) => { releaseRead = r; });
      bindMobilePhoneSkinPersistence(storage, settings);
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "mist-porcelain" });
      const commitDone = useMobilePhoneSkins.getState().commitTryOn("assistant");
      releaseRead();
      assert.equal(await commitDone, true);
      await flushMicrotasks();
      assert.equal(useMobilePhoneSkins.getState().globalSkinId, "warm-terracotta");
      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.third, "midnight-bamboo");
      assert.equal(useMobilePhoneSkins.getState().perAssistantSkinId.main, "mist-porcelain");
      const persisted = JSON.parse(disk.get(keyA)!) as { globalSkinId: string; perAssistantSkinId: Record<string, string> };
      assert.equal(persisted.globalSkinId, "warm-terracotta");
      assert.equal(persisted.perAssistantSkinId.third, "midnight-bamboo");
      assert.equal(persisted.perAssistantSkinId.main, "mist-porcelain");

      // 3) Disk full write rejection -> commitTryOn returns false honestly
      failWrite = true;
      useMobilePhoneSkins.getState().startTryOn("main", { skinId: "warm-terracotta" });
      assert.equal(await useMobilePhoneSkins.getState().commitTryOn("assistant"), false);
    } finally {
      bindMobilePhoneSkinPersistence(null, null);
    }
  });
});
