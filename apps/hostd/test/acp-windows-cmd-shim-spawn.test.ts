import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { resolveBridgeCliSpawnSpec } from "../src/acpBuiltinBridges.ts";

describe("Windows .cmd / .bat CLI shim unwrapping for built-in ACP bridges", () => {
  test("unwraps npm and direct Node .cmd shims to direct Node script invocation and wraps generic .bat via ComSpec", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-win-cmd-shim-"));
    try {
      const cliEntry = join(dir, "node_modules", "@pkg", "cli.mjs");
      mkdirSync(join(dir, "node_modules", "@pkg"), { recursive: true });
      writeFileSync(cliEntry, "console.log('ok');\n", "utf8");

      const npmCmd = join(dir, "claude.cmd");
      writeFileSync(
        npmCmd,
        '@ECHO off\r\n"%~dp0\\node_modules\\@pkg\\cli.mjs" %*\r\n',
        "utf8",
      );
      const unwrappedNpm = resolveBridgeCliSpawnSpec(
        npmCmd,
        ["-p", "第一行\n第二行"],
        "win32",
        "C:\\Windows\\System32\\cmd.exe",
      );
      assert.equal(unwrappedNpm.command, process.execPath);
      assert.equal(unwrappedNpm.args[0], cliEntry);
      assert.equal(unwrappedNpm.args[2], "第一行\n第二行", "direct Node invocation preserves multiline prompt verbatim");
      assert.equal(unwrappedNpm.windowsVerbatimArguments, false);

      const directCmd = join(dir, "codex.cmd");
      writeFileSync(
        directCmd,
        `@echo off\r\n"${process.execPath}" "${cliEntry}" %*\r\n`,
        "utf8",
      );
      const unwrappedDirect = resolveBridgeCliSpawnSpec(
        directCmd,
        ["exec", "--json", "检查状态"],
        "win32",
        "C:\\Windows\\System32\\cmd.exe",
      );
      assert.equal(unwrappedDirect.command, process.execPath);
      assert.equal(unwrappedDirect.args[0], cliEntry);
      assert.equal(unwrappedDirect.windowsVerbatimArguments, false);

      const genericBat = join(dir, "custom.bat");
      writeFileSync(genericBat, "@echo off\r\necho hello\r\n", "utf8");
      const wrappedBat = resolveBridgeCliSpawnSpec(
        genericBat,
        ["--version"],
        "win32",
        "C:\\Windows\\System32\\cmd.exe",
      );
      assert.equal(wrappedBat.command, "C:\\Windows\\System32\\cmd.exe");
      assert.deepEqual(wrappedBat.args.slice(0, 3), ["/d", "/s", "/c"]);
      assert.equal(wrappedBat.windowsVerbatimArguments, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
