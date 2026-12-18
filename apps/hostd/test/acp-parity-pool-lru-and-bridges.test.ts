import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  ACP_DEFAULT_LIMITS,
  ACP_HARNESSES,
  AcpAssistantRunner,
  loadAcpSavedSessions,
  persistAcpSavedSessions,
  resolveAssistantHome,
  type AcpHarnessConfig,
  type AcpPromptRequest,
  type AcpRunnerDeps,
} from "../src/acpAssistantRunner.ts";

const PEER = String.raw`
const { createInterface } = require("node:readline");
const [name, behavior] = process.argv.slice(1);
const lines = createInterface({ input: process.stdin });
let sessionId, turn, count = 0;
const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...pkt }) + "\n");
const ok = (id, result = {}) => write({ id, result });
const fail = (id, code, message) => write({ id, error: { code, message } });
const audit = (obj) => process.stderr.write(JSON.stringify(obj) + "\n");
const update = (u) => write({ method: "session/update", params: { sessionId, update: u } });

lines.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  audit(frame);
  const { id, method, params: p, result } = frame;
  if (!method) {
    if (id === "perm-1") {
      if (result?.outcome?.outcome === "selected") {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "interactive:" + result.outcome.optionId } });
        ok(turn, { stopReason: "end_turn" });
      } else {
        ok(turn, { stopReason: "cancelled" });
      }
      turn = undefined;
    }
    return;
  }
  if (method === "initialize") {
    if (behavior === "slow-probe") {
      return setTimeout(() => ok(id, {
        protocolVersion: 1,
        agentInfo: { name, version: "1.0.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, delete: {} } },
      }), 140);
    }
    if (behavior === "hang-probe") return;
    if (behavior === "auth-probe") return fail(id, -32000, "AUTH_REQUIRED");
    if (behavior === "error-probe") return fail(id, -32000, "unexpected crash");
    if (behavior === "flaky-probe") {
      if (process.env.FLAKY_FAIL === "1") return fail(id, -32000, "temporary boom");
      return ok(id, {
        protocolVersion: 1,
        agentInfo: { name, version: "2.0.0" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, delete: {} } },
      });
    }
    return ok(id, {
      protocolVersion: 1,
      agentInfo: { name, version: "1.0.0" },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: behavior === "vision" },
        sessionCapabilities: { resume: {}, close: {}, delete: {} },
      },
    });
  }
  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    sessionId = p.sessionId || (name + "-s-" + process.pid);
    return ok(id, {
      sessionId,
      models: { currentModelId: "default", availableModels: [{ modelId: "default", name: "Default" }] },
    });
  }
  if (method === "session/delete" || method === "session/close") return ok(id);
  if (method === "session/cancel") {
    if (turn) {
      ok(turn, { stopReason: "cancelled" });
      turn = undefined;
    }
    return;
  }
  if (method === "session/prompt") {
    turn = id;
    count++;
    const blocks = Array.isArray(p.prompt) ? p.prompt : [];
    const lastText = blocks.filter((b) => b.type === "text").map((b) => b.text).at(-1) || "";
    if (lastText === "hang-turn") return;
    if (lastText === "ask-exec") {
      return write({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "exec-1", kind: "execute", title: "Run build" },
          options: [
            { kind: "allow_once", optionId: "once-ok" },
            { kind: "reject_once", optionId: "once-no" },
          ],
        },
      });
    }
    if (lastText === "check-image") {
      const imgCount = blocks.filter((b) => b.type === "image" && b.mimeType === "image/png" && b.data).length;
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "images:" + imgCount } });
      ok(turn, { stopReason: "end_turn" });
      turn = undefined;
      return;
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: name + ":" + lastText + ":" + count } });
    ok(turn, { stopReason: "end_turn" });
    turn = undefined;
    return;
  }
  return fail(id, -32601, "Method not found");
});
`;

function makeHarness(id: string, behavior = "normal"): AcpHarnessConfig {
  return { id, label: id.toUpperCase(), command: process.execPath, args: ["-e", PEER, "--", id, behavior] };
}

