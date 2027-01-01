import assert from "node:assert/strict";
import { test } from "node:test";
import { pairDemo } from "../src/lib/showcasePair";

const first = { device: "workstation", key: "workstation/session" };
const second = { device: "laptop", key: "laptop/session" };
const devices = new Map([first, second].map(a => [a.key, a.device]));
const resolveHost = (key: string) => devices.get(key);

function endpoint() {
  const received: unknown[][] = [];
  const api = {
    async call(host: string, method: string, args: unknown) {
      received.push([host, method, args]);
      return { ok: true };
    },
  };
  return { received, api };
}

// Wait for the peer's FIFO marker instead of sleeping or assuming delivery times.
function drain(port: MessagePort, peer: MessagePort) {
  return new Promise<void>(resolve => {
    function done(e: MessageEvent) {
      if (e.data !== "drain") return;
      peer.removeEventListener("message", done);
      resolve();
    }
    peer.addEventListener("message", done);
    port.postMessage("drain");
  });
}

test("local demo: answer before opening desktop; mirror in both directions without replay loops", async t => {
  const { port1, port2 } = new MessageChannel();
  const phone = endpoint(), desktop = endpoint();
  t.after(pairDemo(phone.api, port1, resolveHost));
  await phone.api.call(first.device, "terminal.keys", { agent: first.key, keys: ["1"] });
  t.after(pairDemo(desktop.api, port2, resolveHost));
  await drain(port1, port2);
  assert.deepEqual(desktop.received, phone.received);
  // Reproducible variation of source, target, payload and ordering across a long session.
  const rounds = 1000;
  for (let i = 0; i < rounds; i++) {
    const a = i % 2 ? first : second;
    const source = i % 3 ? desktop : phone;
    await source.api.call(a.device, "terminal.send", { agent: a.key, text: String(i) });
  }
  await Promise.all([drain(port1, port2), drain(port2, port1)]);
  for (const side of [phone, desktop]) {
    assert.equal(side.received.length, rounds + 1);
    const rows = side.received.slice(1).map(([host, method, payload]) => {
      const {agent, text} = payload as {agent:string; text:string};
      assert.equal(host, resolveHost(agent));
      assert.equal(method, "terminal.send");
      return Number(text);
    });
    assert.deepEqual(rows.sort((a,b) => a-b), Array.from({length:rounds}, (_, i) => i));
  }
});

test("demo only: unknown tasks, unrelated settings, mismatched machines and rejected writes stay local", async t => {
  const { port1, port2 } = new MessageChannel();
  const { api } = endpoint(), peer = endpoint();
  const original = api.call;
  api.call = async (host, method, data) => method === "terminal.send"
    ? { ok: false } : original(host, method, data);
  t.after(pairDemo(api, port1, resolveHost));
  t.after(pairDemo(peer.api, port2, resolveHost));
  await api.call(first.device, "terminal.send", {agent:first.key, text:"not delivered"});
  await api.call(first.device, "terminal.keys", {agent:second.key, keys:["1"]});
  await api.call(first.device, "settings", {agent:first.key, text:"private settings"});
  port1.postMessage({ key:"missing", text:"not a task" });
  port1.postMessage({ key:first.key, keys:[null] });
  await drain(port1, port2);
  assert.deepEqual(peer.received, []);
});
