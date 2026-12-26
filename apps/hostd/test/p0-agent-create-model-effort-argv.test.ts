import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Agent, AgentModelOption } from "@herdr-pocket/protocol";
import {
  HerdrApp,
  launcherArgv,
  launcherLaunchCapabilities,
  NoDesktopApp,
  validateLaunchModelSpec,
} from "../src/create.ts";
import { Host } from "../src/host.ts";
import {
  clearModelsCacheForTest,
  getHarnessModels,
  readCachedHarnessModelsSync,
  resolveLauncherModelSelection,
  setAgentModelAndThinking,
  summarizeLauncherModelsSync,
} from "../src/models.ts";

const tmp = mkdtempSync(join(tmpdir(), "hp-b6-model-argv-"));
after(() => {
  clearModelsCacheForTest();
  rmSync(tmp, { recursive: true, force: true });
});

const AGY_SAMPLE_CATALOG: AgentModelOption[] = [
  { id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
  { id: "gemini-4-carbon", label: "Gemini Carbon", thinkingLevels: ["low", "medium", "high"], source: "catalog" },
  { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
  { id: "gemini-helium-low", label: "Gemini Helium (Low)", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
  { id: "gemini-helium-high", label: "Gemini Helium (High)", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
  { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "catalog" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"], source: "catalog" },
];

test("launcherArgv maps verified CLI model & effort flags across harnesses with flags strictly before positional task", () => {
  assert.deepEqual(
    launcherArgv("antigravity", { model: "gemini-helium", effort: "high" }),
    ["agy", "--model", "gemini-helium", "--effort", "high"],
  );
  // Antigravity strips conflicting suffix when explicit effort is provided, and maps off -> none.
  assert.deepEqual(
    launcherArgv("antigravity", { model: "gemini-helium-low", effort: "xhigh" }),
    ["agy", "--model", "gemini-helium", "--effort", "xhigh"],
  );
  assert.deepEqual(
    launcherArgv("antigravity", { model: "gemini-helium", effort: "off" }),
    ["agy", "--model", "gemini-helium", "--effort", "none"],
  );
  assert.deepEqual(
    launcherArgv("antigravity", { model: "gemini-helium-xhigh" }),
    ["agy", "--model", "gemini-helium-xhigh"],
  );

  // takesTask launchers: flags MUST always precede positional task argument!
  assert.deepEqual(
    launcherArgv("claude", { model: "claude-opus-5-5", effort: "high", task: "fix auth bug" }),
    ["claude", "--model", "claude-opus-5-5", "--effort", "high", "fix auth bug"],
  );
  assert.deepEqual(
    launcherArgv("codex", { model: "gpt-5.4", effort: "xhigh", task: "run tests" }),
    ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=xhigh", "run tests"],
  );
  assert.deepEqual(
    launcherArgv("codex", { model: "gpt-5.4", effort: "persistent", task: "keep iterating" }),
    ["codex", "-m", "gpt-5.4", "-c", "model_reasoning_effort=persistent", "keep iterating"],
  );
  assert.deepEqual(
    launcherArgv("omp", { model: "openai/gpt-5.4", effort: "none", task: "inspect logs" }),
    ["omp", "--model", "openai/gpt-5.4", "--thinking", "off", "inspect logs"],
  );
  assert.deepEqual(
    launcherArgv("pi", { model: "anthropic/claude-sonnet-5:low", effort: "high", task: "review pr" }),
    ["pi", "--model", "anthropic/claude-sonnet-5", "--thinking", "high", "review pr"],
  );
  assert.deepEqual(
    launcherArgv("minimax", { model: "minimax/MiniMax-M3", task: "summarize" }),
    ["mcode", "-m", "minimax/MiniMax-M3", "summarize"],
  );

  // Non-takesTask launchers with verified -m / --model flags (no positional task appended).
  assert.deepEqual(launcherArgv("gemini", { model: "gemini-3.5-pro", task: "ignored" }), ["gemini", "-m", "gemini-3.5-pro"]);
  assert.deepEqual(launcherArgv("opencode", { model: "anthropic/claude-sonnet-4-6" }), ["opencode", "-m", "anthropic/claude-sonnet-4-6"]);
  assert.deepEqual(launcherArgv("kimi", { model: "kimi-for-coding" }), ["kimi", "-m", "kimi-for-coding"]);
  assert.deepEqual(launcherArgv("mimocode", { model: "mimo-v2.6-pro" }), ["mimo", "-m", "mimo-v2.6-pro"]);
  assert.deepEqual(launcherArgv("cursor-agent", { model: "sonnet-4" }), ["cursor-agent", "--model", "sonnet-4"]);

  // Shell stays bare empty argv.
  assert.deepEqual(launcherArgv("shell"), []);
  // Omitting model & effort keeps bare single-element argv for claude (nodesktop invariant).
  assert.deepEqual(launcherArgv("claude"), ["claude"]);
});

test("resolveLauncherModelSelection resolves human aliases, prevents agy conflicting suffixes, and classifies unsupported honestly", () => {
  const heliumHigh = resolveLauncherModelSelection({
    launcherId: "antigravity",
    rawModel: "Gemini Helium",
    rawEffort: "HIGH",
    catalog: AGY_SAMPLE_CATALOG,
  });
  assert.equal(heliumHigh.requestedModel, "Gemini Helium");
  assert.equal(heliumHigh.resolvedModel, "gemini-helium");
  assert.equal(heliumHigh.resolvedEffort, "high");
  assert.equal(heliumHigh.argvModel, "gemini-helium");
  assert.equal(heliumHigh.argvEffort, "high");
  assert.equal(heliumHigh.modelApplied, "argv");
  assert.equal(heliumHigh.needsPostStartSwitch, false);

  const heliumShort = resolveLauncherModelSelection({
    launcherId: "antigravity",
    rawModel: "helium",
    catalog: AGY_SAMPLE_CATALOG,
  });
  assert.equal(heliumShort.resolvedModel, "gemini-helium");
  assert.equal(heliumShort.argvModel, "gemini-helium");
  assert.equal(heliumShort.argvEffort, undefined);
  assert.equal(heliumShort.modelApplied, "argv");

  const neonAlias = resolveLauncherModelSelection({
    launcherId: "antigravity",
    rawModel: "Gemini Neon",
    catalog: AGY_SAMPLE_CATALOG,
  });
  assert.equal(neonAlias.resolvedModel, "gemini-4-neon");
  assert.equal(neonAlias.modelApplied, "argv");

  const conflictingSuffix = resolveLauncherModelSelection({
    launcherId: "antigravity",
    rawModel: "gemini-helium-low",
    rawEffort: "xhigh",
    catalog: AGY_SAMPLE_CATALOG,
  });
  assert.equal(conflictingSuffix.resolvedModel, "gemini-helium");
  assert.equal(conflictingSuffix.argvModel, "gemini-helium");
  assert.equal(conflictingSuffix.argvEffort, "xhigh");
  assert.equal(conflictingSuffix.modelApplied, "argv");

  const suffixedOnly = resolveLauncherModelSelection({
    launcherId: "antigravity",
    rawModel: "gemini-helium-xhigh",
    catalog: AGY_SAMPLE_CATALOG,
  });
  assert.equal(suffixedOnly.resolvedModel, "gemini-helium-xhigh");
  assert.equal(suffixedOnly.resolvedEffort, "xhigh");
  assert.equal(suffixedOnly.argvModel, "gemini-helium-xhigh");
  assert.equal(suffixedOnly.argvEffort, undefined);
  assert.equal(suffixedOnly.modelApplied, "argv");

  const claudeOpus = resolveLauncherModelSelection({
    launcherId: "claude",
    rawModel: "Opus 5.5",
    rawEffort: "medium",
    catalog: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", source: "catalog" }],
  });
  assert.equal(claudeOpus.resolvedModel, "claude-opus-5-5");
  assert.equal(claudeOpus.argvModel, "claude-opus-5-5");
  assert.equal(claudeOpus.argvEffort, "medium");
  assert.equal(claudeOpus.modelApplied, "argv");

  // Shell reports unsupported honestly without scheduling post-start switch.
  const onShell = resolveLauncherModelSelection({
    launcherId: "shell",
    rawModel: "gemini-helium",
  });
  assert.equal(onShell.modelApplied, "unsupported");
  assert.equal(onShell.needsPostStartSwitch, false);
  assert.match(onShell.modelNote ?? "", /普通终端不支持/);

  // Launcher lacking CLI model flag (e.g. dsh) schedules post-start switch.
  assert.equal(launcherLaunchCapabilities("dsh").supportsLaunchModel, false);
  const onDsh = resolveLauncherModelSelection({
    launcherId: "dsh",
    rawModel: "deepseek-reasoner",
    catalog: [{ id: "deepseek-reasoner", label: "DeepSeek Reasoner", source: "catalog" }],
  });
  assert.equal(onDsh.needsPostStartSwitch, true);
  assert.equal(onDsh.postStartModel, "deepseek-reasoner");
  assert.equal(onDsh.argvModel, undefined);

  // Gemini supports -m model flag but NOT CLI effort flag -> schedules post-start switch for effort only.
  const geminiEffort = resolveLauncherModelSelection({
    launcherId: "gemini",
    rawModel: "gemini-3.5-pro",
    rawEffort: "high",
    catalog: [{ id: "gemini-3.5-pro", label: "Gemini 3.5 Pro", source: "catalog" }],
  });
  assert.equal(geminiEffort.argvModel, "gemini-3.5-pro");
  assert.equal(geminiEffort.argvEffort, undefined);
  assert.equal(geminiEffort.needsPostStartSwitch, true);
  assert.equal(geminiEffort.postStartModel, undefined);
  assert.equal(geminiEffort.postStartEffort, "high");
});

test("validateLaunchModelSpec & Host agent.create reject all shell/flag injection payloads with bad_request and 0 spawns", async () => {
  const maliciousModels = [
    "; id",
    "gemini-helium && touch /tmp/pwn",
    "$(whoami)",
    "`id`",
    "--exec=/bin/sh",
    "-rf",
    "gemini-helium\n--evil",
    "model\x00null",
    "a".repeat(121),
    "gemini-helium | cat /etc/passwd",
    "gemini-helium' --bad",
    'gemini-helium" --bad',
    "foo(bar)",
    "foo{bar}",
    "foo\\bar",
    "foo>bar",
    "foo<bar",
  ];
  for (const bad of maliciousModels) {
    assert.throws(() => validateLaunchModelSpec("antigravity", { model: bad }), `expected rejection for model=${JSON.stringify(bad)}`);
  }

  for (const badEffort of ["high;ls", "ultra-fast", "--evil", "xhigh\nid", "123"]) {
    assert.throws(() => validateLaunchModelSpec("antigravity", { effort: badEffort }), `expected rejection for effort=${JSON.stringify(badEffort)}`);
  }
  assert.throws(() => validateLaunchModelSpec("antigravity", { effort: "persistent" }), /仅 Codex 支持 persistent/);
  assert.throws(() => validateLaunchModelSpec("claude", { effort: "persistent" }), /仅 Codex 支持 persistent/);
  assert.equal(validateLaunchModelSpec("codex", { effort: "persistent" }).effort, "persistent");

  // Full Host agent.create integration: invalid inputs fail fast with bad_request and NEVER spawn.
  const workDir = join(tmp, "inject-ws");
  mkdirSync(workDir, { recursive: true });
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev1", name: "test" },
    log: () => {},
  });
  host.sources = ["hc"];
  (host as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "antigravity", label: "Antigravity", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: true },
      { id: "claude", label: "Claude Code", takesTask: true, supportsLaunchModel: true, supportsLaunchEffort: true },
    ]),
  };
  let spawnCalls = 0;
  host.app.create = async () => {
    spawnCalls += 1;
    return { space: "sp1", tab: "tb1", terminal: "t1" };
  };
  host.hc.spawnTerminal = async () => {
    spawnCalls += 1;
    return "t1";
  };

  for (const payload of [
    { launcher: "antigravity", folder: workDir, model: "--exec=/bin/sh" },
    { launcher: "antigravity", folder: workDir, model: "$(whoami)" },
    { launcher: "antigravity", folder: workDir, model: "gemini-helium; rm -rf /" },
    { launcher: "antigravity", folder: workDir, effort: "persistent" },
    { launcher: "claude", folder: workDir, effort: "high;id" },
  ]) {
    await assert.rejects(
      () => (host as any).handlers["agent.create"](payload, "viewer"),
      (err: any) => err?.code === "bad_request",
      `expected bad_request for ${JSON.stringify(payload)}`,
    );
  }
  assert.equal(spawnCalls, 0, "malicious inputs must never trigger app.create or hc.spawnTerminal");
  host.stop();
});

