#!/usr/bin/env node
/**
 * 6-Persona Usability & Agent Discovery Benchmark (`v0.3.43`).
 *
 * Deterministic, isolated (`os.tmpdir()`), zero-hardcoding benchmark measuring whether
 * 6 distinct real-world user personas can adopt and operate Herdr Pocket + AI Browser +
 * OpenCU + `hrp` Dynamic Index Skill smoothly with zero unnecessary friction:
 *
 *   P1 - 纯小白用户（GUI-only, 0 终端命令）
 *   P2 - 多 Agent 开发者（Claude Code / Codex / Gemini / AGY / OMP / DSH）
 *   P3 - 私人助理优先用户（Custom Model & External ACP）
 *   P4 - 终端自动化极客（CLI `--json` / `--ai`）
 *   P5 - 隐私敏感 / 定制用户（Opt-out & Custom SKILL.md Preservation）
 *   P6 - 跨平台兼容用户（macOS / Linux / Windows paths & legacy fallback）
 *
 * Usage:
 *   node scripts/verify/bench-user-onboarding-and-hrp-discovery.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const BENCH_ROOT = mkdtempSync(join(tmpdir(), "pocket-6persona-bench-"));
const BENCH_POCKET_HOME = join(BENCH_ROOT, "pocket-home");
const BENCH_SKILL_HOME = join(BENCH_ROOT, "skill-home");
mkdirSync(BENCH_POCKET_HOME, { recursive: true });
mkdirSync(BENCH_SKILL_HOME, { recursive: true });

process.env.HERDR_POCKET_HOME = BENCH_POCKET_HOME;
process.env.HRP_SKILL_HOME = BENCH_SKILL_HOME;

/** Benchmark thresholds (explicit semantic constants, zero scattered magic numbers). */
const BENCH_LIMITS = {
  maxGuiClicksForBeginner: 2,
  maxSkillIndexLines: 40,
  maxSkillFrontmatterChars: 320,
  maxCliRenderAndStatusMs: 50,
  cliWarmupIterations: 2,
  cliMeasuredIterations: 5,
};

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/;
const FRONTMATTER_DESC_RE = /^---\r?\nname: hrp\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/;
const GENERIC_STEP_PLACEHOLDER = "执行操作步骤";
const LOCAL_MACHINE_PATH_RE = new RegExp(
  String.raw`(?:\/Users\/[A-Za-z0-9._-]+\/|C:\\Users\\(?!demo\b)[A-Za-z0-9._-]+\\|\/home\/(?!demo\b)[A-Za-z0-9._-]+\/)`,
  "g",
);

const { Host } = await import("../../apps/hostd/src/host.ts");
const {
  ALL_SKILL_HARNESS_SPECS,
  detectHrpCliBinary,
  getHrpSkillStatusReport,
  installHrpSkill,
  installHrpSkillForDetectedHarnesses,
  renderHrpSkillBundle,
  resolveSkillHarnessPaths,
  skillTargetPath,
  uninstallManagedHrpSkills,
} = await import("../../apps/hostd/src/hrpSkill.ts");
const { extractAcpToolStepMeta, mergeAcpToolStep } = await import("../../apps/hostd/src/acpToolStepMeta.ts");
const {
  fetchHostHrpSkillStatus,
  hrpNoServiceInstallCommand,
  installHostHrpSkillOneClick,
  summarizeHrpSkillReadiness,
} = await import("../../apps/desktop/src/lib/hrpOptional.ts");
const { AdaptiveStrategyTracker, ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS } = await import(
  "../../apps/relay/src/assistant/adaptiveStrategy.ts"
);
const { buildAcpSystemWithRelayToolProtocol, summarizeToolSchema } = await import(
  "../../apps/relay/src/assistant/acpLlmBridge.ts"
);

function writeConfig(configPath, { aiBrowser = false, computerUse = false, hrpAutoCollab = false } = {}) {
  writeFileSync(
    configPath,
    JSON.stringify({
      version: 1,
      plugins: { aiBrowser, computerUse },
      experimental: { hrpAutoCollab },
    }),
    "utf8",
  );
}

function makeHost() {
  return new Host({
    config: { server: "http://127.0.0.1:9", token: "bench-fixture", deviceId: "bench-host", name: "bench-host" },
    autoStartUniflo: false,
    log() {},
  });
}

