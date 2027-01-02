/**
 * End-to-end mixed-version Server Migration regression suite (Node + Real Headless Chromium):
 * 1. Legacy `beta.32` hostd (`0.3.46-beta.32`) pre-flight guard: NEVER mints unused target pair codes,
 *    never leaks raw `unknown method host.migrateServer`, surfaces inline 1-click upgrade & manual CLI fallback.
 * 2. Runtime `unsupported` / `bad_request` rejection: `迁入失败` badge renders semantic danger RED
 *    (computed RGB red > blue in both Light & Dark — never blue accent), and summary reports definite failure.
 * 3. 1-click `upgradeLegacySourceHostAndMigrate`: dispatches `tools.update({ targets: ["hostd"] })` over
 *    source WS -> polls until host returns at `0.3.46-beta.33` -> automatically runs `host.migrateServer` -> `已无感迁入`.
 * 4. Legacy `beta.32` source Relay returning 404 on BOTH `GET` (full) and `POST` (partial/official) workspace bundle
 *    -> clean Chinese recovery message + proactive `/v1/health` legacy notice.
 * 5. Transport disconnect (`unverified_transport`) where host actually arrived online on target `/v1/devices`
 *    -> auto-confirmed as `已无感迁入` (`migrated: 1, failed: 0`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  WORKSPACE_MIGRATION_BUNDLE_PATH,
  type WorkspaceMigrationSelection,
} from "@herdr-pocket/protocol";
import {
  MigrationRpcError,
  buildManualHostReconnectCommand,
  formatMigrationErrorForUser,
  runOneClickServerMigration,
  serverProfilesStore,
  setRemoteHostMigrateInvokerForTest,
  setRemoteSourceRpcInvokerForTest,
  upgradeLegacySourceHostAndMigrate,
} from "../src/lib/serverProfiles.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const FULL_WORKSPACE_SELECTION: WorkspaceMigrationSelection = {
  memories: true,
  memos: true,
  tasks: true,
  collabBots: true,
  preferences: true,
  providers: true,
  includeSecrets: false,
};

test("legacy beta.32 hostd skips pairCode minting, classifies as upgrade_required, and never leaks raw unknown method", async (t) => {
  const originalFetch = globalThis.fetch;
  const prevStore = serverProfilesStore.get();
  let pairCodesIssued = 0;
  let migrateRpcCalls = 0;

  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === "/v1/pair/codes") {
      pairCodesIssued += 1;
      return Response.json({ invitationId: "i1", code: "PAIR-1111", expiresAt: Date.now() + 60_000, link: `${u.origin}/p/PAIR-1111` });
    }
    return Response.json({ devices: [] });
  };
  setRemoteHostMigrateInvokerForTest(async () => {
    migrateRpcCalls += 1;
    throw new MigrationRpcError("unknown method host.migrateServer", "unsupported");
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
    setRemoteHostMigrateInvokerForTest(null);
    serverProfilesStore.set(prevStore);
  });

  const statuses: Record<string, { status: string; detail?: string }> = {};
  const res = await runOneClickServerMigration({
    sourceServer: "https://self.pocket.example.com",
    sourceToken: "src_tok_1234567890",
    targetServer: "https://target.pocket.example.com",
    targetToken: "tgt_tok_1234567890",
    hosts: [
      { id: "mac-1", name: "Work Mac", platform: "darwin", online: true, version: "0.3.46-beta.32", lastSeenAt: Date.now() },
      { id: "mac-2", name: "Home Mac", platform: "darwin", online: true, version: "0.3.46-beta.32", lastSeenAt: Date.now() },
    ],
    includeWorkspace: false,
    onHostStatus: (id, status, detail) => { statuses[id] = { status, detail }; },
  });

  assert.equal(pairCodesIssued, 0, "must NOT waste pair codes on known beta.32 hosts");
  assert.equal(migrateRpcCalls, 0, "must NOT dispatch host.migrateServer to known beta.32 hosts");
  assert.equal(res.failed, 2);
  assert.equal(res.upgradeRequired, 2);
  assert.equal(res.definiteFailed, 2);
  assert.equal(res.unverifiedTransport, 0);
  for (const id of ["mac-1", "mac-2"]) {
    assert.equal(statuses[id]?.status, "upgrade_required");
    assert.doesNotMatch(statuses[id]?.detail ?? "", /unknown method/i);
    assert.match(statuses[id]?.detail ?? "", /升级/);
  }
});

test("1-click upgradeLegacySourceHostAndMigrate runs tools.update then auto-migrates once host returns at beta.33", async (t) => {
  const rpcLog: Array<{ hostId: string; method: string; params: Record<string, unknown> }> = [];
  const phases: string[] = [];
  let pollCount = 0;

  setRemoteSourceRpcInvokerForTest(async (_src, _tok, hostId, method, params) => {
    rpcLog.push({ hostId, method, params });
    if (method === "tools.update") return { ok: true, running: true } as never;
    throw new Error(`unexpected rpc ${method}`);
  });
  t.after(() => setRemoteSourceRpcInvokerForTest(null));

  let migratedHostVersion = "";
  const outcome = await upgradeLegacySourceHostAndMigrate({
    sourceServer: "https://self.pocket.example.com",
    sourceToken: "src_tok",
    targetServer: "https://target.pocket.example.com",
    targetToken: "tgt_tok",
    host: { id: "mac-1", name: "Work Mac", platform: "darwin", online: true, version: "0.3.46-beta.32", lastSeenAt: Date.now() },
    fetchHosts: async () => {
      pollCount += 1;
      if (pollCount < 2) {
        return [{ id: "mac-1", name: "Work Mac", platform: "darwin", online: false, version: "0.3.46-beta.32", lastSeenAt: Date.now() }];
      }
      return [{ id: "mac-1", name: "Work Mac", platform: "darwin", online: true, version: "0.3.46-beta.33", capabilities: { serverMigration: true }, lastSeenAt: Date.now() }];
    },
    migrateSingleHost: async (upgraded) => {
      migratedHostVersion = upgraded.version ?? "";
      return { migrated: 1, failed: 0 };
    },
    onProgress: (phase) => phases.push(phase),
    pollIntervalMs: 1,
    maxWaitMs: 100,
    sleep: async () => {},
  });

  assert.equal(outcome.ok, true);
  assert.equal(rpcLog.length, 1);
  assert.equal(rpcLog[0]!.method, "tools.update");
  assert.deepEqual(rpcLog[0]!.params.targets, ["hostd"]);
  assert.equal(migratedHostVersion, "0.3.46-beta.33");
  assert.deepEqual(phases, ["upgrading", "waiting_reconnect", "migrating", "done"]);
});

test("legacy beta.32 source Relay GET & POST 404 workspace export both return actionable Chinese error, and transport drop auto-confirms target arrival", async (t) => {
  const originalFetch = globalThis.fetch;
  const prevStore = serverProfilesStore.get();
  let targetHostOnline = false;

  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    if (u.pathname === WORKSPACE_MIGRATION_BUNDLE_PATH) {
      return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
    }
    if (u.pathname === "/v1/pair/codes" && method === "POST") {
      return Response.json({ invitationId: "inv-9", code: "MIGR-9999", expiresAt: Date.now() + 60_000, link: `${u.origin}/p/MIGR-9999` });
    }
    if (u.pathname === "/v1/devices" && u.origin === "https://target.pocket.example.com") {
      return Response.json({
        devices: targetHostOnline
          ? [{ id: "new-mac-id", name: "Work Mac", kind: "host", platform: "darwin", online: true, version: "0.3.46-beta.33", createdAt: 1, lastSeenAt: Date.now() }]
          : [],
      });
    }
    return Response.json({ ok: true });
  };
  setRemoteHostMigrateInvokerForTest(async () => {
    targetHostOnline = true;
    throw new MigrationRpcError("源服务器连接中断，迁移结果未确认", "transport_closed");
  });
  t.after(() => {
    globalThis.fetch = originalFetch;
    setRemoteHostMigrateInvokerForTest(null);
    serverProfilesStore.set(prevStore);
  });

  // Full GET 404 on beta.32 source relay must produce friendly Chinese guidance (not raw 404).
  const fullGetRes = await runOneClickServerMigration({
    sourceServer: "https://self.pocket.example.com",
    sourceToken: "src_tok",
    targetServer: "https://target.pocket.example.com",
    targetToken: "tgt_tok",
    hosts: [],
    includeWorkspace: true,
    workspaceOptions: FULL_WORKSPACE_SELECTION,
  });
  assert.match(fullGetRes.workspaceError ?? "", /来源服务器版本较旧.*升级来源服务器/);

  // Transport closed after cutover succeeded on target -> auto-confirmed via target /v1/devices!
  const hostStatuses: Record<string, string> = {};
  const hostRes = await runOneClickServerMigration({
    sourceServer: "https://self.pocket.example.com",
    sourceToken: "src_tok",
    targetServer: "https://target.pocket.example.com",
    targetToken: "tgt_tok",
    hosts: [{ id: "old-mac-id", name: "Work Mac", platform: "darwin", online: true, version: "0.3.46-beta.33", lastSeenAt: Date.now() }],
    includeWorkspace: false,
    confirmTargetArrivalIntervalMs: 0,
    onHostStatus: (id, status) => { hostStatuses[id] = status; },
  });
  assert.equal(hostRes.migrated, 1);
  assert.equal(hostRes.failed, 0);
  assert.equal(hostRes.unverifiedTransport, 0);
  assert.equal(hostStatuses["old-mac-id"], "done");

  // Manual CLI command helper & error formatter checks.
  assert.equal(
    buildManualHostReconnectCommand("https://target.pocket.example.com", { code: "ABCD-1234", link: "https://target.pocket.example.com/p/ABCD-1234" }),
    "hrp up https://target.pocket.example.com/p/ABCD-1234",
  );
  assert.doesNotMatch(formatMigrationErrorForUser(new Error("unknown method host.migrateServer"), "0.3.46-beta.32"), /unknown method/i);
});

test("Real Chromium E2E: ServerMigrationPanel renders RED danger badge (not blue) on failure, hides raw English RPC errors, and shows 1-click upgrade actions", async (t) => {
  const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/settings-frame.css";

const OFFICIAL_URL = "https://cloud.atmamis.com";
const SELF_HOSTED_URL = "https://self.pocket.example.com";
window.__POCKET_OFFICIAL_RELAY_URL__ = OFFICIAL_URL;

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

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { ServerMigrationPanel } = await import("/src/components/ServerMigrationPanel.tsx");
const { serverProfilesStore, setRemoteHostMigrateInvokerForTest, upsertServerProfile, MigrationRpcError } = await import("/src/lib/serverProfiles.ts");
const { applyAuthenticatedPairResponse } = await import("/src/lib/relay.ts");
const { applyThemeAttribute, liveStore, updateSettings } = await import("/src/lib/store.ts");

window.fetch = async (input, init = {}) => {
  const u = new URL(typeof input === "string" ? input : input.url, location.href);
  if (u.pathname === "/v1/health" && u.origin === SELF_HOSTED_URL) {
    return Response.json({ ok: true, version: "0.3.46-beta.32-1-g913ec558" });
  }
  if (u.pathname === "/v1/devices" && u.origin === SELF_HOSTED_URL) {
    return Response.json({
      devices: [
        { id: "legacy-mac", name: "Work Mac", kind: "host", platform: "darwin", online: true, version: "0.3.46-beta.32", createdAt: 1, lastSeenAt: Date.now() },
        { id: "failing-mac", name: "Lab Mac", kind: "host", platform: "darwin", online: true, version: "0.3.46-beta.33", createdAt: 1, lastSeenAt: Date.now() },
      ],
    });
  }
  if (u.pathname === "/v1/pair/codes") {
    return Response.json({ invitationId: "inv-1", code: "TEST-4242", expiresAt: Date.now() + 60_000, link: u.origin + "/p/TEST-4242" });
  }
  return Response.json({ devices: [] });
};

setRemoteHostMigrateInvokerForTest(async () => {
  throw new MigrationRpcError("目标配对码校验失败", "bad_request");
});

const rootEl = document.getElementById("test");
rootEl.style.padding = "20px";
rootEl.style.background = "var(--page)";
const root = createRoot(rootEl);

function parseRgb(str) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(str || "");
  return m ? { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) } : null;
}

window.run = async (theme) => {
  localStorage.clear();
  serverProfilesStore.set({ profiles: [], pendingOffline: [] });
  upsertServerProfile({
    server: SELF_HOSTED_URL,
    token: "hp_self_token_12345678901234567890",
    deviceId: "v-self",
    deviceName: "Desktop",
    label: "自建服",
    lastKnownHosts: [
      { id: "legacy-mac", name: "Work Mac", platform: "darwin", online: true, version: "0.3.46-beta.32", lastSeenAt: Date.now() },
      { id: "failing-mac", name: "Lab Mac", platform: "darwin", online: true, version: "0.3.46-beta.33", lastSeenAt: Date.now() },
    ],
  });
  await applyAuthenticatedPairResponse(
    OFFICIAL_URL,
    { token: "hp_off_token_12345678901234567890", device: { id: "v-off", name: "Desktop", kind: "viewer", online: true, createdAt: 1, lastSeenAt: Date.now() } },
    { isOfficial: true },
  );
  liveStore.set({ link: "online", hasSnapshot: true, devices: {}, agents: {}, spaces: {} });
  updateSettings({ theme });
  applyThemeAttribute(theme);

  flushSync(() => {
    root.render(h(ToastProvider, null, h(ServerMigrationPanel, { key: theme })));
  });
  const waitUntil = async (pred) => {
    for (let i = 0; i < 60; i += 1) {
      if (pred()) return;
      await new Promise((r) => requestAnimationFrame(r));
    }
  };
  await waitUntil(() => Boolean(rootEl.querySelector('[data-testid="migration-legacy-relay-notice"]')));

  // Uncheck workspace checkboxes so host migration runs directly.
  const dataBox = rootEl.querySelector('[data-testid="migration-data-options"]');
  for (const cb of dataBox.querySelectorAll('[role="checkbox"][aria-checked="true"]')) {
    cb.click();
  }
  await new Promise((r) => requestAnimationFrame(r));

  const legacyNotice = rootEl.querySelector('[data-testid="migration-legacy-relay-notice"]')?.textContent || "";
  const runBtn = rootEl.querySelector('[data-testid="run-one-click-migration-btn"]');
  runBtn.click();
  await waitUntil(() => Boolean(rootEl.querySelector('[data-testid="migration-result-summary"]')?.textContent?.trim()));

  const failBadge = rootEl.querySelector('[data-testid="migration-host-status-failing-mac"] .pk-badge');
  const failStyle = failBadge ? getComputedStyle(failBadge) : null;
  const legacyDetail = rootEl.querySelector('[data-testid="migration-host-detail-legacy-mac"]')?.textContent || "";
  const summary = rootEl.querySelector('[data-testid="migration-result-summary"]')?.textContent || "";
  const hasUpgradeBtn = Boolean(rootEl.querySelector('[data-testid="upgrade-and-migrate-host-btn-legacy-mac"]'));
  const hasCopyBtn = Boolean(rootEl.querySelector('[data-testid="copy-manual-reconnect-btn-legacy-mac"]'));

  return {
    legacyNotice,
    failBadgeClass: failBadge?.className || "",
    failBg: parseRgb(failStyle?.backgroundColor),
    failFg: parseRgb(failStyle?.color),
    legacyDetail,
    summary,
    hasUpgradeBtn,
    hasCopyBtn,
  };
};
`;

  await runRendererProbe(
    t,
    { entry, entries: ["src/components/ServerMigrationPanel.tsx", "src/components/PocketUI.tsx"] },
    async (page) => {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
      for (const theme of ["light", "dark"] as const) {
        const out = await page.evalJson(`window.run(${JSON.stringify(theme)})`) as {
          legacyNotice: string;
          failBadgeClass: string;
          failBg: { r: number; g: number; b: number } | null;
          failFg: { r: number; g: number; b: number } | null;
          legacyDetail: string;
          summary: string;
          hasUpgradeBtn: boolean;
          hasCopyBtn: boolean;
        };
        assert.match(out.legacyNotice, /0\.3\.46-beta\.32/, `${theme}: legacy relay version notice missing`);
        assert.match(out.failBadgeClass, /\bdanger\b/, `${theme}: failed badge must use danger tone`);
        assert.ok(out.failFg && out.failFg.r > out.failFg.b + 40, `${theme}: failed badge foreground must be red (not blue), got ${JSON.stringify(out.failFg)}`);
        assert.ok(out.failBg && out.failBg.r > out.failBg.b, `${theme}: failed badge background must be red-tinted (not blue), got ${JSON.stringify(out.failBg)}`);
        assert.doesNotMatch(out.legacyDetail, /unknown method/i, `${theme}: must never leak raw unknown method`);
        assert.match(out.summary, /需先升级/, `${theme}: summary must mention upgrade needed`);
        assert.match(out.summary, /迁入失败/, `${theme}: definite failure must say 迁入失败`);
        assert.doesNotMatch(out.summary, /未确认迁入/, `${theme}: definite failure must NOT say 未确认迁入`);
        assert.equal(out.hasUpgradeBtn, true, `${theme}: must render 1-click upgrade button`);
        assert.equal(out.hasCopyBtn, true, `${theme}: must render manual CLI reconnect copy button`);
      }
    },
  );
});
