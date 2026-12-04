import test from "node:test";
import assert from "node:assert/strict";
import { seeded } from "../../../tests/_seed.ts";
import { parseClickableFileTarget } from "../src/lib/fileLinks.ts";
import { tokenizeCodeLine } from "../src/lib/codeHighlight.ts";
import { runColors, contrast } from "../src/lib/ansi.ts";
import { planStreamRetry } from "../src/lib/streamRetry.ts";

test("file links preserve Unicode paths, selected line ranges and the exact text of highlighted source", () => {
  const pick = seeded(287);
  for (let i = 0; i < 450; i++) {
    const name = ["汉 字", "(demo)", "λ", "part-1"][pick(4)]!;
    const path = `/example/${name}/${i}.ts`,
      line = 1 + pick(10000),
      end = line + pick(40);
    const target = parseClickableFileTarget(`file://${encodeURI(path)}#L${line}-L${end}`);
    assert.equal(target?.path, path);
    assert.equal(target?.lineStart, line);
    assert.equal(target?.lineEnd, end);
    const source = `  const x${i} = '${name}'; // ${path}`;
    assert.equal(
      tokenizeCodeLine(source, "ts")
        .map((s) => s.text)
        .join(""),
      source
    );
  }
});

test("all generated theme and ANSI colors remain readable after dim/inverse, including cached repetitions", () => {
  const pick = seeded(711);
  const color = () =>
    `#${pick(1 << 24)
      .toString(16)
      .padStart(6, "0")}`;
  for (let i = 0; i < 900; i++) {
    const theme = { bg: color(), fg: color() },
      r = { fg: color(), bg: pick(2) ? color() : undefined, dim: !!pick(2), inverse: !!pick(2) };
    const actual = runColors(r, theme);
    assert.ok(contrast(actual.fg, actual.bg ?? theme.bg) >= 4.5, `case ${i}`);
    assert.deepEqual(runColors(r, theme), actual);
  }
});

test("stream retry delay is bounded and independent of failure count for offline and terminal failures", () => {
  const pick = seeded(467);
  for (let i = 0; i < 400; i++) {
    const failures = [NaN, Infinity, -1, pick(1000)][pick(4)]!;
    const r = planStreamRetry("timeout", { failures, hostOnline: true });
    assert.ok(r.retry && r.delayMs >= 3000 && r.delayMs <= 30000);
    assert.equal(planStreamRetry("forbidden", { failures, hostOnline: true }).retry, false);
    assert.equal(planStreamRetry("offline", { failures, hostOnline: false }).retry, false);
  }
});
