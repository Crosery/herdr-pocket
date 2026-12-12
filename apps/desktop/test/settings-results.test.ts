import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextSetting } from "../src/lib/interactionScope.ts";
test("arrow, enter and tab stay on visible matches, and no match does nothing", () => {
  for (const key of ["ArrowUp", "ArrowDown", "Enter", "Home", "End"]) {
    assert.equal(nextSetting([], -1, key), undefined);
    assert.equal(nextSetting(["machines"], -1, key), "machines");
  }
  assert.equal(nextSetting(["look", "machines"], -1, "ArrowUp"), "machines");
  assert.equal(nextSetting(["look", "machines"], 1, "ArrowDown"), "look");
  const shell = readFileSync(new URL("../src/shell/DesktopShell.tsx", import.meta.url), "utf8");
  assert.match(shell, /for \(const f of SETTINGS_ITEMS\)/);
});