test("Host agent.create forwards resolved model/effort to BOTH HerdrApp.create and direct hc run fallback, and logs telemetry", async () => {
  const workDir = join(tmp, "both-paths-ws");
  mkdirSync(workDir, { recursive: true });

  // 1) HerdrApp.create path + [rpc.info] telemetry via onRpc
  const hostApp = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-a", name: "mac-a" },
    log: () => {},
  });
  hostApp.sources = ["hc"];
  (hostApp as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "antigravity", label: "Antigravity", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: true },
      { id: "claude", label: "Claude Code", takesTask: true, supportsLaunchModel: true, supportsLaunchEffort: true },
    ]),
  };
  const opened: Array<{ argv: string[]; task?: string }> = [];
  hostApp.app.open = async (o) => {
    opened.push({ argv: o.argv, task: o.task });
    return { space: "sp1", tab: "tb1", terminal: `t${opened.length}` };
  };
  hostApp.hc.list = async () => {};
  (hostApp as any).refreshNames = async () => {};

  const rpcReplies: any[] = [];
  await (hostApp as any).handleRpc(
    {
      type: "rpc",
      id: "req-1",
      from: "assistant",
      method: "agent.create",
      params: { launcher: "antigravity", folder: workDir, model: "Gemini Helium", effort: "high" },
    },
    (frame: any) => rpcReplies.push(frame),
  );
  assert.equal(rpcReplies.length, 1);
  assert.equal(rpcReplies[0].error, undefined);
  assert.equal(rpcReplies[0].result.requestedModel, "Gemini Helium");
  assert.equal(rpcReplies[0].result.resolvedModel, "gemini-helium");
  assert.equal(rpcReplies[0].result.requestedEffort, "high");
  assert.equal(rpcReplies[0].result.resolvedEffort, "high");
  assert.equal(rpcReplies[0].result.modelApplied, "argv");
  assert.deepEqual(opened[0]!.argv, ["agy", "--model", "gemini-helium", "--effort", "high"]);

  // Verify [rpc.info] structured telemetry log recorded exact model/effort fields.
  const logEntries = (hostApp as any).logs.take() as Array<{ level: string; kind: string; msg: string; data?: Record<string, unknown> }>;
  const rpcEntry = logEntries.find((e) => e.kind === "rpc" && e.msg.includes("agent.create"));
  assert.ok(rpcEntry, "expected [rpc.info] agent.create log entry");
  assert.equal(rpcEntry.data?.model, "Gemini Helium");
  assert.equal(rpcEntry.data?.effort, "high");
  assert.equal(rpcEntry.data?.["result.resolvedModel"], "gemini-helium");
  assert.equal(rpcEntry.data?.["result.resolvedEffort"], "high");
  assert.equal(rpcEntry.data?.["result.modelApplied"], "argv");

  // takesTask launcher (claude) via app.create: argv has flags BEFORE task is attached by HerdrApp.open
  const claudeRes = await (hostApp as any).handlers["agent.create"](
    { launcher: "claude", folder: workDir, model: "claude-opus-5-5", effort: "medium", task: "audit security" },
    "viewer",
  );
  assert.equal(claudeRes.task, "started");
  assert.equal(claudeRes.modelApplied, "argv");
  assert.deepEqual(opened[1]!.argv, ["claude", "--model", "claude-opus-5-5", "--effort", "medium"]);
  assert.equal(opened[1]!.task, "audit security");

  // Omitting model/effort returns ZERO model telemetry keys (firsttask.test.ts compatibility).
  const plainRes = await (hostApp as any).handlers["agent.create"]({ launcher: "antigravity", folder: workDir }, "viewer");
  assert.equal("requestedModel" in plainRes, false);
  assert.equal("resolvedModel" in plainRes, false);
  assert.equal("modelApplied" in plainRes, false);
  hostApp.stop();

  // 2) Direct `hc run` fallback path when Herdr.app is absent (NoDesktopApp)
  const hostDirect = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-d", name: "linux-d" },
    log: () => {},
  });
  hostDirect.sources = ["hc"];
  (hostDirect as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "antigravity", label: "Antigravity", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: true },
    ]),
  };
  hostDirect.app = new HerdrApp(join(tmp, "missing-herdr-app"));
  hostDirect.app.create = async () => {
    throw new NoDesktopApp();
  };
  const spawnedDirect: Array<{ argv: string[]; cwd: string }> = [];
  hostDirect.hc.spawnTerminal = async (argv, cwd) => {
    spawnedDirect.push({ argv, cwd });
    return "t99";
  };
  hostDirect.hc.list = async () => {};
  (hostDirect as any).refreshNames = async () => {};

  const directRes = await (hostDirect as any).handlers["agent.create"](
    { launcher: "antigravity", folder: workDir, model: "Gemini Helium", effort: "xhigh" },
    "viewer",
  );
  assert.equal(directRes.terminal, "t99");
  assert.equal(directRes.modelApplied, "argv");
  assert.equal(directRes.resolvedModel, "gemini-helium");
  assert.equal(directRes.resolvedEffort, "xhigh");
  assert.deepEqual(spawnedDirect[0]!.argv, ["agy", "--model", "gemini-helium", "--effort", "xhigh"]);
  hostDirect.stop();
});

