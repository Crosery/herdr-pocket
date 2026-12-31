/**
 * Permanent regression tests for `v0.3.46-beta.31` Relay fixes:
 *  1. `normalizeAgentRelativeFilePath`: normalizes absolute & `~/` paths falling strictly inside
 *     an agent's working directory to relative paths for `list_files` / `read_file` while refusing
 *     sibling prefixes, outside paths, and `..` traversal.
 *  2. Device platform normalization contract alignment (`win32` -> `windows`, `darwin` -> `macos`)
 *     matching `.github/windows-agents/e2e.ts` and multi-end platform consumers.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeAgentRelativeFilePath } from "../src/assistant/agentFilePath.ts";
import { resolvePersistedDevicePlatform } from "../src/telemetryPersistence.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("B31: normalizeAgentRelativeFilePath for list_files / read_file", () => {
  test("converts absolute POSIX, home (~/) and Windows paths strictly inside agent cwd to relative paths", () => {
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo/src/app.ts", "/workspace/demo"), "src/app.ts");
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo/docs/", "/workspace/demo", { omitRoot: true }), "docs");
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo", "/workspace/demo", { omitRoot: true }), undefined);
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo/", "/workspace/demo", { omitRoot: false }), ".");
    assert.equal(normalizeAgentRelativeFilePath("~/repos/demo/packages/protocol", "~/repos/demo"), "packages/protocol");
    assert.equal(normalizeAgentRelativeFilePath("~/repos/demo", "~/repos/demo", { omitRoot: true }), undefined);
    assert.equal(normalizeAgentRelativeFilePath("C:\\Work\\Demo\\src\\main.ts", "c:/work/demo"), "src/main.ts");
    assert.equal(normalizeAgentRelativeFilePath("src/index.ts", "/workspace/demo"), "src/index.ts");
  });

  test("never rewrites outside paths, sibling prefix lookalikes, or .. traversal attempts", () => {
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo-evil/secret.txt", "/workspace/demo"), "/workspace/demo-evil/secret.txt");
    assert.equal(normalizeAgentRelativeFilePath("/etc/passwd", "/workspace/demo"), "/etc/passwd");
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo/../other/file.ts", "/workspace/demo"), "/workspace/demo/../other/file.ts");
    assert.equal(normalizeAgentRelativeFilePath("D:\\Work\\Demo\\a.ts", "C:\\Work\\Demo"), "D:\\Work\\Demo\\a.ts");
    assert.equal(normalizeAgentRelativeFilePath("/workspace/demo/a.ts", undefined), "/workspace/demo/a.ts");
  });
});

describe("B31: Relay device platform normalization & Windows agents E2E contract alignment", () => {
  test("resolvePersistedDevicePlatform normalizes win32 -> windows & darwin -> macos matching windows-agents e2e", () => {
    assert.equal(resolvePersistedDevicePlatform("win32"), "windows");
    assert.equal(resolvePersistedDevicePlatform("darwin"), "macos");
    assert.equal(resolvePersistedDevicePlatform("linux"), "linux");

    const e2eSrc = readFileSync(resolve(REPO_ROOT, ".github/windows-agents/e2e.ts"), "utf8");
    assert.match(e2eSrc, /host\.platform === "windows"/, "windows-agents e2e must expect Relay-normalized 'windows' on /v1/devices");
    assert.match(e2eSrc, /info\.platform === "win32"/, "windows-agents e2e must expect raw Node os.platform() 'win32' on host.info");
  });
});
