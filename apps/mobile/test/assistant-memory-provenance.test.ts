import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMemoryNode } from "@herdr-pocket/protocol";

interface NodeFsApi {
  readFileSync: (p: string | URL, enc: "utf8") => string;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: unknown,
      nextResolve: (spec: string, ctx: unknown) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
  }) => void;
}

const fsSpec = "node:fs";
const moduleSpec = "node:module";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(moduleSpec)) as RegisterHooksApi;

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// Dynamic import required so registerHooks() resolves @herdr-pocket/protocol before evaluation.
const {
  formatMemoryNodeSourceBrief,
  formatMemorySourceLabel,
  primaryMemorySource,
} = await import("../src/lib/memoryMeshHelpers.ts");

function readMobile(rel: string): string {
  return nodeFs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
}

test("MOBILE-MEMORY-PROVENANCE-0331-01: provenance label helpers format Agent, Calendar Task, Chat & fallback task links cleanly", () => {
  const baseNode: AssistantMemoryNode = {
    id: "m1",
    fact: "完成来源感知记忆链路",
    tags: ["记忆"],
    temporalKind: "episodic",
    authority: "inferred",
    validity: "current",
    confidence: 0.6,
    sourceCount: 1,
    attention: 0.8,
    tier: "hot",
    pinned: false,
    version: 1,
    recallCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    sources: [
      {
        kind: "agent_turn",
        spaceName: "herdr手机端",
        agentKey: "mac/hc:a1",
        harness: "omp",
        at: 1000,
      },
    ],
    linkedTaskIds: ["task-1"],
  };

  assert.equal(primaryMemorySource(baseNode)?.agentKey, "mac/hc:a1");
  assert.equal(formatMemorySourceLabel(baseNode.sources![0]!), "Agent · herdr手机端");
  assert.equal(formatMemoryNodeSourceBrief(baseNode), "Agent · herdr手机端");

  const calNode: AssistantMemoryNode = {
    ...baseNode,
    sources: [{ kind: "calendar_task", taskId: "task-2", taskTitle: "T06 动效定版", at: 2000 }],
  };
  assert.equal(formatMemoryNodeSourceBrief(calNode), "日历任务 · T06 动效定版");

  const taskOnlyNode: AssistantMemoryNode = {
    ...baseNode,
    sources: undefined,
    linkedTaskIds: ["task-3"],
  };
  assert.equal(formatMemoryNodeSourceBrief(taskOnlyNode), "关联任务");
});

test("MOBILE-MEMORY-PROVENANCE-0331-02: memories.tsx & (tabs)/index.tsx wire agent/calendar one-click jumps with zero emojis or forbidden colors", () => {
  const memSrc = readMobile("src/app/assistant-config/memories.tsx");
  const idxSrc = readMobile("src/app/(tabs)/index.tsx");

  assert.match(memSrc, /formatMemoryNodeSourceBrief/);
  assert.match(memSrc, /formatMemorySourceLabel/);
  assert.match(memSrc, /router\.push\(`\/agent\/\$\{encodeURIComponent\(src\.agentKey\)\}`\)/);
  assert.match(memSrc, /segment:\s*"calendar"/);
  assert.match(idxSrc, /useLocalSearchParams<\{\s*segment\?: string\s*\}>/);

  const emojiRe = /\p{Extended_Pictographic}/u;
  assert.equal(emojiRe.test(memSrc), false);
  assert.equal(emojiRe.test(idxSrc), false);
  assert.equal(/\bp\.mint\b/.test(memSrc), false);
});
