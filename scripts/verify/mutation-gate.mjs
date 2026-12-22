#!/usr/bin/env node
/** Release mutation gate. Each fault must turn a passing, named test into an assertion failure. */
import { spawnSync } from "node:child_process";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { isDirectRun, normalizeCliArgs, REPO_ROOT } from "./lib.mjs";

const UI_GUARD = "tests/guardrails/brand-and-ui-qa-gates.test.ts";
const RENAME_COMPAT_TEST = "tests/contracts/rename-partner-connections-compat.test.ts";
const DELIVERY_TEST = "tests/guardrails/delivery-report-and-qa-0333.test.ts";
const WAKE_TEST = "tests/guardrails/seamless-dormant-no-manual-recovery.test.ts";
const BRAND = "scripts/verify/brand-hygiene-watchdog.mjs";
const REPORT = "scripts/verify/report-gate.mjs";
const BROWSER = "scripts/verify/ui-qa-clickthrough.mjs";
const PEER_TEST = "apps/hostd/test/peer-slash-guard-and-pbt.test.ts";
const PIP = "apps/desktop/src/lib/aiBrowserPip.ts";
const PIP_TEST = "apps/desktop/test/pip-geometry-clamp-and-perf-pbt.test.ts";
const RESTORE = "apps/hostd/src/sessionRestore.ts";
const RESTORE_TEST = "apps/hostd/test/reboot-recovery-fast-working-and-singleflight.test.ts";
const RUN_TIMEOUT_MS = 60_000; // Hard ceiling per isolated test process, never counted as a kill.

