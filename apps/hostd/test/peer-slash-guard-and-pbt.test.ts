import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Agent, ClientFrame, RpcParams } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import { Host } from "../src/host.ts";
import { renderHrpSkillBundle } from "../src/hrpSkill.ts";
import * as peers from "../src/peers.ts";

const commands = ["/new", "/clear", "/reset", "/fresh", "/compact"] as const;
const expected = (command: string) => ({ command, kind: command === "/compact" ? "tui_slash" : "session_reset" });
const rounds = 1_024;
const seed = 0x0332;

test("seeded bare peer command property: 1,024 rounds of case, padding and non-command mutations", () => {
  const pick = seeded(seed);
  const spaces = ["", " ", "\t", "\n", "\r\n", "\u00a0", "\u2003", "\u2028", "\u2029", "\u3000", "\ufeff"];
  const pad = () => Array.from({ length: pick(6) }, () => spaces[pick(spaces.length)]).join("");
  for (let i = 0; i < rounds; i++) {
    const command = commands[i % commands.length]!;
    const token = [...command].map(ch => pick(2) ? ch.toUpperCase() : ch).join("");
    const label = `seed=${seed} round=${i}`;
    const bare = pad() + token + pad();
    assert.deepEqual(peers.detectBarePeerSlashCommand(bare), expected(command), label);
    const extra = `备注${pick(1_000_000)}`;
    for (const text of [
      `${token} ${extra}`, `${extra} ${token}`, `${token}/file.ts`, `${token}.md`, `${token}?q=${extra}`,
      `https://example.com${token}`, `//example.com${token}`, `${token}\n${extra}`, `${extra}\r\n${token}`,
      `${token}\u2028${extra}`, `${token}\t${token}`, `${token}！`, `“${token}”`, `／${token.slice(1)}`,
      `${token}\u200b`, `${token.slice(0, -1)}_${i}`, `<hc from="test">${token}</hc>`,
    ]) assert.equal(peers.detectBarePeerSlashCommand(pad() + text + pad()), null, `${label} ${JSON.stringify(text)}`);
  }
  for (const text of ["", " ", "/", "/tmp", "/newtask", "/help", "/compress", "/newer", "\\new", "/ｎｅｗ", "/nеw", "/new\0"]) {
    assert.equal(peers.detectBarePeerSlashCommand(text), null, JSON.stringify(text));
  }
});

function fixture(t: TestContext) {
  const agent = (deviceId: string, localId: string): Agent => ({
    key: `${deviceId}/hc:${localId}`, deviceId, localId, source: "hc", harness: "codex", status: "idle",
    programPid: 123, sessionKey: `codex:${localId}`, isShell: false, updatedAt: 1,
  });
  const target = agent("local", "target");
  const local = agent("local", "sender");
  const remote = agent("remote", "source");
  const host = new Host({
    config: { deviceId: target.deviceId, name: "fixture", server: "http://localhost:9", token: "fixture" },
    autoStartUniflo: false, log: () => {},
  });
  t.after(() => host.stop());
  host["settings"].config.logging.level = "warn";
  host.agents = [local, target];
  host.remoteAgents.set(remote.deviceId, [remote]);
  const writes: string[] = [];
  for (const a of host.agents) host.hc.terminals.set(a.localId, {
    address: a.localId, foreground: {pid: a.programPid, name: a.harness}, status: {state: "idle", app: a.harness},
  } as never);
  host.hc.send = async (_id, text) => { writes.push(text); };
  host.hc.keys = async () => assert.fail("no terminal keys expected");
  host.hc.list = async () => {};
  host.hc.snapshotText = async () => "";
  const message = (text: string): RpcParams<"agent.peerMessage"> => ({
    id: randomUUID(), from: peers.peerRef(remote), to: peers.peerRef(target), text,
  });
  const rpc = async (params: RpcParams<"agent.peerMessage">, from = remote.deviceId) => {
    const replies: ClientFrame[] = [];
    await host["handleRpc"]({type: "rpc", id: params.id, from, method: "agent.peerMessage", params}, f => replies.push(f));
    assert.equal(replies.length, 1);
    const reply = replies[0]!;
    assert.ok(reply.type === "rpc_result");
    assert.equal(reply.id, params.id);
    return reply;
  };
  const warnings = () => host.logs.take().filter(row => row.kind === "peer.slash_blocked");
  return {host, target, local, remote, writes, message, rpc, warnings};
}

