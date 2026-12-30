/**
 * Contract & ArkTS shell tests for HarmonyOS NEXT P0/P1 invariants (hermetic, zero desktop node_modules):
 * - P0 #3: `module.json5` splits Home launcher skill & browsable dual-scheme OAuth deep-link skill (`herdrpocket` + `atmamis`).
 * - P0 #4: WebView renderer recovery detaches URL listener and re-queues OAuth callbacks without silent drop.
 * - P1 #5: 3-button virtual nav bar safe-area (`Math.max(navArea, sysArea)`) + `TYPE_KEYBOARD` avoid-area + Harmony keyboard CSS.
 * - P1 #6: `.mp4` / `.webmanifest` MIME + HTTP `Range` (`206 Partial Content`) + `WebDownloadDelegate` + honest notification permission & `pref.flush().catch(...)`.
 *
 * Runtime tests importing `apps/desktop/src/lib/{pwa,bridge}.ts` live in
 * `apps/desktop/test/t077-harmony-web-shell-invariants.test.ts`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const readRepo = (rel: string): string => readFileSync(join(REPO_ROOT, rel), "utf8");

describe("HarmonyOS NEXT Shell — P0 Launcher & Dual-Scheme OAuth Deep-Link Manifest", () => {
  test("module.json5 declares two independent skills: Home icon (no uris) and Browsable (herdrpocket + atmamis)", () => {
    const raw = readRepo("apps/harmony/entry/src/main/module.json5");
    const parsed = JSON.parse(raw) as {
      module: {
        abilities: Array<{
          name: string;
          skills: Array<{ entities?: string[]; actions?: string[]; uris?: Array<{ scheme?: string }> }>;
        }>;
      };
    };
    const entry = parsed.module.abilities.find((a) => a.name === "EntryAbility");
    assert.ok(entry, "EntryAbility must exist");
    assert.equal(entry.skills.length, 2, "skills must be split into 2 independent entries");

    const homeSkill = entry.skills.find((s) => s.entities?.includes("entity.system.home"));
    assert.ok(homeSkill, "home launcher skill must exist");
    assert.deepEqual(homeSkill.entities, ["entity.system.home"]);
    assert.deepEqual(homeSkill.actions, ["action.system.home"]);
    assert.equal(homeSkill.uris, undefined, "home launcher skill must NOT carry uris");

    const browsableSkill = entry.skills.find((s) => s.entities?.includes("entity.system.browsable"));
    assert.ok(browsableSkill, "browsable deep-link skill must exist");
    assert.deepEqual(browsableSkill.entities, ["entity.system.browsable"]);
    assert.deepEqual(browsableSkill.actions, ["ohos.want.action.viewData"]);
    const schemes = (browsableSkill.uris ?? []).map((u) => u.scheme).sort();
    assert.deepEqual(schemes, ["atmamis", "herdrpocket"]);
  });
});

describe("HarmonyOS NEXT Shell — P0 Renderer Recovery OAuth Callback Preservation", () => {
  test("Index.ets & PocketHarmonyBridge.ets detach listeners in scheduleWebRecovery, re-queue on !pageReady, and drain on onPageEnd", () => {
    const indexEts = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
    const bridgeEts = readRepo("apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");

    assert.match(indexEts, /private scheduleWebRecovery\(\): void \{[\s\S]*?this\.pageReady = false;[\s\S]*?this\.bridge\.setOpenUrlListener\(null\);/);
    assert.match(indexEts, /private pushOpenUrl\(url: string\): void \{[\s\S]*?if \(!this\.pageReady\) \{[\s\S]*?this\.bridge\.setOpenUrlListener\(null\);[\s\S]*?this\.bridge\.setPendingOpenUrl\(url\);[\s\S]*?return;/);
    assert.match(indexEts, /\.onPageEnd\(\(\) => \{[\s\S]*?this\.bridge\.takePendingOpenUrl\(\);/);
    assert.match(bridgeEts, /takePendingOpenUrl\(\): string \{/);
    assert.match(bridgeEts, /consumePendingOpenUrl\(\): string \{[\s\S]*?return this\.takePendingOpenUrl\(\);/);

    // Deterministic behavioral simulation of the exact recovery -> OAuth callback -> onPageEnd lifecycle
    let pendingUrl = "";
    let urlListener: ((url: string) => void) | null = null;
    let pageReady = true;
    const deliveredToWeb: string[] = [];

    const bridge = {
      setOpenUrlListener(l: ((url: string) => void) | null) {
        urlListener = l;
        if (l && pendingUrl) {
          const u = this.takePendingOpenUrl();
          if (u) l(u);
        }
      },
      setPendingOpenUrl(u: string) {
        if (urlListener) urlListener(u);
        else pendingUrl = u;
      },
      takePendingOpenUrl() {
        const u = pendingUrl;
        pendingUrl = "";
        return u;
      },
    };
    const pushOpenUrl = (u: string) => {
      if (!pageReady) {
        bridge.setOpenUrlListener(null);
        bridge.setPendingOpenUrl(u);
        return;
      }
      deliveredToWeb.push(u);
    };

    // Initial load registers listener
    bridge.setOpenUrlListener(pushOpenUrl);
    // Renderer exits -> scheduleWebRecovery
    pageReady = false;
    bridge.setOpenUrlListener(null);
    // OAuth callback arrives via onNewWant during renderer recovery
    const callbackUrl = "herdrpocket://auth/callback#sessionToken=tok_1&provider=github&tenantId=t1&expiresAt=9999999999999&state=st1";
    bridge.setPendingOpenUrl(callbackUrl);
    assert.equal(deliveredToWeb.length, 0, "must buffer until WebView page is ready");
    // Recovery completes -> onPageEnd fires
    pageReady = true;
    bridge.setOpenUrlListener(pushOpenUrl);
    const tail = bridge.takePendingOpenUrl();
    if (tail) pushOpenUrl(tail);
    assert.deepEqual(deliveredToWeb, [callbackUrl], "OAuth callback must be delivered exactly once after recovery");
  });
});

describe("HarmonyOS NEXT Shell — P1 Nav-Bar Safe Area, Soft Keyboard Avoidance, Live Avatar MP4 Range, Downloads & Honest Notifications", () => {
  test("EntryAbility.ets covers 3-button nav bar and TYPE_KEYBOARD; Index.ets serves MP4 Range 206 + WebDownloadDelegate; Bridge handles real notify & flush.catch", () => {
    const entryEts = readRepo("apps/harmony/entry/src/main/ets/entryability/EntryAbility.ets");
    const indexEts = readRepo("apps/harmony/entry/src/main/ets/pages/Index.ets");
    const bridgeEts = readRepo("apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");
    const kbCss = readRepo("apps/desktop/src/styles/harmony-keyboard.css");

    // 1. 3-button virtual nav bar + TYPE_KEYBOARD
    assert.match(entryEts, /Math\.max\(navArea\.bottomRect\.height,\s*sysArea\.bottomRect\.height\)/);
    assert.match(entryEts, /AvoidAreaType\.TYPE_KEYBOARD/);
    assert.match(entryEts, /setKeyboard\(/);
    assert.match(kbCss, /html\[data-client="harmony"\]\[data-kb-open="true"\]/);

    // 2. Live Avatar .mp4 + .webmanifest + HTTP Range 206 + Accept-Ranges + Content-Range + 416
    assert.match(indexEts, /lower\.endsWith\('\.mp4'\)[\s\S]*?mime:\s*'video\/mp4'/);
    assert.match(indexEts, /lower\.endsWith\('\.webmanifest'\)[\s\S]*?mime:\s*'application\/manifest\+json'/);
    assert.match(indexEts, /Accept-Ranges/);
    assert.match(indexEts, /Content-Range/);
    assert.match(indexEts, /setResponseCode\(206\)/);
    assert.match(indexEts, /setResponseCode\(416\)/);

    // 3. WebDownloadDelegate mounted for blob: downloads
    assert.match(indexEts, /new webview\.WebDownloadDelegate\(\)/);
    assert.match(indexEts, /setDownloadDelegate\(/);
    assert.match(indexEts, /onBeforeDownload\(/);

    // 4. Honest notification permission + pref.flush().catch
    assert.match(bridgeEts, /notificationManager\.isNotificationEnabled\(\)/);
    assert.match(bridgeEts, /notificationManager\.requestEnableNotification\(this\.context\)/);
    const flushMatches = bridgeEts.match(/this\.pref\.flush\(\)\.catch\(/g) ?? [];
    assert.equal(flushMatches.length, 2, "both setPref and deletePref must catch pref.flush() rejections");
    assert.match(indexEts, /PROXY_ASYNC_METHODS[\s\S]*?'notify'/);
  });
});
