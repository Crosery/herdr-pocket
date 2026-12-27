import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import {
  AcpAssistantRunner, loadAcpSavedSessions, persistAcpSavedSessions,
  type AcpPromptRequest, type AcpSavedSession, type AcpRunnerDeps,
} from "../src/acpAssistantRunner.ts";

type Packet = { id: number; method: string; params: { sessionId?: string; prompt?: {text?: string}[] } };
type Reply = { result: unknown } | { error: { code: number | string; message: string; data?: unknown } };
const missing: Reply = { error: { code: -32002, message: "Session not found" } };
const unsupported: Reply = { error: { code: -32601, message: "Method not found" } };
const sessionKey = "assistant:main";
const harness = "local";
const prompt = "接着看第二步";
const recoveryContext = "上一步：只核对本地变更";
const text = "第二步已核对";

// Exercise the actual wire parser and the on-disk cache, without credentials or a running agent.
function fixture(t: TestContext, reply: (packet: Packet) => Reply | undefined, opts: {
  supportsLoad?: boolean; supportsResume?: boolean;
} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "saved-acp-"));
  const file = join(cwd, "sessions.json");
  const stale = { sessionKey, cwd, harness, sessionId: randomUUID(), turnCount: 1 };
  const other = { ...stale, sessionKey: "assistant:sub", sessionId: randomUUID() };
  persistAcpSavedSessions(file, [stale, other]);
  const fresh = randomUUID();
  const frames: Packet[] = [];
  const trace: unknown[] = [];
  const diagnostics: unknown[] = [];
  const disk = () => loadAcpSavedSessions<AcpSavedSession>(file);
  const versions: string[][] = [];
  const deps: AcpRunnerDeps = {
    harnesses: [{ id: harness, command: process.execPath }],
    env: { HOME: cwd, HERDR_POCKET_HOME: cwd },
    sessions: disk(),
    onResumeFailure: info => diagnostics.push(info),
    onSessionsChange(entries) {
      persistAcpSavedSessions(file, entries);
      versions.push(disk().map(entry => entry.sessionId));
    },
    spawn() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.on("finish", () => child.emit("close", 0, null));
      const send = (frame: object) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      child.stdin.on("data", data => {
        const packet: Packet = JSON.parse(data.toString());
        const {id, method, params} = packet;
        frames.push(packet);
        const custom = reply(packet);
        if (custom) return send({ id, ...custom });
        if (method === "initialize") return send({ id, result: {
          protocolVersion: 1, agentCapabilities: {
            loadSession: opts.supportsLoad !== false,
            sessionCapabilities: opts.supportsResume ? { resume: {} } : {},
          },
        } });
        if (method === "session/new") return send({ id, result: { sessionId: fresh } });
        if (method === "session/prompt") {
          send({ method: "session/update", params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          } });
          return send({ id, result: { stopReason: "end_turn" } });
        }
        return send({ id, result: {} });
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  };
  const runner = new AcpAssistantRunner(deps);
  t.after(async () => {
    await runner.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  const run = (override: Partial<AcpPromptRequest> = {}) => {
    const request = { sessionKey, harness, cwd, prompt, recoveryContext, onStatus: (entry: unknown) => trace.push(entry), ...override };
    return runner.runPromptWithFallback(request);
  };
  const byMethod = (method: string) => frames.filter(f => f.method === method);
  return { runner, disk, run, versions, byMethod, frames, trace, diagnostics, stale, fresh, other };
}

for (const method of ["session/load", "session/resume"]) {
  test("auto restore: nested missing-session evidence in " + method + " rotates once before delivery and persists", async t => {
    const f = fixture(t, packet => {
      if (packet.method !== method) return;
      return { error: { code: -32603, message: "Internal error", data: { details: "ACP session not found: " + packet.params.sessionId } } };
    }, { supportsLoad: method === "session/load", supportsResume: true });
    const [first, next] = await Promise.all([f.run(), f.run({ prompt: "再确认" })]);
    assert.ok(first.ok && next.ok);
    assert.equal(first.text, text);
    assert.equal(first.sessionRotationReason, "saved_session_missing");
    assert.equal(first.sessionRotated, true);
    assert.equal(first.sessionId, f.fresh);
    assert.deepEqual(f.diagnostics, [{ stage: method, issue: "missing", code: -32603 }]);
    assert.equal(first.fellBack, false);
    assert.equal(next.sessionId, f.fresh);
    assert.equal(next.sessionRotated, undefined);
    assert.equal(f.byMethod(method).length, 1);
    assert.equal(f.byMethod("session/new").length, 1);
    const prompts = f.byMethod("session/prompt").map(p => p.params);
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every(p => p.sessionId === f.fresh));
    assert.ok(prompts[0]!.prompt?.at(-1)?.text?.includes(recoveryContext));
    assert.ok(prompts[0]!.prompt?.at(-1)?.text?.endsWith(prompt));
    assert.equal(prompts[1]!.prompt?.at(-1)?.text, "再确认");
    assert.deepEqual(f.versions[0], [f.other.sessionId], "persist the exact eviction before relaunch");
    assert.ok(f.versions.every(ids => ids.includes(f.other.sessionId) && !ids.includes(f.stale.sessionId)));
    assert.equal(f.disk().find(row => row.sessionId === f.fresh)?.turnCount, 2);
    assert.ok(!JSON.stringify(f.trace).includes(f.stale.sessionId));
  });
}

test("method negotiation can fall through to resume; only definitive absence there may replace an automatic id", async t => {
  const f = fixture(t, p => p.method === "session/load" ? unsupported : p.method === "session/resume" ? missing : undefined, { supportsResume: true });
  const result = await f.run();
  assert.ok(result.ok);
  assert.deepEqual(f.frames.map(p => p.method).filter(m => m.startsWith("session/")),
    ["session/load", "session/resume", "session/new", "session/prompt"]);
});

test("a resume-only peer cannot negotiate the same missing method twice", async t => {
  const f = fixture(t, p => p.method === "session/resume" ? unsupported : undefined,
    { supportsLoad: false, supportsResume: true });
  assert.ok((await f.run()).ok);
  assert.deepEqual(f.frames.map(p => p.method).filter(m => m.startsWith("session/")),
    ["session/resume", "session/new", "session/prompt"]);
});

test("an unsupported adapter cannot trap auto-restore forever, but has no resumable id to persist", async t => {
  const f = fixture(t, () => undefined, { supportsLoad: false });
  const result = await f.run();
  assert.ok(result.ok);
  assert.equal(result.sessionRotationReason, "resume_unsupported");
  assert.deepEqual(f.disk(), [f.other]);
  assert.equal(f.byMethod("session/prompt").length, 1);
});

test("explicit prompts and resume-on-click never silently open a replacement", async t => {
  const f = fixture(t, p => p.method === "session/load" ? missing : undefined);
  const result = await f.run({ sessionId: f.stale.sessionId, fallbackToRelayModel: true });
  assert.ok(!result.ok && result.reason === "resume_failed" && !result.fallbackToModelMode);
  await assert.rejects(f.runner.resumeSession(f.stale), /resume_failed/);
  assert.deepEqual(f.disk(), [f.stale, f.other]);
  assert.equal(f.byMethod("session/new").length, 0);
  assert.equal(f.byMethod("session/prompt").length, 0);
});

for (const [name, rejected] of Object.entries<Reply>({
  malformed: { result: null },
  mismatch: { result: { sessionId: randomUUID() } },
  unauthenticated: { error: { code: -32000, message: "Authentication required" } },
  denied: { error: { code: 403, message: "Forbidden", data: { details: "Session not found" } } },
  contradictingIdentifier: { error: { code: -32603, message: "Session not found", data: { sessionId: randomUUID() } } },
  conflictingDetails: { error: { code: -32603, message: "Session not found", data: { details: "Session not found: other" } } },
  blockedNegotiation: { error: { code: -32601, message: "Access denied" } },
  protectedRecord: { error: { code: -32603, message: "Session not found", data: { details: "ACCESS_DENIED" } } },
  revokedToken: { error: { code: -32603, message: "Session not found", data: { details: "Authentication required" } } },
  nestedAuth: { error: { code: -32603, message: "Session not found", data: { details: { status: 403 } } } },
  invalidCode: { error: { code: "403", message: "Session not found" } },
  conflict: { result: {}, error: { code: -32002, message: "Session not found" } },
  refused: { error: { code: -32603, message: "Session not found", data: { details: "ECONNREFUSED" } } },
  timeoutCause: { error: { code: -32603, message: "Session not found", data: { cause: "deadline exceeded" } } },
  nestedMethodDenial: { error: { code: -32601, message: "Method not found", data: { error: { message: "Access denied" } } } },
  unrelated: { error: { code: -32603, message: "Internal error", data: { details: "Session not found: unrelated" } } },
  connection: { error: { code: -32603, message: "Failed to start: bind operation not permitted" } },
  arbitrary: { error: { code: -32002, message: "opaque error" } },
  internalOnly: { error: { code: -32603, message: "Internal error" } },
  rate: { error: { code: 429, message: "busy" } },
})) {
  test("auto restore does not infer a stale mapping from " + name, async t => {
    const f = fixture(t, p => p.method === "session/load" ? rejected : undefined);
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(f.byMethod("session/new").length, 0);
    assert.equal(f.byMethod("session/prompt").length, 0);
    assert.deepEqual(f.disk(), [f.stale, f.other]);
    assert.equal(f.versions.length, 0);
  });
}

test("a later saved record wins over a delayed negative load receipt", async t => {
  const newerId = randomUUID();
  const f = fixture(t, p => {
    if (p.method === "session/load") {
      f.runner.restoreSessions([{ ...f.stale, sessionId: newerId }]);
      return missing;
    }
  });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.runner.snapshotSessions().find(s => s.sessionKey === sessionKey)?.sessionId, newerId);
  assert.equal(f.byMethod("session/new").length, 0);
  assert.equal(f.byMethod("session/prompt").length, 0);
});