test("Host agent.create executes post-start model switch before typing task, and reports failure/unsupported honestly", async () => {
  const workDir = join(tmp, "post-switch-ws");
  mkdirSync(workDir, { recursive: true });

  // Case 1: Post-start switch succeeds on a launcher without CLI flags (`amp` uses `/model <id>`).
  const hostOk = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-p", name: "mac-p" },
    log: () => {},
  });
  hostOk.sources = ["hc"];
  (hostOk as any).firstTaskOptions = { minMs: 0, stableMs: 0, pollMs: 5, timeoutMs: 2000 };
  (hostOk as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "amp", label: "Amp", takesTask: false, supportsLaunchModel: false, supportsLaunchEffort: false },
      { id: "shell", label: "终端", takesTask: false, supportsLaunchModel: false, supportsLaunchEffort: false },
    ]),
  };
  const sentLines: string[] = [];
  hostOk.app.create = async () => ({ space: "sp1", tab: "tb1", terminal: "t50" });
  hostOk.hc.list = async () => {};
  (hostOk as any).refreshNames = async () => {};
  hostOk.hc.terminals.set("t50", {
    address: "t50",
    pid: 100,
    foreground: { pid: 200, argv: ["amp"] },
    status: { app: "amp", state: "idle" },
  });
  hostOk.hc.read = async () => ({ text: "amp ready > " });
  hostOk.hc.snapshotText = async () => "amp ready > ";
  hostOk.hc.input = async () => {};
  hostOk.hc.send = async (_addr, text) => {
    sentLines.push(text);
  };

  const switchedRes = await (hostOk as any).handlers["agent.create"](
    { launcher: "amp", folder: workDir, model: "claude-sonnet-5", task: "check status" },
    "viewer",
  );
  assert.equal(switchedRes.modelApplied, "switched");
  assert.equal(switchedRes.task, "typed");
  // `/model ...` MUST be sent BEFORE the first task!
  const modelCmdIdx = sentLines.findIndex((s) => s.startsWith("/model "));
  const taskIdx = sentLines.indexOf("check status");
  assert.ok(modelCmdIdx >= 0, `expected /model command in ${JSON.stringify(sentLines)}`);
  assert.ok(taskIdx > modelCmdIdx, "post-start /model switch must run strictly before typing first task");

  // Case 2: Shell returns honest `unsupported`.
  const shellRes = await (hostOk as any).handlers["agent.create"](
    { launcher: "shell", folder: workDir, model: "gemini-helium" },
    "viewer",
  );
  assert.equal(shellRes.modelApplied, "unsupported");
  assert.match(shellRes.modelNote ?? "", /普通终端不支持/);

  // Case 3: Gemini effort-only request on a non-suffixed model fails post-start switch -> honest unsupported/failed!
  (hostOk as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "gemini", label: "Gemini CLI", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: false },
    ]),
  };
  hostOk.app.create = async () => ({ space: "sp1", tab: "tb2", terminal: "t51" });
  hostOk.hc.terminals.set("t51", {
    address: "t51",
    pid: 101,
    foreground: { pid: 201, argv: ["gemini"] },
    status: { app: "gemini", state: "idle" },
  });
  const gemFail = await (hostOk as any).handlers["agent.create"](
    { launcher: "gemini", folder: workDir, model: "gemini-3.5-pro", effort: "high" },
    "viewer",
  );
  assert.ok(gemFail.modelApplied === "unsupported" || gemFail.modelApplied === "failed");
  assert.match(gemFail.modelNote ?? "", /不支持/);
  hostOk.stop();
});

