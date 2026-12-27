/**
 * Regression suite for ACP error classification (`data.details`) and fallback-chain resilience:
 * 1. `rpcFailure()` classifies structured `error.data.details` on non-restoring methods
 *    (`session/prompt`, `session/set_config_option`) without leaking raw upstream error text.
 * 2. When a primary candidate fails with a retryable reason (e.g. `rate_limit`), a broken
 *    secondary fallback returning opaque `rpc_error` or `protocol_error` never aborts later
 *    healthy backups, never hides the primary failure reason, and never suppresses relay fallback.
 * 3. Primary-level `rpc_error` and fallback `permission_required` retain strict non-retry contracts.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { AcpAssistantRunner, type AcpHarnessConfig } from "../src/acpAssistantRunner.ts";
import { rpcFailure } from "../src/acpRecovery.ts";

const FAKE_PEER_SCRIPT = String.raw`
const { createInterface } = require('node:readline');
const [name, mode] = process.argv.slice(1);
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
let sid = 'sess-' + name;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) return;
  if (msg.method === 'initialize') {
    if (mode === 'bad-protocol') return send({ id: msg.id, result: { protocolVersion: 999 } });
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  }
  if (msg.method === 'session/new') {
    return send({ id: msg.id, result: { sessionId: sid } });
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    if (mode === 'omp-unknown-model') {
      return send({
        id: msg.id,
        error: { code: -32603, message: 'Internal error', data: { details: 'Unknown ACP model: demo/model-x' } },
      });
    }
    return send({ id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    if (mode === 'rate-limit') {
      return send({
        id: msg.id,
        error: { code: -32003, message: 'Quota exceeded: 429 limit reached', data: { statusCode: 429, details: '429 limit reached' } },
      });
    }
    if (mode === 'omp-no-login') {
      return send({
        id: msg.id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: { details: 'No model selected.\n\nUse /login, set an API key environment variable, or create /workspace/demo/agent.db' },
        },
      });
    }
    if (mode === 'opaque-rpc-error') {
      return send({
        id: msg.id,
        error: { code: -32603, message: 'Internal error', data: { details: 'unclassified adapter crash' } },
      });
    }
    if (mode === 'permission') {
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-1', kind: 'bash', title: 'Run shell command', rawInput: { command: 'rm -rf /tmp/demo' } },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
        },
      });
      return;
    }
    send({
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok-from-' + name } } },
    });
    return send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

function makeHarness(id: string, mode: string): AcpHarnessConfig {
  return { id, label: id, command: process.execPath, args: ["-e", FAKE_PEER_SCRIPT, id, mode] };
}

function makeRunner(t: TestContext, harnesses: AcpHarnessConfig[]) {
  const cwd = mkdtempSync(join(os.tmpdir(), "hp-acp-fallback-"));
  const runner = new AcpAssistantRunner({
    harnesses,
    spawn: (cmd, args, opts) => spawn(cmd, args, opts) as ChildProcessWithoutNullStreams,
  });
  t.after(async () => {
    await runner.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { runner, cwd };
}

describe("ACP rpcFailure data.details classification", () => {
  test("classifies non-restoring data.details without leaking raw upstream text", () => {
    const noLogin = rpcFailure(
      {
        code: -32603,
        message: "Internal error",
        data: { details: "No model selected.\n\nUse /login, set an API key environment variable, or create /workspace/demo/agent.db" },
      },
      "session/prompt",
    );
    assert.equal(noLogin.reason, "auth_required");
    assert.equal(noLogin.message, "auth_required");

    const unknownAcpModel = rpcFailure(
      {
        code: -32603,
        message: "Internal error",
        data: { details: "Unknown ACP model: demo/gemini-x" },
      },
      "session/set_config_option",
    );
    assert.equal(unknownAcpModel.reason, "model_unavailable");
    assert.equal(unknownAcpModel.message, "model_unavailable");

    const noModelOnly = rpcFailure(
      {
        code: -32603,
        message: "Internal error",
        data: { details: "No model selected." },
      },
      "session/prompt",
    );
    assert.equal(noModelOnly.reason, "model_unavailable");

    const quotaDetails = rpcFailure(
      {
        code: -32603,
        message: "Internal error",
        data: { details: "429 额度已用尽" },
      },
      "session/prompt",
    );
    assert.equal(quotaDetails.reason, "rate_limit");

    const missingSession = rpcFailure(
      {
        code: -32603,
        message: "Internal error",
        data: { details: "ACP session not found: sid-123" },
      },
      "session/load",
      "sid-123",
    );
    assert.equal(missingSession.reason, "resume_failed");
    assert.equal(missingSession.resume?.issue, "missing");
  });
});

describe("ACP fallback-chain resilience against broken secondary candidates", () => {
  test("primary rate_limit skips broken rpc_error / protocol_error / omp-no-login backups and reaches healthy third candidate", async (t) => {
    const { runner, cwd } = makeRunner(t, [
      makeHarness("primary-limited", "rate-limit"),
      makeHarness("backup-rpc-broken", "opaque-rpc-error"),
      makeHarness("backup-proto-broken", "bad-protocol"),
      makeHarness("backup-no-login", "omp-no-login"),
      makeHarness("backup-healthy", "ok"),
    ]);

    const res = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      cwd,
      harness: "primary-limited",
      prompt: "hello",
      fallbacks: [
        { harness: "backup-rpc-broken" },
        { harness: "backup-proto-broken" },
        { harness: "backup-no-login" },
        { harness: "backup-healthy" },
      ],
      fallbackToRelayModel: true,
    });

    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedHarness, "backup-healthy");
    assert.equal(res.fellBack, true);
    assert.equal(res.fallbackReason, "rate_limit");
    assert.equal(res.text, "ok-from-backup-healthy");
    assert.deepEqual(
      res.attempted.map((a) => [a.harness, a.status, a.reason ?? null]),
      [
        ["primary-limited", "failed", "rate_limit"],
        ["backup-rpc-broken", "failed", "rpc_error"],
        ["backup-proto-broken", "failed", "protocol_error"],
        ["backup-no-login", "failed", "auth_required"],
        ["backup-healthy", "ok", null],
      ],
    );
  });

  test("primary rate_limit + exhausted opaque rpc_error fallback preserves rate_limit and enables relay fallback", async (t) => {
    const { runner, cwd } = makeRunner(t, [
      makeHarness("primary-limited", "rate-limit"),
      makeHarness("backup-rpc-broken", "opaque-rpc-error"),
    ]);

    const res = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      cwd,
      harness: "primary-limited",
      prompt: "hello",
      fallbacks: [{ harness: "backup-rpc-broken" }],
      fallbackToRelayModel: true,
    });

    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.reason, "rate_limit");
    assert.equal(res.fallbackReason, "rate_limit");
    assert.equal(res.fallbackToModelMode, true);
    assert.equal(res.attempted.length, 2);
  });

  test("primary opaque rpc_error still stops immediately without fallback", async (t) => {
    const { runner, cwd } = makeRunner(t, [
      makeHarness("primary-rpc-broken", "opaque-rpc-error"),
      makeHarness("backup-healthy", "ok"),
    ]);

    const res = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      cwd,
      harness: "primary-rpc-broken",
      prompt: "hello",
      fallbacks: [{ harness: "backup-healthy" }],
      fallbackToRelayModel: true,
    });

    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.reason, "rpc_error");
    assert.equal(res.fallbackToModelMode, false);
    assert.equal(res.attempted.length, 1);
  });

  test("permission_required on a fallback candidate still halts immediately without relay fallback", async (t) => {
    const { runner, cwd } = makeRunner(t, [
      makeHarness("primary-limited", "rate-limit"),
      makeHarness("backup-perm", "permission"),
      makeHarness("backup-healthy", "ok"),
    ]);

    const res = await runner.runPromptWithFallback({
      sessionKey: "assistant:main",
      cwd,
      harness: "primary-limited",
      prompt: "hello",
      permissionMode: "ask",
      fallbacks: [{ harness: "backup-perm" }, { harness: "backup-healthy" }],
      fallbackToRelayModel: true,
    });

    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.reason, "permission_required");
    assert.equal(res.fallbackToModelMode, false);
    assert.equal(res.attempted.length, 2);
  });
});