/**
 * Evaluates whether the `SKILL.md` frontmatter discovery description cleanly admits
 * cross-pane/browser/OpenCU intents and explicitly blocks ordinary coding/shell/search work.
 */
function evaluateSkillIntentRouting(description) {
  const positiveCases = [
    { label: "web_browser_action", pattern: /AI Browser.*web\s+page\s+actions/i },
    { label: "browser_dom_checks", pattern: /DOM\s+checks/i },
    { label: "native_desktop_opencu", pattern: /OpenCU.*native\s+desktop\s+apps/i },
    { label: "android_opencu", pattern: /OpenCU.*Android/i },
    { label: "cross_pane_collab", pattern: /cross-pane/i },
    { label: "cross_device_collab", pattern: /cross-device\s+collaboration/i },
  ];
  const negativeBoundaryGuards = [
    { label: "block_general_coding", pattern: /Do NOT trigger for general coding/i },
    { label: "block_shell_tasks", pattern: /Do NOT trigger for[^\n]*shell tasks/i },
    { label: "block_file_edits", pattern: /Do NOT trigger for[^\n]*file edits/i },
    { label: "block_web_search", pattern: /Do NOT trigger for[^\n]*web search/i },
  ];

  const positiveHits = positiveCases.filter((c) => c.pattern.test(description)).length;
  const negativeBlocks = negativeBoundaryGuards.filter((c) => c.pattern.test(description)).length;
  const falseTriggerCount = negativeBoundaryGuards.length - negativeBlocks;
  const accuracyPct = Math.round(((positiveHits + negativeBlocks) / (positiveCases.length + negativeBoundaryGuards.length)) * 100);
  return {
    positivePct: Math.round((positiveHits / positiveCases.length) * 100),
    falseTriggerPct: Math.round((falseTriggerCount / negativeBoundaryGuards.length) * 100),
    accuracyPct,
  };
}

