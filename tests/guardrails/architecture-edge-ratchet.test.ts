import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareEdges, measureArchitecture } from "../../scripts/verify/quality/architecture.mjs";
import { focusOn } from "../../scripts/verify/architecture.mjs";

test("moving a cycle or an inverted edge cannot be paid for by fixing a different one", t => {
  const root = mkdtempSync(join(tmpdir(), "pocket-shift-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = "apps/mobile/src/";
  for (const dir of ["lib", "components"]) mkdirSync(join(root, src, dir), { recursive: true });
  function fixture(active: string) {
    for (const file of ["store", "transport"]) {
      writeFileSync(join(root, src, "lib", file + ".ts"), active === file
        ? 'export type View = import("../components/view.ts").View;' : "export type View = string;");
    }
    writeFileSync(join(root, src, "components/view.ts"), 'export type { View } from "../lib/' + active + '.ts";');
    return measureArchitecture(root, { includeLinks: true });
  }
  const before = fixture("store");
  const after = fixture("transport");
  for (const id of ["dependency-cycles", "layering"]) {
    const d = compareEdges(before, after).find(row => row.id === id);
    assert.equal(d.before, d.after);
    assert.ok(d.added.length && d.removed.length);
    assert.ok(d.added.every(edge => edge.includes("transport.ts")));
    assert.ok(d.removed.every(edge => edge.includes("store.ts")));
  }
  const focus = focusOn(after, src + "lib/transport.ts");
  assert.deepEqual(focus.upstream, [src + "components/view.ts"]);
  assert.deepEqual(focus.imports, focus.upstream);
  assert.ok(focus.issues.some(name => name.startsWith("layering:")));
  assert.throws(() => focusOn(after, "missing.ts"));
  writeFileSync(join(root, src, "lib/store.ts"), 'import "./missing.ts";');
  assert.throws(() => compareEdges(before, measureArchitecture(root)), /incomplete/);
});
