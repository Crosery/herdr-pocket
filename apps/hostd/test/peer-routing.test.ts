import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { identifySelf, PeerInbox, peerRef } from "../src/peers.ts";
const agent = (localId: string, cwd = "/repo"): Agent => ({
  key: "dev/hc:" + localId,
  localId,
  deviceId: "dev",
  source: "hc",
  cwd,
  harness: "pi",
  status: "idle",
  programPid: 42,
  isShell: false,
  updatedAt: 1,
});
test("same cwd never picks the first terminal; stale explicit identity never falls back to cwd", () => {
  const agents = [agent("a"), agent("b")];
  assert.throws(() => identifySelf(agents, { cwd: "/repo" }));
  assert.throws(() => identifySelf(agents.slice(0, 1), { terminal: "missing", cwd: "/repo" }));
  assert.equal(identifySelf(agents, { terminal: "b", cwd: "/other" }).key, agents[1]!.key);
});
test("peer replies require matching original session, peer and source device", () => {
  const b = new PeerInbox();
  const a = peerRef(agent("a")),
    other = peerRef(agent("b"));
  const id = b.start(a, other);
  assert.throws(() => b.receiveReply(id, a, other, "elsewhere", "hello"));
  assert.throws(() => b.receiveReply(id, { ...a, programPid: 99 }, other, "dev", "hello"));
  b.receiveReply(id, a, other, "dev", "hello");
  assert.equal(b.status(id, a), "hello");
  assert.throws(() => b.receiveReply(id, a, other, "dev", "overwrite"));
});