test("an aborted restore cannot evict or dispatch a replacement", async t => {
  const stop = new AbortController();
  const f = fixture(t, p => {
    if (p.method === "session/load") {
      stop.abort();
      return missing;
    }
  });
  const result = await f.run({ signal: stop.signal });
  assert.ok(!result.ok && result.reason === "cancelled");
  assert.deepEqual(f.disk(), [f.stale, f.other]);
  assert.equal(f.byMethod("session/new").length, 0);
});

test("failed replacement stays evicted and never recursively retries on session/new", async t => {
  const f = fixture(t, p => p.method === "session/load" || p.method === "session/new" ? missing : undefined);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.deepEqual(f.disk(), [f.other]);
  assert.equal(f.byMethod("session/new").length, 1);
  assert.equal(f.byMethod("session/prompt").length, 0);
});

test("session/prompt errors are not pre-delivery evidence: never replay the user's request", async t => {
  const f = fixture(t, p => p.method === "session/prompt" ? missing : undefined);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(f.byMethod("session/new").length, 0);
  assert.equal(f.byMethod("session/prompt").length, 1);
  assert.equal(f.byMethod("session/prompt")[0]!.params.prompt?.at(-1)?.text, prompt);
  assert.equal(f.disk().find(s => s.sessionKey === sessionKey)?.sessionId, f.stale.sessionId);
});

