import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../src/components/PeerMessageRow.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/chat-tools.css", import.meta.url), "utf8");

test("peer sender, disclosure, reply and return use flat Pocket controls instead of default outlined capsules", () => {
  const controls = css.match(/\.peer-head :is\(\.pk-btn, \.pk-icon-btn\),\s*\.peer-return :is\(\.pk-btn, \.pk-icon-btn\)\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(controls, /border:\s*0;/);
  assert.match(controls, /background:\s*transparent;/);
  assert.match(css, /\.peer-row\s*\{[^}]*background:[^}]*var\(--surface-2\)/);
  assert.match(css, /\.peer-head [^{]*:focus-visible/);
  assert.match(css, /\.peer-return [^{]*:focus-visible/);
  assert.match(css, /@media \(pointer: coarse\)/);
});

test("narrow split panes preserve the direction, sender identity, accessible actions and readable correspondence", () => {
  assert.match(source, /className="peer-direction"[\s\S]*?\{pane\.side\}/);
  assert.match(source, /className="peer-sender"[\s\S]*?disabled=\{!origin \|\| !target\}/);
  assert.match(source, /aria-expanded=\{open\}/);
  assert.match(source, /aria-expanded=\{reply\}/);
  assert.match(source, /aria-label="关闭返回提示"/);
  assert.match(css, /\.peer-direction\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(css, /\.peer-body\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.peer-body\.is-short\s*\{[^}]*-webkit-line-clamp:\s*2/);
  assert.match(css, /\.peer-reply \.pk-btn\s*\{[^}]*max-width:\s*100%/);
});
