/**
 * Permanent P0 End-to-End Real Headless Chrome Regression Suite (`v0.3.46-beta.6` Track 4 — `TICK-B6-5`):
 * Tea House Invite Deep-Link End-to-End Flow across Tauri, Desktop Work/Assistant Modes, and Mobile H5 Shell:
 * 1. Cold-start `?teaInvite=<token>#k=<key>` buffering BEFORE Relay `assistantSettings` hydrate ->
 *    Work Mode (`workbenchMode: "work"`) auto-initializes Tea House identity & opens `<TeaHouseFriendConfirmModal />`
 *    with `visibleModalCount === 1`, zero clipping, and unoccluded button hit-testing (`elementFromPoint`).
 * 2. Tauri `take_pending_open_urls` / `window.__POCKET_DRAIN_OPEN_URLS__` atomic drain when `teaHouseEnabled: false`:
 *    - Displays ONE「收到茶会邀请」enable guide modal (`visibleModalCount === 1`) instead of silently dropping the link;
 *    - Re-invoking `__POCKET_DRAIN_OPEN_URLS__()` causes ZERO duplicate popups / replays;
 *    - 1-click「开启茶会并查看邀请」persists `teaHouseEnabled: true` on the real Relay, initializes identity,
 *      and seamlessly transitions into「确认添加好友」inside the SAME single modal (`visibleModalCount === 1` even in
 *      Assistant Mode with `PureAssistantStage` mounted), then accepts the friend cleanly.
 * 3. Mobile H5 narrow viewport (`390x844`, `MobileAppShell`) with `teaHouseEnabled: false` in Dark theme:
 *    - Receives `?teaInvite=...#k=...`, displays「收到茶会邀请」strictly within `390x844` bounds,
 *      1-click enables Tea House and transitions to「确认添加好友」with strictly `visibleModalCount === 1` (0 double-mount).
 *
 * Uses REAL `Relay` + REAL `Vite` + REAL `HeadlessCdpSession` (`_headlessBrowserHelper.mjs`),
 * ZERO `.tsx`/`.css` `readFileSync`, isolated `os.tmpdir()` directories cleaned in `t.after`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import {
  TeaHouseEngine,
  generateTeaVaultSyncKey,
  parseTeaInviteLink,
  type TeaTransport,
  type TeaTransportRequestOptions,
} from "@herdr-pocket/protocol";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const MODAL_WAIT_TIMEOUT_MS = 25_000;
const TEMP_CLEANUP_RETRIES = 15;
const TEMP_CLEANUP_RETRY_DELAY_MS = 100;

function makeRelayHttpTransport(port: number, token: string): TeaTransport {
  return {
    async request<T>(reqPath: string, opts?: TeaTransportRequestOptions): Promise<T> {
      const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
      const res = await fetch(`http://127.0.0.1:${port}${reqPath}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
      if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
      return json;
    },
  };
}

async function navigateWithInitScript(
  browser: HeadlessCdpSession,
  url: string,
  initScript: string,
): Promise<void> {
  const added = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
    source: initScript,
  })) as { identifier?: string };
  try {
    await browser.goto(url);
  } finally {
    if (added?.identifier) {
      await browser
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.identifier })
        .catch(() => {});
    }
  }
}

async function dismissOptionalLaterModal(browser: HeadlessCdpSession): Promise<void> {
  await browser.evalJson(`(() => {
    const btns = [...document.querySelectorAll("button")];
    const later = btns.find((b) => (b.textContent || "").trim() === "稍后再说");
    if (later instanceof HTMLElement && !later.closest('[data-testid="tea-confirm-invite-modal"], [data-testid="tea-invite-enable-prompt-modal"]')) {
      later.click();
    }
  })()`);
}

async function countVisibleModals(browser: HeadlessCdpSession): Promise<number> {
  return browser.evalJson(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"][data-state="open"]')];
    return dialogs.filter((el) => {
      if (!(el instanceof HTMLElement)) return false;
      if (el.getAttribute("data-modal-suspended") === "true" || el.classList.contains("pk-modal-suspended")) return false;
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0;
    }).length;
  })()`) as Promise<number>;
}

async function assertModalAndButtonClean(
  browser: HeadlessCdpSession,
  modalSelector: string,
  buttonSelector: string,
  label: string,
): Promise<void> {
  const audit = (await browser.evalJson(`(() => {
    const modal = document.querySelector(${JSON.stringify(modalSelector)});
    const btn = document.querySelector(${JSON.stringify(buttonSelector)});
    if (!(modal instanceof HTMLElement)) return { ok: false, reason: "modal-missing" };
    if (!(btn instanceof HTMLElement)) return { ok: false, reason: "button-missing" };
    const mr = modal.getBoundingClientRect();
    const br = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (mr.left < -1 || mr.top < -1 || mr.right > vw + 1 || mr.bottom > vh + 1) {
      return { ok: false, reason: "modal-clipped:" + JSON.stringify({ mr, vw, vh }) };
    }
    if (br.width < 4 || br.height < 4 || br.left < 0 || br.top < 0 || br.right > vw || br.bottom > vh) {
      return { ok: false, reason: "button-clipped:" + JSON.stringify({ br, vw, vh }) };
    }
    const cx = br.left + br.width / 2;
    const cy = br.top + br.height / 2;
    const topEl = document.elementFromPoint(cx, cy);
    const hit = Boolean(topEl && (topEl === btn || btn.contains(topEl) || topEl.contains(btn)));
    return {
      ok: hit,
      reason: hit ? "ok" : "occluded-by:" + (topEl ? (topEl.getAttribute("data-testid") || topEl.className || topEl.tagName) : "null"),
    };
  })()`)) as { ok: boolean; reason: string };
  assert.equal(audit.ok, true, `${label} failed geometry/hit-test audit: ${audit.reason}`);
}

describe("P0 Track 4 (TICK-B6-5): Tea House Invite Deep-Link Cold-Start Buffering, Work-Mode Mount & 1-Click Enable (Real Chrome + Real Relay)", () => {
  test("End-to-end: cold-start ?teaInvite in Work mode, Tauri take_pending_open_urls with teaHouseEnabled=false 1-click enable, and Mobile H5 390x844", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    let RelayCtor: typeof import("../../relay/src/server.ts").Relay;
    try {
      ({ Relay: RelayCtor } = await import("../../relay/src/server.ts"));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === "ERR_MODULE_NOT_FOUND") {
        t.skip("Standalone apps/desktop CI runner without apps/relay workspace deps");
        return;
      }
      throw err;
    }

    const tmpRelayDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-tea-deeplink-relay-"));
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-tea-deeplink-vite-"));
    const relay = new RelayCtor({
      dbPath: path.join(tmpRelayDir, "relay.db"),
      adminToken: "admin-p0-tea-deeplink",
      publicUrl: "https://pocket.example.com",
      log: () => {},
      releasePollIntervalMs: 0,
    });
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      await browser?.close();
      await vite?.close();
      await relay.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
      fs.rmSync(tmpRelayDir, {
        recursive: true,
        force: true,
        maxRetries: TEMP_CLEANUP_RETRIES,
        retryDelay: TEMP_CLEANUP_RETRY_DELAY_MS,
      });
    });

    const relayPort = await relay.listen(0, "127.0.0.1");
    const relayUrl = `http://127.0.0.1:${relayPort}`;

    // Create devices on real Relay: Alice (inviter) + Bob (inviter) + Carol (inviter) + Fresh Desktop Receiver
    const aliceDev = relay.store.createDevice({ kind: "viewer", name: "Alice Mac" });
    const bobDev = relay.store.createDevice({ kind: "viewer", name: "Bob Mac" });
    const carolDev = relay.store.createDevice({ kind: "viewer", name: "Carol Mac" });
    const receiverWorkDev = relay.store.createDevice({ kind: "viewer", name: "Receiver Work Mac" });
    const receiverTauriDev = relay.store.createDevice({ kind: "viewer", name: "Receiver Tauri Mac" });
    const receiverH5Dev = relay.store.createDevice({ kind: "viewer", name: "Receiver Mobile H5" });

    // Initialize Alice, Bob, Carol inviter identities on distinct Tea House accounts
    const aliceEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, aliceDev.token),
      deviceId: aliceDev.device.id,
      accountId: "alice_acct",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "林溪茶客",
    });
    await aliceEngine.init();
    const aliceInvite = await aliceEngine.createInvite("dm");
    const aliceParsed = parseTeaInviteLink(aliceInvite.url);
    assert.ok(aliceParsed?.token && aliceParsed?.handshakeKey, "Alice invite must include token & #k=");

    const bobEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, bobDev.token),
      deviceId: bobDev.device.id,
      accountId: "bob_acct",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "南风研发",
    });
    await bobEngine.init();
    const bobInvite = await bobEngine.createInvite("dm");
    const bobParsed = parseTeaInviteLink(bobInvite.url);
    assert.ok(bobParsed?.token && bobParsed?.handshakeKey, "Bob invite must include token & #k=");

    const carolEngine = new TeaHouseEngine({
      transport: makeRelayHttpTransport(relayPort, carolDev.token),
      deviceId: carolDev.device.id,
      accountId: "carol_acct",
      pairSecret: generateTeaVaultSyncKey(),
      displayName: "白露设计",
    });
    await carolEngine.init();
    const carolInvite = await carolEngine.createInvite("dm");
    const carolParsed = parseTeaInviteLink(carolInvite.url);
    assert.ok(carolParsed?.token && carolParsed?.handshakeKey, "Carol invite must include token & #k=");

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const appOrigin = `http://127.0.0.1:${vitePort}`;

    browser = await HeadlessCdpSession.launch(chromeBin);
    await browser.send("Emulation.setFocusEmulationEnabled", { enabled: true });

    const setRelayTeaHouseEnabled = async (enabled: boolean) => {
      const res = await fetch(`${relayUrl}/v1/assistant/settings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${aliceDev.token}`,
        },
        body: JSON.stringify({ teaHouseEnabled: enabled }),
      });
      assert.equal(res.ok, true, `Failed to set teaHouseEnabled=${enabled} on relay`);
    };

    const buildSessionScript = (opts: {
      theme: "light" | "dark";
      deviceId: string;
      deviceName: string;
      token: string;
      workbenchMode: "work" | "assistant";
      sharedVaultSyncKey?: string;
      tauriPendingOpenUrls?: string[];
    }) => `
      localStorage.clear();
      sessionStorage.clear();
      ${
        opts.sharedVaultSyncKey
          ? `localStorage.setItem(${JSON.stringify(`herdr.tea.vaultSyncKey.v1.${relayUrl.toLowerCase()}`)}, ${JSON.stringify(opts.sharedVaultSyncKey)});`
          : ""
      }
      localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
        server: ${JSON.stringify(relayUrl)},
        lastServer: ${JSON.stringify(relayUrl)},
        deviceName: ${JSON.stringify(opts.deviceName)},
        deviceId: ${JSON.stringify(opts.deviceId)},
        token: ${JSON.stringify(opts.token)}
      }));
      localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
        theme: ${JSON.stringify(opts.theme)},
        onboarding: "done",
        tutorialStatus: 2,
        h5LayoutMode: "desktop"
      }));
      localStorage.setItem("herdr-pocket-shell-v3", JSON.stringify({
        workbenchMode: ${JSON.stringify(opts.workbenchMode)}
      }));
      ${
        opts.tauriPendingOpenUrls
          ? `
        (() => {
          let pendingQueue = ${JSON.stringify(opts.tauriPendingOpenUrls)}.slice();
          window.__MOCK_TAKE_OPEN_URLS_CALLS__ = 0;
          window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
            unregisterListener: () => {},
          };
          window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
            transformCallback: () => 1,
            invoke: async (cmd) => {
              if (cmd === "take_pending_open_urls") {
                window.__MOCK_TAKE_OPEN_URLS_CALLS__ += 1;
                const out = pendingQueue.slice();
                pendingQueue = [];
                return out;
              }
              if (cmd === "load_auth") {
                return {
                  server: ${JSON.stringify(relayUrl)},
                  lastServer: ${JSON.stringify(relayUrl)},
                  deviceId: ${JSON.stringify(opts.deviceId)},
                  deviceName: ${JSON.stringify(opts.deviceName)},
                  token: ${JSON.stringify(opts.token)},
                };
              }
              if (cmd === "config_load") {
                return { path: "/workspace/demo/config.json", exists: false, raw: {} };
              }
              if (cmd === "query_traffic_light_metrics") {
                return { supported: false, fullscreen: false, safeLeft: 0, safeTop: 0 };
              }
              if (cmd === "plugin:event|listen") {
                return 1;
              }
              return null;
            },
          };
        })();
      `
          : ""
      }
    `;

    // Shared client-only 256-bit vault sync key for this user's paired devices
    const userVaultSyncKey = generateTeaVaultSyncKey();

    // =========================================================================
    // SCENARIO 1: Cold-start ?teaInvite=...#k=... BEFORE assistantSettings hydrate
    // in Work Mode (`workbenchMode: "work"`), with teaHouseEnabled === true on Relay
    // =========================================================================
    await setRelayTeaHouseEnabled(true);
    await browser.setViewport(1360, 860);
    const coldStartUrl = `${appOrigin}/?teaInvite=${encodeURIComponent(aliceParsed.token)}#k=${encodeURIComponent(aliceParsed.handshakeKey)}`;
    await navigateWithInitScript(
      browser,
      coldStartUrl,
      buildSessionScript({
        theme: "light",
        deviceId: receiverWorkDev.device.id,
        deviceName: receiverWorkDev.device.name,
        token: receiverWorkDev.token,
        workbenchMode: "work",
        sharedVaultSyncKey: userVaultSyncKey,
      }),
    );

    await browser.waitFor(
      `Boolean(document.querySelector('[data-testid="tea-confirm-invite-modal"]'))`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    await dismissOptionalLaterModal(browser);

    const s1Check = (await browser.evalJson(`(() => ({
      search: window.location.search,
      hash: window.location.hash,
      modalText: document.querySelector('[data-testid="tea-confirm-invite-modal"]')?.textContent || "",
      confirmInstances: document.querySelectorAll('[data-testid="tea-confirm-invite-modal"]').length,
    }))()`)) as { search: string; hash: string; modalText: string; confirmInstances: number };

    assert.equal(s1Check.search.includes("teaInvite"), false, "Location query must be cleaned without losing invite");
    assert.equal(s1Check.confirmInstances, 1, "Exactly 1 Friend Confirm Modal must be mounted");
    assert.ok(s1Check.modalText.includes("林溪茶客"), `Expected inviter name 林溪茶客 in modal: ${s1Check.modalText}`);
    assert.equal(await countVisibleModals(browser), 1, "visibleModalCount must strictly be 1 in Work mode");
    await assertModalAndButtonClean(
      browser,
      '[data-testid="tea-confirm-invite-modal"]',
      '[data-testid="tea-accept-invite-btn"]',
      "Scenario 1 Work-mode cold-start confirm modal",
    );

    // Accept Alice cleanly -> modal closes to 0 visible modals
    await browser.evalJson(`document.querySelector('[data-testid="tea-accept-invite-btn"]')?.click()`);
    await browser.waitFor(
      `!document.querySelector('[data-testid="tea-confirm-invite-modal"]')`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    assert.equal(await countVisibleModals(browser), 0, "Modal must close cleanly after accepting Alice");

    // =========================================================================
    // SCENARIO 2: Tauri take_pending_open_urls atomic drain with teaHouseEnabled === false
    // in Assistant Mode -> 1-click「开启茶会并查看邀请」-> seamless Friend Confirm Modal
    // =========================================================================
    await setRelayTeaHouseEnabled(false);
    await browser.setViewport(1360, 860);
    const bobDeepLink = `herdrpocket://tea/invite/${bobParsed.token}#k=${bobParsed.handshakeKey}`;
    await navigateWithInitScript(
      browser,
      `${appOrigin}/`,
      buildSessionScript({
        theme: "light",
        deviceId: receiverTauriDev.device.id,
        deviceName: receiverTauriDev.device.name,
        token: receiverTauriDev.token,
        workbenchMode: "assistant",
        sharedVaultSyncKey: userVaultSyncKey,
        tauriPendingOpenUrls: [bobDeepLink],
      }),
    );

    await browser.waitFor(
      `Boolean(document.querySelector('[data-testid="tea-invite-enable-prompt-modal"]'))`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    await dismissOptionalLaterModal(browser);

    const s2PromptCheck = (await browser.evalJson(`(() => ({
      promptText: document.querySelector('[data-testid="tea-invite-enable-prompt-modal"]')?.textContent || "",
      btnText: document.querySelector('[data-testid="tea-invite-enable-confirm-btn"]')?.textContent || "",
      takeCalls: window.__MOCK_TAKE_OPEN_URLS_CALLS__ || 0,
      hasDrainHook: typeof window.__POCKET_DRAIN_OPEN_URLS__ === "function",
    }))()`)) as { promptText: string; btnText: string; takeCalls: number; hasDrainHook: boolean };

    assert.equal(s2PromptCheck.hasDrainHook, true, "App.tsx must register window.__POCKET_DRAIN_OPEN_URLS__");
    assert.ok(s2PromptCheck.takeCalls >= 1, "App.tsx must call take_pending_open_urls on Tauri mount");
    assert.ok(
      s2PromptCheck.btnText.includes("开启茶会并查看邀请"),
      `Expected 1-click enable CTA, got: ${s2PromptCheck.btnText}`,
    );
    assert.equal(await countVisibleModals(browser), 1, "visibleModalCount must strictly be 1 for enable guide modal");
    await assertModalAndButtonClean(
      browser,
      '[data-testid="tea-invite-enable-prompt-modal"]',
      '[data-testid="tea-invite-enable-confirm-btn"]',
      "Scenario 2 Tauri disabled-to-enabled prompt modal",
    );

    // Calling __POCKET_DRAIN_OPEN_URLS__ again must NOT replay or duplicate modals
    await browser.evalJson(`window.__POCKET_DRAIN_OPEN_URLS__?.()`);
    assert.equal(await countVisibleModals(browser), 1, "Second drain must leave visibleModalCount strictly at 1");

    // Click「开启茶会并查看邀请」-> enables Tea House on Relay -> auto-inits -> seamlessly shows Friend Confirm Modal!
    await browser.evalJson(`document.querySelector('[data-testid="tea-invite-enable-confirm-btn"]')?.click()`);
    await browser.waitFor(
      `Boolean(document.querySelector('[data-testid="tea-confirm-invite-modal"]'))`,
      MODAL_WAIT_TIMEOUT_MS,
    );

    const s2ConfirmCheck = (await browser.evalJson(`(() => ({
      modalText: document.querySelector('[data-testid="tea-confirm-invite-modal"]')?.textContent || "",
      confirmInstances: document.querySelectorAll('[data-testid="tea-confirm-invite-modal"]').length,
      enablePromptInstances: document.querySelectorAll('[data-testid="tea-invite-enable-prompt-modal"]').length,
    }))()`)) as { modalText: string; confirmInstances: number; enablePromptInstances: number };

    assert.equal(s2ConfirmCheck.enablePromptInstances, 0, "Enable guide card must cleanly hand off to confirm card");
    assert.equal(
      s2ConfirmCheck.confirmInstances,
      1,
      "PureAssistantStage + App root must NEVER double-mount TeaHouseFriendConfirmModal",
    );
    assert.ok(s2ConfirmCheck.modalText.includes("南风研发"), `Expected Bob name 南风研发, got: ${s2ConfirmCheck.modalText}`);
    assert.equal(await countVisibleModals(browser), 1, "visibleModalCount must remain strictly 1 after handoff");

    // Verify Relay persisted teaHouseEnabled: true
    const settingsRes = await fetch(`${relayUrl}/v1/assistant/settings`, {
      headers: { authorization: `Bearer ${receiverTauriDev.token}` },
    });
    const settingsJson = (await settingsRes.json()) as { teaHouseEnabled?: boolean };
    assert.equal(settingsJson.teaHouseEnabled, true, "1-click enable must persist teaHouseEnabled=true on Relay");

    // Accept Bob -> modal closes
    await browser.evalJson(`document.querySelector('[data-testid="tea-accept-invite-btn"]')?.click()`);
    await browser.waitFor(
      `!document.querySelector('[data-testid="tea-confirm-invite-modal"]')`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    assert.equal(await countVisibleModals(browser), 0, "Modal must close cleanly after accepting Bob");

    // =========================================================================
    // SCENARIO 3: Mobile H5 narrow viewport (390x844, Dark theme) with teaHouseEnabled === false
    // =========================================================================
    await setRelayTeaHouseEnabled(false);
    await browser.setViewport(390, 844);
    const h5InviteUrl = `${appOrigin}/?teaInvite=${encodeURIComponent(carolParsed.token)}#k=${encodeURIComponent(carolParsed.handshakeKey)}`;
    await navigateWithInitScript(
      browser,
      h5InviteUrl,
      buildSessionScript({
        theme: "dark",
        deviceId: receiverH5Dev.device.id,
        deviceName: receiverH5Dev.device.name,
        token: receiverH5Dev.token,
        workbenchMode: "assistant",
        sharedVaultSyncKey: userVaultSyncKey,
      }),
    );

    await browser.waitFor(
      `Boolean(document.querySelector('[data-testid="tea-invite-enable-prompt-modal"]'))`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    await dismissOptionalLaterModal(browser);
    assert.equal(await countVisibleModals(browser), 1, "H5 narrow viewport must render strictly 1 visible modal");
    await assertModalAndButtonClean(
      browser,
      '[data-testid="tea-invite-enable-prompt-modal"]',
      '[data-testid="tea-invite-enable-confirm-btn"]',
      "Scenario 3 Mobile H5 390x844 Dark enable prompt modal",
    );

    await browser.evalJson(`document.querySelector('[data-testid="tea-invite-enable-confirm-btn"]')?.click()`);
    await browser.waitFor(
      `Boolean(document.querySelector('[data-testid="tea-confirm-invite-modal"]'))`,
      MODAL_WAIT_TIMEOUT_MS,
    );
    const s3Check = (await browser.evalJson(`(() => ({
      modalText: document.querySelector('[data-testid="tea-confirm-invite-modal"]')?.textContent || "",
      confirmInstances: document.querySelectorAll('[data-testid="tea-confirm-invite-modal"]').length,
    }))()`)) as { modalText: string; confirmInstances: number };
    assert.equal(s3Check.confirmInstances, 1, "MobileAppShell + App root must NEVER double-mount confirm modal");
    assert.ok(s3Check.modalText.includes("白露设计"), `Expected Carol name 白露设计, got: ${s3Check.modalText}`);
    assert.equal(await countVisibleModals(browser), 1, "visibleModalCount must remain strictly 1 on Mobile H5");
    await assertModalAndButtonClean(
      browser,
      '[data-testid="tea-confirm-invite-modal"]',
      '[data-testid="tea-accept-invite-btn"]',
      "Scenario 3 Mobile H5 390x844 Dark confirm modal",
    );

    // Zero uncaught page errors or unexpected console errors across all 3 scenarios
    assert.deepEqual(browser.pageErrors, [], `Unexpected page errors: ${JSON.stringify(browser.pageErrors)}`);
    const unexpectedConsoleErrors = browser.consoleErrors.filter(
      (msg) => !msg.includes("[app.resource] failed to load <video>"),
    );
    assert.deepEqual(
      unexpectedConsoleErrors,
      [],
      `Unexpected console errors: ${JSON.stringify(unexpectedConsoleErrors)}`,
    );
  });
});
