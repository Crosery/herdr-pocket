import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

const audit = resolve(import.meta.dirname, "../../scripts/verify/release-regression-audit.mjs");
const entry = "packages/protocol/src/index.ts";
const contracts = "packages/protocol/src/connectorContracts.ts";
const catalog = 'export const ASSISTANT_CONNECTOR_KINDS = ["feishu", "wechat"] as const;';
const star = 'export * from "./connectorContracts.ts";';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "pocket-connector-audit-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  write("apps/desktop/src/main.tsx", `
    import { ASSISTANT_CONNECTOR_KINDS } from "@herdr-pocket/protocol";
    export const connectors = ASSISTANT_CONNECTOR_KINDS.map(kind => kind);
  `);
  // Tree objects provide immutable refs without commits or reliance on git identity.
  function snapshot(index: string, leaf?: string) {
    write(entry, index);
    if (leaf === undefined) rmSync(join(cwd, contracts), { force: true });
    else write(contracts, leaf);
    git("add", "-A");
    return git("write-tree");
  }
  function compare(base: string, head: string, expected: boolean) {
    const proc = spawnSync(process.execPath, [audit, "--repo", cwd, "--base", base, "--head", head, "--json"], { encoding: "utf8" });
    assert.equal(proc.status, expected ? 0 : 1, proc.stderr || proc.stdout);
    const report = JSON.parse(proc.stdout);
    assert.equal(report.ok, expected);
    assert.equal(report.gateA.ok, expected);
    assert.equal(report.gateB.ok, true);
    return report.gateA;
  }
  return { snapshot, compare };
}

test("release audit resolves the exported connector catalog independently in each tree", (t) => {
  const { snapshot, compare } = fixture(t);
  const legacy = snapshot(catalog);
  const split = snapshot(star, catalog);
  const named = snapshot('export { ASSISTANT_CONNECTOR_KINDS } from "./connectorContracts.ts";', catalog);
  const removed = snapshot(star, 'export const ASSISTANT_CONNECTOR_KINDS = ["feishu"] as const;');
  // Do not let the audit fall back to the checkout instead of reading either ref.
  snapshot("export {};");
  compare(legacy, split, true);
  compare(split, legacy, true);
  compare(split, named, true);
  const loss = compare(split, removed, false);
  assert.deepEqual(loss.unapprovedMissing.find(({ catalog }) => catalog === "protocol.ASSISTANT_CONNECTOR_KINDS"),
    { catalog: "protocol.ASSISTANT_CONNECTOR_KINDS", id: "wechat", file: contracts });
  assert.ok(loss.unapprovedMissing.some(({ catalog, id }) => catalog === "desktop.reachableConnectors" && id === "wechat"));
  assert.equal(compare(removed, split, true).catalogs.find(({ catalog }) => catalog === "desktop.reachableConnectors").baseCount, 1);
});

test("release audit blocks absent, unreachable, ambiguous or nonliteral connector catalogs on either side", (t) => {
  const { snapshot, compare } = fixture(t);
  const good = snapshot(star, catalog);
  const broken = [
    snapshot(star),
    snapshot("export {};", catalog),
    snapshot(`/* ${star} */\nexport const description = \`${star}\`;`, catalog),
    snapshot('export type * from "./connectorContracts.ts";', catalog),
    snapshot(star, catalog.replace("export ", "")),
    snapshot(catalog, catalog.replace("export ", "")),
    snapshot(`${star}\n${catalog}`, catalog),
    snapshot(star, `${catalog}\n${catalog}`),
    snapshot(star, 'export const ASSISTANT_CONNECTOR_KINDS = [] as const;'),
    snapshot(star, 'export const ASSISTANT_CONNECTOR_KINDS = ["feishu", ...other] as const;'),
  ];
  for (const ref of broken) {
    assert.ok(compare(ref, good, false).protocolErrors.some(({ ref: invalid }) => invalid === ref));
    assert.ok(compare(good, ref, false).protocolErrors.some(({ ref: invalid }) => invalid === ref));
  }
});
