import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { wavDurationMs } from "../src/transcribe.ts";

test("WAV duration counts available audio, not declared bytes, at every recording boundary", () => {
  const pick = seeded(156);
  for (let i = 0; i < 150; i++) {
    const rate = 2000 + pick(120000),
      size = 20 + pick(250),
      pad = 2 * pick(21);
    const fmt = 20 + pad,
      header = fmt + 32,
      audio = Buffer.alloc(header + size);
    audio.write("RIFF");
    audio.writeUInt32LE(audio.length - 8, 4);
    audio.write("WAVEJUNK", 8);
    audio.writeUInt32LE(pad, 16);
    audio.write("fmt ", fmt);
    audio.writeUInt32LE(16, fmt + 4);
    audio.writeUInt32LE(rate, fmt + 16);
    audio.write("data", fmt + 24);
    audio.writeUInt32LE(size, fmt + 28);
    for (let end = 0; end <= audio.length; end++) {
      assert.equal(
        wavDurationMs(audio.subarray(0, end)),
        end < header ? undefined : Math.round(((end - header) / rate) * 1000)
      );
    }
  }
});