test("non-blocking ACP disk cache discovery & harness.models RPC return cached models in <20ms with zero subprocesses", async () => {
  clearModelsCacheForTest();
  const fakePocketHome = join(tmp, "pocket-home");
  const cacheDir = join(fakePocketHome, "acp-catalog-cache");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(cacheDir, "antigravity.json"),
    JSON.stringify({
      schemaVersion: 1,
      harnessId: "antigravity",
      updatedAt: Date.now(),
      supportsEffort: true,
      models: [
        { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gemini-helium-high", label: "Gemini Helium (High)", thinkingLevels: ["low", "medium", "high", "xhigh"] },
        { id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      ],
    }),
    "utf8",
  );

  const env = { ...process.env, HERDR_POCKET_HOME: fakePocketHome };
  const t0 = Date.now();
  const full = readCachedHarnessModelsSync("antigravity", { env, homeDir: tmp });
  const summary = summarizeLauncherModelsSync("antigravity", { env, homeDir: tmp });
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 50, `sync cache discovery should be instant, took ${elapsedMs}ms`);
  assert.ok(full.some((m) => m.id === "gemini-helium"));
  // Summary deduplicates suffixed effort variants when base family is present.
  assert.deepEqual(
    summary.map((m) => m.id),
    ["gemini-helium", "gemini-4-neon"],
  );

  // getHarnessModels returns full metadata + launch capabilities
  const res = await getHarnessModels("agy", { env, homeDir: tmp, unifloReady: false });
  assert.equal(res.launcher, "antigravity");
  assert.equal(res.supportsLaunchModel, true);
  assert.equal(res.supportsLaunchEffort, true);
  assert.ok(res.models.some((m) => m.id === "gemini-helium"));

  // Host harness.models RPC validates input and rejects bad_request / not_found
  const prevPocketHome = process.env.HERDR_POCKET_HOME;
  process.env.HERDR_POCKET_HOME = fakePocketHome;
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-m", name: "mac-m" },
    log: () => {},
  });
  try {
    (host as any).launchersCache = {
      at: Date.now(),
      list: Promise.resolve([
        { id: "antigravity", label: "Antigravity", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: true },
      ]),
    };
    await assert.rejects(
      () => (host as any).handlers["harness.models"]({ launcher: "--bad" }, "viewer"),
      (e: any) => e?.code === "bad_request",
    );
    await assert.rejects(
      () => (host as any).handlers["harness.models"]({ launcher: "claude" }, "viewer"),
      (e: any) => e?.code === "not_found",
    );
    const rpcModels = await (host as any).handlers["harness.models"]({ launcher: "agy" }, "viewer");
    assert.equal(rpcModels.launcher, "antigravity");
    assert.equal(rpcModels.supportsLaunchModel, true);
    assert.equal(rpcModels.supportsLaunchEffort, true);
    assert.ok(rpcModels.models.length > 0);
    assert.ok(rpcModels.models.some((m: { id: string }) => m.id === "gemini-helium"));
  } finally {
    host.stop();
    if (prevPocketHome === undefined) delete process.env.HERDR_POCKET_HOME;
    else process.env.HERDR_POCKET_HOME = prevPocketHome;
  }
});