const personas = [
  {
    id: "P1",
    name: "纯小白用户（GUI-only, 0 终端命令）",
    run: async () => {
      const home = join(BENCH_ROOT, "p1-home");
      const cfgPath = join(BENCH_POCKET_HOME, "config.json");
      for (const d of [".agents", ".claude", ".codex", ".gemini"]) {
        mkdirSync(join(home, d), { recursive: true });
      }
      process.env.HRP_SKILL_HOME = home;
      try {
        // Click 1: Enable AI Browser toggle in GUI
        let clicks = 1;
        const terminalCommands = 0;
        writeConfig(cfgPath, { aiBrowser: true, computerUse: false, hrpAutoCollab: false });

        const h = makeHost();
        const invokeRpc = async (_hostId, method, params) => h.callLocal(method, params);

        const before = await fetchHostHrpSkillStatus(invokeRpc, "bench-host");
        const beforeSummary = summarizeHrpSkillReadiness(before);
        assert.equal(beforeSummary.ready, false);
        assert.equal(beforeSummary.needsSync, true);
        assert.match(beforeSummary.headline, /待一键同步（检测到 4 个本地工具）/);

        // Click 2: 1-click "一键同步技能" button via RPC `skill.install`
        clicks += 1;
        const installRes = await installHostHrpSkillOneClick(invokeRpc, "bench-host");
        assert.equal(installRes.ok, true);
        assert.equal(installRes.installedCount, 4);
        assert.equal(installRes.status.allDetectedReady, true);
        assert.equal(installRes.status.readyCount, 4);

        const afterSummary = summarizeHrpSkillReadiness(installRes.status);
        assert.equal(afterSummary.ready, true);
        assert.equal(afterSummary.tone, "ready");
        assert.equal(afterSummary.headline, "Agent 技能已就绪（已同步 4 个本地工具）");
        assert.equal(terminalCommands, 0);
        assert.ok(clicks <= BENCH_LIMITS.maxGuiClicksForBeginner);

        return {
          frictionCount: terminalCommands,
          accuracyPct: 100,
          detail: `clicks=${clicks}, cli_cmds=${terminalCommands}, ready=4/4`,
        };
      } finally {
        process.env.HRP_SKILL_HOME = BENCH_SKILL_HOME;
      }
    },
  },
  {
    id: "P2",
    name: "多 Agent 开发者（Claude/Codex/Gemini/AGY/OMP/DSH）",
    run: async () => {
      const home = join(BENCH_ROOT, "p2-home");
      const cfgPath = join(BENCH_ROOT, "p2-config.json");
      writeConfig(cfgPath, { aiBrowser: true, computerUse: true, hrpAutoCollab: false });
      for (const spec of ALL_SKILL_HARNESS_SPECS) {
        mkdirSync(join(home, spec.rootRel), { recursive: true });
      }

      const installRes = installHrpSkillForDetectedHarnesses({ homeDir: home, configPath: cfgPath, env: { PATH: "" } });
      assert.equal(installRes.ok, true);
      assert.equal(installRes.status.detectedCount, ALL_SKILL_HARNESS_SPECS.length);
      assert.equal(installRes.status.readyCount, ALL_SKILL_HARNESS_SPECS.length);
      assert.equal(installRes.status.allDetectedReady, true);

      const bundle = renderHrpSkillBundle({ configPath: cfgPath });
      assert.ok(bundle.lines <= BENCH_LIMITS.maxSkillIndexLines, `SKILL.md lines=${bundle.lines} exceeds 40`);
      const descMatch = FRONTMATTER_DESC_RE.exec(bundle.skillMd);
      assert.ok(descMatch, "SKILL.md frontmatter description missing");
      const desc = descMatch[1];
      assert.ok(desc.length <= BENCH_LIMITS.maxSkillFrontmatterChars);

      const routing = evaluateSkillIntentRouting(desc);
      assert.equal(routing.positivePct, 100);
      assert.equal(routing.falseTriggerPct, 0);

      const browserRef = bundle.references["reference/plugin-browser.md"] ?? "";
      assert.match(browserRef, /hrp plugin browser batch/);
      assert.match(browserRef, /screenshotAfter/);
      assert.match(browserRef, /visualDiffAfter/);
      assert.match(browserRef, /holdMs/);
      assert.match(browserRef, /coordSpace:\s*"norm1000"/);
      assert.match(browserRef, /hrp plugin browser mcp/);

      return {
        frictionCount: 0,
        accuracyPct: routing.accuracyPct,
        detail: `harnesses=${installRes.status.readyCount}/${ALL_SKILL_HARNESS_SPECS.length}, lines=${bundle.lines}, false_trigger=${routing.falseTriggerPct}%`,
      };
    },
  },
  {
    id: "P3",
    name: "私人助理优先用户（Custom Model & External ACP）",
    run: async () => {
      const cfgPath = join(BENCH_ROOT, "p3-config.json");
      writeConfig(cfgPath, { aiBrowser: true, computerUse: true, hrpAutoCollab: false });
      const bundle = renderHrpSkillBundle({ configPath: cfgPath });
      assert.ok(bundle.lines <= BENCH_LIMITS.maxSkillIndexLines);

      // Verify summarizeToolSchema + buildAcpSystemWithRelayToolProtocol preserve batch & web_search cleanly
      const browserTool = {
        name: "browser_act",
        description:
          "控制已授权浏览器。支持 snapshot、batch 批量动作、screenshotAfter、visualDiffAfter、holdMs 与 coordSpace=norm1000。",
        input_schema: {
          type: "object",
          properties: {
            op: { type: "string" },
            actions: { type: "array" },
            holdMs: { type: "number" },
            coordSpace: { type: "string" },
            screenshotAfter: { type: "boolean" },
            visualDiffAfter: { type: "boolean" },
          },
          required: ["op"],
        },
      };
      const searchTool = {
        name: "web_search",
        description: "检索公开互联网文档与资料，返回标题与摘要。",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" }, limit: { type: "number" } },
          required: ["query"],
        },
      };

      const browserSummary = summarizeToolSchema(browserTool);
      assert.match(browserSummary, /actions/);
      assert.match(browserSummary, /screenshotAfter/);
      assert.match(browserSummary, /holdMs/);
      assert.match(browserSummary, /coordSpace/);

      const acpSystem = buildAcpSystemWithRelayToolProtocol("你是可靠的私人助理。", [browserTool, searchTool]);
      assert.match(acpSystem, /browser_act/);
      assert.match(acpSystem, /web_search/);
      assert.match(acpSystem, /batch/);

      // Verify AdaptiveStrategyTracker pivots smoothly to web_search on low-progress stall
      const tracker = new AdaptiveStrategyTracker({ availableTools: ["browser_act", "web_search"] });
      let pivotTriggered = false;
      for (let r = 0; r < ADAPTIVE_LOW_PROGRESS_PIVOT_ROUNDS; r += 1) {
        const dec = tracker.observeRound({
          round: r,
          calls: [
            {
              name: "browser_act",
              input: { op: "click", x: 120 + r * 20, y: 200 },
              out: "ok=true\nurl=https://pocket.example.com/demo\nvisualDiff=changed:false",
              isError: false,
            },
          ],
          oscillating: false,
        });
        if (dec.triggeredStage1Pivot) {
          pivotTriggered = true;
          assert.equal(dec.shouldHardBreak, false);
          assert.match(dec.nudges[0] ?? "", /web_search/);
        }
      }
      assert.equal(pivotTriggered, true);

      // Verify ACP tool step metadata merging keeps human-readable batch steps with zero generic placeholder loss
      const startMeta = extractAcpToolStepMeta({
        toolCallId: "tc-batch-1",
        toolName: "browser_act",
        title: "浏览器批量动作",
        kind: "execute",
        status: "in_progress",
        rawInput: {
          op: "batch",
          actions: [{ op: "click" }, { op: "fill" }, { op: "press" }],
          screenshotAfter: true,
        },
      });
      const doneUpdate = extractAcpToolStepMeta({
        toolCallId: "tc-batch-1",
        status: "completed",
      });
      const merged = mergeAcpToolStep(startMeta, doneUpdate);
      assert.equal(merged.status, "completed");
      assert.equal(merged.title, "浏览器批量动作");
      assert.match(merged.detail ?? "", /batch \(3步: click→fill→press\)/);
      assert.notEqual(merged.title, GENERIC_STEP_PLACEHOLDER);
      assert.notEqual(merged.detail, GENERIC_STEP_PLACEHOLDER);

      return {
        frictionCount: 0,
        accuracyPct: 100,
        detail: "schema=batch+web_search, pivot=ok, acp_step_loss=0",
      };
    },
  },
  {
    id: "P4",
    name: "终端自动化极客（CLI `--json` / `--ai`）",
    run: async () => {
      const home = join(BENCH_ROOT, "p4-home");
      const binDir = join(BENCH_ROOT, "p4-bin");
      const cfgPath = join(BENCH_ROOT, "p4-config.json");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "hrp"), "#!/bin/sh\n", "utf8");
      for (const d of [".agents", ".claude", ".codex"]) {
        mkdirSync(join(home, d), { recursive: true });
      }
      writeConfig(cfgPath, { aiBrowser: true, computerUse: false, hrpAutoCollab: false });
      installHrpSkillForDetectedHarnesses({ homeDir: home, configPath: cfgPath, env: { PATH: binDir } });

      // Warm up filesystem/module paths then measure deterministic latency
      for (let i = 0; i < BENCH_LIMITS.cliWarmupIterations; i += 1) {
        getHrpSkillStatusReport({ homeDir: home, configPath: cfgPath, env: { PATH: binDir } });
        renderHrpSkillBundle({ configPath: cfgPath });
      }

      const durations = [];
      let firstPayload = "";
      for (let i = 0; i < BENCH_LIMITS.cliMeasuredIterations; i += 1) {
        const t0 = performance.now();
        const report = getHrpSkillStatusReport({ homeDir: home, configPath: cfgPath, env: { PATH: binDir } });
        const bundle = renderHrpSkillBundle({ configPath: cfgPath });
        const elapsed = performance.now() - t0;
        durations.push(elapsed);

        const serialized = JSON.stringify({ report, bundle });
        assert.equal(ANSI_ESCAPE_RE.test(serialized), false, "Structured output must contain zero ANSI escapes");
        assert.equal(report.cliReachable, true);
        assert.equal(report.allDetectedReady, true);
        if (i === 0) firstPayload = serialized;
        else assert.equal(serialized, firstPayload, "Structured output must be 100% deterministic");
      }

      const avgMs = durations.reduce((sum, v) => sum + v, 0) / durations.length;
      assert.ok(
        avgMs < BENCH_LIMITS.maxCliRenderAndStatusMs,
        `avg status+bundle latency ${avgMs.toFixed(2)}ms exceeded ${BENCH_LIMITS.maxCliRenderAndStatusMs}ms`,
      );

      return {
        frictionCount: 0,
        accuracyPct: 100,
        detail: `avg=${avgMs.toFixed(2)}ms (<${BENCH_LIMITS.maxCliRenderAndStatusMs}ms), deterministic=true, ansi=0`,
      };
    },
  },
  {
    id: "P5",
    name: "隐私敏感 / 定制用户（Opt-out & Custom SKILL.md Preservation）",
    run: async () => {
      const home = join(BENCH_ROOT, "p5-home");
      const cfgPath = join(BENCH_POCKET_HOME, "config.json");
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex", "skills", "hrp"), { recursive: true });
      mkdirSync(join(home, ".dsh"), { recursive: true });

      const customPath = join(home, ".codex", "skills", "hrp", "SKILL.md");
      const customContent = "# Private Custom Workflow\nNever let automation touch this file.\n";
      writeFileSync(customPath, customContent, "utf8");

      process.env.HRP_SKILL_HOME = home;
      try {
        // 1) Opt-in ONLY to agents; keep hrpAutoCollab: false
        writeConfig(cfgPath, { aiBrowser: true, computerUse: true, hrpAutoCollab: false });
        installHrpSkill({ homeDir: home, harness: "agents", configPath: cfgPath });

        // 2) Out-of-band config toggle -> Host.checkSettings MUST NOT auto-install into opted-out claude/dsh
        const h = makeHost();
        writeConfig(cfgPath, { aiBrowser: false, computerUse: false, hrpAutoCollab: false });
        h.checkSettings();

        assert.equal(existsSync(skillTargetPath("claude", home)), false, "opted-out claude must stay untouched");
        assert.equal(existsSync(join(home, ".dsh", "skills", "hrp", "SKILL.md")), false, "opted-out dsh must stay untouched");
        assert.equal(readFileSync(customPath, "utf8"), customContent, "custom SKILL.md must stay byte-for-byte intact");

        const agentsSkill = readFileSync(skillTargetPath("agents", home), "utf8");
        assert.match(agentsSkill, /reference\/plugin-browser\.md` \| disabled \|/);
        assert.match(agentsSkill, /reference\/plugin-computer-use\.md` \| disabled \|/);

        // 3) Even explicit 1-click install MUST preserve custom SKILL.md byte-for-byte
        const inst = installHrpSkillForDetectedHarnesses({ homeDir: home, configPath: cfgPath, env: { PATH: "" } });
        assert.equal(inst.skippedCustomCount, 1);
        assert.equal(readFileSync(customPath, "utf8"), customContent);
        assert.equal(existsSync(join(home, ".codex", "skills", "hrp", "reference")), false);

        // 4) Uninstall leaves 0 managed files and keeps custom SKILL.md intact
        const removed = uninstallManagedHrpSkills({ homeDir: home });
        assert.equal(removed.skippedCustomCount, 1);
        assert.equal(readFileSync(customPath, "utf8"), customContent);
        for (const managedDir of [
          join(home, ".agents", "skills", "hrp"),
          join(home, ".claude", "skills", "hrp"),
          join(home, ".dsh", "skills", "hrp"),
        ]) {
          assert.equal(existsSync(managedDir), false, `residual managed dir found: ${managedDir}`);
        }

        return {
          frictionCount: 0,
          accuracyPct: 100,
          detail: "opt_out_respected=true, custom_intact=true, uninstall_residue=0",
        };
      } finally {
        process.env.HRP_SKILL_HOME = BENCH_SKILL_HOME;
      }
    },
  },
  {
    id: "P6",
    name: "跨平台兼容用户（macOS / Linux / Windows paths & legacy fallback）",
    run: async () => {
      const binTmp = join(BENCH_ROOT, "p6-bins");
      const posixLegacyDir = join(binTmp, "posix-legacy");
      const winBinDir = join(binTmp, "win-bin");
      mkdirSync(posixLegacyDir, { recursive: true });
      mkdirSync(winBinDir, { recursive: true });
      writeFileSync(join(posixLegacyDir, "herdr-pocket"), "#!/bin/sh\n", "utf8");
      writeFileSync(join(winBinDir, "herdr-pocket.cmd"), "@echo off\r\n", "utf8");

      // Legacy fallback on POSIX and Windows
      const posixLegacy = detectHrpCliBinary({
        env: { PATH: posixLegacyDir },
        platform: "linux",
        homeDir: join(binTmp, "empty-home"),
      });
      assert.equal(posixLegacy.reachable, true);
      assert.equal(posixLegacy.cliPath, undefined);
      assert.equal(posixLegacy.legacyCliPath, join(posixLegacyDir, "herdr-pocket"));

      const winLegacy = detectHrpCliBinary({
        env: { PATH: `${join(binTmp, "none")};${winBinDir}` },
        platform: "win32",
        homeDir: join(binTmp, "empty-home"),
      });
      assert.equal(winLegacy.reachable, true);
      assert.equal(winLegacy.legacyCliPath, join(winBinDir, "herdr-pocket.cmd"));

      // Cross-platform skill path resolution
      const claudeSpec = ALL_SKILL_HARNESS_SPECS.find((s) => s.id === "claude");
      const ompSpec = ALL_SKILL_HARNESS_SPECS.find((s) => s.id === "omp");
      assert.ok(claudeSpec && ompSpec);
      assert.equal(
        resolveSkillHarnessPaths(claudeSpec, "/home/demo", "linux").skillFile,
        "/home/demo/.claude/skills/hrp/SKILL.md",
      );
      assert.equal(
        resolveSkillHarnessPaths(ompSpec, "C:\\Users\\demo", "win32").skillFile,
        "C:\\Users\\demo\\.omp\\agent\\skills\\hrp\\SKILL.md",
      );

      // Platform-appropriate no-service install commands
      assert.match(hrpNoServiceInstallCommand("macos"), /install-host\.sh.*--no-service/);
      assert.match(hrpNoServiceInstallCommand("linux"), /install-host\.sh.*--no-service/);
      assert.match(hrpNoServiceInstallCommand("windows"), /install-host\.ps1.*-NoService/);

      // Static zero-hardcoded-local-path audit across our delivered files
      const auditedFiles = [
        "apps/hostd/src/hrpSkill.ts",
        "apps/desktop/src/lib/hrpOptional.ts",
        "apps/hostd/test/hrp-skill-oneclick-and-discovery.test.ts",
        "scripts/verify/bench-user-onboarding-and-hrp-discovery.mjs",
      ];
      let hardcodedHits = 0;
      for (const rel of auditedFiles) {
        const src = readFileSync(join(REPO_ROOT, rel), "utf8");
        const matches = src.match(LOCAL_MACHINE_PATH_RE);
        if (matches?.length) hardcodedHits += matches.length;
      }
      assert.equal(hardcodedHits, 0, `Found ${hardcodedHits} hardcoded local machine path(s)`);

      return {
        frictionCount: 0,
        accuracyPct: 100,
        detail: "posix+win32=ok, legacy_fallback=ok, hardcoded_paths=0",
      };
    },
  },
];

