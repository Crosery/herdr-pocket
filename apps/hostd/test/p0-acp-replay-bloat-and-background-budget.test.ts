import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import {
  ACP_BACKGROUND_SESSION_HANDOFF_MAX_BYTES,
  ACP_BACKGROUND_SESSION_HANDOFF_MAX_TURNS,
  ACP_SESSION_HANDOFF_MAX_BYTES,
  ACP_SESSION_HANDOFF_MAX_TURNS,
  AcpAssistantRunner,
  resolveAcpSessionBudget,
  type AcpSavedSession,
} from "../src/acpAssistantRunner.ts";

const FAKE_REPLAY_PEER = String.raw`
const { createInterface } = require('node:readline');
const lines = createInterface({ input: process.stdin });
const replayBytes = Number(process.env.HP_TEST_REPLAY_BYTES || '0');
let sessionId = '';
let seq = 0;
const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...pkt }) + '\n');
const audit = (obj) => process.stderr.write(JSON.stringify(obj) + '\n');

lines.on('line', (line) => {
  const frame = JSON.parse(line);
  audit({ method: frame.method, sessionId: frame.params && frame.params.sessionId });
  const { id, method, params: p } = frame;
  if (method === 'initialize') {
    return write({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'replay-peer', version: '1.0.0' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
  }
  if (method === 'session/load') {
    sessionId = p.sessionId;
    if (replayBytes > 0) {
      const chunks = 4;
      const perChunk = Math.ceil(replayBytes / chunks);
      for (let i = 0; i < chunks; i += 1) {
        write({
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'x'.repeat(perChunk) },
            },
          },
        });
      }
    }
    return write({ id, result: { sessionId, models: { currentModelId: 'default', availableModels: [] } } });
  }
  if (method === 'session/new') {
    seq += 1;
    sessionId = 'fresh-' + process.pid + '-' + seq;
    return write({ id, result: { sessionId, models: { currentModelId: 'default', availableModels: [] } } });
  }
  if (method === 'session/prompt') {
    write({
      method: 'session/update',
      params: {
        sessionId,
        _meta: p._meta,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + sessionId } },
      },
    });
    return write({ id, result: { stopReason: 'end_turn' } });
  }
  return write({ id, result: {} });
});
`;

