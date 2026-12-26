import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { AcpAssistantRunner, ACP_HARNESSES } from "../src/acpAssistantRunner.ts";
import { resolveAcpCatalogCachePath } from "../src/acpCatalogCache.ts";
import { ModelCatalogCache, probeModelCatalog } from "../src/modelCatalogCache.ts";
import { getAgentModels, readCachedHarnessModelsSync } from "../src/models.ts";
import type { Agent } from "@herdr-pocket/protocol";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "catalog-stamp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { HOME: root, HERDR_POCKET_HOME: root, PATH: "", ANTHROPIC_BASE_URL: "https://pocket.example.com" };
  const executable = join(root, "wrapper");
  const config = join(root, ".claude", "settings.json");
  await mkdir(dirname(config));
  await writeFile(executable, "version A");
  await writeFile(config, "{}");
  return { query: { harness: "claude", cwd: root, executable, env }, config, root };
}

const entry = (id: string) => ({ id, label: id, source: "catalog" as const });

test("cold burst is single-flight; disk reuse is spawn-free and secrets never enter snapshots", async t => {
  const { query, root, config } = await fixture(t);
  let runs = 0;
  const release = deferred();
  const started = deferred();
  const probe = async () => {
    const run = ++runs;
    started.resolve();
    await release.promise;
    return [entry("model-" + run)];
  };
  const cache = new ModelCatalogCache(probe);
  const burst = await Promise.all([cache.read(query), cache.read(query), cache.read(query)]);
  await started.promise;
  assert.equal(runs, 1);
  assert.ok(burst.every(v => v.pending && v.models.length === 0));
  release.resolve();
  const full = { ...query, waitForFresh: true };
  const warm = await cache.read(full);
  assert.deepEqual(warm.models, [entry("model-1")]);
  assert.deepEqual((await new ModelCatalogCache(probe).read(full)).models, warm.models);
  assert.equal(runs, 1);
  const disk = join(dirname(resolveAcpCatalogCachePath(query.harness, query.env)), "discovery");
  const [file] = await readdir(disk);
  const persisted = await readFile(join(disk, file!), "utf8");
  assert.ok(!persisted.includes(root) && !persisted.includes(query.env.ANTHROPIC_BASE_URL));
  for (const change of [
    () => writeFile(query.executable, "version B"),
    () => writeFile(join(root, "package.json"), '{"version":"new"}'),
    () => writeFile(config, '{"model":"chosen"}'),
    () => { query.env.ANTHROPIC_BASE_URL += "/v1"; },
    () => { full.cwd = join(root, "other"); },
  ]) {
    const prior: number = runs;
    await change();
    const result = await cache.read(full);
    assert.equal(runs, prior + 1);
    assert.deepEqual(result.models, [entry("model-" + runs)]);
  }
});

test("a config replacement during refresh cannot repopulate this scope with the old provider", async t => {
  const { query, config } = await fixture(t);
  const gate = deferred();
  let count = 0;
  const cache = new ModelCatalogCache(async () => {
    const run = ++count;
    await gate.promise;
    return [entry(run === 1 ? "old" : "new")];
  });
  assert.equal((await cache.read(query)).pending, true);
  await writeFile(config, '{"model":"new"}');
  const second = cache.read({ ...query, waitForFresh: true });
  gate.resolve();
  assert.deepEqual((await second).models, [entry("new")]);
  assert.equal(count, 2);
});

test("offline Codex reports only visibility=list with advertised effort levels; hidden rows never seed aliases", async t => {
  const { root, query } = await fixture(t);
  const home = join(root, ".codex");
  await mkdir(home);
  await writeFile(join(home, "models_cache.json"), JSON.stringify({
    models: ["list", "hide", undefined].map(visibility => ({
      visibility, slug: "provider/model-" + visibility, supported_reasoning_levels: [{ effort: "high" }],
    })),
  }));
  const result = await probeModelCatalog({ harness: "codex", env: { ...query.env, CODEX_HOME: home } });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.verified, false);
  assert.deepEqual(result[0]?.thinkingLevels, ["high"]);
  assert.deepEqual(readCachedHarnessModelsSync("codex", { homeDir: root, env: query.env }).map(m => m.id), ["provider/model-list"]);
  assert.deepEqual(readCachedHarnessModelsSync("gemini", { homeDir: root, env: query.env }), []);
});

