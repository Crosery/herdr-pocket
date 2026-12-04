import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { KittyApcSplitter } from "../../apps/desktop/src/lib/kittyProtocol.ts";
const packet = "\x1b_Ga=p,i=1\x1b\\";
for (const count of [1, 256, 4096]) {
  const data = packet.repeat(count),
    samples = [];
  const repeats = Math.max(2, Math.floor(4096 / count));
  for (let round = 0; round < 9; round++) {
    const start = performance.now();
    for (let i = 0; i < repeats; i++) assert.equal(new KittyApcSplitter().push(data).length, count);
    if (round >= 2) samples.push((performance.now() - start) / repeats);
  }
  console.log(`Kitty placements x ${count}: ${samples.sort((a, b) => a - b)[3].toFixed(6)} ms/op`);
}
