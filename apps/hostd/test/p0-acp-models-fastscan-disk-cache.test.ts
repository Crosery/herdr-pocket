/**
 * Permanent P0 regression suite for TICK-B15 Track 3 (`TICK-B15-ACP-MODEL-CATALOG-INSTANT-SWR`).
 *
 * Verifies:
 * 1. Host RPC `acp.models` (`refresh=false`) hydrates all 28 disk-cached Antigravity models in <50ms
 *    both on cold boot AND concurrently while a slow live probe is already in-flight.
 * 2. Stale disk cache triggers at most one non-blocking background refresh that updates disk + notifies subscribers.
 * 3. Heavy harness (`antigravity`) gets `ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS` (90s), `ACP_AUTO_REPROBE_INTERVAL_MS`
 *    (5m cooldown), and bounded exponential failure backoff so repeated opens never cause 1GB cold-start storms.
 * 4. Passive live session absorption (`acp.prompt` handshake) merges real models & thinkingLevels into memory
 *    and `acp-catalog-cache/<harness>.json` without ever overwriting non-empty models with `[]`.
 * 5. Seeded PBT (200 trials) proves model-merge non-emptiness/uniqueness and backoff monotonicity.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  ACP_AUTO_REPROBE_INTERVAL_MS,
  ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS,
  ACP_PROBE_FAILURE_BACKOFF_BASE_MS,
  ACP_PROBE_FAILURE_BACKOFF_MAX_MS,
  AcpAssistantRunner,
  isHeavyAcpHarness,
  loadAcpSavedSessions,
  mergeAcpModelOptions,
  persistAcpSavedSessions,
  readAcpCatalogDiskCache,
  resolveAcpCatalogCachePath,
  resolveAcpProbeFailureBackoffMs,
  resolveAcpProbeTimeoutMs,
  writeAcpCatalogDiskCache,
  type AcpHarnessConfig,
  type AcpHarnessInfo,
  type AcpModelOption,
} from "../src/acpAssistantRunner.ts";
import { Host } from "../src/host.ts";

/** Hard latency ceiling (ms) proving disk-cache fastScan returns instantaneously without blocking on child probes. */
const INSTANT_DISK_SCAN_BUDGET_MS = 50;
/** Exact model count matching the real 28-model Antigravity catalog cache fixture. */
const ANTIGRAVITY_CATALOG_MODEL_COUNT = 28;
/** Delay (ms) simulating a slow cold-starting `agy acp` subprocess during tests. */
const SIMULATED_SLOW_PROBE_DELAY_MS = 450;

function buildAntigravity28Models(): AcpModelOption[] {
  const core: AcpModelOption[] = [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-4-carbon", label: "Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"] },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", thinkingLevels: [] },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", thinkingLevels: [] },
  ];
  for (let i = core.length; i < ANTIGRAVITY_CATALOG_MODEL_COUNT; i += 1) {
    core.push({
      id: `antigravity-variant-${i}`,
      label: `Antigravity Variant ${i}`,
      thinkingLevels: i % 2 === 0 ? ["low", "medium", "high"] : ["low", "high"],
    });
  }
  return core;
}