test("catalog and selection freshness are independent; history and defaults never become evidence", async t => {
  const { root } = await fixture(t);
  const agent = { harness: "claude", source: "hc", cwd: root, model: "provider/old" } as Agent;
  const discovery = new ModelCatalogCache(async () => []);
  // Isolate the cache's environment as well as the configuration reader.
  const read = discovery.read.bind(discovery);
  discovery.read = q => read({ ...q, env: { HOME: root, HERDR_POCKET_HOME: root, PATH: "" }, waitForFresh: true });
  const result = await getAgentModels(agent, {
    discovery, homeDir: root, readTerminalTail: async () => "> ",
    onObserved: observed => assert.equal(observed.currentModel, undefined),
  });
  assert.equal(result.stale, true);
  assert.equal(result.pending, true);
  assert.equal(result.catalogPending, undefined);
});

async function controlPeer(root: string, source: string) {
  const command = join(root, "claude");
  const script = process.platform === "win32" ? command + ".cjs" : command;
  await writeFile(script, "#!" + process.execPath + "\n" + source, { mode: 0o700 });
  if (process.platform !== "win32") return command;
  const shim = command + ".cmd";
  await writeFile(shim, `@"${process.execPath}" "${script}" %*`);
  return shim;
}

test("isolated initialize probe never inherits hooks or unrelated credentials and cleans up on failure", async t => {
  const { root, query } = await fixture(t);
  const audit = join(root, "sample.json");
  const env = { ...query.env, OPENAI_API_KEY: "unrelated", NODE_OPTIONS: "--bad-argument" };
  const script = await controlPeer(root, `
    let input = "";
    process.stdin.on("data", chunk => input += chunk);
    process.stdin.on("end", () => {
      const { writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(audit)}, JSON.stringify({
        cwd: process.cwd(), home: process.env.HOME, unrelated: !!process.env.OPENAI_API_KEY,
        argv: process.argv.slice(2), type: JSON.parse(input).request.subtype,
      }));
      process.stderr.write("Please sign in to view available models");
      process.exitCode = 1;
    });
  `);
  await assert.rejects(probeModelCatalog({ ...query, env, executable: script }), /needs_sign_in/);
  const result = JSON.parse(await readFile(audit, "utf8"));
  assert.equal(result.type, "initialize");
  assert.equal(result.unrelated, false);
  assert.notEqual(result.cwd, root);
  assert.ok(result.argv.includes("--no-session-persistence") && result.argv.includes("--strict-mcp-config"));
  assert.equal(JSON.parse(result.argv[result.argv.indexOf("--settings") + 1]).disableAllHooks, true);
  await assert.rejects(readdir(result.cwd), { code: "ENOENT" });
  await assert.rejects(readdir(result.home), { code: "ENOENT" });
});

