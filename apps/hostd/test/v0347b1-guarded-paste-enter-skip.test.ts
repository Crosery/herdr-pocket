import assert from "node:assert/strict";
import { test } from "node:test";
import { interactiveAgentPtyArgv } from "../src/agentPty.ts";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";

test("HcAdapter.send skips unguarded post-paste Enter retry when guardAgentPaste installs pasteOpts.verifyForeground", async () => {
  const hc = new HcAdapter();
  const address = "t_guard";
  const argv = interactiveAgentPtyArgv(["claude.cmd"], "win32", "pwsh.exe");
  const term: HcTerminal = {
    address,
    pid: 41,
    created_ms: 11,
    argv,
    state: "live",
    labels: { "pocket.launcher": "claude" },
    foreground: { pid: process.pid, argv: ["node.exe", "claude.mjs"] },
  };
  hc["terminals"].set(address, term);
  hc["oneShot"] = async (method) => {
    assert.equal(method, "terminal.get");
    return { result: term };
  };
  hc.dismissSubscreens = async () => "none";

  let pasteSawVerify = false;
  let snapshotCalls = 0;
  let extraInputCalls = 0;
  const screens = hc["screens"];
  screens.paste = async (_addr, _text, _cols, _rows, _enter, pasteOpts) => {
    pasteSawVerify = typeof pasteOpts?.verifyForeground === "function";
    await pasteOpts?.verifyForeground?.();
  };
  screens.snapshot = async () => {
    snapshotCalls += 1;
    return { text: "fixture", ansi: "fixture", cols: 80, rows: 24, altScreen: false };
  };
  screens.input = async () => {
    extraInputCalls += 1;
  };

  await hc.send(address, "fixture", true, { harness: "claude" }, term);
  assert.equal(pasteSawVerify, true, "guardAgentPaste must populate pasteOpts.verifyForeground");
  assert.equal(snapshotCalls, 0, "guarded wrapped paste must not trigger unguarded post-paste snapshot/Enter retry");
  assert.equal(extraInputCalls, 0, "guarded wrapped paste must not send unguarded follow-up Enter");
});
