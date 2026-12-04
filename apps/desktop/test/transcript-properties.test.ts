import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTerminalChatTranscript as desktop } from "../src/lib/terminalChat.ts";
import { parseTerminalChatTranscript as mobile } from "../../mobile/src/lib/terminalChat.ts";
import { seeded } from "../../../tests/_seed.ts";

test("MOB-BUG-05: PTY line endings and blank margins do not erase a command or interior output on either client", () => {
  const pick = seeded(505);
  for (let i = 0; i < 300; i++) {
    const eol = "\r".repeat(pick(5)) + "\n";
    const lines = [
      "$ command",
      ...Array(pick(12)).fill(" "),
      "foo\ranswer",
      "",
      "end",
      ...Array(pick(12)).fill(""),
      "$",
    ];
    for (const parse of [desktop, mobile]) {
      const { turns, currentPrompt } = parse(lines.join(eol) + "\r".repeat(pick(5)));
      assert.equal(turns.length, 1, `case ${i}`);
      assert.equal(turns[0]!.command, "command");
      assert.deepEqual(turns[0]!.outputLines, ["answer", "", "end"]);
      assert.equal(turns[0]!.hasNextPrompt, true);
      assert.equal(currentPrompt, "$");
    }
  }
});

test("Kitty framing is invariant under empty chunks and every split of the introducer or terminator", async () => {
  const { KittyApcSplitter } = await import("../src/lib/kittyProtocol.ts");
  const pick = seeded(1408);
  for (let i = 0; i < 850; i++) {
    const input: string[] = [],
      expected: Array<[string, string]> = [];
    for (let k = 0, n = 1 + pick(12); k < n; k++) {
      const text = `line ${pick(50)}\x1b[0m`,
        body = `a=p,i=${pick(255)}`;
      input.push(text, (pick(2) ? "\x1b_G" : "\x9fG") + body + ["\x1b\\", "\x07", "\x9c"][pick(3)]);
      expected.push(["vt", text], ["kitty", body]);
    }
    const wire = input.join(""),
      stream = new KittyApcSplitter(),
      got: Array<[string, string]> = [];
    for (let j = 0; j < wire.length; ) {
      const end = j + 1 + pick(9);
      assert.deepEqual(stream.push(""), []);
      for (const s of stream.push(wire.slice(j, end))) {
        const last = got.at(-1);
        if (s.kind === "vt" && last?.[0] === "vt") last[1] += s.data;
        else got.push([s.kind, s.kind === "vt" ? s.data : s.raw]);
      }
      j = end;
    }
    assert.deepEqual(got, expected, `case ${i}`);
  }
});

test("file loader reconstructs byte-offset slices across both clients; an interrupted read exposes only its completed prefix", async () => {
  const pick = seeded(7402);
  const loaders = await Promise.all([
    import("../src/lib/fileFullLoad.ts"),
    import("../../mobile/src/lib/fileFullLoad.ts"),
  ]);
  for (let i = 0; i < 150; i++) {
    const chunks = Array.from({ length: 2 + pick(10) }, () => ["😀", "abc", "汉字", "x\n", "☀︎"][pick(5)]!);
    for (const { loadFileFull } of loaders) {
      const stop = pick(chunks.length + 1);
      if (!stop) continue;
      let offset = 0,
        n = 0;
      const size = Buffer.byteLength(chunks.join(""));
      const res = await loadFileFull(async (req) => {
        assert.equal(req.offset, offset);
        if (n === stop) throw new Error("disconnected");
        const text = chunks[n++]!,
          bytes = Buffer.byteLength(text);
        offset += bytes;
        return {
          path: "example.txt",
          mtime: 1,
          size,
          binary: false,
          truncated: n < chunks.length,
          bytes,
          text,
          offset: offset - bytes,
        };
      });
      assert.equal(res.text, chunks.slice(0, stop).join(""));
      assert.equal(res.complete, stop === chunks.length);
      assert.equal(res.loadedBytes, Buffer.byteLength(res.text));
      assert.equal(!!res.partialError, !res.complete);
    }
  }
});
