/**
 * Real Headless Chromium (Vite + CDP) UI/UX E2E for `v0.3.46-beta.33` Server Switch Convergence
 * & One-Click Seamless Server Migration:
 * - Covers BOTH viewports (`1440×900` & `1024×720`) × BOTH themes (`light` & `dark`)
 * - Verifies official node accurately renders「官方节点」(NEVER highlights「自建云端中继 · 当前模式」)
 * - Verifies self-hosted 3-card deployment guide is collapsed by default when connected and toggles reversibly
 * - Verifies multi-server profile list (unified Server + Account) & 1-click profile switching with zero re-pairing
 * - Verifies 1-click seamless migration end-to-end: online host migrates -> `已无感迁入`, offline host enters
 *   `待迁入列表` -> comes online -> `上线补迁` clears queue, workspace data merges (0 secrets by default)
 * - Strict visual/UX assertions: 0 native `<select>`/`<input type="checkbox">`, 0 Emoji,
 *   0 viewport clipping, 0 internal vertical squashing (`scrollHeight <= clientHeight + 2`),
 *   0 `elementFromPoint` occlusion, 0 console/page errors.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/settings-frame.css";

const OFFICIAL_URL = "https://cloud.atmamis.com";
const SELF_HOSTED_URL = "https://self.pocket.example.com";
const OFFICIAL_TOKEN = "hp_official_viewer_token_1234567890123456789012";
const SELF_TOKEN = "hp_self_viewer_token_12345678901234567890123456";

window.__POCKET_OFFICIAL_RELAY_URL__ = OFFICIAL_URL;

// Prevent background relay auto-connect from failing DNS under Chromium --host-resolver-rules.
class StubWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  constructor(url) { this.url = url; }
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
}
window.WebSocket = StubWebSocket;

const { WORKSPACE_MIGRATION_BUNDLE_PATH, WORKSPACE_MIGRATION_IMPORT_PATH } = await import("@herdr-pocket/protocol");
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { MachinesPane } = await import("/src/views/settings/FramePanes.tsx");
const { serverProfilesStore, setRemoteHostMigrateInvokerForTest, upsertServerProfile, invokeRemoteHostMigrate } = await import("/src/lib/serverProfiles.ts");
const { applyAuthenticatedPairResponse, signOut } = await import("/src/lib/relay.ts");
const { applyThemeAttribute, liveStore, settingsStore, updateSettings } = await import("/src/lib/store.ts");

const rootEl = document.getElementById("test");
rootEl.style.height = "100vh";
rootEl.style.width = "100vw";
rootEl.style.overflow = "auto";
rootEl.style.background = "var(--page)";
const root = createRoot(rootEl);

window.migrationLog = {
  pairCodesIssued: 0,
  migratedHostIds: [],
  bundleQueryStrings: [],
  importCalls: 0,
  exports: [],
  imports: [],
  offlineCameOnline: false,
};

// Intercept remote fetch for source/target servers.
window.fetch = async (input, init = {}) => {
  const urlStr = typeof input === "string" ? input : input.url;
  const u = new URL(urlStr, location.href);
  const method = (init.method || "GET").toUpperCase();

  if (u.pathname === "/v1/devices" && method === "GET") {
    if (u.origin === SELF_HOSTED_URL) {
      return Response.json({
        devices: [
          { id: "host-online", name: "Mac Studio", kind: "host", platform: "darwin", online: true, version: "0.3.46", createdAt: 1, lastSeenAt: Date.now() },
          { id: "host-offline", name: "Linux Lab", kind: "host", platform: "linux", online: window.migrationLog.offlineCameOnline, version: "0.3.46", createdAt: 1, lastSeenAt: Date.now() - 600_000 },
        ],
      });
    }
    return Response.json({ devices: [] });
  }
  if (u.pathname === "/v1/pair/codes" && method === "POST") {
    window.migrationLog.pairCodesIssued += 1;
    return Response.json({
      invitationId: "inv-" + window.migrationLog.pairCodesIssued,
      code: "MIGR-100" + window.migrationLog.pairCodesIssued,
      expiresAt: Date.now() + 300_000,
      link: u.origin + "/p/MIGR-100" + window.migrationLog.pairCodesIssued,
    });
  }
  if (u.pathname === WORKSPACE_MIGRATION_BUNDLE_PATH && (method === "GET" || method === "POST")) {
    window.migrationLog.exports.push({ source: u.origin === SELF_HOSTED_URL, method, selection: init.body ? JSON.parse(init.body) : null });
    window.migrationLog.bundleQueryStrings.push(u.search);
    return Response.json({
      schemaVersion: 1,
      exportedAt: Date.now(),
      sourceServer: SELF_HOSTED_URL,
      includesSecrets: u.search.includes("includeSecrets=1"),
      memories: [{ id: "m1", fact: "demo fact", tags: [], scope: "global", pinned: true, authority: "owner", confidence: 1, createdAt: 1, updatedAt: 2 }],
      memos: [{ id: "n1", assistantId: "main", content: "demo memo", pinned: false, aiReferenceEnabled: false, aiScope: "assistant", createdAt: 1, updatedAt: 2 }],
      tasks: [{ id: "t1", title: "demo task", dateKey: "2027-01-02", status: "todo", priority: "p1", source: "manual", createdAt: 1, updatedAt: 2 }],
      collabBots: [{ projectId: "bot1", name: "运维助理", repoPath: "/workspace/demo", color: "#E11D48", soulSummary: "", memorySummary: "", advisorEnabled: false, createdAt: 1, updatedAt: 2 }],
      assistantPreferences: { name: "小羊" },
      providers: [],
    });
  }
  if (u.pathname === WORKSPACE_MIGRATION_IMPORT_PATH && method === "POST") {
    window.migrationLog.importCalls += 1;
    const { bundle, options } = JSON.parse(init.body);
    window.migrationLog.imports.push({ target: u.origin !== SELF_HOSTED_URL, options, providers: bundle.providers, secrets: bundle.includesSecrets,
      tasks: bundle.tasks.map(t => t.id), memories: bundle.memories.map(m => m.id) });
    return Response.json({
      ok: true,
      schemaVersion: 1,
      importedAt: Date.now(),
      counts: {
        memories: { added: 1, updated: 0, skipped: 0 },
        memos: { added: 1, updated: 0, skipped: 0 },
        tasks: { added: 1, updated: 0, skipped: 0 },
        collabBots: { added: 1, updated: 0, skipped: 0 },
        providers: { added: 0, updated: 0, skipped: 0 },
        preferencesUpdated: true,
      },
      warnings: [],
    });
  }
  if (u.pathname === "/v1/auth/providers") {
    return Response.json({ enabled: false, providers: { github: { enabled: false }, google: { enabled: false } }, boundary: { authPlane: "control_plane", canDecryptE2eeContent: false } });
  }
  return Response.json({ ok: true });
};

setRemoteHostMigrateInvokerForTest(async (sourceServer, _sourceToken, hostId, params) => {
  window.migrationLog.migratedHostIds.push({ sourceServer, hostId, targetServer: params.targetServer, pairCode: params.pairCode });
  return {
    ok: true,
    previousServer: sourceServer,
    targetServer: params.targetServer,
    previousDeviceId: hostId,
    newDeviceId: "migrated-" + hostId,
    backupPath: "/tmp/hostd.json.prev-server.bak",
    preservedAgents: 2,
    migratedAt: Date.now(),
    rolledBack: false,
  };
});

async function seedAndMount(theme) {
  localStorage.clear();
  serverProfilesStore.set({ profiles: [], pendingOffline: [] });
  window.migrationLog.pairCodesIssued = 0;
  window.migrationLog.migratedHostIds = [];
  window.migrationLog.bundleQueryStrings = [];
  window.migrationLog.importCalls = 0;
  window.migrationLog.exports = [];
  window.migrationLog.imports = [];
  window.migrationLog.offlineCameOnline = false;

  upsertServerProfile({
    server: SELF_HOSTED_URL,
    token: SELF_TOKEN,
    deviceId: "viewer-self-1",
    deviceName: "MacBook Pro",
    label: "自建中继 · self.pocket.example.com",
    account: { kind: "self_hosted_default", label: "默认机主账号" },
    lastKnownHosts: [
      { id: "host-online", name: "Mac Studio", platform: "darwin", online: true, version: "0.3.46", lastSeenAt: Date.now() },
      { id: "host-offline", name: "Linux Lab", platform: "linux", online: false, version: "0.3.46", lastSeenAt: Date.now() - 600_000 },
    ],
  });

  await applyAuthenticatedPairResponse(
    OFFICIAL_URL,
    {
      token: OFFICIAL_TOKEN,
      device: { id: "viewer-off-1", name: "MacBook Pro", kind: "viewer", online: true, createdAt: Date.now(), lastSeenAt: Date.now() },
    },
    { isOfficial: true, account: { kind: "official", label: "Owner Official", provider: "github" } },
  );

  liveStore.set({
    link: "online",
    hasSnapshot: true,
    rttMs: 28,
    relayConnectMs: 42,
    lastPongAt: Date.now(),
    devices: {
      "viewer-off-1": { id: "viewer-off-1", name: "MacBook Pro", kind: "viewer", online: true, createdAt: Date.now(), lastSeenAt: Date.now() },
    },
    agents: {},
    spaces: {},
  });
  updateSettings({ theme });
  applyThemeAttribute(theme);

  flushSync(() => {
    root.render(
      h(ToastProvider, null,
        h("div", { className: "settings-frame", "data-narrow-view": "detail" },
          h("nav", { className: "sf-nav" }, h("div", { className: "sf-title" }, "设置")),
          h("div", { className: "sf-main" },
            h("div", { className: "sf-main-head" }, h("span", { className: "sf-main-head-title" }, "电脑与中继")),
            h("div", { className: "sf-body tinted", role: "region", tabIndex: -1 },
              h("div", { className: "sf-page sf-page-enter" },
                h(MachinesPane, {
                  onConnectRelay: () => {},
                  onPairPhone: () => {},
                  onAddComputer: () => {},
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });
}

function auditLayout(rootSelector = "body") {
  const container = document.querySelector(rootSelector);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const nativeControls = container.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length;
  const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;
  const hasEmoji = emojiRe.test(container.innerText || "");

  // Audit all server/migration cards, buttons, badges, checkboxes, and disclosure toggle (inside modal when open).
  const modal = document.querySelector('[role="dialog"]');
  const scopeRoot = modal || container;
  const scope = [
    ...scopeRoot.querySelectorAll('[data-testid="current-server-card"], [data-testid="official-server-login"], [data-testid="server-migration-root"], [data-testid="self-hosted-deploy-disclosure"]'),
  ];
  const squashed = [];
  const clipped = [];
  const occluded = [];

  const interactiveSelector = 'button, [role="checkbox"], [role="combobox"], .sf-mig-profile-row, .sf-mig-host-row, .sf-deploy-toggle';
  const checked = new Set();
  const originalScroll = new Map();
  const controlSelector = 'button, [role="checkbox"], [role="combobox"]';
  let controls = 0;
  for (const s of scope) {
    for (const el of [s, ...s.querySelectorAll(interactiveSelector)]) {
      if (checked.has(el)) continue;
      checked.add(el);
      let r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (!el.getClientRects().length || cs.visibility === "hidden" || cs.display === "none") continue;
      if (r.left < -1 || r.right > vw + 1) {
        clipped.push({ tag: el.tagName, testid: el.getAttribute("data-testid"), left: r.left, right: r.right, vw });
      }
      if (el.matches(controlSelector)) {
        // A DOMRect inside the browser window can still be outside the settings
        // scrollport. Bring every control into reach, including initially off-screen rows.
        for (let p = el.parentElement; p; p = p.parentElement) {
          if (!originalScroll.has(p)) originalScroll.set(p, [p.scrollLeft, p.scrollTop]);
        }
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        r = el.getBoundingClientRect();
        let left = 0, top = 0, right = vw, bottom = vh;
        for (let p = el.parentElement; p; p = p.parentElement) {
          const style = getComputedStyle(p);
          const bounds = p.getBoundingClientRect();
          if (style.overflowX !== "visible") {
            left = Math.max(left, bounds.left); right = Math.min(right, bounds.right);
          }
          if (style.overflowY !== "visible") {
            top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom);
          }
        }
        if (!r.width || !r.height || r.left < left || r.right > right || r.top < top || r.bottom > bottom) {
          clipped.push({ testid: el.dataset.testid, text: el.textContent.slice(0,40), actual: r.toJSON(), left, right, top, bottom });
        }
        controls++;
      }
      if (el.scrollHeight > el.clientHeight + 2 && cs.overflowY !== "auto" && cs.overflowY !== "scroll") {
        squashed.push({ tag: el.tagName, testid: el.getAttribute("data-testid"), text: (el.textContent || "").slice(0, 40), scrollH: el.scrollHeight, clientH: el.clientHeight });
      }
      if (el.matches(controlSelector)) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || (hit !== el && !el.contains(hit))) {
          occluded.push({ tag: el.tagName, testid: el.getAttribute("data-testid"), text: (el.textContent || "").slice(0, 30), hitTag: hit?.tagName, hitClass: hit?.className, hitParent: hit?.parentElement?.className, cy });
        }
      }
    }
  }
  for (const [el,[left,top]] of originalScroll) {
    if (el.scrollLeft !== left || el.scrollTop !== top) el.scrollTo({left,top,behavior:"instant"});
  }
  const restored = [...originalScroll].every(([el,[left,top]])=>el.scrollLeft===left && el.scrollTop===top);
  return { nativeControls, hasEmoji, clipped, squashed, occluded, controls, restored };
}

async function testWsAndSecurityHardening() {
  // 1. Auto-snapshot on mount for upgraded existing self-hosted user (empty profiles initially).
  localStorage.clear();
  serverProfilesStore.set({ profiles: [], pendingOffline: [] });
  await applyAuthenticatedPairResponse(SELF_HOSTED_URL, {
    token: SELF_TOKEN,
    device: { id: "viewer-self-upgrade", name: "Upgraded Mac", kind: "viewer", online: true, createdAt: 1, lastSeenAt: Date.now() },
  });
  // Clear profiles to simulate a freshly upgraded client whose store was empty while connected.
  serverProfilesStore.set({ profiles: [], pendingOffline: [] });
  liveStore.set({
    link: "online", hasSnapshot: true, rttMs: 12, relayConnectMs: 20, lastPongAt: Date.now(),
    devices: {
      "host-live-self": { id: "host-live-self", name: "Existing Self Host", kind: "host", platform: "darwin", online: true, version: "0.3.46", createdAt: 1, lastSeenAt: Date.now() },
    },
    agents: {}, spaces: {},
  });
  flushSync(() => {
    root.render(
      h(ToastProvider, null,
        h("div", { className: "settings-frame" },
          h(MachinesPane, { onConnectRelay: () => {}, onPairPhone: () => {}, onAddComputer: () => {} }),
        ),
      ),
    );
  });
  const snapshotted = serverProfilesStore.get().profiles.find((p) => p.server === SELF_HOSTED_URL);
  const autoSnapshottedHosts = snapshotted?.lastKnownHosts?.map((x) => x.id) ?? [];

  // 2. Sign-out purges revoked server profile & token immediately.
  await signOut();
  const afterSignOutHasSelf = serverProfilesStore.get().profiles.some((p) => p.server === SELF_HOSTED_URL);

  // 3. Tauri mode NEVER writes tokens to localStorage and scrubs any legacy copy.
  localStorage.setItem("atmamis-server-profiles-v1", '{"profiles":[{"server":"https://stale.example.com","token":"stale"}]}');
  window.__TAURI_INTERNALS__ = { invoke: async () => null };
  upsertServerProfile({
    server: OFFICIAL_URL, token: OFFICIAL_TOKEN, deviceId: "dev-tauri-1", deviceName: "Tauri Mac", isOfficial: true,
  });
  const tauriLocalStorageAfterWrite = localStorage.getItem("atmamis-server-profiles-v1");
  delete window.__TAURI_INTERNALS__;

  // 4. invokeRemoteHostMigrate WS hardening: unauthorized -> immediate fail; RPC sent ONLY after welcome; error frame -> immediate fail.
  setRemoteHostMigrateInvokerForTest(null);
  const prevFetch = window.fetch;
  const prevWs = window.WebSocket;
  let unauthErr = "";
  window.fetch = async () => new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401, headers: { "Content-Type": "application/json" } });
  try {
    await invokeRemoteHostMigrate("https://unauth.pocket.example.com", "hp_dead_token_012345678901234567890123456789", "h1", { targetServer: OFFICIAL_URL, pairCode: "ABCD-1234" }, 2_000);
  } catch (e) { unauthErr = e instanceof Error ? e.message : String(e); }

  // Verify RPC waits for welcome and rejects immediately on error frame.
  let sentBeforeWelcome = false;
  let sentAfterWelcome = false;
  let errorFrameErr = "";
  window.fetch = async () => Response.json({ ticket: "tk_test_1" });
  window.WebSocket = class FakeWs {
    constructor() {
      setTimeout(() => {
        if (this.onopen) this.onopen();
        setTimeout(() => {
          if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: "welcome", device: { id: "v1", kind: "viewer" } }) });
          setTimeout(() => {
            if (this.onmessage) this.onmessage({ data: JSON.stringify({ type: "error", error: { code: "forbidden", message: "拒绝迁移权限" } }) });
          }, 15);
        }, 15);
      }, 10);
    }
    send(raw) {
      const f = JSON.parse(raw);
      if (f.type === "rpc") {
        if (!this._welcomed) sentBeforeWelcome = true;
        else sentAfterWelcome = true;
      }
    }
    set onmessage(fn) {
      this._onmsg = (ev) => {
        try { if (JSON.parse(ev.data).type === "welcome") this._welcomed = true; } catch {}
        fn(ev);
      };
    }
    get onmessage() { return this._onmsg; }
    close() {}
  };
  const t0 = Date.now();
  try {
    await invokeRemoteHostMigrate("https://ws-check.pocket.example.com", SELF_TOKEN, "h1", { targetServer: OFFICIAL_URL, pairCode: "ABCD-1234" }, 5_000);
  } catch (e) { errorFrameErr = e instanceof Error ? e.message : String(e); }
  const errorFrameElapsedMs = Date.now() - t0;

  window.fetch = prevFetch;
  window.WebSocket = prevWs;
  return { autoSnapshottedHosts, afterSignOutHasSelf, tauriLocalStorageAfterWrite, unauthErr, sentBeforeWelcome, sentAfterWelcome, errorFrameErr, errorFrameElapsedMs };
}

window.run = {
  seedAndMount,
  auditLayout,
  testWsAndSecurityHardening,
  getCurrentServer: () => settingsStore.get().server,
  setOfflineCameOnline: (v) => { window.migrationLog.offlineCameOnline = v; },
  getMigrationLog: () => window.migrationLog,
  click: (sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error("missing element: " + sel);
    el.scrollIntoView({ block: "center" });
    el.click();
  },
  queryText: (sel) => document.querySelector(sel)?.textContent?.trim() ?? null,
  exists: (sel) => Boolean(document.querySelector(sel)),
  count: (sel) => document.querySelectorAll(sel).length,
  attr: (sel, name) => document.querySelector(sel)?.getAttribute(name) ?? null,
};
`;

const VIEWPORTS = [
  { width: 1440, height: 900, name: "1440x900" },
  { width: 1024, height: 720, name: "1024x720" },
] as const;

const THEMES = ["light", "dark"] as const;

test("B-33 real Chromium E2E: official node label, collapsible deploy guide, 1-click profile switch & full migration across viewports and themes", async (t) => {
  await runRendererProbe(
    t,
    { entry, entries: ["src/views/settings/FramePanes.tsx", "src/components/ServerMigrationPanel.tsx"] },
    async (page) => {
      for (const vp of VIEWPORTS) {
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        for (const theme of THEMES) {
          const ctx = `${vp.name}/${theme}`;
          await page.evalJson(`window.run.seedAndMount(${JSON.stringify(theme)})`);
          await page.waitFor('window.run.exists("[data-testid=\\"current-server-card\\"]") && window.run.exists("[data-testid=\\"machines-open-migration-modal-btn\\"]")');

          // 0. Main MachinesPane keeps current server clean & hides migration/deploy wizard inside modal until requested
          assert.equal(await page.evalJson('window.run.exists("[data-testid=\\"server-migration-panel\\"]")'), false, `${ctx}: migration panel must stay inside modal until opened`);
          assert.equal(await page.evalJson('window.run.attr("[data-testid=\\"current-server-card\\"]", "data-server-mode")'), "official", `${ctx}: mode must be official`);
          const modeBadge = await page.evalJson('window.run.queryText("[data-testid=\\"current-server-mode-badge\\"]")');
          assert.equal(modeBadge, "官方节点", `${ctx}: badge must read 官方节点`);

          // Open the Server Switch & Migration modal
          await page.evalJson('window.run.click("[data-testid=\\"machines-open-migration-modal-btn\\"]")');
          await page.waitFor('window.run.exists("[data-testid=\\"server-migration-panel\\"]")');

          // 2. Self-hosted 3-card deploy guide collapsed by default when connected, reversible toggle works,
          //    and expanding shows ZERO "当前模式" active highlight on self-hosted cards!
          assert.equal(await page.evalJson('window.run.attr("[data-testid=\\"self-hosted-deploy-toggle\\"]", "aria-expanded")'), "false", `${ctx}: deploy guide must default collapsed`);
          assert.equal(await page.evalJson('window.run.exists("[data-testid=\\"self-hosted-deploy-body\\"]")'), false, `${ctx}: deploy body hidden initially`);

          await page.evalJson('window.run.click("[data-testid=\\"self-hosted-deploy-toggle\\"]")');
          await page.waitFor('window.run.exists("[data-testid=\\"self-hosted-deploy-body\\"]")');
          assert.equal(await page.evalJson('window.run.count(".sf-access-modes .sf-access-card")'), 3, `${ctx}: 3 deploy cards when expanded`);
          assert.equal(await page.evalJson('window.run.count(".sf-access-modes .sf-access-card.is-active")'), 0, `${ctx}: official node must NOT highlight any self-hosted deploy card`);

          // Audit expanded state layout before collapsing back
          const expandedAudit = await page.evalJson("window.run.auditLayout()");
          assert.ok(expandedAudit.controls > 0 && expandedAudit.restored, `${ctx}: scrolled all expanded controls and restored offsets`);
          assert.equal(expandedAudit.nativeControls, 0, `${ctx}: 0 native controls`);
          assert.equal(expandedAudit.hasEmoji, false, `${ctx}: 0 emoji`);
          assert.deepEqual(expandedAudit.clipped, [], `${ctx}: 0 horizontal clipping (expanded)`);
          assert.deepEqual(expandedAudit.squashed, [], `${ctx}: 0 vertical squashing (expanded)`);
          assert.deepEqual(expandedAudit.occluded, [], `${ctx}: 0 elementFromPoint occlusion (expanded)`);

          // Collapse back cleanly (bidirectional reversibility)
          await page.evalJson('window.run.click("[data-testid=\\"self-hosted-deploy-toggle\\"]")');
          await page.waitFor('!window.run.exists("[data-testid=\\"self-hosted-deploy-body\\"]")');

          // 3. One-click seamless migration (online host migrates + offline host queues + workspace merges with 0 secrets by default)
          await page.evalJson('window.run.click("[data-testid=\\"run-one-click-migration-btn\\"]")');
          await page.waitFor('window.run.queryText("[data-testid=\\"migration-host-status-host-online\\"]") === "已无感迁入"');
          assert.equal(await page.evalJson('window.run.queryText("[data-testid=\\"migration-host-status-host-offline\\"]")'), "待上线补迁", `${ctx}: offline host queued`);
          assert.equal(await page.evalJson('window.run.exists("[data-testid=\\"pending-offline-migrations\\"]")'), true, `${ctx}: pending offline section visible`);
          const summary = await page.evalJson('window.run.queryText("[data-testid=\\"migration-result-summary\\"]")');
          assert.ok(summary.includes("已无感迁入 1 台在线电脑") && summary.includes("1 台离线电脑"), `${ctx}: summary mismatch: ${summary}`);

          const logAfter = await page.evalJson("window.run.getMigrationLog()");
          assert.equal(logAfter.migratedHostIds.length, 1);
          assert.equal(logAfter.migratedHostIds[0].hostId, "host-online");
          assert.equal(logAfter.bundleQueryStrings[0], "", `${ctx}: secrets must NOT be requested by default`);
          assert.equal(logAfter.importCalls, 1);
          const selection = { memories: true, memos: true, tasks: true, collabBots: true, preferences: true, providers: false, includeSecrets: false };
          assert.deepEqual(logAfter.exports, [{ source: true, method: "POST", selection }], `${ctx}: source must filter before sending to an official target`);
          assert.deepEqual(logAfter.imports, [{ target: true, options: selection, providers: [], secrets: false, tasks: ["t1"], memories: ["m1"] }]);

          // 4. Offline host comes online -> click「上线补迁」-> migrates cleanly and clears pending queue!
          await page.evalJson("window.run.setOfflineCameOnline(true)");
          await page.evalJson('window.run.click("[data-testid=\\"retry-offline-migration-btn\\"]")');
          await page.waitFor('!window.run.exists("[data-testid=\\"pending-offline-migrations\\"]")');
          const logRetry = await page.evalJson("window.run.getMigrationLog()");
          assert.equal(logRetry.migratedHostIds.length, 2);
          assert.equal(logRetry.migratedHostIds[1].hostId, "host-offline");

          // 5. Audit post-migration layout
          const postAudit = await page.evalJson("window.run.auditLayout()");
          assert.ok(postAudit.controls > 0 && postAudit.restored, `${ctx}: scrolled all post-migration controls and restored offsets`);
          assert.equal(postAudit.nativeControls, 0);
          assert.equal(postAudit.hasEmoji, false);
          assert.deepEqual(postAudit.clipped, [], `${ctx}: 0 horizontal clipping (post-migration)`);
          assert.deepEqual(postAudit.squashed, [], `${ctx}: 0 vertical squashing (post-migration)`);
          assert.deepEqual(postAudit.occluded, [], `${ctx}: 0 occlusion (post-migration)`);
          t.diagnostic(`${ctx}: ${expandedAudit.controls} expanded, ${postAudit.controls} post-migration controls: bounds, center hits, scroll restoration passed`);

          // 6. One-click profile switch to saved self-hosted profile (zero re-pairing!)
          await page.evalJson('window.run.click("[data-testid=\\"switch-server-profile-btn\\"]")');
          await page.waitFor('window.run.getCurrentServer() === "https://self.pocket.example.com"');
          assert.equal(await page.evalJson('window.run.attr("[data-testid=\\"current-server-card\\"]", "data-server-mode")'), "relay", `${ctx}: switched back to self-hosted relay`);

          // 6b. Modal closes cleanly via Escape (bidirectional reversibility)
          await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
          await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
          await page.waitFor('!window.run.exists("[data-testid=\\"server-migration-panel\\"]")');
        }
      }

      // 7. Security & reliability hardening: auto-snapshot, sign-out purge, Tauri zero-localStorage, WS welcome/error/unauthorized
      const sec = await page.evalJson("window.run.testWsAndSecurityHardening()");
      assert.deepEqual(sec.autoSnapshottedHosts, ["host-live-self"], "existing connected user must auto-snapshot current server + live hosts");
      assert.equal(sec.afterSignOutHasSelf, false, "signOut must purge signed-out server profile and token");
      assert.equal(sec.tauriLocalStorageAfterWrite, null, "Tauri mode must NEVER leave bearer tokens in localStorage");
      assert.match(sec.unauthErr, /凭证已失效/, "unauthorized stream-ticket must fail immediately");
      assert.equal(sec.sentBeforeWelcome, false, "WS RPC must NOT fire before welcome");
      assert.equal(sec.sentAfterWelcome, true, "WS RPC must fire right after welcome");
      assert.match(sec.errorFrameErr, /拒绝迁移权限/, "WS error frame must reject immediately");
      assert.ok(sec.errorFrameElapsedMs < 2_000, `error frame should fail fast, took ${sec.errorFrameElapsedMs}ms`);
    },
  );
});
