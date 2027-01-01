import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { measureArchitecture } from "../../scripts/verify/quality/architecture.mjs";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pocket-architecture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    write(files: Record<string, string>) {
      for (const [path, source] of Object.entries(files)) {
        const file = join(root, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, source);
      }
    },
    read() {
      const result = measureArchitecture(root);
      assert.equal(result.ok, true, result.errors.join("\n"));
      return result;
    },
    readIncomplete() {
      const result = measureArchitecture(root);
      assert.equal(result.ok, false);
      assert.ok(result.errors.length);
      for (const entry of result.dimensions) assert.equal(entry.score, 0);
      return result.errors.join("\n");
    },
  };
}

test("architecture: AST resolves the real package API, TS extension substitution, barrels and lazy imports", (t) => {
  const repo = fixture(t);
  const modules = {
    "apps/relay/src/main.ts": `
      // import "./not-a-real-edge";
      const sample = 'require("./not-an-edge-either")';
      import { type Wire } from "@herdr-pocket/protocol";
      import type { Wire as Alias } from "@herdr-pocket/protocol";
      import { join } from "node:path";
      import "./theme.css";
      import "./boot.js";
      const lazy = () => import("./lazy");
      const view = require("./view");
      import api = require("./api.ts");
      type Model = import("./types").Model;
    `,
    "apps/relay/src/boot.ts": "export {};",
    "apps/relay/src/lazy/index.ts": "export {};",
    "apps/relay/src/view.tsx": "export const view = <div />;",
    "apps/relay/src/api.ts": "export {};",
    "apps/relay/src/types.ts": "export type Model = string;",
    "packages/protocol/src/public.ts": 'export type { Wire } from "./wire";',
    "packages/protocol/src/wire.ts": "export type Wire = string;",
  };
  repo.write({
    ...modules,
    "packages/protocol/package.json": JSON.stringify({ name: "@herdr-pocket/protocol", exports: { ".": "./src/public.ts" } }),
    "apps/relay/src/__tests__/invalid.ts": "const =",
    "apps/relay/src/invalid.test.ts": "const =",
    "apps/relay/src/invalid.d.ts": "const =",
    "apps/relay/src/dist/invalid.js": "const =",
    "apps/relay/test/invalid.ts": "const =",
  });
  const result = repo.read();
  assert.equal(result.modules, Object.keys(modules).length);
  // The fixture is a tree: each non-root module has exactly one incoming edge.
  assert.equal(result.edges, result.modules - 1);
  for (const dimension of result.dimensions) {
    assert.equal(dimension.score, 100);
    assert.equal(dimension.debt, 0);
    assert.deepEqual(dimension.evidence, []);
  }
});

test("architecture: private API access and layer inversion are actionable, deduplicated and dilution-proof", (t) => {
  const repo = fixture(t);
  repo.write({
    "packages/protocol/src/index.ts": 'export * from "@herdr-pocket/update";',
    "packages/protocol/src/detail.ts": "export type Detail = string;",
    "packages/update/src/index.ts": 'import "../../../apps/relay/src/entry";',
    "apps/relay/src/entry.ts": "export {};",
    "apps/desktop/tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@ui/*": ["./src/components/*"] } } }),
    "apps/desktop/src/lib/model.ts": `
      import type { Detail } from "@herdr-pocket/protocol/src/detail";
      export type { Detail } from "../../../../packages/protocol/src/detail.ts";
      import "@ui/card";
      import "../../../relay/src/entry";
    `,
    "apps/desktop/src/components/card.tsx": "export const Card = <div />;",
  });
  const before = repo.read();
  const expected = {
    "package-boundaries": [
      "apps/desktop/src/lib/model.ts -> apps/relay/src/entry.ts",
      "apps/desktop/src/lib/model.ts -> packages/protocol/src/detail.ts",
    ],
    "dependency-cycles": [],
    layering: [
      "apps/desktop/src/lib/model.ts -> apps/desktop/src/components/card.tsx",
      "packages/protocol/src/index.ts -> packages/update/src/index.ts",
      "packages/update/src/index.ts -> apps/relay/src/entry.ts",
    ],
  };
  assert.deepEqual(before.dimensions.map(({ id }) => id).sort(), Object.keys(expected).sort());
  for (const dimension of before.dimensions) {
    const evidence = expected[dimension.id as keyof typeof expected];
    assert.deepEqual(dimension.evidence, evidence);
    assert.equal(dimension.debt, evidence.length);
    assert.equal(dimension.score, 100 * 100 / (100 + evidence.length));
  }
  repo.write({
    "apps/mobile/src/lib/viewModel.ts": "export const state = {};",
    "apps/mobile/src/app/page.tsx": 'import "../lib/viewModel";',
  });
  const after = repo.read();
  assert.ok(after.modules > before.modules && after.edges > before.edges);
  assert.deepEqual(after.dimensions, before.dimensions);
});

