/**
 * Strict Dual-Relay Workspace Data Migration & Security Adversarial E2E (`v0.3.46-beta.33`).
 *
 * Spins up TWO real loopback `Relay` servers (Relay A + Relay B) backed by isolated temp SQLite
 * databases + real `.db.key` sealers, exercising:
 * 1. Lossless migration of unified memories, verbatim memos, calendar tasks, collab bots, and
 *    non-sensitive assistant preferences from Relay A -> Relay B.
 * 2. Default ZERO-SECRET guarantee: provider API keys, `.db.key` master key, device bearer tokens,
 *    and collab-bot `secretGrants` NEVER appear in the default export bundle; explicit `?includeSecrets=1`
 *    opt-in exports ONLY user-saved provider API keys (still zero master/device/grant secrets).
 * 3. 100% idempotent repeated imports (0 duplicates) and newer-target-timestamp protection
 *    (older incoming entries NEVER overwrite newer target records).
 * 4. Strict viewer-only auth: unauthenticated -> 401, host token -> 403, admin token -> 403, invalid schema -> 400.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PROJECT_BOT_API_PREFIX,
  WORKSPACE_MIGRATION_BUNDLE_PATH,
  WORKSPACE_MIGRATION_IMPORT_PATH,
  type WorkspaceMigrationBundle,
  type WorkspaceMigrationImportResult,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { createDeviceTenantContext } from "../src/tenantIsolation.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startRelay(label: string) {
  const dir = mkdtempSync(join(tmpdir(), `b33-ws-mig-${label}-`));
  const dbPath = join(dir, "relay.db");
  const adminToken = `adm_test_token_placeholder_${label}_0123456789`;
  const relay = new Relay({ dbPath, adminToken, log: () => {}, releasePollIntervalMs: 0 });
  const port = await relay.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${port}`;
  const viewer = relay.store.createDevice({ kind: "viewer", name: `Viewer-${label}` });
  const host = relay.store.createDevice({ kind: "host", name: `Host-${label}` });
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const req = async <T = any>(path: string, opts: { method?: string; token?: string | null; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${url}${path}`, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as T, rawText: "" };
  };
  return { relay, url, dbPath, adminToken, viewer, host, req };
}

describe("B-33 Dual-Relay Workspace Migration & Security E2E", () => {
  it("migrates memories, memos, tasks, collab bots, and preferences losslessly while leaking zero secrets by default", async () => {
    const relayA = await startRelay("a");
    const relayB = await startRelay("b");
    const placeholderProviderKey = "test-placeholder-provider-secret-do-not-leak-by-default";

    // Seed Relay A with full user workspace data.
    const memRes = await relayA.req("/v1/assistant/memories", {
      method: "POST",
      token: relayA.viewer.token,
      body: { fact: "老板偏好每天上午 9 点前同步部署进展", category: "preference", tags: ["schedule", "deploy"], pinned: true, topicKey: "deploy_cadence" },
    });
    assert.equal(memRes.status, 200);

    const memoRes = await relayA.req("/v1/assistant/memos", {
      method: "POST",
      token: relayA.viewer.token,
      body: { assistantId: "main", content: "发版清单：\n- [ ] 检查双端主题\n- [ ] 核验回滚开关", pinned: true, aiReferenceEnabled: true },
    });
    assert.equal(memoRes.status, 200);

    const taskTs = Date.now() - 60_000;
    const taskValue = {
      id: "task-b33-launch",
      title: "完成服务器无感迁移实测",
      goal: "双真中继零失联回滚验收",
      dateKey: "2027-01-02",
      scheduledTime: "10:30",
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: taskTs,
      updatedAt: taskTs,
    };
    const taskRes = await relayA.req("/v1/assistant/workspace", {
      method: "POST",
      token: relayA.viewer.token,
      body: { kind: "task", id: taskValue.id, base: 0, mutation: "m-init-1", value: taskValue },
    });
    assert.equal(taskRes.status, 200);

    const botRes = await relayA.req(PROJECT_BOT_API_PREFIX, {
      method: "POST",
      token: relayA.viewer.token,
      body: {
        projectId: "ops-migrator",
        name: "运维迁移助理",
        repoPath: "/workspace/demo-ops",
        soulSummary: "负责巡检服务器健康与迁移",
        memorySummary: "记录历史迁移日志",
        secretGrants: ["vault-secret-grant-must-never-export"],
      },
    });
    assert.equal(botRes.status, 201);

    const settingsRes = await relayA.req("/v1/assistant/settings", {
      method: "POST",
      token: relayA.viewer.token,
      body: { confirm: "always", busyMessageMode: "queue", customName: "阿羊管家" },
    });
    assert.equal(settingsRes.status, 200);

    const cfgBefore = await relayA.req("/v1/assistant/config", { token: relayA.viewer.token });
    const cfgSave = await relayA.req("/v1/assistant/config", {
      method: "POST",
      token: relayA.viewer.token,
      body: {
        rev: cfgBefore.body.rev,
        name: "阿羊管家",
        compactReplies: false,
        providers: [{ id: "custom-llm", label: "Custom LLM", protocol: "openai", baseUrl: "https://api.example.com/v1", apiKey: placeholderProviderKey }],
        models: [{ provider: "custom-llm", model: "demo-chat-1" }],
      },
    });
    assert.equal(cfgSave.status, 200);

    // 1. Default export (no includeSecrets): ZERO secrets, ZERO master key, ZERO device tokens, ZERO secretGrants!
    const defaultExport = await relayA.req<WorkspaceMigrationBundle>(WORKSPACE_MIGRATION_BUNDLE_PATH, { token: relayA.viewer.token });
    assert.equal(defaultExport.status, 200);
    const bundle = defaultExport.body;
    const serialized = JSON.stringify(bundle);
    const dbKeyRaw = readFileSync(`${relayA.dbPath}.key`, "utf8").trim();

    assert.equal(bundle.schemaVersion, 1);
    assert.equal(bundle.includesSecrets, false);
    assert.equal(serialized.includes(placeholderProviderKey), false, "default bundle must never contain provider API key");
    assert.equal(serialized.includes(dbKeyRaw), false, "bundle must never contain relay sealing master key");
    assert.equal(serialized.includes(relayA.viewer.token), false, "bundle must never contain viewer bearer token");
    assert.equal(serialized.includes(relayA.host.token), false, "bundle must never contain host bearer token");
    assert.equal(serialized.includes("vault-secret-grant-must-never-export"), false, "bundle must never contain collab-bot secretGrants");
    assert.equal(bundle.providers?.find((p) => p.id === "custom-llm")?.hasKey, true);
    assert.equal(bundle.providers?.find((p) => p.id === "custom-llm")?.apiKey, undefined);

    // 2. Explicit opt-in `?includeSecrets=1` exports ONLY user provider API key (still zero master/device/grant secrets).
    const secretExport = await relayA.req<WorkspaceMigrationBundle>(`${WORKSPACE_MIGRATION_BUNDLE_PATH}?includeSecrets=1`, { token: relayA.viewer.token });
    assert.equal(secretExport.status, 200);
    assert.equal(secretExport.body.includesSecrets, true);
    assert.equal(secretExport.body.providers?.find((p) => p.id === "custom-llm")?.apiKey, placeholderProviderKey);
    const secretSerialized = JSON.stringify(secretExport.body);
    assert.equal(secretSerialized.includes(dbKeyRaw), false);
    assert.equal(secretSerialized.includes(relayA.viewer.token), false);
    assert.equal(secretSerialized.includes("vault-secret-grant-must-never-export"), false);

    // 3. Import default bundle into Relay B and verify lossless restoration.
    const imp1 = await relayB.req<WorkspaceMigrationImportResult>(WORKSPACE_MIGRATION_IMPORT_PATH, {
      method: "POST",
      token: relayB.viewer.token,
      body: { bundle },
    });
    assert.equal(imp1.status, 200);
    assert.equal(imp1.body.ok, true);
    assert.ok(imp1.body.counts.memories.added >= 1);
    assert.equal(imp1.body.counts.memos.added, 1);
    assert.equal(imp1.body.counts.tasks.added, 1);
    assert.equal(imp1.body.counts.collabBots.added, 1);
    assert.equal(imp1.body.counts.preferencesUpdated, true);

    const bMemos = await relayB.req("/v1/assistant/memos?assistantId=main", { token: relayB.viewer.token });
    assert.equal(bMemos.body.memos.length, 1);
    assert.ok(bMemos.body.memos[0].content.includes("检查双端主题"));

    const bTasks = relayB.relay.assistant.projectBots.store.listBots();
    assert.equal(bTasks.length, 1);
    assert.equal(bTasks[0]!.projectId, "ops-migrator");
    assert.deepEqual(bTasks[0]!.secretGrants, [], "imported collab bot must have empty secretGrants");

    const bSettings = await relayB.req("/v1/assistant/settings", { token: relayB.viewer.token });
    assert.equal(bSettings.body.confirm, "always");
    assert.equal(bSettings.body.busyMessageMode, "queue");
    assert.equal(bSettings.body.customName, "阿羊管家");

    // 4. Repeat imports are 100% idempotent (0 duplicates!).
    const imp2 = await relayB.req<WorkspaceMigrationImportResult>(WORKSPACE_MIGRATION_IMPORT_PATH, {
      method: "POST",
      token: relayB.viewer.token,
      body: { bundle },
    });
    assert.equal(imp2.status, 200);
    assert.equal(imp2.body.counts.memories.added, 0);
    assert.equal(imp2.body.counts.memos.added, 0);
    assert.equal(imp2.body.counts.tasks.added, 0);
    assert.equal(imp2.body.counts.collabBots.added, 0);
    assert.equal((await relayB.req("/v1/assistant/memos?assistantId=main", { token: relayB.viewer.token })).body.memos.length, 1);

    // 5. Newer target timestamp protection: edit task on Relay B with newer updatedAt, then re-import older bundle from Relay A.
    const newerTask = { ...taskValue, title: "目标服最新编辑标题", updatedAt: Date.now() + 60_000 };
    const wsB = await relayB.req("/v1/assistant/workspace?after=0", { token: relayB.viewer.token });
    const curVer = wsB.body.rows.find((r: any) => r.id === taskValue.id)?.version ?? 0;
    const updB = await relayB.req("/v1/assistant/workspace", {
      method: "POST",
      token: relayB.viewer.token,
      body: { kind: "task", id: taskValue.id, base: curVer, mutation: "m-newer-b", value: newerTask },
    });
    assert.equal(updB.status, 200);
    assert.equal(updB.body.saved, true);

    const impOlder = await relayB.req<WorkspaceMigrationImportResult>(WORKSPACE_MIGRATION_IMPORT_PATH, {
      method: "POST",
      token: relayB.viewer.token,
      body: { bundle },
    });
    assert.equal(impOlder.status, 200);
    assert.equal(impOlder.body.counts.tasks.updated, 0);
    assert.equal(impOlder.body.counts.tasks.skipped, 1);
    const wsBAfter = await relayB.req("/v1/assistant/workspace?after=0", { token: relayB.viewer.token });
    const persisted = wsBAfter.body.rows.find((r: any) => r.id === taskValue.id);
    assert.equal(persisted.value.title, "目标服最新编辑标题", "older incoming bundle must NEVER overwrite newer target task");
  });

  it("enforces viewer-only auth (401 unauthenticated, 403 host/admin) and rejects invalid schema versions", async () => {
    const relay = await startRelay("auth");

    // Unauthenticated -> 401
    assert.equal((await relay.req(WORKSPACE_MIGRATION_BUNDLE_PATH)).status, 401);
    assert.equal((await relay.req(WORKSPACE_MIGRATION_IMPORT_PATH, { method: "POST", body: { schemaVersion: 1 } })).status, 401);

    // Host token -> 403
    assert.equal((await relay.req(WORKSPACE_MIGRATION_BUNDLE_PATH, { token: relay.host.token })).status, 403);
    assert.equal((await relay.req(WORKSPACE_MIGRATION_IMPORT_PATH, { method: "POST", token: relay.host.token, body: { schemaVersion: 1 } })).status, 403);

    // Admin token -> 403
    assert.equal((await relay.req(WORKSPACE_MIGRATION_BUNDLE_PATH, { token: relay.adminToken })).status, 403);
    assert.equal((await relay.req(WORKSPACE_MIGRATION_IMPORT_PATH, { method: "POST", token: relay.adminToken, body: { schemaVersion: 1 } })).status, 403);

    // Invalid schemaVersion -> 400
    assert.equal(
      (await relay.req(WORKSPACE_MIGRATION_IMPORT_PATH, { method: "POST", token: relay.viewer.token, body: { schemaVersion: 99 } })).status,
      400,
    );
  });

  it("blocks ?includeSecrets=1 with 403 on multi-tenant official relay so tenants cannot read global provider keys", async () => {
    const relay = await startRelay("multitenant");
    const secretKey = "test-placeholder-global-key-must-never-leak-to-tenants";
    const cfgBefore = await relay.req("/v1/assistant/config", { token: relay.viewer.token });
    const cfgSave = await relay.req("/v1/assistant/config", {
      method: "POST",
      token: relay.viewer.token,
      body: {
        rev: cfgBefore.body.rev,
        providers: [{ id: "shared-llm", label: "Shared LLM", protocol: "openai", baseUrl: "https://api.example.com/v1", apiKey: secretKey }],
        models: [{ provider: "shared-llm", model: "demo-1" }],
      },
    });
    assert.equal(cfgSave.status, 200);

    // Enable multi-tenant enforcement (same condition as official OAuth relays).
    relay.relay.official.tenants.bindDevice(
      createDeviceTenantContext(relay.viewer.device, "tenant-alpha"),
      relay.viewer.device.id,
      { proof: { kind: "device_token", token: relay.viewer.token } },
    );
    assert.equal(relay.relay.official.tenants.hasAnyBinding(), true);

    // ?includeSecrets=1 MUST be rejected with 403 forbidden!
    const denied = await relay.req(`${WORKSPACE_MIGRATION_BUNDLE_PATH}?includeSecrets=1`, { token: relay.viewer.token });
    assert.equal(denied.status, 403);
    assert.equal(JSON.stringify(denied.body).includes(secretKey), false);

    // Non-secret export remains allowed and leaks zero plaintext keys.
    const safeExport = await relay.req<WorkspaceMigrationBundle>(WORKSPACE_MIGRATION_BUNDLE_PATH, { token: relay.viewer.token });
    assert.equal(safeExport.status, 200);
    assert.equal(safeExport.body.includesSecrets, false);
    assert.equal(JSON.stringify(safeExport.body).includes(secretKey), false);
    assert.equal(safeExport.body.providers?.find((p) => p.id === "shared-llm")?.apiKey, undefined);
  });
});
