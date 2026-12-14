import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const style = (name: string) => readFileSync(new URL(`../src/styles/${name}.css`, import.meta.url), "utf8");

test("streaming text can sweep on entry but cannot repaint the transcript indefinitely", () => {
  const css = style("chat-stream");
  const animation = css.match(/animation:\s*chatStreamSheen\s+([^;]+);/)?.[1];
  assert.ok(animation);
  assert.doesNotMatch(animation, /infinite/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.t3-live-shine\s*\{\s*animation: none/);
});

for (const [file, name] of [["ai-browser-pip", "Pip"], ["browser-hub", "Hub"], ["ai-browser", "Stage"]]) {
  test(`${name} handoff glow changes only the overlay opacity, never the capture's shadow or content`, () => {
    const css = style(file);
    const keyframes = css.match(new RegExp(`@keyframes aib${name}HandoffBreathe\\s*\\{([\\s\\S]+?)\\n\\}`))?.[1];
    assert.ok(keyframes);
    assert.doesNotMatch(keyframes, /box-shadow|background|filter/);
    assert.match(keyframes, /opacity:/);
    const selector = css.match(new RegExp(`([^{}]+)\\{[^{}]*animation: aib${name}HandoffBreathe`))?.[1];
    assert.ok(selector && /::(?:before|after)|\.aib-stage-aura/.test(selector), "keep the live capture opaque");
  });
}
