import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
const block = (selector: string) => {
  const start = css.indexOf("\n" + selector + " {");
  assert.notEqual(start, -1, selector);
  return css.slice(start, css.indexOf("}", start));
};

test("the agent header seals the entire sticky scrollport, not just its padded content", () => {
  const body = block(".v3-block-agents .v3-block-body");
  const head = block(".v3-block-agents .v3-group-head");
  const section = block(".v3-block-agents .v3-block-head");
  assert.match(body, /padding-top:\s*0;/);
  assert.match(body, /padding-inline:\s*var\(--agent-gutter\)/);
  assert.doesNotMatch(block(".v3-group-head"), /margin-top:\s*[1-9]/);
  assert.match(block(".v3-block-agents .v3-block-body > div + div"), /margin-top:\s*4px;/);
  assert.match(head, /margin-inline:\s*calc\(-1 \* var\(--agent-gutter\)\)/);
  assert.match(head, /width:\s*calc\(100% \+ 2 \* var\(--agent-gutter\)\)/);
  assert.match(head, /box-shadow:\s*0 -1px 0 var\(--v3-sidebar-bg/);
  for (const layer of [section, head]) assert.match(layer, /background:\s*var\(--v3-sidebar-bg/);
  for (const layer of [section, head]) assert.match(layer, /--v3-dim:\s*var\(--muted\)/);
  assert.match(block(".v3-block-agents .v3-block-head .v3-sec-count"), /opacity:\s*1;/);
  const level = (s: string) => Number(/z-index:\s*(\d+)/.exec(s)?.[1]);
  assert.ok(level(section) > level(head));
});