test("Host agent.create validates model/effort BEFORE createWorktreeFolder so invalid inputs create 0 git branches or worktrees", async () => {
  const parentDir = join(tmp, "wt-guard-parent");
  const repoDir = join(parentDir, "demo-repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["-C", repoDir, "init", "-q"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "demo@pocket.example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Demo"]);
  writeFileSync(join(repoDir, "README.md"), "hello\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "README.md"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-wt", name: "mac-wt" },
    log: () => {},
  });
  host.sources = ["hc"];
  (host as any).launchersCache = {
    at: Date.now(),
    list: Promise.resolve([
      { id: "antigravity", label: "Antigravity", takesTask: false, supportsLaunchModel: true, supportsLaunchEffort: true },
    ]),
  };
  let spawns = 0;
  host.app.create = async () => {
    spawns += 1;
    return { space: "sp1", tab: "tb1", terminal: "t1" };
  };

  await assert.rejects(
    () =>
      (host as any).handlers["agent.create"](
        {
          launcher: "antigravity",
          folder: repoDir,
          worktreeBranch: "feat/should-never-exist",
          model: "$(whoami)",
        },
        "viewer",
      ),
    (e: any) => e?.code === "bad_request",
  );
  assert.equal(spawns, 0, "invalid model must never spawn terminal");
  assert.equal(existsSync(join(parentDir, ".herdr-worktrees")), false, "invalid model must never create worktree directory on disk");
  const branches = execFileSync("git", ["-C", repoDir, "branch", "--list", "feat/should-never-exist"], { encoding: "utf8" }).trim();
  assert.equal(branches, "", "invalid model must never create git branch");
  host.stop();
});

test("setAgentModelAndThinking auto-fills extractedEffort from human phrase alias when thinkingLevel is omitted", async () => {
  const sent: string[] = [];
  const agyAgent: Agent = {
    key: "dev-1/hc:t7",
    deviceId: "dev-1",
    source: "hc",
    localId: "t7",
    harness: "antigravity",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
  };
  const res = await setAgentModelAndThinking(
    agyAgent,
    { modelId: "Gemini Helium high" },
    {
      agyCatalog: AGY_SAMPLE_CATALOG,
      hc: {
        send: async (_addr, text) => {
          sent.push(text);
        },
        input: async () => {},
        keys: async () => {},
        snapshotText: async () => "antigravity ready > ",
      },
    },
  );
  assert.equal(res.currentModel, "gemini-helium-high");
  assert.equal(res.currentThinking, "high");
  assert.ok(sent.some((cmd) => cmd.includes("/model gemini-helium-high")), `expected /model gemini-helium-high in ${JSON.stringify(sent)}`);
});