test("agent.peerMessage returns bad_request with actionable advice and one structured warning before delivery", async t => {
  const {host, target, remote, writes, message, rpc, warnings} = fixture(t);
  for (const command of commands) {
    const params = message(`\t${command.toUpperCase()}\u3000`);
    const {error} = await rpc(params);
    assert.equal(error?.code, "bad_request", `${command} must not be wrapped in a peer_message`);
    assert.match(error.message, /SLASH_COMMAND_IN_PEER_MESSAGE/);
    assert.ok(error.message.includes(`hrp agents send --raw <target> '${command}'`));
    for (const hint of ["明确授权", "空闲", "hrp split", "hrp logs"]) assert.ok(error.message.includes(hint), hint);
    const entries = warnings();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.level, "warn");
    assert.deepEqual(entries[0]!.data, {...expected(command), from: remote.key, to: target.key});
    assert.throws(() => host["peerInbox"].lookup(params.id, params.to), /unknown peer message/);
  }
  assert.deepEqual(writes, []);
  assert.equal(host["peerTimeline"]["deliveries"].size, 0);
  assert.equal(host["sendQueues"].size, 0);
});

test("rejected tells do not allocate outbound tickets, contact older hosts, or interrupt a busy terminal", async t => {
  const {host, local, target, remote, writes, message, rpc, warnings} = fixture(t);
  const outbound = t.mock.method(host, "call", async () => assert.fail("outbound RPC"));
  const interrupt = t.mock.method(host, "interruptHcTerminalAndAwaitIdle" as never, async () => assert.fail("interrupted"));
  target.status = "working";
  for (const dest of [target, remote]) {
    await assert.rejects(host.peerControl({action: "tell", target: dest.key, hint: {terminal: local.key},
      text: "\r\n/New\r\n", interrupt: true}), /SLASH_COMMAND_IN_PEER_MESSAGE/);
  }
  assert.equal(host["peerInbox"]["sent"].size, 0);
  assert.equal(outbound.mock.callCount(), 0);
  assert.equal(warnings().length, 2);
  const results = await Promise.all(Array.from({length: rounds}, (_, i) =>
    rpc({...message(commands[i % commands.length]!), interrupt: i % 2 === 0, queueOnly: i % 2 !== 0})));
  assert.ok(results.every(r => r.error?.code === "bad_request" && r.error.message.includes("SLASH_COMMAND_IN_PEER_MESSAGE")));
  assert.equal(interrupt.mock.callCount(), 0);
  assert.equal(host["peerInbox"]["received"].size, 0);
  assert.equal(host["sendQueues"].size, 0);
  assert.deepEqual(writes, []);
});

test("peer text, correlated replies and operator input remain literal, and untrusted envelopes cannot forge telemetry", async t => {
  const {host, remote, target, writes, message, rpc, warnings} = fixture(t);
  assert.equal((await rpc(message("/new"), "wrong-device")).error?.code, "forbidden");
  const stale = message("/clear");
  stale.from = {...stale.from, sessionKey: "codex:stale"};
  assert.equal((await rpc(stale)).error?.code, "forbidden");
  assert.deepEqual(writes, []);
  for (const text of ["/new/file.ts", "https://example.com/new", "说明\n/new\n不会执行", "/clear 只用于示例"]) {
    const response = await rpc(message(text));
    assert.equal(response.error, undefined);
    const sent = JSON.parse(writes.pop()!);
    assert.equal(sent.type, "peer_message");
    assert.equal(sent.text, text);
  }
  const request = host["peerInbox"].start(peers.peerRef(target), peers.peerRef(remote));
  const reply = await rpc({...message("/new"), id: request, reply: true});
  assert.deepEqual(reply.result, {ok: true, delivery: "reply_received"});
  assert.equal(host["peerInbox"].status(request, peers.peerRef(target)), "/new");
  const pushed = JSON.parse(writes.pop()!);
  assert.equal(pushed.type, "peer_reply");
  assert.equal(pushed.text, "/new");
  await host.callLocal("agent.operatorMessage", {target: peers.peerRef(target), text: "/clear"});
  assert.deepEqual(writes, ["/clear"]);
  assert.deepEqual(warnings(), []);
});

test("HRP platform reference explains the envelope, logs and raw-input boundary without growing the index", () => {
  const bundle = renderHrpSkillBundle();
  assert.ok(bundle.skillMd.trimEnd().split("\n").length <= 40);
  const guidance = bundle.references["reference/platform.md"]!.split("\n").filter(line => line.includes("peer.slash_blocked"));
  assert.equal(guidance.length, 1);
  for (const text of ["atma agents tell", "envelope", "/new", "/clear", "atma logs", "atma agents send --raw", "idle", "atma split"]) {
    assert.ok(guidance[0]!.includes(text), text);
  }
});
