import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  createAttentionTracker,
  reconcileAttentionSnapshot,
} from "../src/lib/attentionCenter";

function makeAgent(partial: Partial<Agent> & { key: string }): Agent {
  return {
    deviceId: "dev-1",
    source: "hc",
    localId: partial.key.split(":").pop() ?? "t1",
    harness: "antigravity",
    title: "Test Agent",
    status: "idle",
    isShell: false,
    updatedAt: 1_797_320_000_000,
    ...partial,
  };
}

describe("attentionCenter quiet-restored suppression (zero false '需要你处理' popups)", () => {
  it("suppresses approval/question/error/completed alerts for restoredQuiet agents while still alerting normal active agents", () => {
    const tracker = createAttentionTracker();
    const now = 1_797_320_000_000;

    // Seed initial snapshot with two idle agents
    const init = reconcileAttentionSnapshot(
      tracker,
      [],
      [
        makeAgent({ key: "dev-1/hc:t_quiet", status: "idle", restoredQuiet: true }),
        makeAgent({ key: "dev-1/hc:t_active", status: "working" }),
      ],
      new Set(),
      false,
      now,
    );
    assert.equal(init.items.length, 0);

    // Quietly-restored agent flashes blocked/error/interaction -> MUST produce 0 items, 0 peeks, 0 chimes, 0 system alerts!
    const afterRestoreNoise = reconcileAttentionSnapshot(
      tracker,
      init.items,
      [
        makeAgent({
          key: "dev-1/hc:t_quiet",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Approve plan",
          interaction: { kind: "permission", source: "terminal", prompt: "Approve plan" },
          restoredQuiet: true,
        }),
        makeAgent({
          key: "dev-1/hc:t_active",
          status: "blocked",
          statusKind: "question",
          statusNote: "Deploy now?",
          interaction: { kind: "question", source: "terminal", prompt: "Deploy now?" },
        }),
      ],
      new Set(),
      false,
      now + 5_000,
    );

    assert.equal(afterRestoreNoise.items.length, 1);
    assert.equal(afterRestoreNoise.items[0]?.agentKey, "dev-1/hc:t_active");
    assert.equal(afterRestoreNoise.newPeek?.agentKey, "dev-1/hc:t_active");
    assert.equal(afterRestoreNoise.systemAlerts.length, 1);
    assert.equal(afterRestoreNoise.systemAlerts[0]?.item.agentKey, "dev-1/hc:t_active");

    // Once user interacts (`restoredQuiet` cleared) and a real blocked prompt appears -> alerts cleanly!
    const afterUserInteraction = reconcileAttentionSnapshot(
      tracker,
      afterRestoreNoise.items,
      [
        makeAgent({
          key: "dev-1/hc:t_quiet",
          status: "idle",
          restoredQuiet: undefined,
        }),
      ],
      new Set(),
      false,
      now + 10_000,
    );
    const realPrompt = reconcileAttentionSnapshot(
      tracker,
      afterUserInteraction.items,
      [
        makeAgent({
          key: "dev-1/hc:t_quiet",
          status: "blocked",
          statusKind: "permission",
          statusNote: "Allow write?",
          interaction: { kind: "permission", source: "terminal", prompt: "Allow write?" },
          restoredQuiet: undefined,
        }),
      ],
      new Set(),
      false,
      now + 15_000,
    );
    assert.equal(realPrompt.items.length, 1);
    assert.equal(realPrompt.items[0]?.agentKey, "dev-1/hc:t_quiet");
    assert.equal(realPrompt.newPeek?.agentKey, "dev-1/hc:t_quiet");
  });
});