const cases = [
  { id: "brand/drop-finding", file: BRAND, test: UI_GUARD,
    target: /brand sentinel detects/, from: "for (const match of text.matchAll(rule.regex)) {", to: "for (const match of [].slice(0)) {" },
  { id: "brand/drop-retired-partner-word", file: BRAND, test: RENAME_COMPAT_TEST,
    target: /brand watchdog rejects retired partner and connection wording/,
    from: "\\u8336\\u8bdd\\u4f1a|\\u793e\\u4ea4\\u8d26\\u53f7", to: "\\u793e\\u4ea4\\u8d26\\u53f7" },
  { id: "brand/drop-retired-connection-word", file: BRAND, test: RENAME_COMPAT_TEST,
    target: /brand watchdog rejects retired partner and connection wording/,
    from: "\\u8336\\u8bdd\\u4f1a|\\u793e\\u4ea4\\u8d26\\u53f7", to: "\\u8336\\u8bdd\\u4f1a" },
  { id: "peer/omit-reset", file: "apps/hostd/src/peers.ts", test: PEER_TEST,
    target: /seeded bare peer command property/, from: "new|clear|reset|fresh|compact", to: "new|clear|fresh|compact" },
  { id: "peer/allow-new", file: "apps/hostd/src/peers.ts", test: PEER_TEST,
    target: /agent.peerMessage returns bad_request/, from: "new|clear|reset|fresh|compact", to: "clear|reset|fresh|compact" },
  { id: "pip/leak-terminal-scope", file: PIP, test: PIP_TEST, target: /a pin or stale terminal leaf/,
    from: "const dedicatedKeys = input.strictScopeOnly && input.activeAgentKeys !== undefined;", to: "const dedicatedKeys = false;" },
  { id: "pip/ignore-owner-prefix", file: PIP, test: "apps/desktop/test/pip-destroy-and-canonical-assistant-scope.test.ts",
    target: /recognizes all canonical assistant scope keys/,
    from: "return parsed.rest === ASSISTANT_CU_AGENT_KEY || parsed.hcBareId === ASSISTANT_CU_AGENT_KEY;", to: "return false;" },
  { id: "pip/lose-right-inset", file: PIP, test: PIP_TEST, target: /2,048 seeded viewports/,
    from: "const right = width - insetX - w;", to: "const right = width - w;" },
  { id: "sessionRestore/duplicate-resume", file: RESTORE, test: RESTORE_TEST, target: /200 concurrent clicks/,
    from: "const inflight = this.inFlightManualResumes.get(coalesceKey);", to: "const inflight = undefined;" },
  { id: "sessionRestore/lose-working-tier", file: RESTORE, test: "apps/hostd/test/restart-continuation-and-crash-cut.test.ts",
    target: /an intervening structural save preserves a correlated/,
    from: "const workAt = (newest ? sidecar.working[addr] : attention) ?? (correlated ? recent : undefined);",
    to: "const workAt = undefined;" },
  { id: "motion/freeze-on-battery", file: "apps/desktop/src/lib/layout.ts", test: "apps/desktop/test/desktop-motion-anti-freeze.test.ts",
    target: /computeLowPowerActive/, from: "return mode === \"on\" || (mode === \"auto\" && Boolean(power.systemLowPower));",
    to: "return mode === \"on\" || (mode === \"auto\" && (power.onBattery || power.systemLowPower));" },
  { id: "ui/allow-stage-click-flash", file: BROWSER, test: "apps/desktop/test/v0341-assistant-flash-and-liquid-glass.test.ts",
    target: /auditAssistantStageClickFlash/, from: "if (dropVeilFlashed) throw new Error",
    to: "if (false && dropVeilFlashed) throw new Error" },
  { id: "taskCompletion/allow-non-ok-verdict", file: "apps/relay/src/assistant/taskCompletion.ts",
    test: "apps/relay/test/v0341-task-auto-completion-and-pbt.test.ts",
    target: /matchOpenTasksForAgentCompletion/, from: 'if (ctx.verdict !== "ok") return [];',
    to: "if (false) return [];" },
  { id: "portalCodec/sps-zero-reorder", file: "packages/protocol/src/portalVideoCodec.ts",
    test: "packages/protocol/test/p0-portal-binary-codec-and-sps-zero-reorder.test.ts",
    target: /H\.264 SPS bit-level rewriter enforces max_num_reorder_frames=0/,
    from: "w.writeUE(0); // max_num_reorder_frames = 0",
    to: "w.writeUE(4); // max_num_reorder_frames = 0" },
  { id: "portalSim/blackhole-drop", file: "packages/protocol/src/portalSim.ts",
    test: "packages/protocol/test/p0-portal-binary-codec-and-sps-zero-reorder.test.ts",
    target: /PortalWeakNetSimulator is 100% seed-deterministic/,
    from: "if (this.isInBlackhole(nowMs)) {",
    to: "if (false && this.isInBlackhole(nowMs)) {" },
  { id: "portalRelay/drop-oldest-gop-backpressure", file: "apps/relay/src/binaryPortalQueue.ts",
    test: "apps/relay/test/p0-relay-binary-portal-fastpath-and-backpressure.test.ts",
    target: /RelayBinaryPortalQueue enforces micro-batching/,
    from: "// Slow-consumer backpressure: NEVER accumulate a multi-second FIFO queue.\n    if (buffered > this.highWaterBytes) {",
    to: "// Slow-consumer backpressure: NEVER accumulate a multi-second FIFO queue.\n    if (false && buffered > this.highWaterBytes) {" },
  { id: "portalWebCodecs/stall-escalation", file: "apps/desktop/src/lib/portalWebCodecs.ts",
    test: "apps/desktop/test/p0-portal-webcodecs-stall-recovery-and-crisp-stage.test.ts",
    target: /G2-WCD-STALL: 20-round WebCodecs silent stall injection/,
    from: 'if (input.activeCodec !== "h264") {',
    to: "if (false) {" },
];

