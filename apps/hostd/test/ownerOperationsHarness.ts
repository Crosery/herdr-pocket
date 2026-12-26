import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ClientFrame, Device, RpcMethod, RpcMethods } from "@herdr-pocket/protocol";
import { Host, type HostOptions } from "../src/host.ts";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

export function ownerHost(t: TestContext, options: Partial<HostOptions> = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "pocket-owner-")));
  const before = process.env.HERDR_POCKET_HOME;
  process.env.HERDR_POCKET_HOME = join(base, "private");
  const deviceId = randomUUID();
  const now = Date.now();
  const viewer = (): Device => ({ id: randomUUID(), name: "viewer", kind: "viewer", online: true, createdAt: now, lastSeenAt: now });
  const owner = viewer();
  const second = viewer();
  const peer: Device = { ...viewer(), kind: "host" };
  const logs: string[] = [];
  const opts: HostOptions = {
    autoStartUniflo: false, log: msg => logs.push(msg),
    config: { deviceId, token: randomUUID(), name: "target", server: "https://pocket.example.com" },
    ...options,
  };
  const host = new Host(opts);
  t.after(() => {
    host.stop();
    if (before === undefined) delete process.env.HERDR_POCKET_HOME;
    else process.env.HERDR_POCKET_HOME = before;
    rmSync(base, { recursive: true, force: true });
  });
  Object.defineProperty(host, "connected", { get: () => true, configurable: true });
  host.sources = ["hc"];
  host.devices = new Map([owner, second, peer].map(d => [d.id, d]));
  host.privateDirs = [process.env.HERDR_POCKET_HOME];
  const unsafe: string[] = [];
  host.hc.kill = async () => { unsafe.push("kill"); };
  host.hc.send = async () => { unsafe.push("send"); };
  host.hc.spawnTerminal = async () => { unsafe.push("run"); throw new Error("no launcher"); };
  host.hc.list = async () => {};
  host.hc.listAll = async () => [...host.hc.terminals.values()];
  host["refreshNames"] = async () => {};
  host.collect = () => host.agents;
  async function rpc<M extends RpcMethod>(from: string, method: M, params: RpcMethods[M]["params"]) {
    const frames: ClientFrame[] = [];
    await host["handleRpc"]({ type: "rpc", from, id: randomUUID(), method, params }, f => { frames.push(f); });
    const reply = frames[0];
    assert.ok(reply?.type === "rpc_result" && frames.length === 1);
    if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    return reply.result as RpcMethods[M]["result"];
  }
  const hello = () => {
    const sent: ClientFrame[] = [];
    const send = host["send"];
    try {
      host["send"] = frame => { sent.push(frame); };
      host["hello"]();
    } finally { host["send"] = send; }
    const frame = sent[0];
    assert.ok(frame?.type === "hello");
    return frame.capabilities;
  };
  return { base, host, opts, deviceId, owner, second, peer, rpc, hello, unsafe, logs };
}
