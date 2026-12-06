import assert from "node:assert/strict";
import test from "node:test";
import { restartToApplyUpdate, updateStore } from "../src/lib/updates";

test("restartToApplyUpdate enforces single-flight so rapid double-clicks invoke native restart once", async () => {
  let invokeCount = 0;
  let releaseInvoke: (() => void) | null = null;
  const origWindow = (globalThis as Record<string, unknown>).window;

  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string) => {
        if (cmd === "update_restart_and_apply") {
          invokeCount += 1;
          await new Promise<void>((resolve) => {
            releaseInvoke = resolve;
          });
          return undefined;
        }
        return null;
      },
    },
  };

  try {
    updateStore.set({
      installPhase: "ready",
      installError: null,
      info: {
        current: "0.3.8",
        latest: "0.3.9",
        hasUpdate: true,
        downloadUrl: "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.9/herdr-pocket-0.3.9-macos-arm64.dmg",
        downloadUrls: [],
        pageUrl: "https://github.com/Crosery/herdr-pocket/releases/tag/v0.3.9",
        source: "github.com",
        region: "global",
        regionReason: "config",
      },
    });

    const p1 = restartToApplyUpdate();
    const p2 = restartToApplyUpdate();
    const p3 = restartToApplyUpdate();

    assert.equal(p1, p2, "concurrent callers must share the exact same in-flight promise");
    assert.equal(p2, p3);
    assert.equal(updateStore.get().installPhase, "restarting");

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(invokeCount, 1, "update_restart_and_apply must only be invoked once");

    releaseInvoke?.();
    await Promise.all([p1, p2, p3]);
    assert.equal(invokeCount, 1);
  } finally {
    updateStore.set({ installPhase: "idle", installError: null, info: null });
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = origWindow;
    }
  }
});