const deliveryCases = [
  { id: "brand/exclude-reports", file: BRAND, test: DELIVERY_TEST, target: /brand coverage scans/,
    from: '  "docs/reports",', to: "" },
  { id: "brand/exclude-protocol", file: BRAND, test: DELIVERY_TEST, target: /brand coverage scans/,
    from: '  "packages/protocol/src",', to: "" },
  { id: "brand/ignore-encoded-copy", file: BRAND, test: DELIVERY_TEST, target: /brand filtering distinguishes/,
    from: "const text = normalizeCopy(file, source);", to: "const text = source;" },
  { id: "report/drop-brand-check", file: REPORT, test: DELIVERY_TEST, target: /report branding rejects/,
    from: "const findings = scanBrandText(file, html);", to: "const findings = [];" },
  { id: "report/skip-benefit-check", file: REPORT, test: DELIVERY_TEST, target: /report rejects missing/,
    from: "of SECTIONS) {", to: "of []) {" },
  { id: "report/allow-dead-resources", file: REPORT, test: DELIVERY_TEST, target: /report rejects dependencies/,
    from: "if (external.length)", to: "if (false)" },
  { id: "report/allow-missing-themes", file: REPORT, test: DELIVERY_TEST, target: /report requires two/,
    from: "if (!day.some(", to: "if (false && !day.some(" },
  { id: "ui/allow-one-pixel", file: BROWSER, test: DELIVERY_TEST, target: /assistant centering rejects/,
    from: "Math.max(offset, symmetry) < 1", to: "Math.max(offset, symmetry) <= 1" },
  { id: "ui/ignore-transient-modal", file: BROWSER, test: DELIVERY_TEST, target: /drawer evidence rejects/,
    from: "modalCount !== 0 || modalAdded !== 0) throw new Error(`nested modal", to: "modalCount !== 0) throw new Error(`nested modal" },
  { id: "ui/skip-motion-proof", file: BROWSER, test: DELIVERY_TEST, target: /motion evidence needs/,
    from: "m.completed && m.intermediate", to: "m.completed" },
];

