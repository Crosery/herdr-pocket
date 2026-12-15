import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { resolveExactPeerTarget } from "../src/peers.ts";

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "key" | "deviceId" | "localId">): Agent {
  return {
    source: "hc",
    harness: "antigravity",
    status: "working",
    isShell: false,
    updatedAt: 1,
    programPid: 1234,
    ...overrides,
  };
}

test("resolveExactPeerTarget accepts canonical key, printed '<deviceName>/<localId>' target, '<deviceId>/<localId>', and unique bare localId while failing closed on ambiguity", () => {
  const devices = new Map([
    ["dev-mac", { id: "dev-mac", name: "Crosery 的 MacBook" }],
    ["dev-home", { id: "dev-home", name: "家里的 Mac" }],
  ]);
  const a1 = makeAgent({ key: "dev-mac/hc:t4j6", deviceId: "dev-mac", localId: "t4j6" });
  const a2 = makeAgent({ key: "dev-home/hc:t4j6", deviceId: "dev-home", localId: "t4j6" });
  const a3 = makeAgent({ key: "dev-home/hc:t999", deviceId: "dev-home", localId: "t999" });
  const agents = [a1, a2, a3];

  // 1. Canonical key
  assert.equal(resolveExactPeerTarget("dev-mac/hc:t4j6", agents, devices, "dev-mac"), a1);
  // 2. Exact printed `hrp agents list` target (`<deviceName>/<localId>`)
  assert.equal(resolveExactPeerTarget("Crosery 的 MacBook/t4j6", agents, devices, "dev-mac"), a1);
  assert.equal(resolveExactPeerTarget("家里的 Mac/t4j6", agents, devices, "dev-mac"), a2);
  // 3. `<deviceId>/<localId>` and `<deviceName>/hc:<localId>`
  assert.equal(resolveExactPeerTarget("dev-mac/t4j6", agents, devices, "dev-mac"), a1);
  assert.equal(resolveExactPeerTarget("Crosery 的 MacBook/hc:t4j6", agents, devices, "dev-mac"), a1);
  // 4. Bare localId prefers exact local device match, or unique global match when absent locally
  assert.equal(resolveExactPeerTarget("t4j6", agents, devices, "dev-mac"), a1);
  assert.equal(resolveExactPeerTarget("t999", agents, devices, "dev-mac"), a3);
  // 5. Ambiguous bare localId across remote devices (neither on self) MUST fail closed
  assert.equal(resolveExactPeerTarget("t4j6", agents, devices, "dev-other"), undefined);
  // 6. Fuzzy / unknown / empty targets MUST fail closed
  assert.equal(resolveExactPeerTarget("t4j", agents, devices, "dev-mac"), undefined);
  assert.equal(resolveExactPeerTarget("", agents, devices, "dev-mac"), undefined);
});
