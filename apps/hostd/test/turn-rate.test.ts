import assert from "node:assert/strict";
import test from "node:test";
import { UnifloAdapter } from "../src/uniflo.ts";
import { getAgentUsageReport } from "../src/usage.ts";
import type { Agent } from "@herdr-pocket/protocol";

const start = 1_800_000_000_000;
const agent: Agent = {
  key: "d/hc:t",
  deviceId: "d",
  source: "hc",
  localId: "t",
  harness: "codex",
  sessionKey: "codex:fixture",
  isShell: false,
  status: "working",
  updatedAt: start,
};
const turn = { turn: 2, prompts: 1, started_at: start, steps: 2, output: 120 };
const step = { turn: 2, ts: start + 3_000, output: 80 };

async function readUsage(lastTurn = turn, lastStep = step, lite = true) {
  const adapter = new UnifloAdapter("http://localhost", "");
  let reads = 0;
  Object.assign(adapter, {
    async get(path: string) {
      if (path.startsWith("/v1/sessions?")) return [];
      if (!path.endsWith("/usage")) return { rows: [], totals: {} };
      reads++;
      return {
        turns: [{ ...turn, turn: 1, output: 900 }, lastTurn],
        steps: [{ turn: 1, ts: start - 1, output: 900 }, { turn: 2, ts: start + 1000, output: 40 }, lastStep],
        totals: { output: 1020 },
      };
    },
  });
  const report = await getAgentUsageReport(agent, { uniflo: adapter, lite, readOmpQuotas: async () => [] });
  assert.equal(reads, 1);
  return JSON.parse(JSON.stringify(report)).session;
}

test("full and lite reports carry only the last measured turn, even when chat usage ticks are filtered", async () => {
  for (const lite of [true, false]) {
    const session = await readUsage(turn, step, lite);
    assert.equal(session.output, 1020);
    assert.deepEqual(session.turnOutputRate, { outputTokens: 120, elapsedMs: 3000, startedAt: start });
  }
});

test("no invented rate for empty, orphaned, skewed or malformed usage", async () => {
  for (const patch of [
    { turn: 3 },
    { prompts: 0 },
    { output: 0 },
    { output: Infinity },
    { started_at: step.ts },
    { started_at: step.ts + 1 },
    { started_at: 0 },
  ]) {
    assert.equal((await readUsage({ ...turn, ...patch })).turnOutputRate, undefined);
  }
  assert.equal((await readUsage(turn, { ...step, ts: NaN })).turnOutputRate, undefined);
});