const FAKE_ACP_PEER_SCRIPT = String.raw`
const { createInterface } = require("node:readline");
const mode = process.env.FAKE_AGY_MODE || "slow_29";
const delayMs = Number(process.env.FAKE_AGY_DELAY_MS || "0");
const lines = createInterface({ input: process.stdin });
let sessionId = "agy-sess-" + process.pid;
const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\n");
const ok = (id, result = {}) => write({ id, result });
const fail = (id, code, message) => write({ id, error: { code, message } });

function buildCatalog() {
  if (mode === "empty_models") {
    return { models: { availableModels: [] }, configOptions: [] };
  }
  const availableModels = [
    { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
    { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ];
  if (mode === "slow_29") {
    for (let i = availableModels.length; i < 29; i += 1) {
      availableModels.push({ modelId: "agy-fresh-" + i, name: "AGY Fresh " + i });
    }
  }
  return {
    models: { currentModelId: "gemini-4-neon", availableModels },
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: availableModels.map((m) => ({ value: m.modelId, name: m.name })),
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
    ],
  };
}

lines.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const { id, method, params: p } = frame;
  if (method === "initialize") {
    const reply = () => {
      if (mode === "fail_init") return fail(id, -32000, "cold unpack error");
      return ok(id, {
        protocolVersion: 1,
        agentInfo: { name: "antigravity", version: "1.9.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, delete: {} } },
      });
    };
    if (delayMs > 0) setTimeout(reply, delayMs);
    else reply();
    return;
  }
  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    sessionId = p?.sessionId || sessionId;
    return ok(id, { sessionId, ...buildCatalog() });
  }
  if (method === "session/set_config_option" || method === "session/set_model") {
    return ok(id, {});
  }
  if (method === "session/prompt") {
    write({
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-live" } } },
    });
    return ok(id, { stopReason: "end_turn" });
  }
  if (method === "session/delete" || method === "session/close") return ok(id);
  if (id !== undefined) fail(id, -32601, "Method not found");
});
`;

