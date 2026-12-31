/**
 * Deterministic Phase A Desktop Memory Slimming & Bundle Splitting Regression Suite:
 * - WebGL pool active cap <= 2 (`resolveDesktopActiveWebglLimit() <= 2`) & hidden VRAM decay
 * - Balanced Vite `manualChunks` configuration (`vendor-radix`, `vendor-markdown`, `vendor-qr`, `vendor-motion`)
 * - Compiled production bundle verification (`dist/index.html` never statically links/preloads
 *   `vendor-monaco` or lazy secondary views when `dist/` is built)
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";
import {
  IDLE_WARM_DECAY_MS,
  MAX_DESKTOP_ACTIVE_WEBGL_POOL,
  MAX_IDLE_WARM_SLOTS,
  acquireWebglSlot,
  getActiveWebglPoolCount,
  markWebglSlotInactive,
  resetWebglPoolForTest,
  resolveDesktopActiveWebglLimit,
} from "../src/lib/terminalWebglPool.ts";

const DESKTOP_ROOT = resolve(fileURLToPath(import.meta.url), "../..");

afterEach(() => {
  resetWebglPoolForTest();
});

describe("B32 Desktop Memory Slimming Phase A & Lazy Bundle Splitting", () => {
  it("caps active desktop terminal WebGL2 contexts at <= 2 and releases hidden tab VRAM on decay", async () => {
    assert.ok(MAX_DESKTOP_ACTIVE_WEBGL_POOL <= 2, `expected MAX_DESKTOP_ACTIVE_WEBGL_POOL <= 2, got ${MAX_DESKTOP_ACTIVE_WEBGL_POOL}`);
    assert.ok(resolveDesktopActiveWebglLimit() <= 2, "expected resolveDesktopActiveWebglLimit() <= 2");
    assert.ok(MAX_IDLE_WARM_SLOTS <= 1, `expected MAX_IDLE_WARM_SLOTS <= 1, got ${MAX_IDLE_WARM_SLOTS}`);
    assert.ok(IDLE_WARM_DECAY_MS <= 5_000, `expected IDLE_WARM_DECAY_MS <= 5000ms, got ${IDLE_WARM_DECAY_MS}`);

    const cap = resolveDesktopActiveWebglLimit();
    const k1 = Symbol("pane-1");
    const k2 = Symbol("pane-2");
    const k3 = Symbol("pane-3");
    const evicted: string[] = [];

    assert.equal(acquireWebglSlot(k1, () => evicted.push("p1"), { maxSlots: cap }), true);
    assert.equal(acquireWebglSlot(k2, () => evicted.push("p2"), { maxSlots: cap }), true);
    // 3rd simultaneous active context MUST be rejected when cap === 2
    assert.equal(acquireWebglSlot(k3, () => evicted.push("p3"), { maxSlots: cap }), false);
    assert.equal(getActiveWebglPoolCount(), 2);

    // Marking pane-1 inactive allows pane-3 to take its slot and evict pane-1 asynchronously
    markWebglSlotInactive(k1, { maxIdleSlots: 0, decayMs: 500 });
    assert.equal(acquireWebglSlot(k3, () => evicted.push("p3"), { maxSlots: cap }), true);
    assert.equal(getActiveWebglPoolCount(), 2);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(evicted, ["p1"]);

    // Marking pane-2 inactive with maxIdleSlots: 0 releases its VRAM after decay
    markWebglSlotInactive(k2, { maxIdleSlots: 0, decayMs: 10 });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(evicted.includes("p2"), true, "hidden tab WebGL context must be evicted after decay");
    assert.equal(getActiveWebglPoolCount(), 1, "only active pane-3 should remain in pool");
  });

  it("configures balanced Vite manualChunks and keeps compiled dist/index.html free of eager Monaco/lazy chunks", () => {
    const viteSrc = readFileSync(resolve(DESKTOP_ROOT, "vite.config.ts"), "utf8");
    assert.match(viteSrc, /return "vendor-radix";/);
    assert.match(viteSrc, /return "vendor-markdown";/);
    assert.match(viteSrc, /return "vendor-qr";/);
    assert.match(viteSrc, /return "vendor-motion";/);

    const distIndex = resolve(DESKTOP_ROOT, "dist/index.html");
    const distAssetsDir = resolve(DESKTOP_ROOT, "dist/assets");
    if (existsSync(distIndex) && existsSync(distAssetsDir)) {
      const html = readFileSync(distIndex, "utf8");
      const assets = readdirSync(distAssetsDir);
      assert.doesNotMatch(html, /vendor-monaco/i, "dist/index.html must never statically preload vendor-monaco");
      assert.doesNotMatch(html, /MobileAppShell/i, "dist/index.html must never statically preload MobileAppShell");
      assert.doesNotMatch(html, /SettingsFrame/i, "dist/index.html must never statically preload SettingsFrame");
      assert.doesNotMatch(html, /PluginsPane/i, "dist/index.html must never statically preload PluginsPane");
      assert.ok(assets.some((a) => /^MobileAppShell-.*\.js$/.test(a)), "MobileAppShell must emit its own lazy chunk");
      assert.ok(assets.some((a) => /^SettingsFrame-.*\.js$/.test(a)), "SettingsFrame must emit its own lazy chunk");
      assert.ok(assets.some((a) => /^PluginsPane-.*\.js$/.test(a)), "PluginsPane must emit its own lazy chunk");
      assert.ok(assets.some((a) => /^QuotasPane-.*\.js$/.test(a)), "QuotasPane must emit its own lazy chunk");
      assert.ok(assets.some((a) => /^AssistantOnboardingModal-.*\.js$/.test(a)), "AssistantOnboardingModal must emit its own lazy chunk");
    }
  });
});
