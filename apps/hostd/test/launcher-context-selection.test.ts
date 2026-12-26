import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeAcpCatalogDiskCache } from "../src/acpCatalogCache.ts";
import { launcherArgv } from "../src/create.ts";
import { MAX_LAUNCH_MODEL_CHARS } from "../src/launchModelId.ts";
import { readCachedHarnessModelsSync, resolveHumanModelAlias, resolveLauncherModelSelection } from "../src/models.ts";

const launcherId = "claude";
const rawEffort = "medium";
const model = (id: string, label = id) => ({ id, label, source: "catalog" as const });

test("a cached extended context variant cannot rewrite an explicitly requested base ID", t => {
  const root = mkdtempSync(join(tmpdir(), "pocket-launch-context-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, HERDR_POCKET_HOME: root };
  const base = "claude-opus-5-5";
  const long = base + "[1m]";
  writeAcpCatalogDiskCache(launcherId, { models: [model(long, "Claude Opus 5.5")] }, env);
  assert.deepEqual(readCachedHarnessModelsSync(launcherId, { env }).map(m => m.id), [long]);
  for (const rawModel of [base, long]) {
    const plan = resolveLauncherModelSelection({ launcherId, rawModel, rawEffort, env });
    assert.equal(plan.resolvedModel, rawModel);
    assert.equal(plan.argvModel, rawModel);
    assert.equal(plan.needsPostStartSwitch, false);
    assert.deepEqual(launcherArgv(launcherId, { model: plan.argvModel, effort: plan.argvEffort }).slice(1),
      ["--model", rawModel, "--effort", rawEffort]);
  }
});

test("context tags are literal selectors, not fuzzy matches, even for custom models and stale catalogs", () => {
  const base = "tenant-model";
  for (const tag of ["[1m]", "[200k]", "[1.5M]"]) {
    const extended = base + tag;
    for (const catalog of [[], [model(extended)], [model(extended, base)], [model(base), model(extended)]]) {
      for (const rawModel of [base, extended, "team/" + extended]) {
        const plan = resolveLauncherModelSelection({ launcherId, rawModel, catalog });
        assert.deepEqual(launcherArgv(launcherId, { model: plan.argvModel }).slice(1), ["--model", rawModel]);
      }
    }
    assert.equal(resolveHumanModelAlias(launcherId, extended, [model(base + tag.slice(1, -1))]).modelId, extended);
    assert.equal(resolveHumanModelAlias(launcherId, base, [model("team/" + extended)]).modelId, base);
    const mixed = [model("team/" + extended), model("team/" + base)];
    assert.equal(resolveHumanModelAlias(launcherId, base, mixed).modelId, "team/" + base);
    assert.throws(() => resolveHumanModelAlias(launcherId, base, [...mixed, model("other/" + base)]), /多个供应商/);
  }
  assert.equal(resolveHumanModelAlias(launcherId, "Opus 5.5", [model("claude-opus-5-5", "Claude Opus 5.5")]).modelId,
    "claude-opus-5-5");
});

test("argv only allows a single trailing numeric Claude context tag, without widening other launchers", () => {
  for (const suffix of ["[]", "[1]", "[1m", "1m]", "[1m]x", "[1m][2m]", "[a-z]", "[*]", "[1m;id]", "[1 m]"]) {
    assert.throws(() => launcherArgv(launcherId, { model: "opus" + suffix }));
  }
  assert.throws(() => resolveLauncherModelSelection({ launcherId, rawModel: "opus[]", catalog: [model("opus")] }));
  assert.throws(() => launcherArgv("codex", { model: "custom[1m]" }));
  assert.throws(() => launcherArgv(launcherId, { model: "--model[1m]" }));
  const tag = "[1m]";
  const longest = "x".repeat(MAX_LAUNCH_MODEL_CHARS - tag.length) + tag;
  assert.equal(launcherArgv(launcherId, { model: longest }).at(-1), longest);
  assert.throws(() => launcherArgv(launcherId, { model: "x" + longest }));
});
