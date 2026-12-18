import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  collectPeerModels,
  computeAutoAgentModelMeta,
  fetchAgentModelsWithFallback,
} from "../src/lib/modelCatalogClient.ts";

function makePaneAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev1/hc:t59s",
    localId: "t59s",
    deviceId: "dev1",
    harness: "antigravity",
    isShell: false,
    source: "hc",
    status: "working",
    sessionKey: "antigravity:f175797d-657c-46fa-ae49-98e3da28a279",
    programPid: 86660,
    model: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
    thinkingLevel: "xhigh",
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("BUG-11 Desktop: computeAutoAgentModelMeta recovers authoritative transcriptTurnModel across split panes when remote hostd reports polluted worktree slug", () => {
  const leftPane = makePaneAgent({
    key: "dev1/hc:t55x",
    localId: "t55x",
    model: "gemini-4-neon-xhigh",
    thinkingLevel: "xhigh",
  });
  const rightPaneCorrupted = makePaneAgent({
    key: "dev1/hc:t59s",
    localId: "t59s",
    model: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
    thinkingLevel: "xhigh",
  });

  const leftMeta = computeAutoAgentModelMeta(leftPane, {
    transcriptTurnModel: "gemini-4-neon-xhigh",
  });
  const rightMeta = computeAutoAgentModelMeta(rightPaneCorrupted, {
    fetched: {
      harness: "antigravity",
      currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
      currentThinking: "xhigh",
      canSwitch: true,
      models: [
        { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", source: "catalog" },
        { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", source: "catalog" },
      ],
    },
    transcriptTurnModel: "gemini-4-neon-xhigh",
  });

  assert.equal(leftMeta.currentModel, "gemini-4-neon-xhigh");
  assert.equal(rightMeta.currentModel, "gemini-4-neon-xhigh");
  assert.equal(rightMeta.currentThinking, "xhigh");
});

test("BUG-11 Desktop: collectPeerModels excludes polluted branch/worktree slugs so sibling split panes never cross-contaminate", () => {
  const target = makePaneAgent({ key: "dev1/hc:t55x", model: "gemini-4-neon-xhigh" });
  const peers = collectPeerModels(target, {
    dev1: [
      target,
      makePaneAgent({
        key: "dev1/hc:t59s",
        model: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
      }),
      makePaneAgent({ key: "dev1/hc:t570", model: "dev/alice/tri-h5-1to1-parity" }),
      makePaneAgent({ key: "dev1/hc:t595", model: "gemini-4-carbon-high" }),
    ],
  });

  assert.deepEqual(peers, ["gemini-4-carbon-high"]);
});

test("BUG-11 Desktop: fetchAgentModelsWithFallback sanitizes polluted RPC currentModel and recovers clean terminal footer", async () => {
  const agent = makePaneAgent();
  const res = await fetchAgentModelsWithFallback(agent, [], {
    force: true,
    deps: {
      isTauri: () => false,
      rpcCall: async () => ({
        harness: "antigravity",
        currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity",
        currentThinking: "xhigh",
        canSwitch: true,
        models: [
          { id: "t55x-ad5ea70b-tri-h5-1to1-parity", label: "t55x-ad5ea70b-tri-h5-1to1-parity", source: "current" },
          { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", source: "catalog" },
        ],
      }),
      readTerminal: async () => "Gemini 4 Neon (XHigh) · 39% ctx · idle\n",
    },
  });

  assert.equal(res.currentModel, "gemini-4-neon-xhigh");
  assert.equal(res.currentThinking, "xhigh");
  assert.ok(!res.models.some((m) => m.id.includes("t55x")));
});

test("BUG-11 Desktop UI contract: PeerMessageRow does not feed session titles into ModelBrandIcon label and AgentsView passes provider harness + sanitized model", () => {
  const peerSrc = readFileSync(resolve(import.meta.dirname, "../src/components/PeerMessageRow.tsx"), "utf8");
  assert.ok(
    !peerSrc.includes("<ModelBrandIcon provider={senderHarness} model={senderModel} label={label}"),
    "PeerMessageRow must not pass conversation title as ModelBrandIcon label (causes wrong vendor icon matches)",
  );
  assert.ok(
    peerSrc.includes("sanitizePlausibleModelId"),
    "PeerMessageRow should sanitize senderModel before icon lookup",
  );

  const agentsViewSrc = readFileSync(resolve(import.meta.dirname, "../src/views/AgentsView.tsx"), "utf8");
  assert.ok(
    agentsViewSrc.includes("transcriptTurnModel"),
    "AgentsView should pass latest transcriptTurnModel to useAutoAgentModelMeta",
  );
  assert.ok(
    agentsViewSrc.includes("provider={agent.harness}"),
    "AgentsView composer pill ModelBrandIcon should pass provider={agent.harness}",
  );
});
