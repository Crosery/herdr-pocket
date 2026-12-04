// Run from the repo root, once on each revision with the same Node executable.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rowsChange } from "../../packages/protocol/src/index.ts";
import { hydrateAntigravityEventsAsync } from "../../apps/hostd/src/uniflo.ts";
import { clipText } from "../../apps/relay/src/eventlog.ts";
import { parseTerminalChatTranscript as desktop } from "../../apps/desktop/src/lib/terminalChat.ts";
import { parseTerminalChatTranscript as mobile } from "../../apps/mobile/src/lib/terminalChat.ts";

async function bench(name, repetitions, operation) {
  const samples = [];
  for (let round = 0; round < 9; round++) {
    const start = performance.now();
    for (let i = 0; i < repetitions; i++) await operation(round);
    if (round >= 2) samples.push((performance.now() - start) / repetitions);
  }
  console.log(`${name}: ${samples.sort((a, b) => a - b)[3].toFixed(6)} ms/op`);
}
const prev = Array.from({ length: 2000 }, (_, i) => `output line ${i}`);
const next = prev.with(-1, "progress 50%");
const log = "a😀文b".repeat(65536);
const transcript = "$ build\n" + "\n".repeat(32000) + "done\n$ ";
await bench("single dirty row / 2000", 200, () =>
  assert.deepEqual(rowsChange(prev, next), { length: 2000, set: [[1999, "progress 50%"]] })
);
await bench("log preview / 262144 code points", 10, () =>
  assert.equal(clipText(log, 500), "a😀文b".repeat(125) + "…")
);
for (const [name, parse] of [
  ["desktop", desktop],
  ["mobile", mobile],
]) {
  await bench(`${name} transcript / 32000 leading blank rows`, 2, () =>
    assert.deepEqual(parse(transcript).turns[0].outputLines, ["done"])
  );
}
// A fresh, unique file per sample avoids timing a warm step-offset cache.
const root = mkdtempSync(join(tmpdir(), "pocket-transcript-bench-"));
try {
  const contents = '{"note":0}\n'.repeat(20000) + '{"step_index":1,"content":"one two"}';
  for (let i = 0; i < 9; i++) {
    mkdirSync(join(root, String(i)));
    writeFileSync(join(root, String(i), "transcript.jsonl"), "");
    writeFileSync(join(root, String(i), "transcript_full.jsonl"), contents);
  }
  await bench("host cold JSONL step lookup / 20001 rows", 1, async (i) => {
    const [event] = await hydrateAntigravityEventsAsync(
      "antigravity:example",
      [{ id: "s1:a", text: "one\n<truncated 1 bytes>\ntwo" }],
      join(root, String(i), "transcript.jsonl"),
      root
    );
    assert.equal(event.text, "one two");
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
