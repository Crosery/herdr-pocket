import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, SubSession } from "@herdr-pocket/protocol";
import { sameAgentRowFields } from "../src/lib/mobileRenderStability.ts";

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const proto = (await import(protoUrl)) as typeof import("@herdr-pocket/protocol");

const agyAgent: Agent = {
  key: "dev-1/hc:agy-mob",
  deviceId: "dev-1",
  source: "hc",
  localId: "agy-mob",
  harness: "antigravity",
  status: "working",
  isShell: false,
  updatedAt: 1_700_000_000_000,
};

function makeSub(overrides: Partial<SubSession> & { key: string }): SubSession {
  return {
    parent: "antigravity:root-mob",
    harness: "antigravity",
    status: "idle",
    updatedAt: 1_700_000_000_000,
    children: 0,
    ...overrides,
  };
}

describe("Mobile parity: Antigravity Subagent vs Swarm Worker routing, badge classification, and render stability", () => {
  test("mobile agent detail routes Antigravity invoke_subagent children safely to coordinator_context", () => {
    for (const slug of ["self", "research", "coder", "qa", "pm", "advisor", "strict-leader", "image-generator"]) {
      const sub = makeSub({ key: `antigravity:m-${slug}`, title: slug, role: slug });
      const target = proto.resolveSubagentRouteTarget(agyAgent, sub);
      assert.equal(target.kind, "coordinator_context", `mobile must not route ${slug} to swarm board`);
      assert.equal(target.rosterName, null);
      assert.equal(proto.isSwarmWorkerSub(sub), false);
      assert.notEqual(proto.classifySubagentRoleLabel(sub).roleLabel, "工蜂");
    }

    const custom = makeSub({ key: "antigravity:m-custom", title: "gift-creator", kind: "subagent" });
    assert.equal(proto.resolveSubagentRouteTarget(agyAgent, custom).kind, "coordinator_context");
    assert.equal(proto.isSwarmWorkerSub(custom), false);
  });

  test("mobile distinguishes true Swarm workers from regular subagents in mixed Antigravity sessions", () => {
    const sw = makeSub({
      key: "antigravity:m-sw",
      title: "release-ops",
      role: "Swarm Worker (release-ops)",
      kind: "swarm_worker",
      swarmRosterName: "release-ops",
      status: "working",
    });
    const sub = makeSub({
      key: "antigravity:m-sub",
      title: "research",
      role: "research",
      kind: "subagent",
      preview: "排查接口延迟",
      status: "working",
    });

    assert.equal(proto.classifySubSessionKind(sw, "antigravity"), "swarm_worker");
    assert.equal(proto.isSwarmWorkerSub(sw), true);
    const swRoute = proto.resolveSubagentRouteTarget(agyAgent, sw);
    assert.equal(swRoute.kind, "swarm_worker");
    assert.equal(swRoute.rosterName, "release-ops");

    assert.equal(proto.classifySubSessionKind(sub, "antigravity"), "subagent");
    assert.equal(proto.isSwarmWorkerSub(sub), false);
    const subRoute = proto.resolveSubagentRouteTarget(agyAgent, sub);
    assert.equal(subRoute.kind, "coordinator_context");
    assert.equal(subRoute.rosterName, null);
  });

  test("sameAgentRowFields reacts when swarmWorkers or swarmWorkersWorking changes", () => {
    const a: Agent = { ...agyAgent, subagents: 3, subagentsWorking: 1, swarmWorkers: 0, swarmWorkersWorking: 0 };
    const b: Agent = { ...a, swarmWorkers: 2, swarmWorkersWorking: 1 };
    assert.equal(sameAgentRowFields(a, { ...a }), true);
    assert.equal(sameAgentRowFields(a, b), false);
  });
});