test("architecture: SCC debt includes self-loops, type and lazy edges but not an incoming tail", (t) => {
  const repo = fixture(t);
  repo.write({
    "apps/hostd/src/main.ts": 'import "./left";',
    "apps/hostd/src/left.ts": 'export type Left = string; const load = () => import("./right");',
    "apps/hostd/src/right.ts": 'import type { Left } from "./left"; export type Right = Left;',
    "apps/hostd/src/self.ts": 'require("./self");',
  });
  const cycles = repo.read().dimensions.find(({ id }) => id === "dependency-cycles")!;
  assert.deepEqual(cycles.evidence, [
    "apps/hostd/src/left.ts -> apps/hostd/src/right.ts",
    "apps/hostd/src/right.ts -> apps/hostd/src/left.ts",
    "apps/hostd/src/self.ts -> apps/hostd/src/self.ts",
  ]);
  assert.equal(cycles.debt, cycles.evidence.length);
  repo.write({ "apps/hostd/src/right.ts": "export type Right = string;" });
  const repaired = repo.read().dimensions.find(({ id }) => id === "dependency-cycles")!;
  assert.deepEqual(repaired.evidence, ["apps/hostd/src/self.ts -> apps/hostd/src/self.ts"]);
  assert.ok(repaired.score > cycles.score);
});

test("architecture: plugin registry is public but bypassing it exposes an implementation edge", (t) => {
  const repo = fixture(t);
  repo.write({
    "apps/relay/src/bridge.ts": 'import "../../../plugins/sdkRegistry.ts";',
    "plugins/_template/index.ts": "const =",
    "plugins/sdkRegistry.ts": 'export * from "./assistant/example";',
    "plugins/assistant/example/index.ts": "export {};",
  });
  const before = repo.read();
  for (const dimension of before.dimensions) assert.equal(dimension.debt, 0);
  repo.write({ "apps/relay/src/bridge.ts": 'import "../../../plugins/assistant/example";' });
  const after = repo.read().dimensions.find(({ id }) => id === "package-boundaries")!;
  assert.deepEqual(after.evidence, ["apps/relay/src/bridge.ts -> plugins/assistant/example/index.ts"]);
});

test("architecture: exhaust all simple directed triads against an independent return-path oracle", (t) => {
  const repo = fixture(t);
  const vertices = ["entry", "adapter", "model"];
  const possible = vertices.flatMap((from) => vertices.filter((to) => to !== from).map((to) => ({ from, to })));
  for (let mask = 0; mask < 2 ** possible.length; mask++) {
    const edges = possible.filter((_, index) => mask & (1 << index));
    const has = (a: string, b: string) => edges.some(({ from, to }) => from === a && to === b);
    for (const vertex of vertices) {
      const targets = vertices.filter((to) => has(vertex, to));
      repo.write({ [`apps/relay/src/${vertex}.ts`]: ["export {};", ...targets.map((to) => `import "./${to}";`)].join("\n") });
    }
    // In a triad the shortest return path has either one or two edges.
    const cyclic = edges.filter(({ from, to }) => has(to, from) || vertices.some((mid) => has(to, mid) && has(mid, from)));
    const result = repo.read();
    assert.equal(result.edges, edges.length);
    const cycles = result.dimensions.find(({ id }) => id === "dependency-cycles")!;
    assert.equal(cycles.debt, cyclic.length, JSON.stringify(edges));
  }
});

test("architecture: absent sources, parse diagnostics and unresolved local edges fail closed", (t) => {
  const repo = fixture(t);
  assert.match(repo.readIncomplete(), /No parsed production/);
  repo.write({ "apps/hostd/src/empty.ts": "// no module here" });
  assert.match(repo.readIncomplete(), /No parsed production/);
  repo.write({
    "apps/hostd/src/live.ts": "export {};",
    "apps/hostd/src/broken.ts": "export const value = ;",
  });
  assert.match(repo.readIncomplete(), /broken\.ts:1: TS\d+/);
  repo.write({ "apps/hostd/src/broken.ts": 'import "./missing"; import "@herdr-pocket/protocol";' });
  const errors = repo.readIncomplete();
  assert.match(errors, /broken\.ts:1: unresolved local module \.\/missing/);
  assert.match(errors, /unresolved local module @herdr-pocket\/protocol/);
});
