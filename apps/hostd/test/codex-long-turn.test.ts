import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@herdr-pocket/protocol";
import { readSessionLiveModelAndThinking, getAgentModels } from "../src/models.ts";

const id = "demo/gpt-6.3-astra";
const turn = (model: string, effort?: string) =>
  JSON.stringify({ type: "turn_context", payload: { model, effort } }) + "\n";
const agent = { key: "demo/hc:t1", source: "hc", harness: "codex", status: "idle", model: "gpt-6.3" } as Agent;
function fixture(t: test.TestContext) {
  const homeDir = mkdtempSync(join(tmpdir(), "pocket-turn-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, harness: "codex", sessionSourcePath: join(homeDir, "session.jsonl"), readCatalog: async () => [] };
}

test("read the last complete turn behind multi-MiB output, including split boundaries and malformed tails", async (t) => {
  const opts = fixture(t);
  const size = 128 * 1024;
  for (const bytes of [size - 1, size, size + 1, size * 4 - 40, size * 18 + 35, size * 70]) {
    writeFileSync(
      opts.sessionSourcePath,
      turn("old/gpt-6.2-sol", "high") +
        turn(id, "persistent") +
        JSON.stringify({ type: "response_item", payload: { text: "x".repeat(bytes) } }) +
        '\n{"type":"turn_context","payload":',
    );
    assert.deepEqual(
      await readSessionLiveModelAndThinking(opts),
      { currentModel: id, currentThinking: "persistent" },
      `tail ${bytes}`,
    );
  }
  const actual = await getAgentModels(agent, opts);
  assert.equal(actual.currentModel, id);
  assert.equal(actual.currentThinking, "persistent");
});

test("a new turn is authoritative even when effort is omitted; appended and rewritten sessions don't reuse old values", async (t) => {
  const opts = fixture(t);
  writeFileSync(opts.sessionSourcePath, turn(id, "persistent"));
  assert.equal((await readSessionLiveModelAndThinking(opts)).currentThinking, "persistent");
  appendFileSync(opts.sessionSourcePath, turn(`${id}-fast`));
  assert.deepEqual(await readSessionLiveModelAndThinking(opts), { currentModel: `${id}-fast` });
  writeFileSync(opts.sessionSourcePath, turn("other/gpt-6.2-sol", "ultra"));
  assert.deepEqual(await readSessionLiveModelAndThinking(opts), {
    currentModel: "other/gpt-6.2-sol",
    currentThinking: "ultra",
  });
});

test("an incomplete family hint recovers from terminal, while a config default cannot stand in for a live effort", async (t) => {
  const opts = fixture(t);
  mkdirSync(join(opts.homeDir, ".codex"));
  writeFileSync(join(opts.homeDir, ".codex/config.toml"), 'model_reasoning_effort = "high"\n');
  const initial = await getAgentModels(agent, opts);
  assert.equal(initial.currentThinking, undefined);
  const result = await getAgentModels(agent, {
    ...opts,
    currentModelOverride: agent.model,
    readTerminalTail: async () => "GPT-6.3 Astra · demo persistent · ~/work",
  });
  assert.equal(result.currentModel, id);
  assert.equal(result.currentThinking, "persistent");
});

test("parenthesized Fast is the exact model variant in terminal fallback, never the effort", async (t) => {
  const opts = fixture(t);
  const actual = await getAgentModels(agent, {
    ...opts,
    readTerminalTail: async () => "GPT-6.3 Astra (Fast) · demo max · ~/work · title",
  });
  assert.equal(actual.currentModel, `${id}-fast`);
  assert.equal(actual.currentThinking, "max");
});

test("a turn with long instructions wins over a smaller older turn", async (t) => {
  const opts = fixture(t);
  const large = JSON.stringify({
    type: "turn_context",
    payload: { instructions: "界".repeat(120_000), model: id, effort: "persistent" },
  });
  writeFileSync(opts.sessionSourcePath, turn("demo/gpt-6.2-sol", "ultra") + large + "\n");
  assert.deepEqual(await readSessionLiveModelAndThinking(opts), { currentModel: id, currentThinking: "persistent" });
});

test("incremental transcript refresh joins split JSON and ignores tool metadata on the same session", async (t) => {
  const { UnifloAdapter } = await import("../src/uniflo.ts");
  const opts = fixture(t);
  const key = "codex:mock";
  const u = new UnifloAdapter("http://localhost:9", "") as unknown as {
    scheduleAsyncTranscriptMetaRefresh(key: string, path: string, seq: number): void;
    transcriptMetaCache: Map<string, { model?: string; thinkingLevel?: string }>;
    transcriptMetaInflight: Set<string>;
  };
  let seq = 0;
  async function refresh() {
    u.scheduleAsyncTranscriptMetaRefresh(key, opts.sessionSourcePath, ++seq);
    while (u.transcriptMetaInflight.has(key)) await new Promise((resolve) => setImmediate(resolve));
    const result = u.transcriptMetaCache.get(key);
    return [result?.model, result?.thinkingLevel];
  }
  writeFileSync(opts.sessionSourcePath, turn(id, "persistent"));
  assert.deepEqual(await refresh(), [id, "persistent"]);
  const next = turn(`${id}-fast`, "max");
  appendFileSync(opts.sessionSourcePath, next.slice(0, 14));
  assert.deepEqual(await refresh(), [id, "persistent"]);
  appendFileSync(opts.sessionSourcePath, next.slice(14));
  assert.deepEqual(await refresh(), [`${id}-fast`, "max"]);
  appendFileSync(
    opts.sessionSourcePath,
    JSON.stringify({ type: "response_item", model: "another", effort: "high" }) + "\n",
  );
  assert.deepEqual(await refresh(), [`${id}-fast`, "max"]);
});
