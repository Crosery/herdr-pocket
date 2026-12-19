import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
import {
  assistantStore,
  buildDesktopAssistantSourceDeviceHint,
  sendToAssistant,
} from "../src/lib/assistant.ts";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { DEMO_URL } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";

function setGlobalProp(key: string, value: unknown): () => void {
  const g = globalThis as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(g, key);
  const prevDesc = Object.getOwnPropertyDescriptor(g, key);
  Object.defineProperty(g, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
  return () => {
    if (had && prevDesc) {
      Object.defineProperty(g, key, prevDesc);
    } else {
      delete g[key];
    }
  };
}

describe("Desktop / HarmonyOS / Web assistant sender-device hint attachment & clean bubble UI", () => {
  test("Desktop Tauri client sends clientKind=desktop, viewerPlatform, and localHostId while keeping bubble text pure", async () => {
    const prevServer = settingsStore.get().server;
    const prevLocalHostId = localHostIdStore.get();
    const origFetch = globalThis.fetch;
    const restoreWindow = setGlobalProp("window", { __TAURI_INTERNALS__: {} });
    const restoreNav = setGlobalProp("navigator", {
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });

    try {
      settingsStore.set({ server: "https://pocket.example.com" });
      assistantStore.set({ items: [], busy: false, busyLabel: null, ready: true, loaded: true, error: null });
      localHostIdStore.set("host-local-mac-01");

      assert.deepEqual(buildDesktopAssistantSourceDeviceHint(), {
        clientKind: "desktop",
        viewerPlatform: "macos",
        localHostId: "host-local-mac-01",
      });

      const capturedBodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedBodies.push(parsed);
        const item: AssistantItem = {
          id: "u-srv-desk-1",
          ts: Date.now(),
          role: "user",
          text: String(parsed.text ?? ""),
          via: "text",
          sourceDevice: {
            viewerDeviceId: "v-desk-1",
            viewerDeviceName: "Workstation Desktop",
            viewerPlatform: "macos",
            clientKind: "desktop",
            localHostId: "host-local-mac-01",
            localHostName: "Workstation",
            localHostOnline: true,
          },
        };
        return new Response(JSON.stringify({ item }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      await sendToAssistant("你可以用我目前正在用的电脑，你能看到吗？");

      assert.equal(capturedBodies.length, 1);
      assert.equal(capturedBodies[0]!.text, "你可以用我目前正在用的电脑，你能看到吗？");
      assert.deepEqual(capturedBodies[0]!.sourceDevice, {
        clientKind: "desktop",
        viewerPlatform: "macos",
        localHostId: "host-local-mac-01",
      });

      const storedUser = assistantStore.get().items.find((x) => x.id === "u-srv-desk-1");
      assert.ok(storedUser);
      assert.equal(storedUser.text, "你可以用我目前正在用的电脑，你能看到吗？");
      assert.equal(storedUser.text.includes("[当前消息发送设备"), false);
      assert.equal(storedUser.sourceDevice?.localHostId, "host-local-mac-01");

      // When localHostId is not configured, omit localHostId cleanly
      localHostIdStore.set(null);
      assert.deepEqual(buildDesktopAssistantSourceDeviceHint(), {
        clientKind: "desktop",
        viewerPlatform: "macos",
      });
    } finally {
      globalThis.fetch = origFetch;
      localHostIdStore.set(prevLocalHostId);
      settingsStore.set({ server: prevServer });
      restoreNav();
      restoreWindow();
    }
  });

  test("HarmonyOS and H5 Web clients emit exact clientKind & viewerPlatform and never attach localHostId", () => {
    const prevLocalHostId = localHostIdStore.get();
    try {
      localHostIdStore.set("host-should-not-leak");

      // HarmonyOS runtime
      const restoreHarmonyWin = setGlobalProp("window", { PocketHarmony: {} });
      try {
        assert.deepEqual(buildDesktopAssistantSourceDeviceHint(), {
          clientKind: "harmony",
          viewerPlatform: "harmony",
        });
      } finally {
        restoreHarmonyWin();
      }

      // Web/H5 on macOS Chrome
      const restoreWebWin = setGlobalProp("window", { innerWidth: 1440 });
      const restoreWebNav = setGlobalProp("navigator", {
        platform: "MacIntel",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
        maxTouchPoints: 0,
      });
      try {
        assert.deepEqual(buildDesktopAssistantSourceDeviceHint(), {
          clientKind: "web",
          viewerPlatform: "macos",
        });
      } finally {
        restoreWebNav();
        restoreWebWin();
      }
    } finally {
      localHostIdStore.set(prevLocalHostId);
    }
  });

  test("Mock server mode and voiceCall live WS path preserve sender-device hint and clean bubble text", async () => {
    const prevServer = settingsStore.get().server;
    const prevLocalHostId = localHostIdStore.get();
    const restoreWindow = setGlobalProp("window", { __TAURI_INTERNALS__: {} });
    const restoreNav = setGlobalProp("navigator", {
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });

    try {
      settingsStore.set({ server: DEMO_URL });
      localHostIdStore.set("dev-mac");
      await sendToAssistant("检查本地演示设备");

      const mockUser = [...assistantStore.get().items].reverse().find((x) => x.role === "user");
      assert.ok(mockUser);
      assert.equal(mockUser.text, "检查本地演示设备");
      assert.equal(mockUser.sourceDevice?.clientKind, "desktop");
      assert.equal(mockUser.sourceDevice?.viewerPlatform, "windows");
      assert.equal(mockUser.sourceDevice?.localHostId, "dev-mac");
      assert.equal(mockUser.sourceDevice?.localHostName, "workstation");
      assert.equal(mockUser.sourceDevice?.localHostOnline, true);

      const voiceCallSrc = readFileSync(new URL("../src/lib/voiceCall.ts", import.meta.url), "utf8");
      assert.match(voiceCallSrc, /buildDesktopAssistantSourceDeviceHint/);
      assert.match(voiceCallSrc, /\/v1\/assistant\/live/);
    } finally {
      localHostIdStore.set(prevLocalHostId);
      settingsStore.set({ server: prevServer });
      restoreNav();
      restoreWindow();
    }
  });
});
