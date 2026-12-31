/**
 * Regression suite: hrp AI-friendliness (2026-12-14, branch fix/desktop-copy-swarm-video-portal-0328).
 *
 * Every case reproduces a real friction point an AI agent hit:
 * - image-51: `hrp split --panes 4 --harness codex` reported `ready: true, status: "idle"`, then Codex
 *   died with `account/read failed: workspace routing discovery timed out (code -32603)` and fell
 *   back to zsh. (`hrp split` returned before readiness and never noticed the exit.)
 * - "测试" space, omp:01a26fd7: after the split pane died the agent fell back to `herdr-core send|read|wait`
 *   because hrp had no `--cwd`/`--model`, refused local terminal reads, and had no peer wait.
 * - "测试" space, antigravity:82bf4d46: "通过 hrp 记录" tasks found no task verb (`NO_DIRECT_CLI_VERB`),
 *   ended in a 450-line OpenCU GUI script, and hit Node's raw "Unknown option '--index'".
 * - Taproom antigravity:4bf08e06: `hrp ls || hrp list` -> bare `unknown command`.
 * - gpt-hook-supervisor (#24): `hrp agents tell X <text> --json` -> "Unknown option '--json'", and a
 *   >4096-char tell -> opaque `invalid peer message`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent } from "@herdr-pocket/protocol";
import {
  AGENT_WAIT_DEFAULT_TIMEOUT_MS,
  PEER_TEXT_FORBIDDEN_CHAR_RE,
  PEER_TEXT_MAX_CHARS,
  SPLIT_READY_DEFAULT_TIMEOUT_MS,
  SPLIT_READY_MIN_MS,
  SPLIT_READY_STABLE_MS,
  agentWaitOutcome,
  closestMatches,
  diagnoseStartupFailure,
  guideParseError,
  guideUnknownAgentsSubcommand,
  guideUnknownCommand,
  guideUnknownTasksSubcommand,
  isLegacyHostTasksCommitFallback,
  isValidHostTasksListResponse,
  isValidHostTasksWriteResponse,
  newPaneWatch,
  normalizeSplitArgv,
  normalizeTasksArgv,
  observePane,
  paneRecoveryNext,
  parseBatchTasksPayload,
  parseTimeoutSeconds,
  preflightPeerText,
} from "../src/hrpAiErgonomics.ts";
import { renderHrpSkillBundle } from "../src/hrpSkill.ts";
import { controlAddress } from "../src/platform.ts";
import { lineSplitter } from "../src/util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, "../src/cli.ts");

/** Exact terminal text from image-51 (pane 3 after `hrp split --panes 4 --harness codex`). */
const IMAGE_51_SCREEN = [
  "Error: account/read failed: account/read failed: workspace routing discovery timed out (code -32603)",
  "Using Node v26.13.0",
  "",
  " crosery  …/herdr-pocket  fix/issue-47-non-oauth-quotas-consumption !?  v26.7.0",
  "→",
].join("\n");

const CODEX_COMPOSER_SCREEN = [
  ">_ OpenAI Codex (v0.9)",
  "model: gpt-x   directory: ~/repo",
  "──────────────────────────────────────────────────────────────",
  "›",
  "──────────────────────────────────────────────────────────────",
  "  ? for shortcuts                                 100% context left",
].join("\n");

