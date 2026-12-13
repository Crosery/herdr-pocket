import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Agent } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { renderHrpSkillBundle } from "../src/hrpSkill.ts";
import { controlAddress } from "../src/platform.ts";
import { lineSplitter } from "../src/util.ts";

const command = "codex resume example-session";
const config = { deviceId: "example", name: "fixture", token: "fixture", server: "http://localhost:9" };
const sender: Agent = {
  key: "example/hc:sender", deviceId: "example", localId: "sender", source: "hc", harness: "codex",
  isShell: false, status: "idle", programPid: 10, sessionKey: "codex:sender", updatedAt: 0,
};
function fixture(t: TestContext, exited: boolean) {
  const host = new Host({ config, autoStartUniflo: false, log() {} });
  t.after(() => host.stop());
  const term: HcTerminal = { address: "target", state: "live", pid: 12, foreground: { name: "zsh", argv: ["-zsh"], pid: 12 } };
  const pane = HcAdapter.toAgent(term, config.deviceId, {
    spaces: new Map(), tabs: new Map(),
    terminals: new Map([[term.address, { spaceName: "fixture", spaceId: "space", app: exited ? "codex" : "zsh" }]]),
  });
  assert.equal(pane.isShell, !exited);
  assert.equal(Boolean(pane.exitedToShell), exited);
  host.agents = [sender, pane];
  host.collect = () => host.agents;
  for (const a of host.agents) {
    host["selfByKey"].set(a.key, a);
    host["selfByLocal"].set(a.localId, a);
  }
  host.hc.terminals.set(term.address, term);
  host.hc.list = async () => {};
  host.portal.observeSubmittedCommand = () => {};
  const input = host.hc["screens"];
  input.snapshot = async () => { throw new Error("no real terminal"); };
  const writes: string[] = [];
  input.paste = async (address, text, _cols, _rows, enter, opts) => {
    assert.equal(address, term.address);
    opts?.checkTarget?.();
    writes.push(text + (enter ? "\r" : ""));
  };
  return { host, term, pane, input, writes };
}

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "hp-raw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const exited of [false, true]) {
  const state = exited ? "exitedToShell" : "bare shell";
  test(`bound CLI send and --raw preserve text in a ${state}, but tell never writes`, async (t) => {
    const { host, pane, writes } = fixture(t, exited);
    const dir = scratch(t);
    writeFileSync(join(dir, "hostd.json"), JSON.stringify(config));
    const server = createServer((socket) => {
      socket.on("data", lineSplitter(async (line) => {
        const req = JSON.parse(line);
        try {
          const result = req.op === "state"
            ? { ok: true, deviceId: config.deviceId, devices: [{ id: config.deviceId, name: config.name }], agents: host.agents }
            : req.op === "peer"
              ? { ok: true, result: await host.peerControl(req) }
              : req.op === "call" && req.to === config.deviceId && req.method === "terminal.send"
                ? { ok: true, result: await host.callLocal("terminal.send", req.params) }
                : { ok: false, error: "unexpected route" };
          socket.end(JSON.stringify(result) + "\n");
        } catch (e) {
          socket.end(JSON.stringify({ ok: false, error: (e as Error).message }) + "\n");
        }
      }));
    });
    server.listen(controlAddress(dir));
    await once(server, "listening");
    t.after(() => { server.close(); });
    const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "--json", "agents", ...args,
    ], { env: { ...process.env, HERDR_POCKET_HOME: dir, HOME: dir, HERDR_POCKET_AGENT_KEY: sender.key, HERDR_POCKET_SESSION_KEY: sender.sessionKey } });
    await assert.rejects(cli("tell", pane.key, command));
    assert.deepEqual(writes, []);
    await cli("send", pane.key, command);
    const literal = "printf '%s\\n' 'resume 中 文'";
    await cli("send", "--raw", pane.key, literal);
    await cli("send", "--raw", pane.key, "--", "printf", "--raw");
    assert.deepEqual(writes, [command + "\r", literal + "\r", "printf --raw\r"]);
    const list = await cli("list", "--all");
    assert.ok(list.stdout.includes(pane.key));
    if (exited) assert.match(list.stdout, /"exitedToShell"\s*:\s*true/);
  });

  test(`failed ${state} attachment falls back to literal keys, never hc send`, { skip: process.platform === "win32" }, async (t) => {
    const { host, input, pane } = fixture(t, exited);
    const dir = scratch(t);
    const bin = join(dir, "fake-hc");
    const args = join(dir, "args.json");
    writeFileSync(bin, `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(args)}, JSON.stringify(process.argv.slice(2))+'\\n')\n`, { mode: 0o755 });
    host.hc["hcBin"] = bin;
    input.paste = async () => { throw new Error("attachment failed"); };
    const text = "printf '%s\\n' 'hello 中 文'";
    await host.callLocal("terminal.send", { agent: pane.key, text });
    await t.waitFor(() => assert.equal(host["sendQueues"].size, 0));
    const argv = readFileSync(args, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(argv, [["keys", pane.localId, ...Array.from(text, (c) => c === " " ? "space" : c), "enter"]]);
  });
}

test("a failed shell submission cannot be reported as sent or replayed after a partial write", async (t) => {
  const { host, pane, input } = fixture(t, true);
  host.hc["hcBin"] = join(scratch(t), "no-fallback");
  input.paste = async (_id, _text, _w, _h, _enter, opts) => {
    opts?.checkTarget?.();
    throw new Error("write interrupted");
  };
  await assert.rejects(host.callLocal("terminal.send", { agent: pane.key, text: command }), /write interrupted/);
});

test("queued shell recovery checks the foreground again before paste and Enter", async (t) => {
  const { host, pane, input, term } = fixture(t, true);
  let writes = 0;
  input.paste = async (_id, _text, _w, _h, _enter, opts) => {
    opts?.checkTarget?.();
    writes++;
    term.foreground = { name: "codex", pid: 20, argv: ["codex"] };
    term.status = { app: "codex", state: "working" };
    opts?.checkTarget?.();
    writes++;
  };
  await assert.rejects(host.callLocal("terminal.send", { agent: pane.key, text: command }));
  assert.equal(writes, 1);
  await assert.rejects(host.callLocal("terminal.send", { agent: pane.key, text: command }));
  assert.equal(writes, 1);
});

test("the shipped skill distinguishes peer messages from shell recovery", () => {
  const bundle = renderHrpSkillBundle({ plugins: [] });
  assert.ok(bundle.lines <= 40);
  assert.match(bundle.skillMd, /agents send --raw/);
  assert.match(bundle.skillMd, /codex resume/);
  assert.match(bundle.skillMd, /agents list --all/);
});