function makeFixture(harnesses: AcpHarnessConfig[], overrides: AcpRunnerDeps = {}) {
  const live = new Set<ChildProcessWithoutNullStreams>();
  const spawned: string[] = [];
  const audits: Array<{ harness: string; frame: Record<string, unknown> }> = [];
  let peakProcs = 0;

  const runner = new AcpAssistantRunner({
    harnesses,
    spawn: (cmd, args, options) => {
      assert.equal(cmd, process.execPath);
      const harnessName = String(args[3] ?? "");
      spawned.push(harnessName);
      const child = spawn(cmd, args, options);
      live.add(child);
      peakProcs = Math.max(peakProcs, live.size);
      let rem = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (rem + chunk).split("\n");
        rem = lines.pop()!;
        for (const l of lines) {
          if (l.trim()) audits.push({ harness: harnessName, frame: JSON.parse(l) as Record<string, unknown> });
        }
      });
      child.once("close", () => live.delete(child));
      return child;
    },
    ...overrides,
  });

  const run = (opts: Partial<AcpPromptRequest>) =>
    runner.runPromptWithFallback({
      harness: harnesses[0]!.id,
      sessionKey: "chat",
      prompt: "hi",
      ...opts,
    });

  return { runner, run, spawned, audits, live, peakProcs: () => peakProcs };
}