function createReplayRunner(
  t: TestContext,
  opts: {
    replayBytes: number;
    sessions?: AcpSavedSession[];
    onSessionsChange?: (sessions: AcpSavedSession[]) => void;
  },
) {
  const methods: string[] = [];
  const children = new Set<ChildProcessWithoutNullStreams>();
  const runner = new AcpAssistantRunner({
    harnesses: [
      { id: "omp", label: "OMP", command: process.execPath, args: ["-e", FAKE_REPLAY_PEER, "--"] },
    ],
    sessions: opts.sessions,
    onSessionsChange: opts.onSessionsChange,
    env: { ...process.env, HP_TEST_REPLAY_BYTES: String(opts.replayBytes) },
    limits: { rpcTimeoutMs: 2_000, firstTokenTimeoutMs: 2_000, timeoutMs: 4_000 },
    spawn: (cmd, args, spawnOpts) => {
      const child = spawn(cmd, args, spawnOpts);
      children.add(child);
      child.on("exit", () => children.delete(child));
      let errBuf = "";
      child.stderr.on("data", (chunk: Buffer) => {
        errBuf += chunk.toString("utf8");
        for (let idx = errBuf.indexOf("\n"); idx >= 0; idx = errBuf.indexOf("\n")) {
          const line = errBuf.slice(0, idx).trim();
          errBuf = errBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { method?: string };
            if (parsed.method) methods.push(parsed.method);
          } catch {
            // ignore non-JSON stderr
          }
        }
      });
      return child;
    },
  });
  t.after(async () => {
    await runner.close();
    for (const c of children) {
      try {
        c.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  });
  return { runner, methods };
}

describe("Track 10D-3: ACP session/load replay telemetry and tight background woken/sub budgets", () => {
  test("resolveAcpSessionBudget enforces 512 KiB/100 turns for main and 128 KiB/16 turns for woken/sub", () => {
    const main = resolveAcpSessionBudget("assistant:main");
    assert.equal(main.maxBytes, ACP_SESSION_HANDOFF_MAX_BYTES);
    assert.equal(main.maxTurns, ACP_SESSION_HANDOFF_MAX_TURNS);

    const woken = resolveAcpSessionBudget("assistant:woken");
    assert.equal(woken.maxBytes, ACP_BACKGROUND_SESSION_HANDOFF_MAX_BYTES);
    assert.equal(woken.maxTurns, ACP_BACKGROUND_SESSION_HANDOFF_MAX_TURNS);

    const sub = resolveAcpSessionBudget("assistant:sub");
    assert.equal(sub.maxBytes, ACP_BACKGROUND_SESSION_HANDOFF_MAX_BYTES);
    assert.equal(sub.maxTurns, ACP_BACKGROUND_SESSION_HANDOFF_MAX_TURNS);
  });

  test("legacy persisted session without approxBytes that replays > budget during session/load is immediately rotated to session/new", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "hp-10d-replay-woken-"));
    let persisted: AcpSavedSession[] = [
      {
        cwd,
        harness: "omp",
        sessionKey: "assistant:woken",
        sessionId: "legacy-zombie-woken-id",
      },
    ];
    const { runner, methods } = createReplayRunner(t, {
      replayBytes: 160 * 1024, // Exceeds 128 KiB background budget
      sessions: persisted,
      onSessionsChange: (next) => {
        persisted = next;
      },
    });
    // Register temp-dir removal AFTER createReplayRunner's runner.stop() hook (FIFO) so Windows never hits EPERM on active child cwd.
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

    const res = await runner.runPromptWithFallback({
      harness: "omp",
      cwd,
      sessionKey: "assistant:woken",
      prompt: "后台检查",
    });
    assert.equal(res.ok, true);
    assert.equal(res.sessionRotated, true, "bloated legacy session must rotate immediately");
    assert.equal(res.sessionRotationReason, "session_budget_exceeded");
    assert.notEqual(res.sessionId, "legacy-zombie-woken-id");
    assert.ok(methods.includes("session/load"), "should inspect legacy session via session/load first");
    assert.ok(methods.includes("session/new"), "must rotate to clean session/new before prompting");
    const saved = persisted.find((s) => s.sessionKey === "assistant:woken");
    assert.ok(saved && saved.sessionId === res.sessionId);
    assert.ok((saved?.approxBytes ?? 0) < 16 * 1024, "fresh session should start with tiny byte count");
  });

  test("assistant:woken proactively rotates once turnCount hits 16 without waiting for 100 turns", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "hp-10d-turns-woken-"));
    const { runner, methods } = createReplayRunner(t, {
      replayBytes: 1024,
      sessions: [
        {
          cwd,
          harness: "omp",
          sessionKey: "assistant:woken",
          sessionId: "old-woken-16",
          approxBytes: 4096,
          turnCount: 16,
        },
      ],
    });
    // Register temp-dir removal AFTER createReplayRunner's runner.stop() hook (FIFO) so Windows never hits EPERM on active child cwd.
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));

    const res = await runner.runPromptWithFallback({
      harness: "omp",
      cwd,
      sessionKey: "assistant:woken",
      prompt: "第 17 次后台巡检",
    });
    assert.equal(res.ok, true);
    assert.equal(res.sessionRotated, true);
    assert.equal(res.sessionRotationReason, "session_budget_exceeded");
    assert.ok(!methods.includes("session/load"), "pre-check must skip session/load completely once turnCount >= 16");
    assert.ok(methods.includes("session/new"));
  });
});