function agent(localId: string, over: Partial<Agent> = {}): Agent {
  return {
    deviceId: "dev1",
    key: `dev1/hc:${localId}`,
    localId,
    source: "hc",
    harness: "codex",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    cwd: "/repo",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// CLI harness: real cli.ts process + fake hostd control socket
// ---------------------------------------------------------------------------

interface FakeDaemon {
  home: string;
  requests: any[];
  close(): Promise<void>;
}

async function fakeDaemon(handler: (req: any, n: Record<string, number>) => unknown): Promise<FakeDaemon> {
  const home = mkdtempSync(join(tmpdir(), "hrp-ai-dx-"));
  writeFileSync(join(home, "hostd.json"), JSON.stringify({ deviceId: "dev1", name: "workstation", token: "fixture-token", server: "http://127.0.0.1:9" }));
  const requests: any[] = [];
  const counts: Record<string, number> = {};
  const server: Server = createServer((sock) => {
    sock.on(
      "data",
      lineSplitter((line) => {
        const req = JSON.parse(line);
        requests.push(req);
        const k = req.op === "peer" ? `peer:${req.action}` : req.op === "call" ? `call:${req.method}` : req.op;
        counts[k] = (counts[k] ?? 0) + 1;
        sock.end(`${JSON.stringify(handler(req, counts))}\n`);
      }),
    );
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(controlAddress(home), r));
  return {
    home,
    requests,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function runCli(
  args: string[],
  home: string,
  extraEnv: Record<string, string> = {},
  stdinText?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (/^(HERDR_|HC_|UNIFLO_SESSION|HRP_OUTPUT)/.test(k)) continue;
      env[k] = v;
    }
    Object.assign(env, { HERDR_POCKET_HOME: home, HERDR_POCKET_TERMINAL: "tself", ...extraEnv });
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

const stateOf = (agents: Agent[]) => ({
  ok: true,
  deviceId: "dev1",
  connected: true,
  sources: ["hc"],
  local: agents.length,
  tools: {},
  devices: [{ id: "dev1", name: "workstation", kind: "host", online: true, lastSeenAt: 1 }],
  agents,
});

function splitReceipt(harness: string, targets: string[]) {
  return {
    dryRun: false,
    changed: true,
    layoutCommitted: true,
    spaceId: "sp1",
    tabId: "tb1",
    beforeRevision: 1,
    afterRevision: 2,
    requestId: null,
    existingPaneCount: 1,
    targetPaneCount: 1 + targets.length,
    panesToCreate: targets.length,
    harness,
    gridPlan: { gridLabel: "2x1", totalPanes: 1 + targets.length },
    createdPaneIds: targets.map((_, i) => `p${i}`),
    unchangedPaneIds: ["p-self"],
    createdTargets: targets,
    // The host snapshot that lied in image-51: ready:true / idle right after spawning.
    readiness: targets.map((t, i) => ({ paneId: `p${i}`, terminalId: t.split(":")[1], target: t, harness, ready: true, status: "idle" })),
    layout: null,
  };
}

// ---------------------------------------------------------------------------
// Pure guidance
// ---------------------------------------------------------------------------

describe("near-miss commands answer with the command the AI meant", () => {
  test("calendar/todo/board near-misses route straight to `hrp tasks` (测试 space: no more 450-line OpenCU GUI clicker)", () => {
    for (const word of ["todo", "todos", "calendar", "schedule", "board", "kanban"]) {
      const g = guideUnknownCommand(word);
      assert.equal(g.code, "usage", word);
      assert.deepEqual(g.didYouMean, ["hrp tasks"]);
      assert.match(g.hint ?? "", /hrp tasks batch/);
      assert.ok(g.example?.startsWith("hrp tasks add"));
    }
    assert.deepEqual(guideUnknownAgentsSubcommand("tasks").didYouMean, ["hrp tasks"]);
    assert.deepEqual(guideUnknownTasksSubcommand("ad").didYouMean, ["hrp tasks add"]);
  });

  test("`hrp ls` / `hrp list` (Taproom session) route to `hrp agents list`", () => {
    for (const word of ["ls", "list", "ps"]) {
      const g = guideUnknownCommand(word);
      assert.deepEqual(g.didYouMean, ["hrp agents list"]);
      assert.match(g.example ?? "", /^hrp agents list/);
    }
  });

  test("spawn-like verbs route to split with --task, peer verbs route under agents", () => {
    for (const word of ["spawn", "create", "new", "launch", "start"]) {
      const g = guideUnknownCommand(word);
      assert.deepEqual(g.didYouMean, ["hrp split"]);
      assert.match(g.example ?? "", /hrp split .*--harness .*--task/);
    }
    assert.deepEqual(guideUnknownCommand("tell").didYouMean, ["hrp agents tell"]);
    assert.deepEqual(guideUnknownCommand("wait").didYouMean, ["hrp agents wait"]);
    assert.deepEqual(guideUnknownAgentsSubcommand("create").didYouMean, ["hrp split"]);
    assert.deepEqual(guideUnknownAgentsSubcommand("spawn").didYouMean, ["hrp split"]);
  });

  test("typos get did-you-mean, nonsense gets the help route, never a guess", () => {
    assert.deepEqual(guideUnknownCommand("splt").didYouMean, ["hrp split"]);
    assert.ok(guideUnknownCommand("whre").didYouMean?.includes("hrp where"));
    assert.ok(guideUnknownAgentsSubcommand("wiat").didYouMean?.includes("hrp agents wait"));
    const none = guideUnknownCommand("zzqqxx");
    assert.equal(none.didYouMean, undefined);
    assert.ok(none.next.includes("hrp --help"));
    assert.deepEqual(closestMatches("", ["split"]), []);
  });

  test("Node parseArgs errors are rewritten: closest flag, valid list, no '-- \"--x\"' boilerplate (OpenCU `--index` evidence)", () => {
    let err: unknown;
    try {
      throw new TypeError("Unknown option '--pane'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- \"--pane\"");
    } catch (e) {
      err = e;
    }
    const g = guideParseError("split", err, ["--panes", "--harness", "--grid"]);
    assert.deepEqual(g.didYouMean, ["--panes"]);
    assert.doesNotMatch(g.message, /To specify a positional/);
    assert.match(g.message, /Valid: --panes --harness --grid/);
    const missing = guideParseError("split", new TypeError("Option '--panes <value>' argument missing"), ["--panes"]);
    assert.match(missing.message, /--panes needs a value/);
  });
});

describe("hrp split flag aliases", () => {
  test("guessed aliases map onto real flags (both `--x v` and `--x=v`)", () => {
    const r = normalizeSplitArgv(["--prompt", "do it", "--agent=codex", "--wait", "--message=hi", "--", "--prompt"]);
    assert.ok(!("error" in r));
    assert.deepEqual(r.argv, ["--task", "do it", "--harness=codex", "--wait-ready", "--task=hi", "--", "--prompt"]);
    assert.deepEqual(r.aliased.map((a) => a.from), ["--prompt", "--agent", "--wait", "--message"]);
  });

  test("--cwd / --dir / --model answer with the composite that works (omp fell back to herdr-core send)", () => {
    for (const flag of ["--cwd", "--dir=/tmp/x", "--workdir", "--model"]) {
      const r = normalizeSplitArgv(["--panes", "2", flag]);
      assert.ok("error" in r, flag);
      assert.match(r.error.example ?? "", /--harness shell --wait-ready && hrp agents send --raw/);
      assert.match(r.error.message, /Nothing changed/);
    }
  });
});

describe("peer message preflight mirrors peers.ts", () => {
  test("limit and forbidden characters are exactly the host's (peers.ts validateText)", () => {
    const src = readFileSync(join(HERE, "../src/peers.ts"), "utf8");
    assert.ok(src.includes(`text.length > ${PEER_TEXT_MAX_CHARS}`), "PEER_TEXT_MAX_CHARS drifted from peers.ts");
    assert.ok(src.includes(PEER_TEXT_FORBIDDEN_CHAR_RE.source), "forbidden-char regex drifted from peers.ts");
  });

  test(">4096 chars says how long and what to do instead (was opaque `invalid peer message`)", () => {
    assert.equal(preflightPeerText("x".repeat(PEER_TEXT_MAX_CHARS), "agents tell"), null);
    const g = preflightPeerText("x".repeat(PEER_TEXT_MAX_CHARS + 1), "agents tell");
    assert.equal(g?.code, "MESSAGE_TOO_LONG");
    assert.match(g!.message, /4097 characters/);
    assert.match(g!.message, /4096/);
    assert.match(g!.hint ?? "", /file/);
  });

  test("CR and other control characters are named with their position; empty text is caught", () => {
    const cr = preflightPeerText("line one\r\nline two", "agents tell");
    assert.equal(cr?.code, "MESSAGE_INVALID_CHARS");
    assert.match(cr!.message, /U\+000D at index 8 \(carriage return/);
    assert.equal(preflightPeerText("tab\tand\nnewline ok", "agents tell"), null);
    assert.equal(preflightPeerText("   ", "agents tell")?.code, "MESSAGE_EMPTY");
  });
});

describe("startup failure diagnosis", () => {
  test("image-51 screen is classified as a Codex account/workspace routing failure", () => {
    const d = diagnoseStartupFailure(IMAGE_51_SCREEN, "codex");
    assert.equal(d.kind, "codex_account_routing");
    assert.match(d.lastLine, /account\/read failed/);
    assert.match(d.hint, /proxy|login/);
  });

  test("other startup failures are told apart", () => {
    assert.equal(diagnoseStartupFailure("zsh: command not found: kimi", "kimi").kind, "launcher_not_found");
    assert.equal(diagnoseStartupFailure("Error: 401 Unauthorized", "claude").kind, "auth_required");
    assert.equal(diagnoseStartupFailure("You've hit your usage limit", "codex").kind, "quota");
    assert.equal(diagnoseStartupFailure("connect ECONNREFUSED 127.0.0.1:7897", "codex").kind, "network");
    assert.equal(diagnoseStartupFailure("bye", "omp").kind, "exited");
    assert.equal(diagnoseStartupFailure("", "omp").lastLine, "");
  });
});

describe("pane readiness state machine (image-51 false `ready: true`)", () => {
  const T0 = 1_000_000;
  test("an idle status right after spawn is NOT ready; the later shell fallback is `exited` with a diagnosis", () => {
    let w = newPaneWatch("dev1/hc:t3", "codex", T0);
    w = observePane(w, agent("t3"), "", T0 + 100, T0);
    assert.equal(w.state, "starting", "the host snapshot said ready:true here");
    w = observePane(w, agent("t3", { exitedToShell: true }), IMAGE_51_SCREEN, T0 + 3_000, T0);
    assert.equal(w.state, "exited");
    assert.equal(w.diagnosis?.kind, "codex_account_routing");
    assert.match(w.reason ?? "", /exited back to the shell/);
    assert.deepEqual(paneRecoveryNext(w), ["hrp agents read dev1/hc:t3 --local --lines 40", "hrp agents send --raw dev1/hc:t3 'codex'"]);
    assert.equal(observePane(w, agent("t3"), CODEX_COMPOSER_SCREEN, T0 + 9_000, T0).state, "exited", "final states are sticky");
  });

  test("a pane that disappears after being seen is exited (测试 space: t4m3 vanished from agents list)", () => {
    let w = newPaneWatch("dev1/hc:t4m3", "codex", T0);
    w = observePane(w, undefined, "", T0 + 100, T0);
    assert.equal(w.state, "missing");
    w = observePane(w, agent("t4m3"), "", T0 + 600, T0);
    assert.equal(w.state, "starting");
    w = observePane(w, undefined, "", T0 + 1_200, T0);
    assert.equal(w.state, "exited");
    assert.match(w.reason ?? "", /closed/);
  });

  test("ready by drawn composer, never before the splash window", () => {
    let w = newPaneWatch("dev1/hc:t5", "codex", T0);
    w = observePane(w, agent("t5"), CODEX_COMPOSER_SCREEN, T0 + SPLIT_READY_MIN_MS - 1, T0);
    assert.equal(w.state, "starting");
    w = observePane(w, agent("t5"), CODEX_COMPOSER_SCREEN, T0 + SPLIT_READY_MIN_MS, T0);
    assert.equal(w.state, "ready");
    assert.equal(w.how, "composer");
  });

  test("ready by idle status + still screen; a loading banner or a changing screen keeps waiting", () => {
    const still = "Welcome to omp\nmodel gemini · /help";
    let w = newPaneWatch("dev1/hc:t6", "omp", T0);
    w = observePane(w, agent("t6", { harness: "omp" }), still, T0 + SPLIT_READY_MIN_MS, T0);
    assert.equal(w.state, "starting");
    w = observePane(w, agent("t6", { harness: "omp" }), still, T0 + SPLIT_READY_MIN_MS + SPLIT_READY_STABLE_MS, T0);
    assert.equal(w.state, "ready");
    assert.equal(w.how, "stable");

    let l = newPaneWatch("dev1/hc:t7", "omp", T0);
    const loading = "omp\nLoading extensions…";
    l = observePane(l, agent("t7", { harness: "omp" }), loading, T0 + SPLIT_READY_MIN_MS, T0);
    l = observePane(l, agent("t7", { harness: "omp" }), loading, T0 + SPLIT_READY_MIN_MS * 4, T0);
    assert.equal(l.state, "starting");

    let busy = newPaneWatch("dev1/hc:t8", "omp", T0);
    busy = observePane(busy, agent("t8", { harness: "omp", status: "working" }), still, T0 + SPLIT_READY_MIN_MS, T0);
    busy = observePane(busy, agent("t8", { harness: "omp", status: "working" }), still, T0 + SPLIT_READY_MIN_MS * 4, T0);
    assert.equal(busy.state, "starting", "working at startup is not ready");
  });

  test("a startup question blocks instead of being answered by the task's Enter", () => {
    let w = newPaneWatch("dev1/hc:t9", "claude", T0);
    w = observePane(w, agent("t9", { harness: "claude" }), "Do you trust the files in this folder?\n❯ 1. Yes, proceed", T0 + 200, T0);
    assert.equal(w.state, "blocked");
    assert.deepEqual(paneRecoveryNext(w), ["hrp agents read dev1/hc:t9 --local --lines 40", "hrp agents keys dev1/hc:t9 Enter"]);
  });

  test("shell panes are ready as soon as they are listed", () => {
    const w = observePane(newPaneWatch("dev1/hc:t10", "shell", T0), agent("t10", { harness: "zsh", isShell: true }), "", T0, T0);
    assert.equal(w.state, "ready");
    assert.equal(w.how, "shell");
  });
});

describe("agents wait + timeouts + named constants", () => {
  test("only `working` keeps waiting", () => {
    assert.equal(agentWaitOutcome(undefined), "missing");
    assert.equal(agentWaitOutcome({ status: "working" }), "working");
    assert.equal(agentWaitOutcome({ status: "idle" }), "idle");
    assert.equal(agentWaitOutcome({ status: "done" }), "idle");
    assert.equal(agentWaitOutcome({ status: "blocked" }), "blocked");
    assert.equal(agentWaitOutcome({ status: "working", exitedToShell: true }), "exited");
  });

  test("--timeout accepts seconds and minutes, rejects junk", () => {
    assert.equal(parseTimeoutSeconds("45"), 45_000);
    assert.equal(parseTimeoutSeconds("90s"), 90_000);
    assert.equal(parseTimeoutSeconds("2m"), 120_000);
    assert.equal(parseTimeoutSeconds("0"), null);
    assert.equal(parseTimeoutSeconds("-3"), null);
    assert.equal(parseTimeoutSeconds("soon"), null);
    assert.equal(parseTimeoutSeconds(undefined), null);
  });

  test("readiness budgets reuse hostd's first-task constants instead of new magic windows", () => {
    const src = readFileSync(join(HERE, "../src/firsttask.ts"), "utf8");
    assert.ok(src.includes(`o.timeoutMs ?? ${SPLIT_READY_DEFAULT_TIMEOUT_MS.toLocaleString("en-US").replace(/,/g, "_")}`));
    assert.ok(src.includes(`o.minMs ?? ${SPLIT_READY_MIN_MS}`));
    assert.ok(src.includes(`o.stableMs ?? ${SPLIT_READY_STABLE_MS}`));
    assert.equal(AGENT_WAIT_DEFAULT_TIMEOUT_MS, 600_000);
  });

  test("skill reference documents the new paths and SKILL.md stays within its 40-line budget", () => {
    const bundle = renderHrpSkillBundle();
    assert.ok(bundle.lines <= 40);
    const platform = bundle.references["reference/platform.md"] ?? "";
    assert.ok(platform.length > 0, "platform.md rendered");
    for (const needle of ["--wait-ready", "--task", "PANE_NOT_READY", "codex_account_routing", "atma agents wait", "4096", "atma tasks batch", "/v1/host/tasks", "no `--cwd`"]) {
      assert.ok(platform.includes(needle), `platform.md missing ${needle}`);
    }
  });

  test("tasks flag alias normalization & batch payload preflight", () => {
    assert.deepEqual(
      normalizeTasksArgv(["--date_key", "2026-12-15", "--scheduled-time=09:30", "--note", "hi", "--q", "foo"]),
      ["--date", "2026-12-15", "--time=09:30", "--notes", "hi", "--query", "foo"],
    );
    const arrOk = parseBatchTasksPayload('[{"title":"A"},{"title":"B"}]');
    assert.ok("tasks" in arrOk && arrOk.tasks.length === 2);
    const objOk = parseBatchTasksPayload('{"tasks":[{"title":"C"}]}');
    assert.ok("tasks" in objOk && objOk.tasks.length === 1);
    assert.ok("error" in parseBatchTasksPayload(""));
    assert.ok("error" in parseBatchTasksPayload("{not json"));
    assert.ok("error" in parseBatchTasksPayload("[]"));
    assert.ok("error" in parseBatchTasksPayload('[{"title":"ok"},{"notes":"missing title"}]'));
  });

  test("strict host tasks receipt validator rejects malformed tasks, duplicates, count drift & stripped dryRun", () => {
    const mkTask = (id: string) => ({
      id,
      title: `Task ${id}`,
      dateKey: "2026-12-15",
      priority: "p1",
      status: "todo",
      source: "hrp",
      createdAt: 1,
      updatedAt: 1,
    });
    const validWrite = { ok: true, count: 2, createdCount: 1, updatedCount: 1, version: 5, tasks: [mkTask("a"), mkTask("b")] };
    assert.equal(isValidHostTasksWriteResponse(validWrite, { expectedCount: 2, expectDryRun: false }), true);
    assert.equal(isValidHostTasksWriteResponse(validWrite, { expectedCount: 3, expectDryRun: false }), false);
    assert.equal(isValidHostTasksWriteResponse(validWrite, { expectedCount: 2, expectDryRun: true }), false);

    // Null element, empty array with count: 60, duplicate task IDs, empty ID, missing required fields.
    assert.equal(isValidHostTasksWriteResponse({ ok: true, count: 1, version: 1, tasks: [null] }, { expectedCount: 1, expectDryRun: false }), false);
    assert.equal(isValidHostTasksWriteResponse({ ok: true, count: 60, version: 60, tasks: [] }, { expectedCount: 60, expectDryRun: false }), false);
    assert.equal(
      isValidHostTasksWriteResponse({ ok: true, count: 2, version: 2, tasks: [mkTask("dup"), mkTask("dup")] }, { expectedCount: 2, expectDryRun: false }),
      false,
    );
    assert.equal(
      isValidHostTasksWriteResponse({ ok: true, count: 1, version: 1, tasks: [{ ...mkTask("x"), id: "   " }] }, { expectedCount: 1, expectDryRun: false }),
      false,
    );
    assert.equal(
      isValidHostTasksWriteResponse({ ok: true, count: 1, version: 1, tasks: [{ id: "only-id" }] }, { expectedCount: 1, expectDryRun: false }),
      false,
    );
    // createdCount + updatedCount mismatch or single-sided count.
    assert.equal(
      isValidHostTasksWriteResponse({ ...validWrite, createdCount: 2, updatedCount: 1 }, { expectedCount: 2, expectDryRun: false }),
      false,
    );
    assert.equal(
      isValidHostTasksWriteResponse({ ok: true, count: 2, createdCount: 2, version: 5, tasks: [mkTask("a"), mkTask("b")] }, { expectedCount: 2, expectDryRun: false }),
      false,
    );
    // dryRun: true cannot impersonate a real commit, and version: 0 cannot impersonate a real commit.
    const validPreview = { ok: true, dryRun: true, count: 2, createdCount: 2, updatedCount: 0, version: 0, todayKey: "2026-12-15", timeZone: "Asia/Shanghai", tasks: [mkTask("a"), mkTask("b")] };
    assert.equal(isValidHostTasksWriteResponse(validPreview, { expectedCount: 2, expectDryRun: true }), true);
    assert.equal(isValidHostTasksWriteResponse(validPreview, { expectedCount: 2, expectDryRun: false }), false);
    const strippedPreview = { ok: true, count: 2, createdCount: 2, updatedCount: 0, version: 0, todayKey: "2026-12-15", timeZone: "Asia/Shanghai", tasks: [mkTask("a"), mkTask("b")] };
    assert.equal(isValidHostTasksWriteResponse(strippedPreview, { expectedCount: 2, expectDryRun: true }), false);
    assert.equal(isLegacyHostTasksCommitFallback(strippedPreview, 2), false);
    assert.equal(isLegacyHostTasksCommitFallback({ ...strippedPreview, version: 2 }, 2), false);
    // Genuine legacy relay (f764e860 / 28d84ee3) commits with version >= 1 and no dryRun/todayKey/timeZone.
    assert.equal(isLegacyHostTasksCommitFallback(validWrite, 2), true);
    // List receipt rejects null entries, duplicate IDs, and returned !== tasks.length.
    assert.equal(isValidHostTasksListResponse({ tasks: [mkTask("a")], total: 1, returned: 1 }), true);
    assert.equal(isValidHostTasksListResponse({ tasks: [null], total: 1, returned: 1 }), false);
    assert.equal(isValidHostTasksListResponse({ tasks: [mkTask("a"), mkTask("a")], total: 2, returned: 2 }), false);
    assert.equal(isValidHostTasksListResponse({ tasks: [], total: 5, returned: 1 }), false);
  });
});

// ---------------------------------------------------------------------------
// End to end through the real CLI
// ---------------------------------------------------------------------------

async function fakeTaskRelay(
  handler: (method: string, path: string, body: any, auth: string | undefined) => { status: number; body: unknown },
): Promise<{ home: string; token: string; requests: Array<{ method: string; path: string; body: any; auth: string | undefined }>; close(): Promise<void> }> {
  const token = `host-fixture-${randomUUID()}`;
  const expectedAuth = `Bearer ${token}`;
  const requests: Array<{ method: string; path: string; body: any; auth: string | undefined }> = [];
  const server: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("error", () => {});
    res.on("error", () => {});
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      // Ignore stray localhost port probes from unrelated processes on the host.
      if (req.headers.authorization !== expectedAuth || !(req.url ?? "").startsWith("/v1/host/tasks")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: any = undefined;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = undefined;
        }
      }
      const out = handler(req.method ?? "GET", req.url ?? "/", parsed, req.headers.authorization);
      requests.push({ method: req.method ?? "GET", path: req.url ?? "/", body: parsed, auth: req.headers.authorization });
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const home = mkdtempSync(join(tmpdir(), "hrp-tasks-cli-"));
  writeFileSync(
    join(home, "hostd.json"),
    JSON.stringify({ deviceId: "dev1", name: "workstation", token, server: `http://127.0.0.1:${port}` }),
  );
  return {
    home,
    token,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("hrp CLI end to end", () => {
  test("`hrp calendar --json` guides cleanly to `hrp tasks`; `hrp tasks list|add|batch` works end-to-end with auto-chunking", async () => {
    let version = 10;
    const relay = await fakeTaskRelay((method, path, body, auth) => {
      assert.equal(auth, `Bearer ${relay.token}`);
      if (method === "GET" && path.startsWith("/v1/host/tasks")) {
        return {
          status: 200,
          body: {
            tasks: [{ id: "task-1", title: "首店对齐", dateKey: "2026-12-15", scheduledTime: "09:30-10:30", priority: "p0", status: "todo", source: "hrp", triggerAssistant: true, createdAt: 1, updatedAt: 1 }],
            total: 1,
            returned: 1,
          },
        };
      }
      if (method === "POST" && path === "/v1/host/tasks") {
        version += 1;
        if (Array.isArray(body?.tasks)) {
          const created = body.tasks.map((t: any, i: number) => ({
            id: t.id ?? `task-b-${version}-${i}`,
            title: t.title,
            dateKey: t.dateKey ?? "2026-12-15",
            priority: t.priority ?? "p1",
            status: "todo",
            source: "hrp",
            createdAt: 1,
            updatedAt: 1,
          }));
          return { status: 200, body: { ok: true, count: created.length, version, tasks: created } };
        }
        const one = {
          id: body.id ?? "task-one",
          title: body.title,
          dateKey: body.dateKey ?? "2026-12-15",
          scheduledTime: body.scheduledTime,
          priority: body.priority ?? "p1",
          status: body.status ?? "todo",
          triggerAssistant: body.triggerAssistant,
          source: "hrp",
          createdAt: 1,
          updatedAt: 1,
        };
        return { status: 200, body: { ok: true, count: 1, version, task: one, tasks: [one] } };
      }
      return { status: 404, body: { error: { code: "not_found", message: "not found" } } };
    });
    try {
      const cal = await runCli(["calendar", "--json"], relay.home);
      assert.equal(cal.status, 2);
      assert.deepEqual(JSON.parse(cal.stdout).error.didYouMean, ["hrp tasks"]);

      // Single add via alias `hrp task create` + flag aliases + trailing `--json`.
      const add = await runCli(
        ["task", "create", "首店开业对齐", "--date_key", "2026-12-15", "--scheduled-time", "09:30-10:30", "--priority", "p0", "--goal", "核对包体", "--wake", "--json"],
        relay.home,
      );
      assert.equal(add.status, 0, add.stderr + add.stdout);
      const addEnv = JSON.parse(add.stdout);
      assert.equal(addEnv.ok, true);
      assert.equal(addEnv.data.count, 1);
      assert.equal(addEnv.data.task.title, "首店开业对齐");
      assert.equal(relay.requests[0]!.body.triggerAssistant, true);

      // List with filters.
      const list = await runCli(["tasks", "list", "--date", "2026-12-15", "--priority", "p0", "--q", "首店", "--json"], relay.home);
      assert.equal(list.status, 0, list.stderr);
      assert.equal(JSON.parse(list.stdout).data.total, 1);
      assert.match(relay.requests[1]!.path, /date=2026-12-15.*priority=p0.*query=/);

      // Batch via --file with 75 tasks -> auto-chunked into 60 + 15 = 2 POST requests!
      const batchFile = join(relay.home, "batch75.json");
      writeFileSync(
        batchFile,
        JSON.stringify(Array.from({ length: 75 }, (_, i) => ({ title: `T${i + 1} 批量任务`, dateKey: "2026-12-16" }))),
      );
      const batch = await runCli(["tasks", "batch", "--file", batchFile, "--json"], relay.home);
      assert.equal(batch.status, 0, batch.stderr + batch.stdout);
      const batchEnv = JSON.parse(batch.stdout);
      assert.equal(batchEnv.data.count, 75);
      assert.equal(batchEnv.data.chunks, 2);
      const postChunks = relay.requests.slice(2);
      assert.equal(postChunks.length, 2);
      assert.equal(postChunks[0]!.body.tasks.length, 60);
      assert.equal(postChunks[1]!.body.tasks.length, 15);

      // Batch via stdin pipe.
      const piped = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, JSON.stringify([{ title: "stdin 任务" }]));
      assert.equal(piped.status, 0, piped.stderr + piped.stdout);
      assert.equal(JSON.parse(piped.stdout).data.count, 1);

      // Invalid batch JSON fails locally before touching relay.
      const beforeReqs = relay.requests.length;
      const bad = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, '[{"notes":"no title"}]');
      assert.equal(bad.status, 2);
      assert.equal(relay.requests.length, beforeReqs);
    } finally {
      await relay.close();
    }
  });

  test("`hrp tasks` maps relay 401 -> exit 4 and 404 -> HOST_TASKS_UNSUPPORTED with upgrade hint", async () => {
    const r401 = await fakeTaskRelay(() => ({ status: 401, body: { error: { code: "unauthorized", message: "invalid token" } } }));
    const r404 = await fakeTaskRelay(() => ({ status: 404, body: { error: { code: "not_found", message: "not found" } } }));
    try {
      const unauth = await runCli(["tasks", "list", "--json"], r401.home);
      assert.equal(unauth.status, 4);
      assert.equal(JSON.parse(unauth.stdout).error.code, "unauthorized");

      const oldRelay = await runCli(["tasks", "add", "Test", "--json"], r404.home);
      assert.equal(oldRelay.status, 1);
      const env = JSON.parse(oldRelay.stdout);
      assert.equal(env.error.code, "HOST_TASKS_UNSUPPORTED");
      assert.match(env.error.hint, /v0\.3\.28/);
    } finally {
      await r401.close();
      await r404.close();
    }
  });

  test("t4ks QA repro: 60 valid + #61 bad date/pre-1970/dup-ID fails locally with 0 HTTP calls, and chunk-2 relay failure reports committedBeforeError truthfully", async () => {
    let calls = 0;
    const relay = await fakeTaskRelay((method, path, body) => {
      calls += 1;
      if (method === "POST" && path === "/v1/host/tasks") {
        // Simulate chunk 2 hitting a 409 conflict after chunk 1 committed 60 items.
        if (calls === 2) {
          return { status: 409, body: { error: { code: "conflict", message: "任务 manual-1 来源为 manual" } } };
        }
        const created = (body.tasks as any[]).map((t, i) => ({
          id: t.id ?? `task-c-${calls}-${i}`,
          title: t.title,
          dateKey: t.dateKey ?? "2026-12-15",
          priority: "p1",
          status: "todo",
          source: "hrp",
          createdAt: 1,
          updatedAt: 1,
        }));
        return { status: 200, body: { ok: true, count: created.length, createdCount: created.length, updatedCount: 0, version: calls, tasks: created } };
      }
      return { status: 404, body: {} };
    });
    try {
      // 1. 60 valid + #61 bad date 2026-02-31 -> exit 2, ZERO HTTP requests (0 partial writes!).
      const badDate61 = [
        ...Array.from({ length: 60 }, (_, i) => ({ title: `Valid ${i + 1}` })),
        { title: "Bad date #61", dateKey: "2026-02-31" },
      ];
      const rBadDate = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, JSON.stringify(badDate61));
      assert.equal(rBadDate.status, 2);
      assert.equal(calls, 0, "must reject #61 bad date BEFORE sending chunk 1");
      assert.equal(JSON.parse(rBadDate.stdout).data.changed, false);

      // 2. Duplicate ID at #1 and #61 across chunks -> exit 2, ZERO HTTP requests!
      const dup61 = [
        { id: "dup-x", title: "First" },
        ...Array.from({ length: 59 }, (_, i) => ({ id: `ok-${i + 2}`, title: `Mid ${i + 2}` })),
        { id: "dup-x", title: "Dup at #61" },
      ];
      const rDup = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, JSON.stringify(dup61));
      assert.equal(rDup.status, 2);
      assert.equal(calls, 0, "must reject cross-chunk duplicate ID BEFORE sending chunk 1");
      assert.match(JSON.parse(rDup.stdout).error.message, /duplicate id "dup-x"/);

      // 3. Clearly pre-epoch date (1969-12-30) at #61 -> exit 2, ZERO HTTP requests!
      const preEpoch = [
        ...Array.from({ length: 60 }, (_, i) => ({ title: `Valid ${i + 1}` })),
        { title: "old", dateKey: "1969-12-30", scheduledTime: "09:30" },
      ];
      const rOld = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, JSON.stringify(preEpoch));
      assert.equal(rOld.status, 2);
      assert.equal(calls, 0, "must reject pre-1969-12-31 scheduled time BEFORE sending chunk 1");

      // 4. Server-side failure on chunk 2 (e.g. 409 conflict on existing manual task) MUST report changed=true & committedBeforeError=60!
      const conflict65 = [
        ...Array.from({ length: 60 }, (_, i) => ({ id: `ok-${i + 1}`, title: `Chunk1 ${i + 1}` })),
        ...Array.from({ length: 5 }, (_, i) => ({ id: `manual-${i + 1}`, title: `Chunk2 ${i + 1}` })),
      ];
      const rConflict = await runCli(["tasks", "batch", "--stdin", "--json"], relay.home, {}, JSON.stringify(conflict65));
      assert.equal(rConflict.status, 1);
      assert.equal(calls, 2);
      const env = JSON.parse(rConflict.stdout);
      assert.equal(env.data.changed, true, "must NOT lie with changed:false after chunk 1 committed");
      assert.equal(env.data.committedBeforeError, 60);
      assert.equal(env.data.committedChunks, 1);
      assert.equal(env.data.failedChunkIndex, 2);
      assert.equal(env.data.remainingCount, 5);
      assert.equal(env.data.committedTaskIds.length, 60);
      assert.match(env.error.message, /60 task\(s\).*ALREADY committed/);
    } finally {
      await relay.close();
    }
  });

  test("t4ks round-2 QA repro: shared emoji/control sanitizer, cross-TZ DST neutrality, cross-chunk todayKey pinning, post-send drop & truncated HTTP 200 receipt", async () => {
    // 1. Emoji-only (U+2764 U+FE0F heart, ZWJ family, skin-tone) & control-char-only titles at #61 rejected pre-flight with 0 HTTP calls.
    let calls = 0;
    const pinnedRelay = await fakeTaskRelay((method, path, body) => {
      calls += 1;
      if (method === "POST" && path === "/v1/host/tasks") {
        // Simulate midnight passing between chunk 1 and chunk 2: relay returns todayKey="2026-12-14" on dry-run/chunk 1,
        // and echoes body.todayKey on subsequent chunks (else would have flipped to "2026-12-15").
        const effectiveToday = typeof body.todayKey === "string" ? body.todayKey : calls === 1 ? "2026-12-14" : "2026-12-15";
        const created = (body.tasks as any[]).map((t, i) => ({
          id: t.id ?? `pin-${calls}-${i}`,
          title: t.title,
          dateKey: !t.dateKey || t.dateKey === "today" ? effectiveToday : t.dateKey,
          scheduledTime: t.scheduledTime,
          priority: "p1",
          status: "todo",
          source: "hrp",
          createdAt: 1,
          updatedAt: 1,
        }));
        if (body.dryRun === true) {
          return { status: 200, body: { ok: true, dryRun: true, count: created.length, createdCount: created.length, updatedCount: 0, version: 0, todayKey: effectiveToday, tasks: created } };
        }
        return { status: 200, body: { ok: true, count: created.length, createdCount: created.length, updatedCount: 0, version: calls, todayKey: effectiveToday, tasks: created } };
      }
      return { status: 404, body: {} };
    });
    try {
      for (const badTitle of ["\u2764\uFE0F", "👨‍👩‍👧‍👦", "👍🏽", "\x00\x07\r\n   "]) {
        const items61 = [
          ...Array.from({ length: 60 }, (_, i) => ({ title: `Valid ${i + 1}` })),
          { title: badTitle },
        ];
        const r = await runCli(["tasks", "batch", "--stdin", "--json"], pinnedRelay.home, {}, JSON.stringify(items61));
        assert.equal(r.status, 2, `expected exit 2 for empty-after-sanitize title ${JSON.stringify(badTitle)}`);
        assert.equal(
          calls,
          0,
          `must reject emoji/control-only title BEFORE sending chunk 1; requests=${JSON.stringify(pinnedRelay.requests)}`,
        );
      }

      // 2. Cross-TZ DST neutrality + UTC-west 1969-12-31 23:30 (+16,200,000ms in America/New_York):
      // Neither may be rejected locally by CLI pre-flight!
      const nyBatch = [
        { title: "Shanghai morning slot", dateKey: "2026-03-08", scheduledTime: "02:30" },
        { title: "NY Eve UTC+0 valid", dateKey: "1969-12-31", scheduledTime: "23:30" },
      ];
      const rNy = await runCli(["tasks", "batch", "--stdin", "--json"], pinnedRelay.home, { TZ: "America/New_York" }, JSON.stringify(nyBatch));
      assert.equal(rNy.status, 0, `NY CLI must allow 2026-03-08 02:30 & 1969-12-31 23:30: ${rNy.stderr + rNy.stdout}`);

      // 3. Cross-chunk `"today"` pinning: 61 `"today"` rows send chunk 1's relay todayKey on chunk 2 -> 61/61 on 2026-12-14!
      calls = 0;
      const beforeIdx = pinnedRelay.requests.length;
      const today61 = Array.from({ length: 61 }, (_, i) => ({ title: `Today ${i + 1}`, dateKey: "today" }));
      const rPin = await runCli(["tasks", "batch", "--stdin", "--json"], pinnedRelay.home, {}, JSON.stringify(today61));
      assert.equal(rPin.status, 0, rPin.stderr + rPin.stdout);
      const pinEnv = JSON.parse(rPin.stdout);
      assert.equal(pinEnv.data.count, 61);
      assert.deepEqual(new Set(pinEnv.data.tasks.map((t: any) => t.dateKey)), new Set(["2026-12-14"]));
      const commitReqs = pinnedRelay.requests.slice(beforeIdx).filter((q) => q.body.dryRun !== true);
      assert.equal(commitReqs.length, 2);
      assert.equal(commitReqs[0]!.body.todayKey, "2026-12-14", "commit chunk 1 must carry pinned todayKey from dry-run");
      assert.equal(commitReqs[1]!.body.todayKey, "2026-12-14", "commit chunk 2 must carry pinned todayKey from dry-run");
    } finally {
      await pinnedRelay.close();
    }

    // 3b. Reverse-zone DST gap (CLI Asia/Shanghai -> Relay America/New_York):
    // 60 valid rows + #61 2026-03-08 02:30 (nonexistent in NY) MUST fail on dry-run chunk 2 with ZERO rows committed!
    let nyCommittedRows = 0;
    const nyRelay = await fakeTaskRelay((method, path, body) => {
      if (method === "POST" && path === "/v1/host/tasks") {
        const items = body.tasks as any[];
        for (let i = 0; i < items.length; i += 1) {
          if (items[i].dateKey === "2026-03-08" && items[i].scheduledTime === "02:30") {
            return { status: 400, body: { error: { code: "bad_request", message: `第 ${i + 1} 条任务：排期时间 2026-03-08 02:30 在当前时区（America/New_York）不存在` } } };
          }
        }
        const created = items.map((t, i) => ({
          id: t.id ?? `ny-${i}`,
          title: t.title,
          dateKey: t.dateKey ?? "2026-03-08",
          priority: "p1",
          status: "todo",
          source: "hrp",
          createdAt: 1,
          updatedAt: 1,
        }));
        if (body.dryRun === true) {
          return { status: 200, body: { ok: true, dryRun: true, count: created.length, version: 0, todayKey: "2026-03-08", timeZone: "America/New_York", tasks: created } };
        }
        nyCommittedRows += created.length;
        return { status: 200, body: { ok: true, count: created.length, version: 1, todayKey: "2026-03-08", timeZone: "America/New_York", tasks: created } };
      }
      return { status: 404, body: {} };
    });
    try {
      const shanghaiToNy61 = [
        ...Array.from({ length: 60 }, (_, i) => ({ title: `Valid ${i + 1}`, dateKey: "2026-03-08", scheduledTime: "10:00" })),
        { title: "NY DST gap #61", dateKey: "2026-03-08", scheduledTime: "02:30" },
      ];
      const rRev = await runCli(["tasks", "batch", "--stdin", "--json"], nyRelay.home, { TZ: "Asia/Shanghai" }, JSON.stringify(shanghaiToNy61));
      assert.equal(rRev.status, 2, `reverse-zone DST gap at #61 must fail with exit 2: ${rRev.stdout}`);
      assert.equal(nyCommittedRows, 0, "dry-run preflight MUST prevent chunk 1 from committing before chunk 2 fails on Relay NY");
      const revEnv = JSON.parse(rRev.stdout);
      assert.equal(revEnv.data.changed, false);
      assert.equal(revEnv.data.uncertain, false);
    } finally {
      await nyRelay.close();
    }

    // 4 & 5. Raw HTTP server simulating (a) post-send drop, (b) truncated 200, (c) missing tasks 200, (d) HTTP 504 on chunk 1 & chunk 2.
    let mode: "drop-chunk2" | "truncated-200" | "missing-tasks-200" | "504-chunk1" | "504-chunk2" = "drop-chunk2";
    let reqCount = 0;
    const rawToken = `raw-tok-${randomUUID()}`;
    const rawSrv: HttpServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("error", () => {});
      res.on("error", () => {});
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        if (req.headers.authorization !== `Bearer ${rawToken}` || !(req.url ?? "").startsWith("/v1/host/tasks")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        reqCount += 1;
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let body: any = {};
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          body = {};
        }
        const taskList = Array.isArray(body.tasks) ? body.tasks : [];
        if (body.dryRun === true) {
          const preview = taskList.map((t: any, i: number) => ({
            id: t.id ?? `dry-${i + 1}`,
            title: t.title,
            dateKey: "2026-12-15",
            priority: "p1",
            status: "todo",
            source: "hrp",
            createdAt: 1,
            updatedAt: 1,
          }));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, dryRun: true, count: preview.length, version: 0, todayKey: "2026-12-15", tasks: preview }));
          return;
        }
        if (mode === "drop-chunk2" && reqCount === 4) {
          req.socket.destroy();
          return;
        }
        if (mode === "504-chunk1") {
          res.writeHead(504, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "gateway_timeout", message: "upstream timed out" } }));
          return;
        }
        if (mode === "504-chunk2" && reqCount === 4) {
          res.writeHead(504, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "gateway_timeout", message: "chunk 2 gateway timeout" } }));
          return;
        }
        if (mode === "truncated-200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true,"count":1,"version":9,"tasks":[{"id":"t1"');
          return;
        }
        if (mode === "missing-tasks-200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true,"count":1,"version":9}');
          return;
        }
        const created = taskList.map((t: any, i: number) => ({
          id: t.id ?? `ok-${i + 1}`,
          title: t.title,
          dateKey: "2026-12-15",
          priority: "p1",
          status: "todo",
          source: "hrp",
          createdAt: 1,
          updatedAt: 1,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: created.length, createdCount: created.length, updatedCount: 0, version: 1, todayKey: "2026-12-15", tasks: created }));
      });
    });
    await new Promise<void>((r) => rawSrv.listen(0, "127.0.0.1", r));
    const addr = rawSrv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const home = mkdtempSync(join(tmpdir(), "hrp-tasks-drop-"));
    writeFileSync(join(home, "hostd.json"), JSON.stringify({ deviceId: "dev1", name: "workstation", token: rawToken, server: `http://127.0.0.1:${port}` }));
    try {
      // (a) Post-send drop on chunk 2 (after 60 committed in chunk 1, 5 in-flight): uncertain=true, changed=null!
      mode = "drop-chunk2";
      reqCount = 0;
      const batch65 = Array.from({ length: 65 }, (_, i) => ({ title: `Drop ${i + 1}` }));
      const rDrop = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch65));
      assert.equal(rDrop.status, 1);
      const dropEnv = JSON.parse(rDrop.stdout);
      assert.equal(dropEnv.ok, false);
      assert.equal(dropEnv.data.uncertain, true);
      assert.equal(dropEnv.data.changed, null);
      assert.equal(dropEnv.data.committedBeforeError, 60);
      assert.equal(dropEnv.data.inFlightChunkSize, 5);
      assert.match(dropEnv.error.hint, /hrp tasks list/);

      // (b) Truncated HTTP 200 JSON -> valid JSON error with INVALID_RECEIPT & uncertain=true (no crash, valid stdout JSON).
      mode = "truncated-200";
      const rTrunc = await runCli(["tasks", "add", "Single task", "--json"], home);
      assert.equal(rTrunc.status, 1);
      const truncEnv = JSON.parse(rTrunc.stdout);
      assert.equal(truncEnv.ok, false);
      assert.equal(truncEnv.error.code, "INVALID_RECEIPT");
      assert.equal(truncEnv.data.uncertain, true);
      assert.equal(truncEnv.data.changed, null);
      assert.equal(truncEnv.data.inFlightChunkSize, 1);

      // (c) Malformed HTTP 200 receipt missing `tasks` array -> INVALID_RECEIPT (never crashes with "not iterable").
      mode = "missing-tasks-200";
      const rMissing = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify([{ title: "One" }]));
      assert.equal(rMissing.status, 1);
      const missEnv = JSON.parse(rMissing.stdout);
      assert.equal(missEnv.error.code, "INVALID_RECEIPT");
      assert.equal(missEnv.data.uncertain, true);
      assert.doesNotMatch(rMissing.stderr, /not iterable/);

      // (d) HTTP 504 gateway timeout on mutating chunk 1 & chunk 2 -> uncertain: true, changed: null (proxy timeout may follow SQLite commit!).
      mode = "504-chunk1";
      reqCount = 0;
      const r504Single = await runCli(["tasks", "add", "May have committed", "--json"], home);
      assert.equal(r504Single.status, 1);
      const env504Single = JSON.parse(r504Single.stdout);
      assert.equal(env504Single.data.uncertain, true);
      assert.equal(env504Single.data.changed, null);
      assert.equal(env504Single.data.committedBeforeError, 0);
      assert.equal(env504Single.data.inFlightChunkSize, 1);
      assert.match(env504Single.error.hint, /hrp tasks list/);

      mode = "504-chunk2";
      reqCount = 0;
      const r504Chunk2 = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch65));
      assert.equal(r504Chunk2.status, 1);
      const env504Chunk2 = JSON.parse(r504Chunk2.stdout);
      assert.equal(env504Chunk2.data.uncertain, true);
      assert.equal(env504Chunk2.data.changed, null);
      assert.equal(env504Chunk2.data.committedBeforeError, 60);
      assert.equal(env504Chunk2.data.inFlightChunkSize, 5);
      assert.match(env504Chunk2.error.hint, /hrp tasks list/);
    } finally {
      rawSrv.closeAllConnections?.();
      await new Promise<void>((r) => rawSrv.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("t4ks pm-11 QA repro: malformed 200 write/preview receipts, stripped dryRun vs legacy relay, preview 5xx/drop uncertainty & definite 4xx", async () => {
    type CaseMode =
      | "null-task"
      | "empty-tasks-count60"
      | "dup-task-ids"
      | "created-updated-mismatch"
      | "stripped-dryrun-chunk1"
      | "stripped-dryrun-chunk2"
      | "legacy-relay-commits"
      | "preview-drop"
      | "preview-truncated"
      | "preview-500"
      | "preview-502"
      | "preview-503"
      | "preview-504"
      | "preview-403"
      | "preview-422";
    let mode: CaseMode = "null-task";
    let reqCount = 0;
    let dbCount = 0;
    const pm11Token = `pm11-tok-${randomUUID()}`;
    const mkTask = (id: string, title = `Task ${id}`) => ({
      id,
      title,
      dateKey: "2026-12-15",
      priority: "p1",
      status: "todo",
      source: "hrp",
      createdAt: 1,
      updatedAt: 1,
    });
    const srv: HttpServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("error", () => {});
      res.on("error", () => {});
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        if (req.headers.authorization !== `Bearer ${pm11Token}` || !(req.url ?? "").startsWith("/v1/host/tasks")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        reqCount += 1;
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let body: any = {};
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          body = {};
        }
        const items = Array.isArray(body.tasks) ? body.tasks : [];

        if (mode === "null-task") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, count: 1, version: 1, tasks: [null] }));
          return;
        }
        if (mode === "empty-tasks-count60") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, count: 60, version: 60, tasks: [] }));
          return;
        }
        if (mode === "dup-task-ids") {
          const dup = mkTask("same-id", "Duplicated");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, count: 2, createdCount: 2, updatedCount: 0, version: 2, tasks: [dup, dup] }));
          return;
        }
        if (mode === "created-updated-mismatch") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, count: 2, createdCount: 1, updatedCount: 0, version: 2, tasks: [mkTask("a"), mkTask("b")] }));
          return;
        }
        if (mode === "stripped-dryrun-chunk1") {
          // Real new relay returned a dry-run preview (DB=0, version=0, todayKey/timeZone set),
          // and a corrupted gateway stripped ONLY `dryRun: true`.
          const preview = items.map((t: any, i: number) => mkTask(t.id ?? `pre-${i + 1}`, t.title));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              count: preview.length,
              createdCount: preview.length,
              updatedCount: 0,
              version: 0,
              todayKey: "2026-12-15",
              timeZone: "Asia/Shanghai",
              tasks: preview,
            }),
          );
          return;
        }
        if (mode === "stripped-dryrun-chunk2") {
          const preview = items.map((t: any, i: number) => mkTask(t.id ?? `pre-${reqCount}-${i + 1}`, t.title));
          res.writeHead(200, { "content-type": "application/json" });
          if (reqCount === 1) {
            res.end(JSON.stringify({ ok: true, dryRun: true, count: preview.length, version: 0, todayKey: "2026-12-15", tasks: preview }));
          } else {
            // Even with forged version=1 and no todayKey, chunk 2 of dry-run MUST require dryRun: true!
            res.end(JSON.stringify({ ok: true, count: preview.length, version: 1, tasks: preview }));
          }
          return;
        }
        if (mode === "legacy-relay-commits") {
          // Actual older relay (f764e860): ignores dryRun, commits directly to SQLite (version >= 1, no dryRun/todayKey/timeZone).
          dbCount += items.length;
          const created = items.map((t: any, i: number) => mkTask(t.id ?? `leg-${reqCount}-${i + 1}`, t.title));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              count: created.length,
              createdCount: created.length,
              updatedCount: 0,
              version: dbCount,
              tasks: created,
            }),
          );
          return;
        }
        if (mode === "preview-drop") {
          req.socket.destroy();
          return;
        }
        if (mode === "preview-truncated") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true,"dryRun":true,"count":60,"tasks":[{"id":"a"');
          return;
        }
        if (mode === "preview-500" || mode === "preview-502" || mode === "preview-503" || mode === "preview-504") {
          const status = Number(mode.slice(-3));
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: `http_${status}`, message: `proxy error ${status}` } }));
          return;
        }
        if (mode === "preview-403" || mode === "preview-422") {
          const status = Number(mode.slice(-3));
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: `http_${status}`, message: `definite client error ${status}` } }));
          return;
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const home = mkdtempSync(join(tmpdir(), "hrp-tasks-pm11-"));
    writeFileSync(join(home, "hostd.json"), JSON.stringify({ deviceId: "dev1", name: "workstation", token: pm11Token, server: `http://127.0.0.1:${port}` }));
    const batch61 = Array.from({ length: 61 }, (_, i) => ({ title: `Batch ${i + 1}` }));
    try {
      // 1. Corrupted HTTP 200 receipts on writes -> INVALID_RECEIPT + uncertain=true, changed=null.
      for (const [caseMode, payload] of [
        ["null-task", [{ title: "One" }]],
        ["empty-tasks-count60", Array.from({ length: 60 }, (_, i) => ({ title: `T${i + 1}` }))],
        ["dup-task-ids", [{ title: "A" }, { title: "B" }]],
        ["created-updated-mismatch", [{ title: "A" }, { title: "B" }]],
      ] as const) {
        mode = caseMode;
        reqCount = 0;
        const r = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(payload));
        assert.equal(r.status, 1, `${caseMode} must exit 1`);
        const env = JSON.parse(r.stdout);
        assert.equal(env.error.code, "INVALID_RECEIPT", caseMode);
        assert.equal(env.data.uncertain, true, caseMode);
        assert.equal(env.data.changed, null, caseMode);
      }

      // 2. Corrupted gateway stripping `dryRun` from new-relay preview on chunk 1 -> INVALID_RECEIPT + uncertain=true, ZERO chunk-2 write, DB=0!
      mode = "stripped-dryrun-chunk1";
      reqCount = 0;
      dbCount = 0;
      const rStrip1 = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch61));
      assert.equal(rStrip1.status, 1);
      assert.equal(reqCount, 1, "must NOT proceed to commit chunk 2 after stripped dryRun on chunk 1");
      assert.equal(dbCount, 0);
      const strip1Env = JSON.parse(rStrip1.stdout);
      assert.equal(strip1Env.error.code, "INVALID_RECEIPT");
      assert.equal(strip1Env.data.uncertain, true);
      assert.equal(strip1Env.data.changed, null);
      assert.equal(strip1Env.data.inFlightChunkSize, 60);

      // 3. Corrupted gateway stripping `dryRun` on chunk 2 of dry-run -> INVALID_RECEIPT + uncertain=true, 0 commits!
      mode = "stripped-dryrun-chunk2";
      reqCount = 0;
      const rStrip2 = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch61));
      assert.equal(rStrip2.status, 1);
      assert.equal(reqCount, 2, "must fail on dry-run chunk 2 and NEVER commit");
      const strip2Env = JSON.parse(rStrip2.stdout);
      assert.equal(strip2Env.error.code, "INVALID_RECEIPT");
      assert.equal(strip2Env.data.uncertain, true);
      assert.equal(strip2Env.data.changed, null);

      // 4. Real older relay (f764e860) ignoring dryRun & committing chunk 1 -> resumes from chunk 2 without double-writing (DB=61, count=61)!
      mode = "legacy-relay-commits";
      reqCount = 0;
      dbCount = 0;
      const rLegacy = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch61));
      assert.equal(rLegacy.status, 0, rLegacy.stderr + rLegacy.stdout);
      assert.equal(reqCount, 2, "must commit chunk 1 (legacy fallback) + chunk 2 = 2 requests total");
      assert.equal(dbCount, 61, "exact 61 rows persisted, zero duplicates");
      const legacyEnv = JSON.parse(rLegacy.stdout);
      assert.equal(legacyEnv.data.count, 61);
      assert.equal(legacyEnv.data.chunks, 2);

      // 5. Preview POST transport drop, truncated JSON, and 500/502/503/504 -> uncertain=true, changed=null!
      for (const caseMode of ["preview-drop", "preview-truncated", "preview-500", "preview-502", "preview-503", "preview-504"] as const) {
        mode = caseMode;
        reqCount = 0;
        const r = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch61));
        assert.equal(r.status, 1, `${caseMode} must exit 1`);
        const env = JSON.parse(r.stdout);
        assert.equal(env.data.uncertain, true, `${caseMode} must report uncertain=true`);
        assert.equal(env.data.changed, null, `${caseMode} must report changed=null`);
        assert.equal(env.data.inFlightChunkSize, 60, caseMode);
      }

      // 6. Definite 4xx (403, 422) on preview POST -> uncertain=false, changed=false!
      for (const [caseMode, expectedExit] of [
        ["preview-403", 1],
        ["preview-422", 2],
      ] as const) {
        mode = caseMode;
        reqCount = 0;
        const r = await runCli(["tasks", "batch", "--stdin", "--json"], home, {}, JSON.stringify(batch61));
        assert.equal(r.status, expectedExit, `${caseMode} exit`);
        const env = JSON.parse(r.stdout);
        assert.equal(env.data.uncertain, false, `${caseMode} must report uncertain=false`);
        assert.equal(env.data.changed, false, `${caseMode} must report changed=false`);
      }
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("`hrp agents create` points at split; `hrp ls` points at agents list (ai mode shows Hint/Example)", async () => {
    const d = await fakeDaemon(() => ({ ok: false }));
    try {
      const create = await runCli(["--json", "agents", "create"], d.home);
      assert.equal(create.status, 2);
      assert.deepEqual(JSON.parse(create.stdout).error.didYouMean, ["hrp split"]);
      const ls = await runCli(["ls", "--ai"], d.home);
      assert.equal(ls.status, 2);
      assert.match(ls.stderr, /Use `hrp agents list`/);
      assert.match(ls.stderr, /Example: hrp agents list --json/);
    } finally {
      await d.close();
    }
  });

  test("`hrp split --cwd` and `--pane` fail fast with actionable guidance and spawn nothing", async () => {
    const d = await fakeDaemon(() => ({ ok: false }));
    try {
      const cwd = await runCli(["split", "--panes", "2", "--cwd", "/tmp/x", "--json"], d.home);
      assert.equal(cwd.status, 2);
      assert.match(JSON.parse(cwd.stdout).error.example, /hrp agents send --raw/);
      const typo = await runCli(["split", "--pane", "3", "--json"], d.home);
      assert.equal(typo.status, 2);
      const err = JSON.parse(typo.stdout).error;
      assert.deepEqual(err.didYouMean, ["--panes"]);
      assert.doesNotMatch(err.message, /To specify a positional/);
      assert.equal(d.requests.filter((q) => q.op === "peer").length, 0);
    } finally {
      await d.close();
    }
  });

  test("`hrp agents tell X <4097 chars> --json`: trailing --json is honored and the message is stopped locally", async () => {
    const d = await fakeDaemon(() => ({ ok: true, result: { id: "m1" } }));
    try {
      const r = await runCli(["agents", "tell", "dev1/hc:t2", "x".repeat(4097), "--json"], d.home);
      assert.equal(r.status, 2);
      const env = JSON.parse(r.stdout);
      assert.equal(env.error.code, "MESSAGE_TOO_LONG");
      assert.equal(d.requests.filter((q) => q.op === "peer").length, 0);
      const ok = await runCli(["agents", "tell", "dev1/hc:t2", "hello", "--json"], d.home);
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(JSON.parse(ok.stdout).data.id, "m1");
    } finally {
      await d.close();
    }
  });

  test("image-51 replay: `hrp split --harness codex --wait-ready` reports PANE_NOT_READY + diagnosis instead of ready:true", async () => {
    const d = await fakeDaemon((req, n) => {
      if (req.op === "peer" && req.action === "split") return { ok: true, result: splitReceipt("codex", ["dev1/hc:t3"]) };
      if (req.op === "state") return stateOf([agent("tself", { harness: "antigravity" }), agent("t3", { exitedToShell: (n.state ?? 0) > 1 })]);
      if (req.op === "call") return { ok: true, result: { text: (n.state ?? 0) > 1 ? IMAGE_51_SCREEN : "" } };
      return { ok: false, error: "unexpected" };
    });
    try {
      const r = await runCli(["split", "--panes", "2", "--harness", "codex", "--wait-ready", "--json"], d.home);
      assert.equal(r.status, 1, r.stderr);
      const env = JSON.parse(r.stdout);
      assert.equal(env.error.code, "PANE_NOT_READY");
      assert.match(env.error.hint, /ChatGPT account/);
      assert.equal(env.data.readinessVerified, true);
      assert.equal(env.data.readiness[0].ready, false);
      assert.equal(env.data.readiness[0].status, "exited");
      assert.equal(env.data.readiness[0].diagnosis.kind, "codex_account_routing");
      assert.ok(env.next.includes("hrp agents read dev1/hc:t3 --local --lines 40"));
    } finally {
      await d.close();
    }
  });

  test("`hrp split --prompt <text>` waits for readiness, then delivers the first instruction exactly once", async () => {
    const d = await fakeDaemon((req) => {
      if (req.op === "peer" && req.action === "split") return { ok: true, result: splitReceipt("codex", ["dev1/hc:t4"]) };
      if (req.op === "peer" && req.action === "tell") return { ok: true, result: { id: "msg-1", delivery: "submitted" } };
      if (req.op === "state") return stateOf([agent("tself"), agent("t4")]);
      if (req.op === "call") return { ok: true, result: { text: CODEX_COMPOSER_SCREEN } };
      return { ok: false, error: "unexpected" };
    });
    try {
      const r = await runCli(["split", "--panes", "2", "--harness", "codex", "--prompt", "Read SPEC.md and start step 1", "--json"], d.home);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const env = JSON.parse(r.stdout);
      assert.equal(env.data.readiness[0].status, "ready");
      assert.equal(env.data.readiness[0].readyBy, "composer");
      assert.deepEqual(env.data.aliasedFlags, [{ from: "--prompt", to: "--task" }]);
      assert.deepEqual(env.data.taskDeliveries, [{ target: "dev1/hc:t4", ok: true, id: "msg-1", delivery: "submitted" }]);
      const tells = d.requests.filter((q) => q.op === "peer" && q.action === "tell");
      assert.equal(tells.length, 1);
      assert.equal(tells[0].target, "dev1/hc:t4");
      assert.equal(tells[0].text, "Read SPEC.md and start step 1");
      const splitIdx = d.requests.findIndex((q) => q.action === "split");
      const tellIdx = d.requests.findIndex((q) => q.action === "tell");
      const readsBetween = d.requests.slice(splitIdx, tellIdx).filter((q) => q.op === "call" && q.method === "terminal.read");
      assert.ok(readsBetween.length >= 1, "screen was checked before the task was typed");
    } finally {
      await d.close();
    }
  });

  test("plain `hrp split --harness codex` marks the snapshot unverified and points at `hrp agents wait`", async () => {
    const d = await fakeDaemon((req) =>
      req.op === "peer" && req.action === "split" ? { ok: true, result: splitReceipt("codex", ["dev1/hc:t5"]) } : { ok: false, error: "unexpected" },
    );
    try {
      const r = await runCli(["split", "--panes", "2", "--harness", "codex", "--json"], d.home);
      assert.equal(r.status, 0, r.stderr);
      const env = JSON.parse(r.stdout);
      assert.equal(env.data.readinessVerified, false);
      assert.ok(env.next.includes("hrp agents wait dev1/hc:t5"));
      assert.equal(d.requests.filter((q) => q.op === "state").length, 0, "no polling without --wait-ready");
    } finally {
      await d.close();
    }
  });

  test("`hrp agents wait` blocks through `working` and returns when the peer goes idle (replaces herdr-core wait)", async () => {
    const d = await fakeDaemon((req, n) =>
      req.op === "state" ? stateOf([agent("t6", { status: (n.state ?? 0) < 3 ? "working" : "idle", sessionKey: "codex:s6" })]) : { ok: false },
    );
    try {
      const r = await runCli(["agents", "wait", "workstation/t6", "--timeout", "20", "--json"], d.home);
      assert.equal(r.status, 0, r.stderr);
      const env = JSON.parse(r.stdout);
      assert.equal(env.data.outcome, "idle");
      assert.equal(env.data.sawWorking, true);
      assert.equal(env.data.target, "dev1/hc:t6");
      assert.match(env.next[0], /^hrp agents read thread:/);
    } finally {
      await d.close();
    }
  });

  test("`hrp agents wait` reports an exited peer with exit 1 and recovery steps", async () => {
    const d = await fakeDaemon((req) => (req.op === "state" ? stateOf([agent("t7", { exitedToShell: true })]) : { ok: false }));
    try {
      const r = await runCli(["agents", "wait", "dev1/hc:t7", "--json"], d.home);
      assert.equal(r.status, 1);
      const env = JSON.parse(r.stdout);
      assert.equal(env.error.code, "AGENT_EXITED");
      assert.ok(env.next.includes("hrp agents read dev1/hc:t7 --local --lines 40"));
    } finally {
      await d.close();
    }
  });

  test("bare local `hrp agents read` keeps the Windows/v0.3.14 `hc read` contract; `--local` reads through hostd", async () => {
    const d = await fakeDaemon((req) => {
      if (req.op === "state") return stateOf([agent("t8")]);
      if (req.op === "call" && req.method === "terminal.read") return { ok: true, result: { text: "codex output line" } };
      return { ok: false, error: "unexpected" };
    });
    try {
      const bare = await runCli(["agents", "read", "workstation/t8", "--json"], d.home);
      assert.equal(bare.status, 1);
      const bareEnv = JSON.parse(bare.stdout);
      assert.equal(bareEnv.error.code, "local_target");
      assert.match(bareEnv.error.message, /that is this computer/);
      assert.ok(bareEnv.next.includes("hc read t8"));
      assert.ok(bareEnv.next.some((s: string) => s.includes("--local")));

      const r = await runCli(["agents", "read", "workstation/t8", "--local", "--lines", "20"], d.home);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /codex output line/);
      const call = d.requests.find((q) => q.op === "call");
      assert.deepEqual(call.params, { agent: "dev1/hc:t8", lines: 20 });
      assert.equal(call.to, "dev1");
    } finally {
      await d.close();
    }
  });

  test("closing the read end of a pipe early does not crash with an unhandled EPIPE", async () => {
    const home = mkdtempSync(join(tmpdir(), "hrp-ai-dx-epipe-"));
    try {
      const r = await new Promise<{ stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, "--json", "help"], { env: { ...process.env, HERDR_POCKET_HOME: home } });
        child.stdout.destroy();
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
        child.on("error", reject);
        child.on("close", () => resolve({ stderr }));
      });
      assert.doesNotMatch(r.stderr, /Unhandled 'error' event|EPIPE/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
