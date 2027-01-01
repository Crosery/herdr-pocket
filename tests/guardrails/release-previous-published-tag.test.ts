import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const selector = fileURLToPath(new URL("../../scripts/release/previous-published-tag.mjs", import.meta.url));
const release = (tag_name: string, draft = false) => ({ tag_name, draft, prerelease: tag_name.includes("-") });
const current = "v0.3.46";
const stable = release("v0.3.45");

function select(input: string, tag = current) {
  const result = spawnSync(process.execPath, [selector], {
    env: { TAG: tag, PRERELEASE: String(tag.includes("-")) },
    input,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, "", "do not expose API data in diagnostics");
  return { status: result.status, output: result.stdout };
}

test("正式版跨越连续 32 个预览版，取第 33 个已发布版本而非预览", () => {
  // Actual v0.3.46 release train: the previous stable fell outside the old first page.
  const previews = Array.from({ length: 32 }, (_, i) => release(`${current}-beta.${32 - i}`));
  assert.deepEqual(select(JSON.stringify([[...previews, stable]])), {
    status: 0, output: stable.tag_name + "\n",
  });
});

test("按 gh --slurp 页序选择，跨页排除草稿及当前标签；预览可比较上一个预览或正式版", () => {
  const preview = release(current + "-beta.32");
  const earlier = release(current + "-beta.31");
  const pages = [[release(current, true), preview], [earlier, release(current)], [stable, release("v0.3.44")]];
  const input = JSON.stringify(pages);
  assert.deepEqual(select(input), { status: 0, output: stable.tag_name + "\n" });
  assert.deepEqual(select(input, preview.tag_name), { status: 0, output: earlier.tag_name + "\n" });
  assert.deepEqual(select(JSON.stringify([[release(current, true), preview], [stable]]), preview.tag_name),
    { status: 0, output: stable.tag_name + "\n" });
});

test("没有合格基线、分页响应损坏或首选标签非法时均失败关闭，不输出替代标签或原文", () => {
  const invalid = release("v0.3.45\nprevious=untrusted");
  for (const input of [
    JSON.stringify([[release(current), release(current + "-beta.32")], [release(stable.tag_name, true)]]),
    JSON.stringify([[invalid, stable]]),
    JSON.stringify([stable]), // missing --slurp
    JSON.stringify([[stable], { message: "incomplete page" }]),
    JSON.stringify([[stable]]).slice(0, -1),
  ]) {
    assert.deepEqual(select(input), { status: 1, output: "" });
  }
});