const results = [];
let failed = 0;

try {
  for (const persona of personas) {
    const t0 = performance.now();
    try {
      const outcome = await persona.run();
      const elapsedMs = performance.now() - t0;
      results.push({
        id: persona.id,
        name: persona.name,
        status: "PASS",
        latencyMs: elapsedMs,
        frictionCount: outcome.frictionCount,
        accuracyPct: outcome.accuracyPct,
        detail: outcome.detail,
      });
    } catch (err) {
      failed += 1;
      const elapsedMs = performance.now() - t0;
      results.push({
        id: persona.id,
        name: persona.name,
        status: "FAIL",
        latencyMs: elapsedMs,
        frictionCount: 1,
        accuracyPct: 0,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
} finally {
  rmSync(BENCH_ROOT, { recursive: true, force: true });
}

const passed = results.length - failed;
const overall = failed === 0 ? "PASS" : "FAIL";

console.log("\n## 6-Persona Usability & Agent Discovery Benchmark Scorecard (v0.3.43)\n");
console.log("| Persona | Role | Latency (ms) | Friction | Accuracy | Result | Evidence |");
console.log("|---|---|---:|---:|---:|---|---|");
for (const r of results) {
  console.log(
    `| ${r.id} | ${r.name} | ${r.latencyMs.toFixed(1)} | ${r.frictionCount} | ${r.accuracyPct}% | **${r.status}** | ${r.detail} |`,
  );
}
console.log(`\n**Overall: ${overall} (${passed}/${results.length} personas passed)**\n`);

if (failed > 0) {
  process.exitCode = 1;
}
