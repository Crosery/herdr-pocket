import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HOST_MIGRATE_CLIENT_TIMEOUT_MS,
  MIN_HOST_MIGRATION_VERSION,
  MIN_RELAY_WORKSPACE_MIGRATION_VERSION,
  classifyHostMigrationSupport,
  classifyMigrationFailure,
  classifyRelayWorkspaceMigrationSupport,
  compareMigrationVersions,
  hostCapabilities,
} from "../src/index.ts";

describe("b34 server migration compatibility & failure classification", () => {
  it("preserves serverMigration capability in hostCapabilities()", () => {
    assert.deepEqual(
      hostCapabilities({ guardedIdleClose: true, workspaceImport: false, serverMigration: true }),
      { guardedIdleClose: true, workspaceImport: false, serverMigration: true },
    );
    assert.equal(hostCapabilities({ serverMigration: "yes" })?.serverMigration, undefined);
    assert.equal(hostCapabilities({ guardedIdleClose: true })?.serverMigration, undefined);
  });

  it("compares beta, stable, and git-describe versions accurately", () => {
    assert.equal(compareMigrationVersions("0.3.46-beta.32", MIN_HOST_MIGRATION_VERSION), -1);
    assert.equal(compareMigrationVersions("0.3.46-beta.32-1-g913ec558", MIN_HOST_MIGRATION_VERSION), -1);
    assert.equal(compareMigrationVersions("v0.3.46-beta.33", MIN_HOST_MIGRATION_VERSION), 0);
    assert.equal(compareMigrationVersions("0.3.46-beta.34", MIN_HOST_MIGRATION_VERSION), 1);
    assert.equal(compareMigrationVersions("0.3.46-rc.1", MIN_HOST_MIGRATION_VERSION), 1);
    assert.equal(compareMigrationVersions("0.3.46", MIN_HOST_MIGRATION_VERSION), 1);
    assert.equal(compareMigrationVersions("0.3.47-beta.1", MIN_HOST_MIGRATION_VERSION), 1);
    assert.equal(compareMigrationVersions("dev-local", MIN_HOST_MIGRATION_VERSION), null);
    assert.equal(compareMigrationVersions("0.0.0", MIN_HOST_MIGRATION_VERSION), null);
    assert.equal(compareMigrationVersions(undefined, MIN_HOST_MIGRATION_VERSION), null);
  });

  it("prefers explicit capabilities.serverMigration over version strings", () => {
    assert.equal(
      classifyHostMigrationSupport({ version: "0.3.46-beta.32", capabilities: { serverMigration: true } }),
      "supported",
    );
    assert.equal(
      classifyHostMigrationSupport({ version: "dev", capabilities: { serverMigration: true } }),
      "supported",
    );
    assert.equal(
      classifyHostMigrationSupport({ version: "0.3.46-beta.32", capabilities: { guardedIdleClose: true } }),
      "upgrade_required",
    );
    assert.equal(
      classifyHostMigrationSupport({ version: "0.3.46-beta.33" }),
      "supported",
    );
    assert.equal(
      classifyHostMigrationSupport({ version: undefined }),
      "unknown",
    );
    assert.equal(classifyRelayWorkspaceMigrationSupport("0.3.46-beta.32-1-g913ec558"), "upgrade_required");
    assert.equal(classifyRelayWorkspaceMigrationSupport(MIN_RELAY_WORKSPACE_MIGRATION_VERSION), "supported");
    assert.equal(classifyRelayWorkspaceMigrationSupport(""), "unknown");
  });

  it("classifies definite unsupported/rollback rejections separately from unverified transport drops", () => {
    assert.equal(classifyMigrationFailure("unsupported", "unknown method host.migrateServer"), "unsupported_host");
    assert.equal(classifyMigrationFailure(undefined, "unsupported: unknown method host.migrateServer"), "unsupported_host");
    assert.equal(classifyMigrationFailure("rolled_back", "已自动回滚到原服务器"), "rolled_back");
    assert.equal(classifyMigrationFailure(undefined, "切换失败，已自动回滚"), "rolled_back");
    assert.equal(classifyMigrationFailure("timeout", "rpc timeout"), "unverified_transport");
    assert.equal(classifyMigrationFailure(undefined, "源服务器连接中断，迁移结果未确认"), "unverified_transport");
    assert.equal(classifyMigrationFailure("bad_request", "配对码已过期"), "definite_failed");
    assert.equal(classifyMigrationFailure("forbidden", "仅已配对的操控端可以执行此操作"), "definite_failed");
    assert.ok(HOST_MIGRATE_CLIENT_TIMEOUT_MS > 45_000, "client timeout must exceed relay 45s slow-RPC window");
  });
});