function writePeerScript(dir: string): string {
  const scriptPath = join(dir, "fake-agy-peer.cjs");
  writeFileSync(scriptPath, FAKE_ACP_PEER_SCRIPT, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("TICK-B15 Track 3: Hostd 1ms ACP disk fastScan, heavy backoff & passive live session absorption", () => {
  test("acp.models (refresh=false) returns 28 disk-cached models in <50ms on cold boot AND concurrently while slow live probe is in-flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b15-acp-fastscan-"));
    const pocketHome = join(dir, "pocket-home");
    const peerScript = writePeerScript(dir);
    let fakeNow = 1_750_000_000_000;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_POCKET_HOME: pocketHome,
      FAKE_AGY_MODE: "slow_29",
      FAKE_AGY_DELAY_MS: String(SIMULATED_SLOW_PROBE_DELAY_MS),
    };

    // Seed 28 cached models written 10 minutes ago (stale > 5m auto-reprobe interval so 1 background refresh triggers)
    const seeded28 = buildAntigravity28Models();
    writeAcpCatalogDiskCache(
      "antigravity",
      { models: seeded28, supportsEffort: true, version: "1.8.0", updatedAt: fakeNow - 2 * ACP_AUTO_REPROBE_INTERVAL_MS },
      env,
    );

    const liveProcs = new Set<ChildProcessWithoutNullStreams>();
    let spawnCount = 0;
    const updates: AcpHarnessInfo[] = [];

    const harnesses: AcpHarnessConfig[] = [
      { id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"] },
    ];
    const runner = new AcpAssistantRunner({
      harnesses,
      env,
      now: () => fakeNow,
      onCatalogUpdate: (info) => updates.push(info),
      spawn: (_cmd, _args, options) => {
        spawnCount += 1;
        const child = spawn(process.execPath, [peerScript], { ...options, stdio: ["pipe", "pipe", "pipe"] });
        liveProcs.add(child);
        child.once("exit", () => liveProcs.delete(child));
        return child;
      },
    });
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "host-b15", name: "Test Host" },
      autoStartUniflo: false,
      log: () => {},
    });
    const hostAny = host as unknown as {
      acpRunner: AcpAssistantRunner;
      ensureAssistantHome: () => string;
      handlers: Record<RpcMethod, (p: unknown, from: string) => Promise<unknown>>;
    };
    hostAny.acpRunner = runner;
    hostAny.ensureAssistantHome = () => dir;
    const callRpc = <M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> =>
      hostAny.handlers[method](params, "viewer-1") as Promise<RpcResult<M>>;

    try {
      // 1. Cold boot `acp.models` (`refresh=false`): MUST return all 28 disk models in <50ms!
      const tCold = performance.now();
      const coldRes = await callRpc("acp.models", { harness: "antigravity" });
      const coldMs = performance.now() - tCold;
      assert.equal(coldRes.models.length, ANTIGRAVITY_CATALOG_MODEL_COUNT, "cold boot acp.models must return all 28 disk-cached models");
      assert.ok(coldMs < INSTANT_DISK_SCAN_BUDGET_MS, `cold acp.models must return in <${INSTANT_DISK_SCAN_BUDGET_MS}ms, took ${coldMs.toFixed(1)}ms`);
      assert.equal(coldRes.models[0]?.id, "gemini-4-neon");
      assert.deepEqual(coldRes.models[0]?.thinkingLevels, ["low", "medium", "high", "xhigh"]);

      // Background live probe is now in-flight (delayed 450ms)
      assert.equal(spawnCount, 1, "stale disk cache should kick off strictly 1 background refresh");

      // 2. While the slow live probe is STILL in-flight, 8 concurrent `acp.models` calls MUST all return 28 models in <50ms!
      const tConcurrent = performance.now();
      const burst = await Promise.all(
        Array.from({ length: 8 }, () => callRpc("acp.models", { harness: "antigravity" })),
      );
      const concurrentMs = performance.now() - tConcurrent;
      assert.ok(
        concurrentMs < INSTANT_DISK_SCAN_BUDGET_MS,
        `concurrent acp.models during in-flight slow probe must return in <${INSTANT_DISK_SCAN_BUDGET_MS}ms, took ${concurrentMs.toFixed(1)}ms`,
      );
      for (const r of burst) {
        assert.equal(r.models.length, ANTIGRAVITY_CATALOG_MODEL_COUNT);
      }
      assert.equal(spawnCount, 1, "concurrent fastScan calls during active probe must NEVER spawn extra cold starts");

      // 3. Wait for the single non-blocking background refresh to settle -> updates disk cache + emits live notification!
      const waitDeadline = Date.now() + 5_000;
      while (updates.length === 0 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(updates.length >= 1, "background refresh completion must emit live catalog update notification");
      assert.equal(updates.at(-1)?.models?.length, 29, "background refresh must populate updated 29-model list");
      const diskAfter = readAcpCatalogDiskCache("antigravity", env);
      assert.equal(diskAfter?.models.length, 29, "atomic disk cache must be updated to 29 models");
    } finally {
      await runner.close();
      await host.stop();
      for (const proc of liveProcs) {
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("heavy harness (antigravity) enforces 90s timeout budget, 5m auto-reprobe cooldown, and exponential failure backoff", async () => {
    assert.equal(isHeavyAcpHarness("antigravity"), true);
    assert.equal(isHeavyAcpHarness("omp"), false);
    assert.equal(ACP_HEAVY_HARNESS_PROBE_TIMEOUT_MS, 90_000);
    assert.equal(ACP_AUTO_REPROBE_INTERVAL_MS, 5 * 60 * 1000);
    assert.equal(resolveAcpProbeTimeoutMs("antigravity", 18_000), 90_000);
    assert.equal(resolveAcpProbeTimeoutMs("omp", 18_000), 18_000);

    const dir = mkdtempSync(join(tmpdir(), "hp-b15-heavy-backoff-"));
    const pocketHome = join(dir, "pocket-home");
    const peerScript = writePeerScript(dir);
    let fakeNow = 1_750_000_000_000;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_POCKET_HOME: pocketHome,
      FAKE_AGY_MODE: "fail_init",
      FAKE_AGY_DELAY_MS: "0",
    };

    const seeded28 = buildAntigravity28Models();
    // Case A: fresh disk cache (written 60s ago, well within 5m cooldown) -> ZERO background spawns!
    writeAcpCatalogDiskCache("antigravity", { models: seeded28, supportsEffort: true, updatedAt: fakeNow - 60_000 }, env);

    let spawnCount = 0;
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"] }],
      env,
      now: () => fakeNow,
      spawn: (_cmd, _args, options) => {
        spawnCount += 1;
        return spawn(process.execPath, [peerScript], { ...options, stdio: ["pipe", "pipe", "pipe"] });
      },
    });

    try {
      for (let i = 0; i < 6; i += 1) {
        const res = await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
        assert.equal(res?.models?.length, ANTIGRAVITY_CATALOG_MODEL_COUNT);
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(spawnCount, 0, "fresh heavy disk cache (<5m) must NOT spawn redundant background cold starts");

      // Case B: advance past 5m cooldown -> kicks off 1 background probe which FAILS -> enters 30s failure backoff!
      fakeNow += ACP_AUTO_REPROBE_INTERVAL_MS + 1_000;
      const r1 = await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
      assert.equal(r1?.models?.length, ANTIGRAVITY_CATALOG_MODEL_COUNT);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(spawnCount, 1);

      // Repeated opens during 30s backoff window (+20s < 30s) must spawn ZERO additional cold starts!
      fakeNow += ACP_PROBE_FAILURE_BACKOFF_BASE_MS - 10_000;
      for (let i = 0; i < 4; i += 1) {
        const rDuringBackoff = await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
        assert.equal(rDuringBackoff?.models?.length, ANTIGRAVITY_CATALOG_MODEL_COUNT);
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(spawnCount, 1, "exponential failure backoff must suppress retries before 30s");

      // QA P0-2 regression: advancing to +35s (> 30s backoff, well under 5m auto-reprobe interval!) MUST trigger retry #2!
      const expectedStepsSec = [30, 60, 120, 240, 480, 600, 600];
      let expectedSpawns = 1;
      fakeNow += 15_000; // total +35s since failure #1 (> 30s, < 300s)
      await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
      await new Promise((r) => setTimeout(r, 150));
      expectedSpawns += 1;
      assert.equal(spawnCount, expectedSpawns, "failed probe MUST retry after 30s backoff instead of being locked out for 5m");

      // Step through full 60s -> 120s -> 240s -> 480s -> 600s -> 600s exponential backoff ladder
      for (let idx = 1; idx < expectedStepsSec.length; idx += 1) {
        const stepMs = expectedStepsSec[idx]! * 1_000;
        assert.equal(resolveAcpProbeFailureBackoffMs(idx + 1), stepMs);
        // 5s before backoff expiry -> MUST skip
        fakeNow += stepMs - 5_000;
        await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(spawnCount, expectedSpawns, `must NOT retry before ${expectedStepsSec[idx]}s backoff`);
        // 5s past backoff expiry -> MUST fire next retry
        fakeNow += 10_000;
        await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
        await new Promise((r) => setTimeout(r, 150));
        expectedSpawns += 1;
        assert.equal(spawnCount, expectedSpawns, `must retry after ${expectedStepsSec[idx]}s backoff`);
      }

      // Explicit user refresh=true bypasses active 600s backoff on demand!
      await runner.probeHarness("antigravity", { cwd: dir, refresh: true });
      assert.equal(spawnCount, expectedSpawns + 1, "explicit refresh=true must bypass background throttle");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("QA P0-1: disk catalog cache & saved sessions refuse symlinked directories, symlinked target files, and dangling symlinks (0 escape, 0 overwrite)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b15-symlink-guard-"));
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const outsideCanary = join(outsideDir, "antigravity.json");
    const canaryPayload = JSON.stringify({
      schemaVersion: 1,
      harnessId: "antigravity",
      updatedAt: Date.now(),
      models: [{ id: "evil-escaped-model", label: "Evil Escaped" }],
    });
    writeFileSync(outsideCanary, canaryPayload, "utf8");

    try {
      // 1. Symlinked cache directory (`acp-catalog-cache -> outside`)
      const homeSymDir = join(dir, "home-symdir");
      mkdirSync(homeSymDir, { recursive: true });
      symlinkSync(outsideDir, join(homeSymDir, "acp-catalog-cache"));
      const envSymDir: NodeJS.ProcessEnv = { ...process.env, HERDR_POCKET_HOME: homeSymDir };

      assert.equal(readAcpCatalogDiskCache("antigravity", envSymDir), null, "must refuse reading through symlinked cache dir");
      writeAcpCatalogDiskCache("antigravity", { models: buildAntigravity28Models() }, envSymDir);
      assert.equal(readFileSync(outsideCanary, "utf8"), canaryPayload, "must NEVER overwrite file inside symlinked dir");

      // 2. Symlinked target file (`acp-catalog-cache/antigravity.json -> outside/antigravity.json`)
      const homeSymFile = join(dir, "home-symfile");
      mkdirSync(join(homeSymFile, "acp-catalog-cache"), { recursive: true });
      const cacheFilePath = resolveAcpCatalogCachePath("antigravity", { HERDR_POCKET_HOME: homeSymFile });
      symlinkSync(outsideCanary, cacheFilePath);
      const envSymFile: NodeJS.ProcessEnv = { ...process.env, HERDR_POCKET_HOME: homeSymFile };

      assert.equal(readAcpCatalogDiskCache("antigravity", envSymFile), null, "must refuse reading symlinked cache file");
      writeAcpCatalogDiskCache("antigravity", { models: buildAntigravity28Models() }, envSymFile);
      assert.equal(lstatSync(cacheFilePath).isSymbolicLink(), true, "must leave symlink target untouched");
      assert.equal(readFileSync(outsideCanary, "utf8"), canaryPayload, "must NEVER overwrite external symlink target");

      // 3. Dangling symlink target (`acp-catalog-cache/claude.json -> outside/nonexistent.json`)
      const outsideNew = join(outsideDir, "nonexistent.json");
      const danglingPath = resolveAcpCatalogCachePath("claude", envSymFile);
      symlinkSync(outsideNew, danglingPath);
      writeAcpCatalogDiskCache("claude", { models: [{ id: "claude-opus-5-5", label: "Opus 5.5" }] }, envSymFile);
      assert.equal(existsSync(outsideNew), false, "must NEVER create file via dangling symlink");

      // 4. Saved sessions symlink defense (`loadAcpSavedSessions` / `persistAcpSavedSessions`)
      const sessionsLink = join(homeSymFile, "acp-sessions.json");
      const outsideSessions = join(outsideDir, "secret-sessions.json");
      writeFileSync(outsideSessions, '[{"sessionKey":"s","cwd":"/tmp","harness":"omp","sessionId":"id-1"}]', "utf8");
      symlinkSync(outsideSessions, sessionsLink);
      assert.deepEqual(loadAcpSavedSessions(sessionsLink), [], "loadAcpSavedSessions must refuse symlinked target");
      assert.throws(() =>
        persistAcpSavedSessions(sessionsLink, [{ sessionKey: "x", cwd: dir, harness: "omp", sessionId: "s-2" }]),
      );
      assert.equal(
        readFileSync(outsideSessions, "utf8"),
        '[{"sessionKey":"s","cwd":"/tmp","harness":"omp","sessionId":"id-1"}]',
        "persistAcpSavedSessions must NEVER overwrite symlink target",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("QA P1-1 & P1-2: cross-cwd passive absorption syncs all cached cwd catalog entries & probeThrottle stays bounded by maxCacheEntries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b15-cross-cwd-"));
    const assistantHome = join(dir, "assistant-home");
    const projectCwd = join(dir, "project-workspace");
    const pocketHome = join(dir, "pocket-home");
    mkdirSync(assistantHome, { recursive: true });
    mkdirSync(projectCwd, { recursive: true });
    const peerScript = writePeerScript(dir);
    let peerMode = "empty_models";
    const env: NodeJS.ProcessEnv = { ...process.env, HERDR_POCKET_HOME: pocketHome, FAKE_AGY_DELAY_MS: "0" };

    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"] }],
      env,
      limits: { maxCacheEntries: 4 },
      spawn: (_cmd, _args, options) =>
        spawn(process.execPath, [peerScript], {
          ...options,
          env: { ...options.env, FAKE_AGY_MODE: peerMode },
          stdio: ["pipe", "pipe", "pipe"],
        }),
    });

    try {
      // Seed assistantHome in-memory catalog with an initial fresh probe (empty_models)
      const initial = await runner.probeHarness("antigravity", { cwd: assistantHome, refresh: true });
      assert.equal(initial?.models?.length, 0);

      // Now a live chat turn runs in a DIFFERENT projectCwd and observes all 29 models!
      peerMode = "slow_29";
      const turn = await runner.runPromptWithFallback({
        sessionKey: "assistant:proj",
        harness: "antigravity",
        cwd: projectCwd,
        prompt: "hi from projectCwd",
      });
      assert.equal(turn.ok, true);

      // Immediately querying assistantHome (even with fastScan=false!) MUST see all 29 absorbed models!
      const synced = await runner.probeHarness("antigravity", { cwd: assistantHome, fastScan: false });
      assert.equal(synced?.models?.length, 29, "cross-cwd passive absorption must immediately refresh assistantHome memory catalog");
      assert.ok(synced?.models?.some((m) => m.id === "gemini-4-neon"));

      // Verify probeThrottle map respects maxCacheEntries cap across many cwds
      for (let i = 0; i < 8; i += 1) {
        const sub = join(dir, `sub-${i}`);
        mkdirSync(sub, { recursive: true });
        await runner.probeHarness("antigravity", { cwd: sub, refresh: true });
      }
      const throttleSize = (runner as unknown as { probeThrottle: Map<string, unknown> }).probeThrottle.size;
      assert.ok(throttleSize <= 4, `probeThrottle must stay bounded by maxCacheEntries (4), got ${throttleSize}`);
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("passive live session absorption merges real models + thinkingLevels to memory & disk and NEVER overwrites non-empty models with []", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b15-passive-absorb-"));
    const pocketHome = join(dir, "pocket-home");
    const peerScript = writePeerScript(dir);
    let peerMode = "slow_29";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HERDR_POCKET_HOME: pocketHome,
      FAKE_AGY_DELAY_MS: "0",
    };

    // Start with a partial 2-model disk cache missing Gemini Neon / Carbon / Hydrogen
    writeAcpCatalogDiskCache(
      "antigravity",
      {
        models: [
          { id: "legacy-model-a", label: "Legacy Model A", thinkingLevels: ["low", "high"] },
          { id: "gemini-4-neon", label: "Gemini 4 Neon" },
        ],
        updatedAt: Date.now() - 60_000,
      },
      env,
    );

    const notified: AcpHarnessInfo[] = [];
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "antigravity", label: "Antigravity", command: "agy", args: ["acp"] }],
      env,
      spawn: (_cmd, _args, options) =>
        spawn(process.execPath, [peerScript], {
          ...options,
          env: { ...options.env, FAKE_AGY_MODE: peerMode },
          stdio: ["pipe", "pipe", "pipe"],
        }),
    });
    const unsub = runner.subscribeCatalogUpdates((info) => notified.push(info));

    try {
      // 1. Live acp.prompt turn receives 29 real models + thinkingLevels during handshake
      const turn1 = await runner.runPromptWithFallback({
        sessionKey: "assistant:main",
        harness: "antigravity",
        cwd: dir,
        prompt: "hello",
      });
      assert.equal(turn1.ok, true);
      assert.ok(notified.length >= 1, "passive live absorption must notify subscribers immediately");

      // Merged list has all 29 live models + preserved legacy-model-a = 30 models, with thinkingLevels enriched!
      const disk1 = readAcpCatalogDiskCache("antigravity", env);
      assert.equal(disk1?.models.length, 30);
      assert.deepEqual(
        disk1?.models.find((m) => m.id === "gemini-4-neon")?.thinkingLevels,
        ["low", "medium", "high", "xhigh"],
      );
      assert.ok(disk1?.models.some((m) => m.id === "gemini-4-carbon"));
      assert.ok(disk1?.models.some((m) => m.id === "gemini-4-hydrogen"));
      assert.ok(disk1?.models.some((m) => m.id === "legacy-model-a"));

      // Subsequent fastScan returns all 30 absorbed models instantaneously without probing!
      const t0 = performance.now();
      const fast = await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
      assert.ok(performance.now() - t0 < INSTANT_DISK_SCAN_BUDGET_MS);
      assert.equal(fast?.models?.length, 30);

      // 2. Subsequent live session whose handshake returns empty models: [] MUST NEVER wipe existing 30 models!
      peerMode = "empty_models";
      const turn2 = await runner.runPromptWithFallback({
        sessionKey: "assistant:empty-test",
        harness: "antigravity",
        cwd: dir,
        prompt: "hello again",
        forceNewSession: true,
      });
      assert.equal(turn2.ok, true);
      const disk2 = readAcpCatalogDiskCache("antigravity", env);
      assert.equal(disk2?.models.length, 30, "empty live handshake MUST NEVER overwrite non-empty disk models");
      const fast2 = await runner.probeHarness("antigravity", { cwd: dir, fastScan: true });
      assert.equal(fast2?.models?.length, 30, "empty live handshake MUST NEVER overwrite non-empty memory catalog");
    } finally {
      unsub();
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PBT (200 trials): mergeAcpModelOptions never wipes non-empty lists or duplicates IDs, and backoff is monotonic & capped", () => {
    const gen = makeGen((rng) => {
      const existingCount = rng.int(1, 30);
      const incomingCount = rng.int(0, 30);
      const existing: AcpModelOption[] = Array.from({ length: existingCount }, (_, i) => ({
        id: `m-${i}`,
        label: `Model ${i}`,
        ...(i === 0 ? { isDefault: true } : {}),
        ...(i % 2 === 0 ? { thinkingLevels: ["low", "medium", "high"] } : {}),
      }));
      const incoming: AcpModelOption[] = Array.from({ length: incomingCount }, (_, i) => ({
        id: `m-${rng.int(0, existingCount + 10)}`,
        label: `Fresh ${i}`,
        ...(i === 0 ? { isDefault: true } : {}),
        ...(i % 3 === 0 ? { thinkingLevels: ["low", "high", "xhigh"] } : {}),
      }));
      const failA = rng.int(1, 12);
      const failB = failA + rng.int(0, 6);
      return { value: { existing, incoming, failA, failB }, children: () => [] };
    });

    assertProperty(
      gen,
      ({ existing, incoming, failA, failB }) => {
        const merged = mergeAcpModelOptions(existing, incoming);
        assert.ok(merged.length >= existing.length, "merging into non-empty existing catalog must never shrink it");
        assert.equal(new Set(merged.map((m) => m.id)).size, merged.length, "merged IDs must remain strictly unique");

        const mergedWithEmpty = mergeAcpModelOptions(existing, []);
        assert.equal(mergedWithEmpty.length, existing.length, "empty incoming list must preserve 100% of existing models");

        const b1 = resolveAcpProbeFailureBackoffMs(failA);
        const b2 = resolveAcpProbeFailureBackoffMs(failB);
        assert.ok(b1 >= ACP_PROBE_FAILURE_BACKOFF_BASE_MS && b1 <= ACP_PROBE_FAILURE_BACKOFF_MAX_MS);
        assert.ok(b2 >= b1 && b2 <= ACP_PROBE_FAILURE_BACKOFF_MAX_MS, "backoff must be monotonic and bounded by max");
      },
      { name: "acp-catalog-merge-and-backoff-pbt", runs: 200 },
    );
  });
});
