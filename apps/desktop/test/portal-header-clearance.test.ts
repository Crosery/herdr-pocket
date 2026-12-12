import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");

test("expanded portal title bars reserve room for the close action even with Pocket icon buttons", () => {
  const actions = css.match(/\.session-portal-pip-head > button:not\(\.session-portal-pip-count-badge\)\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(actions, /width: 22px/);
  assert.match(actions, /flex: none/);
  assert.match(css, /\.session-portal-pip-card-shell:not\(\.is-collapsed\) \.session-portal-pip-head\s*\{[^}]*flex-wrap: wrap/);
});