for (const phase of ["session/load", "session/new", "ready", "session/prompt"] as const) {
  test("replacing the session cache at " + phase + " fences stale deliveries and accounting", async t => {
    const newerId = randomUUID();
    const replace = () => { f.runner.restoreSessions([{ ...f.stale, sessionId: newerId }]); };
    const f = fixture(t, p => {
      if (phase === "session/new" && p.method === "session/load") return missing;
      if (p.method === phase) replace();
    });
    const result = await f.run({ onStatus: entry => { if (phase === "ready" && entry.type === phase) replace(); } });
    // After dispatch report the answer, but never overwrite the externally advanced cache.
    assert.equal(result.ok, phase === "session/prompt");
    assert.equal(f.byMethod("session/prompt").length, phase === "session/prompt" ? 1 : 0);
    assert.equal(f.runner.snapshotSessions().find(row => row.sessionKey === sessionKey)?.sessionId, newerId);
  });
}

for (const phase of ["session/load", "session/prompt"]) {
  test("a delayed " + phase + " timeout cannot clear a newer mapping even with a reused identifier", async t => {
    const expected = { turnCount: 2 };
    const f = fixture(t, p => {
      if (p.method === phase) {
        f.runner.restoreSessions([{ ...f.stale, ...expected }]);
        return { error: { code: -32603, message: "Request timed out" } };
      }
    });
    const result = await f.run();
    assert.ok(!result.ok && result.reason === "timeout");
    assert.deepEqual(f.runner.snapshotSessions().find(row => row.sessionKey === sessionKey), { ...f.stale, ...expected });
  });
}

test("session ids that include a service code are opaque, not a quota, authentication or transport diagnosis", async t => {
  for (const id of ["local-429-saved", "saved-401", "session-502", "quota-local-session"]) {
    const f = fixture(t, p => p.method === "session/load"
      ? { error: { code: -32603, message: "Internal error", data: { details: "ACP session not found: " + id } } }
      : undefined);
    f.runner.restoreSessions([{ ...f.stale, sessionId: id }]);
    const result = await f.run();
    assert.equal(result.ok, true, id);
    assert.equal(f.byMethod("session/new").length, 1);
    assert.equal(f.byMethod("session/prompt").length, 1);
  }
});
