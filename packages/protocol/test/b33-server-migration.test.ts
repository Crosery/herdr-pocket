import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { describe, test } from "node:test";
import {
  HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS,
  HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS,
  HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS,
  WORKSPACE_MIGRATION_BUNDLE_PATH,
  WORKSPACE_MIGRATION_IMPORT_PATH,
  WORKSPACE_MIGRATION_SCHEMA_VERSION,
  clampHostMigrateVerifyTimeoutMs,
  isManagedOfficialServerUrl,
  normalizeMigrationTargetServerUrl,
} from "../src/serverMigration.ts";

describe("packages/protocol serverMigration contracts", () => {
  test("exports versioned migration endpoints and bounded verification timeout constants", () => {
    assert.equal(WORKSPACE_MIGRATION_SCHEMA_VERSION, 1);
    assert.equal(WORKSPACE_MIGRATION_BUNDLE_PATH, "/v1/workspace/migration-bundle");
    assert.equal(WORKSPACE_MIGRATION_IMPORT_PATH, "/v1/workspace/migration-import");
    assert.ok(HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS > 0);
    assert.ok(HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS <= HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS);
    assert.ok(HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS <= HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS);
  });

  test("normalizeMigrationTargetServerUrl accepts HTTPS remotes and loopback HTTP, trims trailing slashes", async () => {
    const ephemeralPort = await new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer();
      srv.once("error", rejectPort);
      srv.listen(0, "127.0.0.1", () => {
        const port = (srv.address() as AddressInfo).port;
        srv.close(() => resolvePort(port));
      });
    });
    assert.equal(normalizeMigrationTargetServerUrl("https://pocket.example.com/"), "https://pocket.example.com");
    assert.equal(normalizeMigrationTargetServerUrl("  https://pocket.example.com/relay///  "), "https://pocket.example.com/relay");
    assert.equal(normalizeMigrationTargetServerUrl("https://pocket.example.com./sub"), "https://pocket.example.com./sub");
    assert.equal(normalizeMigrationTargetServerUrl("http://localhost/"), "http://localhost");
    assert.equal(normalizeMigrationTargetServerUrl(`http://localhost:${ephemeralPort}/`), `http://localhost:${ephemeralPort}`);
    assert.equal(normalizeMigrationTargetServerUrl("http://127.0.0.1:0/"), "http://127.0.0.1:0");
    assert.equal(normalizeMigrationTargetServerUrl("http://[::1]/"), "http://[::1]");
    assert.equal(normalizeMigrationTargetServerUrl(`http://[::1]:${ephemeralPort}/`), `http://[::1]:${ephemeralPort}`);
  });

  test("normalizeMigrationTargetServerUrl fails closed on insecure remotes, credentials, queries, hashes, and auth/encoded paths", () => {
    for (const invalid of [
      null,
      undefined,
      123,
      "",
      "   ",
      "http://pocket.example.com",
      "ws://pocket.example.com",
      "wss://pocket.example.com",
      "javascript:alert(1)",
      "https://user:pass@pocket.example.com",
      "https://pocket.example.com?token=secret",
      "https://pocket.example.com#frag",
      "https://pocket.example.com\\evil",
      "https://pocket.example.com/p/invite-code",
      "https://pocket.example.com/v1/auth/callback",
      "https://pocket.example.com/%2fadmin",
      "https://pocket.example.com/%5cadmin",
      "https://pocket.example.com/%00",
      "not a url",
    ]) {
      assert.equal(normalizeMigrationTargetServerUrl(invalid), null, `expected null for ${String(invalid)}`);
    }
  });

  test("clampHostMigrateVerifyTimeoutMs clamps non-finite and out-of-range inputs safely", () => {
    assert.equal(clampHostMigrateVerifyTimeoutMs(undefined), HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS);
    assert.equal(clampHostMigrateVerifyTimeoutMs(Number.NaN), HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS);
    assert.equal(clampHostMigrateVerifyTimeoutMs(Number.POSITIVE_INFINITY), HOST_MIGRATE_DEFAULT_VERIFY_TIMEOUT_MS);
    assert.equal(clampHostMigrateVerifyTimeoutMs(1), HOST_MIGRATE_MIN_VERIFY_TIMEOUT_MS);
    assert.equal(clampHostMigrateVerifyTimeoutMs(HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS + 9_999), HOST_MIGRATE_MAX_VERIFY_TIMEOUT_MS);
    assert.equal(clampHostMigrateVerifyTimeoutMs(4_200.6), 4_201);
  });

  test("isManagedOfficialServerUrl matches configured overrides and official domains while rejecting placeholders", () => {
    assert.equal(isManagedOfficialServerUrl("https://node.atmamis.com", "https://node.atmamis.com"), true);
    assert.equal(isManagedOfficialServerUrl("https://pocket.example.com", "https://pocket.example.com"), false);
    assert.equal(isManagedOfficialServerUrl("https://custom-node.atmamis.org", "https://custom-node.atmamis.org"), true);
    assert.equal(isManagedOfficialServerUrl("https://other.atmamis.org", "https://custom-node.atmamis.org"), false);
    assert.equal(isManagedOfficialServerUrl("https://custom-node.atmamis.org", null), false);
    assert.equal(isManagedOfficialServerUrl("https://node.atmamis.com", null), true);
    assert.equal(isManagedOfficialServerUrl("atmamis.com", null), true);
    assert.equal(isManagedOfficialServerUrl("https://atmamis.local", null), false);
    assert.equal(isManagedOfficialServerUrl("https://atmamis.example.com", null), false);
    assert.equal(isManagedOfficialServerUrl("", null), false);
    assert.equal(isManagedOfficialServerUrl(null, null), false);
  });
});