function writeFakeCli(dir: string, name: string, body: string): string {
  const jsPath = join(dir, `${name}.mjs`);
  writeFileSync(jsPath, body, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/usr/bin/env node\nimport ${JSON.stringify(jsPath)};\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("ACP parity: isolated probe pool, spawn-time timeout, true LRU, status fidelity, persistence & bridges", () => {
  test("14-harness discovery storm does NOT evict or starve active warm chat sessions and starts timeout at spawn time", async () => {
    const warmHarness = makeHarness("warm-chat", "normal");
    const probeHarnesses = Array.from({ length: 14 }, (_, i) => makeHarness(`h${i}`, "slow-probe"));
    const allHarnesses = [warmHarness, ...probeHarnesses];

    const f = makeFixture(allHarnesses, {
      limits: {
        maxSessions: 2,
        maxProbeConcurrency: 3,
        probeTimeoutMs: 260,
        rpcTimeoutMs: 260,
        idleMs: 60_000,
      },
    });

    try {
      // Warm up 2 live chat sessions inside the maxSessions=2 pool
      const c1 = await f.run({ harness: "warm-chat", sessionKey: "chat-a", prompt: "turn1" });
      const c2 = await f.run({ harness: "warm-chat", sessionKey: "chat-b", prompt: "turn1" });
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
      const initialChatSpawns = f.spawned.filter((s) => s === "warm-chat").length;
      assert.equal(initialChatSpawns, 2);

      // Run a 15-harness discovery storm (warm-chat + 14 slow probes) concurrently with a warm chat turn.
      // 14 probes x 140ms / 3 concurrency = ~700ms wall time, which would time out ALL late
      // probes if timeout started at queue time instead of spawn time!
      const [discovered, liveTurnA] = await Promise.all([
        f.runner.discoverAcpHarnesses(),
        f.run({ harness: "warm-chat", sessionKey: "chat-a", prompt: "turn2" }),
      ]);
      const liveTurnB = await f.run({ harness: "warm-chat", sessionKey: "chat-b", prompt: "turn2" });

      assert.equal(liveTurnA.ok, true);
      assert.equal(liveTurnA.sessionId, c1.sessionId, "discovery storm must NOT evict warm chat-a session");
      assert.equal(liveTurnA.text, "warm-chat:turn2:2", "warm chat-a must continue on same live process");
      assert.equal(liveTurnB.ok, true);
      assert.equal(liveTurnB.sessionId, c2.sessionId, "discovery storm must NOT evict warm chat-b session");
      assert.equal(liveTurnB.text, "warm-chat:turn2:2", "warm chat-b must continue on same live process");
      assert.equal(
        f.spawned.filter((s) => s === "warm-chat").length,
        initialChatSpawns + 1,
        "only the 1 isolated discovery probe of warm-chat may spawn; neither warm chat session may respawn",
      );

      const probeResults = discovered.filter((d) => d.id.startsWith("h"));
      assert.equal(probeResults.length, 14);
      const availableCount = probeResults.filter((d) => d.available && d.probeStatus === "installed").length;
      assert.equal(
        availableCount,
        14,
        `expected all 14 slow probes to succeed with spawn-time 260ms timeout, got ${availableCount}/14: ${JSON.stringify(
          probeResults.map((r) => [r.id, r.available, r.probeStatus, r.probeError]),
        )}`,
      );
      assert.ok(
        ACP_DEFAULT_LIMITS.maxProbeConcurrency >= 2,
        "ACP_DEFAULT_LIMITS must define bounded maxProbeConcurrency separate from maxSessions",
      );
    } finally {
      await f.runner.close();
      assert.equal(f.live.size, 0);
    }
  });

  test("probe distinguishes installed / missing_binary / auth_required / timeout / error and does NOT cache transient failures for 60s", async () => {
    let clock = 1_760_000_000_000;
    const savedFlaky = process.env.FLAKY_FAIL;
    process.env.FLAKY_FAIL = "1";
    const f = makeFixture(
      [
        makeHarness("ok-cli", "normal"),
        makeHarness("auth-cli", "auth-probe"),
        makeHarness("hang-cli", "hang-probe"),
        makeHarness("err-cli", "error-probe"),
        makeHarness("flaky-cli", "flaky-probe"),
      ],
      {
        now: () => clock,
        limits: { probeTimeoutMs: 120, rpcTimeoutMs: 120, failedProbeTtlMs: 60_000, transientProbeTtlMs: 0 },
      },
    );

    try {
      const first = await f.runner.discoverAcpHarnesses();
      const byId = new Map(first.map((h) => [h.id, h]));

      assert.equal(byId.get("ok-cli")?.probeStatus, "installed");
      assert.equal(byId.get("ok-cli")?.available, true);

      assert.equal(byId.get("auth-cli")?.probeStatus, "auth_required");
      assert.equal(byId.get("auth-cli")?.authRequired, true);
      assert.equal(byId.get("auth-cli")?.probeError, "auth_required");

      assert.equal(byId.get("hang-cli")?.probeStatus, "timeout");
      assert.equal(byId.get("hang-cli")?.probeError, "timeout");
      assert.equal(byId.get("hang-cli")?.available, false);

      assert.equal(byId.get("err-cli")?.probeStatus, "error");
      assert.equal(byId.get("err-cli")?.available, false);

      assert.equal(byId.get("flaky-cli")?.probeStatus, "error");
      assert.equal(byId.get("flaky-cli")?.available, false);

      // Flip flaky-cli back to healthy WITHOUT advancing clock or passing refresh=true:
      // transient failure must NOT have been cached for 60s!
      process.env.FLAKY_FAIL = "0";
      const retried = await f.runner.probeHarness("flaky-cli");
      assert.equal(retried?.available, true, "transient probe error must not be poisoned into the 60s cache");
      assert.equal(retried?.probeStatus, "installed");

      // Missing binary check (no custom spawn) reports missing_binary cleanly
      const missingRunner = new AcpAssistantRunner({
        harnesses: [{ id: "nope", label: "Nope", command: "definitely-not-installed-xyz-12345" }],
      });
      try {
        const missing = await missingRunner.probeHarness("nope");
        assert.equal(missing?.available, false);
        assert.equal(missing?.probeStatus, "missing_binary");
        assert.equal(missing?.probeError, "harness_unavailable");
      } finally {
        await missingRunner.close();
      }
    } finally {
      if (savedFlaky === undefined) delete process.env.FLAKY_FAIL;
      else process.env.FLAKY_FAIL = savedFlaky;
      await f.runner.close();
      assert.equal(f.live.size, 0);
    }
  });

  test("idle warm session eviction uses true LRU (not FIFO)", async () => {
    const f = makeFixture([makeHarness("lru", "normal")], {
      limits: { maxSessions: 2, idleMs: 60_000 },
    });
    try {
      const a1 = await f.run({ sessionKey: "A", prompt: "1" });
      const b1 = await f.run({ sessionKey: "B", prompt: "1" });
      assert.ok(a1.ok && b1.ok);

      // Touch A so B becomes the least-recently-used idle session!
      const a2 = await f.run({ sessionKey: "A", prompt: "2" });
      assert.ok(a2.ok && a2.sessionId === a1.sessionId);

      // Open C -> must evict B (LRU), NOT A (FIFO)!
      const c1 = await f.run({ sessionKey: "C", prompt: "1" });
      assert.ok(c1.ok);

      const spawnsBefore = f.spawned.length;
      const a3 = await f.run({ sessionKey: "A", prompt: "3" });
      assert.ok(a3.ok);
      assert.equal(f.spawned.length, spawnsBefore, "A (MRU) must stay warm; B (LRU) should have been evicted");
      assert.equal(a3.text, "lru:3:3");
    } finally {
      await f.runner.close();
      assert.equal(f.live.size, 0);
    }
  });

  test("snapshotSessions persist/restore survives runner restart and queued cancel(sessionKey) cancels waiting turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-persist-"));
    const stateFile = join(dir, "acp-sessions.json");
    const h = makeHarness("persist", "normal");

    try {
      const f1 = makeFixture([h]);
      const r1 = await f1.run({ sessionKey: "main", cwd: dir, prompt: "hello" });
      assert.ok(r1.ok);
      persistAcpSavedSessions(stateFile, f1.runner.snapshotSessions());
      assert.equal(existsSync(stateFile), true);
      await f1.runner.close();

      const loaded = loadAcpSavedSessions(stateFile);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.sessionId, r1.sessionId);

      const f2 = makeFixture([h]);
      const restoredCount = f2.runner.restoreSessions(loaded);
      assert.equal(restoredCount, 1);
      const r2 = await f2.run({ sessionKey: "main", cwd: dir, prompt: "after-restart" });
      assert.ok(r2.ok);
      assert.equal(r2.sessionId, r1.sessionId, "restored session ID must be reloaded across restart");
      assert.ok(
        f2.audits.some((a) => a.frame.method === "session/load"),
        "restored session must invoke session/load instead of session/new",
      );

      // Verify cancel(sessionKey) cancels a queued turn sitting behind a busy turn in the same slot
      const blocker = f2.run({ sessionKey: "main", cwd: dir, prompt: "hang-turn" });
      await delay(25);
      const queued = f2.run({ sessionKey: "main", cwd: dir, prompt: "never-run" });
      assert.equal(f2.runner.cancel("main"), true);
      const [bRes, qRes] = await Promise.all([blocker, queued]);
      assert.equal(bRes.ok, false);
      assert.equal(qRes.ok, false);
      assert.equal(qRes.ok ? "" : qRes.reason, "cancelled");
      await f2.runner.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("antigravity resolves agy acp, dsh resolves --profile acp, and resolveAssistantHome avoids raw homedir", () => {
    const agy = ACP_HARNESSES.find((h) => h.id === "antigravity");
    assert.ok(agy, "antigravity harness must exist");
    assert.equal(agy.command, "agy", "antigravity must align with acpCatalog cmdHint 'agy'");
    assert.deepEqual(agy.args, ["acp"]);
    assert.ok(agy.alternates?.some((a) => a.command === "antigravity-acp"));

    const dsh = ACP_HARNESSES.find((h) => h.id === "dsh");
    assert.ok(dsh, "dsh harness must exist");
    assert.deepEqual(dsh.args, ["--profile", "acp"]);

    const customHome = join(tmpdir(), "hp-custom-assistant-home-test");
    const resolved = resolveAssistantHome({ HERDR_POCKET_ASSISTANT_HOME: customHome });
    assert.equal(resolved, customHome);
  });

  test("built-in bridges: claude sends --include-partial-messages, pi isolates sessions without --continue, codex attaches images via -i", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-bridge-fixes-"));
    const argsLogFile = join(dir, "args.jsonl");

    writeFakeCli(
      dir,
      "claude",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.330"); process.exit(0); }
      appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify({ cli: "claude", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "stream_event", session_id: "c1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "delta-1 " } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "stream_event", session_id: "c1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "delta-2" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "c1", result: "delta-1 delta-2" }) + "\\n");
      `,
    );

    writeFakeCli(
      dir,
      "pi",
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("0.62.0"); process.exit(0); }
      appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify({ cli: "pi", args }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi-isolated" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
      `,
    );

    writeFakeCli(
      dir,
      "codex",
      `
      import { appendFileSync, existsSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("0.118.0"); process.exit(0); }
      const imgIdx = args.indexOf("-i");
      const imgPath = imgIdx >= 0 ? args[imgIdx + 1] : null;
      appendFileSync(${JSON.stringify(argsLogFile)}, JSON.stringify({ cli: "codex", args, imgExists: imgPath ? existsSync(imgPath) : false, imgPath }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "t-img-1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "saw-image:" + (imgPath && existsSync(imgPath) ? "yes" : "no") } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir },
      harnesses: ACP_HARNESSES.filter((h) => ["claude", "codex", "pi"].includes(h.id)),
    });

    try {
      const deltas: string[] = [];
      const cr = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "c-sess",
        cwd: dir,
        prompt: "stream test",
        onDelta: (d) => deltas.push(d),
      });
      assert.equal(cr.ok, true);
      assert.deepEqual(deltas, ["delta-1 ", "delta-2"]);

      // Two turns on two distinct Pi sessions must NEVER pass --continue and must have distinct --session-id
      const pr1 = await runner.runPromptWithFallback({ harness: "pi", sessionKey: "pi-a", cwd: dir, prompt: "t1" });
      const pr2 = await runner.runPromptWithFallback({ harness: "pi", sessionKey: "pi-a", cwd: dir, prompt: "t2" });
      const pr3 = await runner.runPromptWithFallback({ harness: "pi", sessionKey: "pi-b", cwd: dir, prompt: "t1" });
      assert.ok(pr1.ok && pr2.ok && pr3.ok);

      // Codex receives real image block written to temp file and cleaned up after exit
      const imgData = Buffer.from("fake-png-bytes").toString("base64");
      const xr = await runner.runPromptWithFallback({
        harness: "codex",
        sessionKey: "codex-img",
        cwd: dir,
        prompt: "what is in this screenshot?",
        images: [{ mimeType: "image/png", data: imgData }],
      });
      assert.equal(xr.ok, true);
      assert.equal(xr.text, "saw-image:yes");

      const logs = readFileSync(argsLogFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { cli: string; args: string[]; imgExists?: boolean; imgPath?: string | null });

      const claudeLog = logs.find((l) => l.cli === "claude")!;
      assert.ok(
        claudeLog.args.includes("--include-partial-messages"),
        `claude bridge must pass --include-partial-messages, got: ${claudeLog.args.join(" ")}`,
      );

      const piLogs = logs.filter((l) => l.cli === "pi");
      assert.equal(piLogs.length, 3);
      for (const pl of piLogs) {
        assert.ok(!pl.args.includes("--continue"), `pi bridge must NEVER pass blind --continue: ${pl.args.join(" ")}`);
        assert.ok(!pl.args.includes("-c"), `pi bridge must NEVER pass blind -c: ${pl.args.join(" ")}`);
        assert.ok(pl.args.includes("--session-id"), `pi bridge must pass --session-id: ${pl.args.join(" ")}`);
        assert.ok(pl.args.includes("--session-dir"), `pi bridge must pass --session-dir: ${pl.args.join(" ")}`);
      }
      const piSid = (pl: { args: string[] }) => pl.args[pl.args.indexOf("--session-id") + 1];
      assert.equal(piSid(piLogs[0]!), piSid(piLogs[1]!), "same pi session must reuse its own --session-id");
      assert.notEqual(piSid(piLogs[0]!), piSid(piLogs[2]!), "separate pi sessions must NOT share --session-id");

      const codexLog = logs.find((l) => l.cli === "codex")!;
      assert.equal(codexLog.imgExists, true, "codex temp image must exist while CLI runs");
      assert.ok(codexLog.imgPath);
      assert.equal(existsSync(codexLog.imgPath!), false, "codex temp image must be deleted after turn closes");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("claude-cli bridge never duplicates streamed thinking or text across stream_event -> assistant -> result and preserves subsequent message_start text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-claude-dedup-"));
    writeFakeCli(
      dir,
      "claude",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("2.1.330"); process.exit(0); }
      const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      // Message 1: streamed thinking + streamed text + finalized assistant block + result
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "message_start", message: { id: "msg_1" } } });
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step 1 " } } });
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "plan." } } });
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "world." } } });
      emit({
        type: "assistant",
        session_id: "c-dedup-1",
        message: {
          id: "msg_1",
          content: [
            { type: "thinking", thinking: "Step 1 plan." },
            { type: "tool_use", id: "tu_1", name: "Read" },
            { type: "text", text: "Hello world." },
          ],
        },
      });
      // Message 2 after tool_use: message_start resets per-message flags so non-delta assistant text still emits once
      emit({ type: "stream_event", session_id: "c-dedup-1", event: { type: "message_start", message: { id: "msg_2" } } });
      emit({
        type: "assistant",
        session_id: "c-dedup-1",
        message: {
          id: "msg_2",
          content: [
            { type: "thinking", thinking: "Step 2 check." },
            { type: "text", text: " Done!" },
          ],
        },
      });
      emit({ type: "result", subtype: "success", session_id: "c-dedup-1", result: "Hello world. Done!" });
      `,
    );

    const runner = new AcpAssistantRunner({
      env: { PATH: dir, HOME: dir },
      harnesses: ACP_HARNESSES.filter((h) => h.id === "claude"),
    });
    try {
      const thoughts: string[] = [];
      const deltas: string[] = [];
      const res = await runner.runPromptWithFallback({
        harness: "claude",
        sessionKey: "c-dedup",
        cwd: dir,
        prompt: "dedup check",
        onReasoning: (t) => thoughts.push(t),
        onDelta: (d) => deltas.push(d),
      });
      assert.equal(res.ok, true);
      assert.equal(thoughts.join(""), "Step 1 plan.Step 2 check.", "thinking must not be duplicated between stream_event and assistant");
      assert.equal(deltas.join(""), "Hello world. Done!", "text must not be duplicated and msg_2 non-delta text must still emit");
      assert.equal(res.text, "Hello world. Done!");
    } finally {
      await runner.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("interactive onPermissionRequest approves execute request without killing the turn, and vision peer receives native image blocks", async () => {
    const f = makeFixture([makeHarness("vision", "vision")]);
    try {
      const seenTools: string[] = [];
      const pr = await f.run({
        sessionKey: "perm-live",
        permissionMode: "ask",
        prompt: "ask-exec",
        onPermissionRequest: async ({ tool, options }) => {
          seenTools.push(tool.title ?? "");
          return { outcome: "selected", optionId: options[0]!.optionId };
        },
      });
      assert.equal(pr.ok, true, `expected interactive permission approval to keep turn alive, got ${JSON.stringify(pr)}`);
      assert.equal(pr.text, "interactive:once-ok");
      assert.deepEqual(seenTools, ["Run build"]);

      const ir = await f.run({
        sessionKey: "img-live",
        prompt: "check-image",
        images: [{ mimeType: "image/png", data: Buffer.from("png").toString("base64") }],
      });
      assert.equal(ir.ok, true);
      assert.equal(ir.text, "images:1");
    } finally {
      await f.runner.close();
      assert.equal(f.live.size, 0);
    }
  });
});