// Keep every required slot in the denominator, including on a pre-integration branch.
// Resolve the installation site from the actual sources, never a substitute fixture.
function wakeCases() {
  const host = "apps/hostd/src/host.ts";
  const work = "apps/desktop/src/shell/ShellWork.tsx";
  const read = file => existsSync(join(REPO_ROOT, file)) ? readFileSync(join(REPO_ROOT, file), "utf8") : "";
  // Scope the fault to the send handler. A session.wake RPC may call the same helper.
  const send = read(host).match(/^([ \t]*)["'](?:terminal|agent)\.send["']:\s*async\b[^]*?(?=^\1["'][\w.]+["']:\s*async\b)/m)?.[0];
  const wake = /\bawait\s+(?:this\.)?[\w.]*?(?:wake|resume\w*dormant)\w*\s*\(/i;
  const projection = [RESTORE, host].find(file => /\bdormant:\s*true\b/.test(read(file)));
  const trust = "apps/hostd/src/codexTrust.ts";
  const assignment = read(trust).match(/trust_level\s*=\s*\\?"trusted\\?"/)?.[0];
  const header = read(work).match(/<div\s+className="v3-tabs-right"[^>]*>/)?.[0];
  return [
    { id: "trust/omit-trusted-level", file: trust, target: /workspace trust actually emits/,
      from: assignment, to: assignment?.replace("trusted", "untrusted") },
    { id: "dormant/lose-projection", file: projection, target: /dormant projections explicitly/,
      from: projection && read(projection).match(/\bdormant:\s*true\b/)[0], to: "dormant: false" },
    { id: "dormant/send-without-wake", file: host, target: /send handler resolves/,
      from: send && wake.test(send) ? send : undefined, to: send?.replace(wake, "await Promise.resolve(") },
    { id: "workbench/manual-recovery", file: work, target: /workbench header has no manual/,
      from: header, to: `${header}<button onClick={() => openRecoveryModal()}>恢复</button>`,
      pending: /is-restore-alert/.test(read(work)) },
    { id: "acp/accept-late-notification", file: "apps/hostd/src/acpAssistantRunner.ts",
      target: /completed prompt fences late notifications/,
      from: 'matches && current && this.wire.pending?.method === "session/prompt" ? this.turn : undefined', to: "matches && current ? this.turn : undefined" },
    { id: "workbench/allow-duplicate-wake", file: BROWSER, target: /workbench evidence rejects/,
      from: "calls.length !== 1 || calls[0].method", to: "calls.length === 0 || calls[0].method" },
    { id: "workbench/allow-delayed-history", file: BROWSER, target: /workbench evidence rejects/,
      from: "ready < 0 || ready > awake || !last.history", to: "ready < 0 || !last.history" },
    { id: "workbench/allow-locked-composer", file: BROWSER, target: /workbench evidence rejects/,
      from: "s.waking || s.selected && s.history", to: "!s.waking && s.selected && s.history" },
    ...["desktop", "mobile"].map(platform => {
      const file = platform === "desktop" ? "apps/desktop/src/views/AgentsView.tsx" : "apps/mobile/src/components/chat.tsx";
      return { id: `dormant/${platform}-omit-wake`, file, target: new RegExp(`${platform} opens dormant chat`),
        from: read(file).match(/["']session\.wake["']/)?.[0], to: '"session.read"' };
    }),
  ].map(plan => ({ ...plan, test: WAKE_TEST }));
}

// This module is shipped. Losing it or its tests must not shrink the denominator.
function continuationCases() {
  const file = "apps/hostd/src/restartContinue.ts";
  if (!existsSync(join(REPO_ROOT, file))) throw new Error(`Missing continuation module: ${file}`);
  const dir = "apps/hostd/test";
  const tests = readdirSync(join(REPO_ROOT, dir)).filter(name => name.endsWith(".test.ts") &&
    (/restart[-_]?continu/i.test(name) || readFileSync(join(REPO_ROOT, dir, name), "utf8").includes("restartContinue")));
  if (!tests.length) throw new Error(`${file} exists without continuation coverage`);
  const testPaths = tests.map(name => `${dir}/${name}`);
  return [
    { id: "restartContinue/skip-approval-veto", file, test: testPaths,
      target: /approval, trust, auth, draft/,
      from: "const blocked = veto(screen);",
      to: "const blocked = null;" },
    { id: "restartContinue/skip-durable-claim", file, test: testPaths,
      target: /a failed durable claim vetoes writes/,
      from: "const rejected = launch.claim(ready.target.pid!);",
      to: "const rejected = undefined;" },
  ];
}

// Node's test reporter API exposes the cause separately from the runner's ERR_TEST_FAILURE.
// Only leaf assertions qualify. An unrelated import error, signal or timeout is never a kill.
export default async function* reporter(stream) {
  for await (const { type, data } of stream) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const { error, type: kind } = data.details;
    if (error?.failureType === "subtestsFailed" || (kind === "suite" && !error)) continue;
    const cause = error?.cause ?? error;
    const result = data.skip || data.todo ? "skip" : type === "test:pass" ? "pass" :
      cause?.code === "ERR_ASSERTION" ? "assertion" : "error";
    yield JSON.stringify({ name: data.name, result, code: cause?.code, message: cause?.message?.slice(0, 200) }) + "\n";
  }
}

export function classifyRun(status, events, target) {
  const selected = events.filter(event => target.test(event.name));
  if (!selected.length || events.some(event => event.result === "error") || selected.some(event => event.result === "skip")) return "invalid";
  if (events.some(event => event.result === "assertion" && !target.test(event.name))) return "invalid";
  if (status === 0 && selected.every(event => event.result === "pass")) return "passed";
  if (status === 1 && selected.some(event => event.result === "assertion")) return "killed";
  return "invalid";
}

function snapshot(temp, plans) {
  const entries = new Set([
    "package.json", "tests/package.json", "tests/_seed.ts", "scripts/verify/lib.mjs", "apps/desktop/test/_loader.mjs",
    "apps/mobile/src/components/chat.tsx", "apps/mobile/src/components/detail.tsx", "plugins",
    ...plans.flatMap(plan => plan.test), ...plans.filter(plan => plan.file?.endsWith(".mjs")).map(plan => plan.file),
  ]);
  for (const pkg of ["apps/hostd", "apps/desktop", "apps/relay", "packages/protocol", "packages/update"]) {
    entries.add(`${pkg}/package.json`);
    entries.add(`${pkg}/src`);
  }
  for (const rel of entries) cpSync(join(REPO_ROOT, rel), join(temp, rel), {
    recursive: true, mode: constants.COPYFILE_FICLONE, errorOnExist: true, force: false,
  });
  // Run the local loaders and tests against private source files, sharing only installed dependencies.
  for (const pkg of ["apps/hostd", "apps/desktop", "apps/relay"]) {
    const modules = join(REPO_ROOT, pkg, "node_modules");
    if (existsSync(modules)) symlinkSync(modules, join(temp, pkg, "node_modules"), "junction");
  }
}

function runTests(temp, plan) {
  const desktop = plan.test !== WAKE_TEST && plan.file.startsWith("apps/desktop/");
  const cwd = desktop ? join(temp, "apps/desktop") : temp;
  const tests = [plan.test].flat().map(rel => join(temp, rel));
  const args = ["--test", `--test-reporter=${import.meta.url}`, `--test-name-pattern=${plan.target.source}`, ...tests];
  if (desktop) args.unshift("--import", "./test/_loader.mjs");
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, TMPDIR: temp, TMP: temp, TEMP: temp, XDG_CONFIG_HOME: temp };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: RUN_TIMEOUT_MS });
  if (result.error || result.signal) throw result.error ?? new Error(`runner stopped with ${result.signal}`);
  const events = result.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const status = classifyRun(result.status, events, plan.target);
  if (status === "invalid") throw new Error(`invalid test result (${result.status}): ${result.stderr.slice(0, 350)} ${JSON.stringify(events).slice(0, 450)}`);
  return status;
}

function exercise(temp, plan) {
  const file = join(temp, plan.file);
  if (!realpathSync(file).startsWith(realpathSync(temp) + sep)) throw new Error(`Refusing a non-sandbox target: ${plan.file}`);
  const source = readFileSync(file, "utf8");
  if (source.split(plan.from).length !== 2 || plan.from === plan.to) throw new Error(`expected one mutation site in ${plan.file}`);
  if (runTests(temp, plan) !== "passed") throw new Error(`baseline assertion failed in ${plan.test}`);
  let outcome;
  try {
    writeFileSync(file, source.replace(plan.from, () => plan.to));
    outcome = runTests(temp, plan);
  } finally {
    writeFileSync(file, source);
  }
  if (runTests(temp, plan) !== "passed") throw new Error("restored baseline failed");
  return outcome === "killed";
}

function main() {
  const args = normalizeCliArgs();
  if (args.length === 1 && args[0] === "--help") {
    console.log("mutation-gate.mjs — run all isolated pass → assertion → pass checks. Missing sites block release.");
    return;
  }
  if (args.length) throw new Error(`Unknown option: ${args[0]}`);
  const plans = [...cases, ...continuationCases(), ...deliveryCases, ...wakeCases()];
  const base = join(REPO_ROOT, "dist");
  mkdirSync(base, { recursive: true });
  const temp = mkdtempSync(join(base, "mutants-"));
  let killed = 0, invalid = 0, pending = 0;
  try {
    snapshot(temp, plans);
    for (const plan of plans) {
      if (plan.pending || !plan.file || !plan.from) {
        pending++;
        console.error(`[mutation] PENDING ${plan.id}: missing integrated source or clean baseline (${plan.file ?? "dormant projection"}). Release blocked.`);
        continue;
      }
      try {
        if (exercise(temp, plan)) {
          killed++;
          console.log(`[mutation] KILLED ${plan.id} (pass -> assertion -> pass)`);
        } else console.error(`[mutation] SURVIVED ${plan.id}`);
      } catch (error) {
        invalid++;
        console.error(`[mutation] INVALID ${plan.id}: ${error.message}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  const total = plans.length;
  console.log(`Final mutation score of ${100 * killed / total}% (${killed}/${total} killed, ${total - killed - invalid - pending} survived, ${invalid} invalid, ${pending} pending)`);
  if (!total || killed !== total) process.exitCode = 1;
}

if (isDirectRun(import.meta.url)) {
  try { main(); } catch (error) { console.error(`[mutation] FAIL ${error.message}`); process.exitCode = 1; }
}