test("failed refresh serves only the same stamp and the cooldown does not relaunch a probe", async t => {
  const { query } = await fixture(t);
  let attempts = 0;
  const cache = new ModelCatalogCache(async () => {
    if (++attempts === 1) return [entry("cached")];
    throw new Error("needs_sign_in");
  });
  await cache.read({ ...query, waitForFresh: true });
  const stale = await cache.read({ ...query, refresh: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.error, "needs_sign_in");
  assert.deepEqual((await cache.read(query)).models, [entry("cached")]);
  assert.equal(attempts, 2);
  assert.deepEqual((await cache.read({ ...query, waitForFresh: true, env: {
    ...query.env, ANTHROPIC_BASE_URL: "https://pocket.example.com/v1",
  } })).models, []);
});

test("launcher aliases never invent versions or select one of two providers by a shared name", async () => {
  const { resolveHumanModelAlias } = await import("../src/models.ts");
  assert.equal(resolveHumanModelAlias("claude", "Opus 5.5", []).matchedCatalog, false);
  const catalog = ["first", "second"].map(id => ({ ...entry(id + "/model"), label: "Native Model" }));
  for (const alias of ["model", "Native Model"]) {
    assert.throws(() => resolveHumanModelAlias("omp", alias, catalog), /完整模型 ID/);
  }
  assert.equal(resolveHumanModelAlias("omp", "missing/model", catalog).matchedCatalog, false);
  assert.equal(resolveHumanModelAlias("omp", "first/model", catalog).modelId, "first/model");
});

test("built-in ACP discovery also isolates its child profile and accepts initialize-only adapters", async t => {
  const { root, query } = await fixture(t);
  const audit = join(root, "acp-control.json");
  await controlPeer(root, `
    if (process.argv.includes("--version")) { console.log("fixture"); process.exit(0); }
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.request?.subtype !== "initialize") return;
      require("node:fs").writeFileSync(${JSON.stringify(audit)}, JSON.stringify({
        work: process.cwd(), home: process.env.HOME, args: process.argv.slice(2), unrelated: !!process.env.OPENAI_API_KEY,
      }));
      console.log(JSON.stringify({ type: "control_response", response: { subtype: "success",
        request_id: msg.request_id, response: { models: [{ value: "native/family" }] } } }));
    });
  `);
  const runner = new AcpAssistantRunner({
    harnesses: ACP_HARNESSES.filter(h => h.id === "claude"),
    env: { ...query.env, PATH: root, OPENAI_API_KEY: "unrelated" },
  });
  t.after(() => runner.close());
  const info = await runner.probeHarness("claude", { cwd: root, refresh: true });
  assert.deepEqual(info?.models?.map(m => m.id), ["native/family"]);
  const auditRow = JSON.parse(await readFile(audit, "utf8"));
  assert.equal(auditRow.unrelated, false);
  assert.ok(auditRow.args.includes("--strict-mcp-config") && auditRow.args.includes("--no-session-persistence"));
  await assert.rejects(readdir(auditRow.work), { code: "ENOENT" });
  await assert.rejects(readdir(auditRow.home), { code: "ENOENT" });
});

test("missing sign-in keeps local ACP choices, never converting their effort list into current-model evidence", async t => {
  const { root, query } = await fixture(t);
  const { writeAcpCatalogDiskCache } = await import("../src/acpCatalogCache.ts");
  const harness = "antigravity";
  const id = "native/previously-seen";
  const thinkingLevels = ["low", "high"];
  writeAcpCatalogDiskCache(harness, { models: [{ id, thinkingLevels }] }, query.env);
  for (const fail of [false, true]) {
    const discovery = new ModelCatalogCache(async () => {
      if (fail) throw new Error("needs_sign_in");
      return [];
    });
    const read = discovery.read.bind(discovery);
    discovery.read = q => read({ ...q, waitForFresh: true });
    const result = await getAgentModels({ harness, source: "herdr", cwd: root } as Agent, {
      homeDir: root, env: query.env, discovery, onObserved: state => assert.equal(state.currentModel, undefined),
    });
    const option = result.models.find(m => m.id === id);
    assert.equal(option?.verified, false);
    assert.deepEqual(option.supportedEfforts, thinkingLevels);
    assert.equal(result.catalogStale, true);
    assert.equal(result.currentModel, undefined);
  }
});

test("referenced local catalog edits invalidate both discovery and configured rows across alternate homes", async t => {
  const { root, query } = await fixture(t);
  const codex = join(root, "profile");
  await mkdir(codex);
  const catalog = join(codex, "models.json");
  await writeFile(join(codex, "config.toml"), 'model_catalog_json = "models.json"\n');
  const env = { ...query.env, CODEX_HOME: codex };
  let count = 0;
  const discovery = new ModelCatalogCache(async () => { count++; return []; });
  const read = discovery.read.bind(discovery);
  discovery.read = q => read({ ...q, waitForFresh: true });
  for (const slug of ["provider/first", "provider/other"]) {
    await writeFile(catalog, JSON.stringify({ models: [{ slug }, { slug: "provider/hide", visibility: "hide" }] }));
    const result = await getAgentModels({ harness: "codex", source: "hc", cwd: root } as Agent, { env, homeDir: root, discovery });
    assert.deepEqual(result.models.map(row => row.id), [slug]);
  }
  assert.equal(count, 2);
});
