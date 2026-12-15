import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { SleepingSessionRegistry } from "../src/orcaSleepingResume.ts";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTick, setTimeout as delay } from "node:timers/promises";
import {
  ACP_HARNESSES, AcpAssistantRunner, discoverAcpHarnesses, listModels,
  type AcpHarnessConfig, type AcpPromptRequest, type AcpRunnerDeps,
} from "../src/acpAssistantRunner.ts";

// An independent ACP peer. Only the JSON-RPC stream crosses stdin/stdout. Stderr audits what the
// child actually received, so a locally settled Promise cannot masquerade as a delivered cancel.
const PEER = String.raw`
const { createInterface } = require('node:readline');
const [name, behavior] = process.argv.slice(1);
const lines = createInterface({ input: process.stdin });
let model = 'default', sessionId, turn, options, count = 0;
const write = packet => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\r\n');
const ok = (id, result = {}) => write({ id, result });
const fail = (id, code, message, data) => write({ id, error: { code, message, data } });
const audit = obj => process.stderr.write(JSON.stringify(obj) + '\n');
const update = (update, id = sessionId) => write({ method: 'session/update', params: { sessionId: id, update } });
const text = (s, id) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: s } }, id);
const catalog = { currentModelId: 'default', availableModels: [
  { modelId: 'default', name: 'Default' }, { modelId: 'other', name: 'Other' }
] };
const configs = [
  { id: 'vendorModel', category: 'model', type: 'select', currentValue: 'custom:local/b',
    options: [{ group: 'Provider', options: [{ value: 'custom:local/a', name: 'A' }, { value: 'custom:local/b', name: 'B' }] }] },
  { id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'low', options: [] },
  { id: 'policy', category: 'mode', type: 'select', currentValue: 'default', options: [] }
];
function finish() {
  const current = turn;
  turn = undefined;
  ok(current, { stopReason: 'end_turn' });
}
lines.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.jsonrpc !== '2.0') process.exit(60);
  const { id, method, params: p, result, error } = frame;
  audit(frame);
  if (!method) {
    if (id === 'permission' && result?.outcome?.outcome === 'selected') {
      text('approved:' + result.outcome.optionId); finish();
    }
    if (id === 'unknown' && error?.code === -32601) { text('unsupported'); finish(); }
    return;
  }
  if (method === 'initialize') {
    if (behavior === 'need-auth') return fail(id, -32000, 'AUTH_REQUIRED');
    if (behavior === 'silent') return;
    if (behavior === 'die-init') process.exit(61);
    if (behavior === 'corrupt') return process.stdout.write('not json\n');
    if (behavior === 'huge') return process.stdout.write('x'.repeat(100000));
    if (behavior === 'init-version') return ok(id, { protocolVersion: 19 });
    return ok(id, { protocolVersion: 1, agentInfo: { name, version: '1.2.3' },
      agentCapabilities: { loadSession: !['resume-only','no-resume'].includes(behavior),
        sessionCapabilities: { delete: {}, ...(behavior === 'lifecycle' ? {close:{},systemPrompt:{}} : {}), ...(behavior === 'no-resume' ? {} : { resume: {} }) } },
      ...(behavior === 'init-catalog' ? { _meta: { modelState: catalog } } : {}) });
  }
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    if (behavior === 'die-new') process.exit(62);
    if (behavior === 'missing-id') return ok(id, {});
    if (behavior === 'busy-load' && method === 'session/load') return fail(id, 429, 'busy');
    if (behavior === 'null-load' && method === 'session/load') return ok(id, null);
    if (behavior === 'wrong-load' && method !== 'session/new') return ok(id, { sessionId: 'different' });
    if (behavior === 'missing-load' && method !== 'session/new') return fail(id, -32002, 'session not found');
    if (behavior === 'declines-load' && method === 'session/load') return fail(id, -32601, 'unsupported');
    sessionId = p.sessionId || name + '-' + process.pid;
    if (method === 'session/load') text('old assistant message');
    if (behavior === 'push-config' || behavior === 'applied-model') update({ sessionUpdate: 'config_option_update', configOptions: configs });
    return ok(id, { ...(method === 'session/new' ? { sessionId } : {}),
      ...(behavior === 'config' ? { configOptions: configs } : { models: catalog, modes: { currentModeId: 'default' } }) });
  }
  if (p.sessionId !== sessionId) process.exit(63);
  if (method === 'session/delete' || method === 'session/close') return ok(id);
  if (method === 'session/set_model') {
    if (p.modelId === 'removed') return fail(id, -32602, 'Unknown model');
    if (behavior === 'config-only') return fail(id, -32601, 'Method not found');
    model = p.modelId; return ok(id);
  }
  if (method === 'session/set_config_option') {
    if (behavior === 'applied-model' && p.configId === 'vendorModel') {
      model = 'canonical-name';
      update({sessionUpdate:'config_option_update',configOptions:[{ ...configs[0],currentValue:model }]});
      return ok(id, {configOptions:[{...configs[0],currentValue:'stale-name'}]});
    }
    if (p.configId === 'vendorModel' || p.configId === 'model') model = p.value;
    if (behavior === 'push-newer' && p.configId === 'reasoning_effort') {
      update({sessionUpdate:'config_option_update',configOptions:configs});
      return ok(id, { configOptions: [] });
    }
    return ok(id);
  }
  if (method === 'session/set_mode') return ok(id);
  if (method === 'session/cancel') {
    if (id !== undefined) process.exit(64);
    if (turn && behavior !== 'stubborn') ok(turn, { stopReason: 'cancelled' });
    turn = undefined; return;
  }
  if (method !== 'session/prompt') return fail(id, -32601, 'unsupported');
  if (turn !== undefined) process.exit(65);
  turn = id; count++;
  const prompt = p.prompt.at(-1).text;
  if (behavior === 'die' || model === 'crash') process.exit(66);
  if (behavior === 'held-pipe') {
    const sub = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'],
      { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true });
    audit({ method: 'child', id: sub.pid });
    sub.unref();
    process.exit(68);
  }
  if (behavior === 'stubborn') { process.on('SIGTERM', () => {}); setInterval(() => {}, 10000); return; }
  if (model === 'busy' || behavior === 'busy') { turn = undefined; return fail(id, 429, 'sensitive upstream detail'); }
  if (model === 'quota') { turn = undefined; return fail(id, -32000, 'upstream error', { code: 'insufficient_quota' }); }
  if (model === 'timeout') { turn = undefined; return fail(id, -32603, 'Upstream timed out'); }
  if (model === 'hang' || behavior === 'hang') return;
  if (model === 'thinking-forever') return update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'wait'}});
  if (prompt === 'partial') { text('partial answer'); return fail(id, 429, 'quota'); }
  if (prompt === 'mutation') { update({sessionUpdate:'tool_call',toolCallId:'edit',kind:'edit',title:'write'}); process.exit(67); }
  if (prompt === 'bad-request') return fail(id, -32602, 'invalid prompt');
  if (prompt === 'unknown') return write({ id:'unknown',method:'fs/read_text_file',params:{sessionId} });
  if (prompt.startsWith('permit-')) {
    const kind = prompt.slice('permit-'.length);
    const toolCall = { toolCallId: 'call', title: 'check', kind: kind === 'unsafe' ? 'read' : kind };
    if (kind === 'outside' || kind === 'inside' || kind === 'location') {
      toolCall.kind = 'read';
      if (kind === 'location') toolCall.locations = [{path: require('node:path').dirname(process.cwd())}];
      else toolCall.rawInput = {file_path: kind === 'inside' ? 'package.json' : '..'};
    }
    if (kind === 'unsafe') toolCall.rawInput = { command: 'not-a-read' };
    return write({ id:'permission', method:'session/request_permission', params:{sessionId,toolCall,options:[
      {kind:'allow_always',optionId:'forever'}, {kind:'reject_once',optionId:'no'}, {kind:'allow_once',optionId:'one'}]}});
  }
  if (prompt === 'stream') {
    text('foreign','unrelated');
    update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'plan'}});
    update({sessionUpdate:'tool_call',toolCallId:'t1',kind:'read',title:'Open',status:'pending'});
    update({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'});
    update({sessionUpdate:'plan',entries:[]});
    const bytes = Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好'}}}})+'\n');
    const at = bytes.indexOf(Buffer.from('你')) + 1;
    process.stdout.write(bytes.subarray(0, at));
    return setImmediate(() => { process.stdout.write(bytes.subarray(at)); text('!'); finish(); text('late'); });
  }
  if (prompt === 'flood') { for (let n=0;n<64;n++) text('a'.repeat(400)); return finish(); }
  if (prompt === 'delay') return setTimeout(() => { text('turn ' + count); finish(); }, 20);
  text([name,model,prompt,count].join('|')); finish();
});
`;

function harness(id: string, behavior = "normal"): AcpHarnessConfig {
  return { id, label: id.toUpperCase(), command: process.execPath, args: ["-e", PEER, "--", id, behavior] };
}

type Audit = { method?: string; id?: string | number; params?: Record<string, unknown>; result?: unknown };
function fixture(t: TestContext, harnesses = [harness("one"), harness("two")], overrides: AcpRunnerDeps = {}) {
  const live = new Set<ChildProcessWithoutNullStreams>();
  const records: Audit[] = [];
  const pids: number[] = [];
  let peak = 0;
  const deps: AcpRunnerDeps = {
    harnesses,
    spawn(command, args, options) {
      assert.equal(command, process.execPath);
      assert.equal(options.shell, false);
      const child = spawn(command, args, options);
      live.add(child);
      pids.push(child.pid!);
      peak = Math.max(peak, live.size);
      let remainder = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        const lines = (remainder + chunk).split("\n");
        remainder = lines.pop()!;
        for (const line of lines) records.push(JSON.parse(line));
      });
      child.once("close", () => live.delete(child));
      return child;
    },
    ...overrides,
  };
  const runner = new AcpAssistantRunner(deps);
  t.after(async () => {
    await runner.dispose();
    for (const child of live) child.kill("SIGKILL");
    assert.equal(live.size, 0, "runner must await child close");
  });
  const run = (options: Partial<AcpPromptRequest> = {}) => runner.runPromptWithFallback({
    harness: "one", sessionKey: "chat", prompt: "hello", ...options,
  });
  const methods = () => records.map((r) => r.method).filter(Boolean);
  return { runner, run, records, methods, pids, live, deps, peak: () => peak };
}

test("initialize, free-form provider model, config, mode, user text and split UTF-8 updates on one persistent peer", async (t) => {
  const { runner, run, records, methods, pids } = fixture(t);
  const deltas: string[] = [], thoughts: string[] = [], tools: string[] = [], status: string[] = [];
  const model = "custom:host/vendor/unknown:variant";
  const first = await run({ prompt: "stream", system: "system context", model, effort: "high", mode: "plan",
    configOptions: { traces: true }, onDelta: (s) => deltas.push(s), onReasoning: (s) => thoughts.push(s),
    onToolStep: (step) => tools.push(`${step.toolCallId}:${step.status}`), onStatus: (s) => status.push(s.type) });
  assert.ok(first.ok);
  assert.equal(first.text, "你好!");
  assert.deepEqual(deltas, ["你好", "!"]);
  assert.deepEqual(thoughts, ["plan"]);
  assert.deepEqual(tools, ["t1:pending", "t1:completed"]);
  assert.ok(status.includes("update"));
  assert.equal(first.usedModel, model);
  const second = await run({ model });
  assert.ok(second.ok);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.text, `one|${model}|hello|2`);
  await runner.close();
  assert.equal(pids.length, 1);
  assert.deepEqual(methods().slice(0, 3), ["initialize", "session/new", "session/set_model"]);
  assert.equal(records[0]?.params?.protocolVersion, 1);
  assert.deepEqual(records[1]?.params, { cwd: process.cwd(), mcpServers: [] });
  assert.equal(records[2]?.params?.modelId, model);
  assert.deepEqual(records.find((r) => r.method === "session/prompt")?.params?.prompt,
    [{ type: "text", text: "system context" }, { type: "text", text: "stream" }]);
  assert.ok(records.some((r) => r.params?.configId === "reasoning_effort" && r.params.value === "high"));
  assert.ok(records.some((r) => r.params?.configId === "traces" && r.params.type === "boolean" && r.params.value === true));
  assert.ok(records.some((r) => r.method === "session/set_mode" && r.params?.modeId === "plan"));
  assert.equal(methods().filter((m) => m === "session/set_model").length, 1);
});

test("discovery verifies ACP, groups config models, preserves current provider IDs and closes disposable sessions", async (t) => {
  for (const id of ["omp", "claude", "codex", "opencode", "gemini", "cursor"]) assert.ok(ACP_HARNESSES.some((h) => h.id === id));
  const { runner, methods, pids, live } = fixture(t, [harness("one", "config"), harness("init", "init-catalog"), harness("bad", "init-version")]);
  const [info, ...copies] = await Promise.all([runner.discoverAcpHarnesses(), ...Array.from({ length: 50 }, () => runner.discoverAcpHarnesses())]);
  assert.deepEqual(info.map((h) => h.available), [true, true, false]);
  assert.equal(info[0]?.version, "1.2.3");
  assert.ok(info[0]?.supportsSessionResume && info[0]?.supportsModelSelect);
  assert.deepEqual(info[0]?.models?.map((m) => m.id), ["custom:local/a", "custom:local/b"]);
  assert.equal(info[0]?.models?.[1]?.isDefault, true);
  assert.deepEqual(info[1]?.models?.map((m) => m.id), ["default", "other"]);
  assert.equal(pids.length, 3);
  assert.equal(methods().filter((m) => m === "session/new").length, 1);
  assert.ok(methods().includes("session/delete"));
  assert.equal(live.size, 0);
  info[0]!.models![0]!.id = "mutated";
  assert.equal(copies[0]?.[0]?.models?.[0]?.id, "custom:local/a");
  assert.equal((await runner.listModels("one"))[0]?.id, "custom:local/a");
  assert.equal(pids.length, 3);
});

test("standalone discovery and model listing cache, refresh, expiry, and unavailable commands", async (t) => {
  let clock = 10;
  const { deps, pids, live } = fixture(t, [harness("one")], { now: () => clock, limits: { catalogTtlMs: 100 } });
  assert.equal((await discoverAcpHarnesses(deps))[0]?.available, true);
  assert.equal((await listModels("one", deps)).length, 2);
  assert.equal(pids.length, 1);
  clock += 100;
  assert.equal((await listModels("one", deps)).length, 2);
  assert.equal(pids.length, 2);
  await listModels("one", { ...deps, refresh: true });
  assert.equal(pids.length, 3);
  assert.equal(live.size, 0);
  const unavailable = await discoverAcpHarnesses({ harnesses: [{ id: "missing", command: "nonexistent-acp-test-command" }] });
  assert.equal(unavailable[0]?.available, false);
});

test("model and mode use advertised config IDs, including updates that precede the new-session reply", async (t) => {
  for (const behavior of ["config", "push-config", "config-only"]) {
    const { runner, run, records } = fixture(t, [harness("one", behavior)]);
    const result = await run({ model: "not-in-list", effort: "high", mode: "plan" });
    assert.equal(result.text, "one|not-in-list|hello|1");
    await runner.close();
    const configs = records.flatMap((r) => r.method === "session/set_config_option" ? [r.params?.configId] : []);
    if (behavior === "config-only") assert.ok(configs.includes("model"));
    else assert.deepEqual(configs, ["vendorModel", "thinking", "policy"]);
  }
});

test("saved session IDs are scoped to a project and adapter, restored without sending a prompt or replaying history", async (t) => {
  const { runner, run, methods, records } = fixture(t);
  const base = { sessionKey: "chat", harness: "one", sessionId: "saved-id", cwd: process.cwd() };
  const restored = await runner.resumeSession(base);
  assert.equal(restored.sessionId, "saved-id");
  const output: string[] = [];
  const first = await run({ onDelta: (s) => output.push(s) });
  assert.ok(first.ok && first.sessionId === "saved-id");
  assert.deepEqual(output, [first.text]);
  const project = await run({ cwd: dirname(process.cwd()) });
  const other = await run({ harness: "two" });
  assert.ok(project.ok && other.ok && project.sessionId !== first.sessionId && other.sessionId !== first.sessionId);
  const sessions = JSON.parse(JSON.stringify(runner.snapshotSessions()));
  await runner.close();
  assert.equal(methods().filter((m) => m === "session/load").length, 1);
  assert.equal(methods().filter((m) => m === "session/prompt").length, 3);
  assert.deepEqual(records[1]?.params, { sessionId: "saved-id", cwd: process.cwd(), mcpServers: [] });
  const reboot = fixture(t, [harness("one", "resume-only")], { sessions });
  const result = await reboot.run();
  assert.ok(result.ok && result.sessionId === "saved-id");
  await reboot.runner.close();
  assert.ok(reboot.methods().includes("session/resume"));
  assert.ok(!reboot.methods().includes("session/new"));
});

test("only an unsupported load may retry resume, missing or mismatched threads never silently become new", async (t) => {
  for (const behavior of ["declines-load", "missing-load", "wrong-load", "no-resume"]) {
    const { runner, run, methods } = fixture(t, [harness("one", behavior)]);
    const result = await run({ sessionId: "thread", fallbackToRelayModel: true });
    assert.equal(result.ok, behavior === "declines-load");
    await runner.close();
    assert.ok(!methods().includes("session/new"));
    if (!result.ok) {
      assert.equal(result.fallbackToModelMode, false);
      assert.ok(!methods().includes("session/prompt"));
    } else assert.ok(methods().includes("session/resume"));
  }
});

test("ordered 429, quota and unavailable-model fallbacks, cooldown skipping, expiry and exact provider identity", async (t) => {
  let now = 50;
  const { run, runner, records } = fixture(t, undefined, { now: () => now, limits: { cooldownMs: 100 } });
  const request = { model: "busy", fallbacks: [{ model: "busy" }, { model: "quota" }, { model: "removed" }, { model: "another:busy", effort: "high" }] };
  const first = await run(request);
  assert.ok(first.ok && first.fellBack);
  assert.equal(first.usedHarness, "one");
  assert.equal(first.usedModel, "another:busy");
  assert.equal(first.fallbackReason, "rate_limit");
  assert.deepEqual(first.attempted.map((a) => a.reason), ["rate_limit", "quota", "model_unavailable", undefined]);
  assert.equal(first.attempted[0]?.cooldownUntil, 150);
  assert.doesNotMatch(JSON.stringify(first), /sensitive upstream/);
  now++;
  const again = await run(request);
  assert.deepEqual(again.attempted.map((a) => a.status), ["skipped", "skipped", "skipped", "ok"]);
  now = 150;
  const fresh = await run(request);
  assert.equal(fresh.attempted[0]?.status, "failed");
  await runner.close();
  assert.equal(records.filter((r) => r.params?.modelId === "busy").length, 2);
  assert.equal(records.filter((r) => r.params?.modelId === "another:busy").length, 2);
});

test("first token deadline, total deadline, upstream timeout and process crash fall through without passing a foreign session ID", async (t) => {
  for (const [model, reason] of [["hang", "first_token_timeout"], ["thinking-forever", "timeout"], ["timeout", "timeout"], ["crash", "process_exit"]] as const) {
    const { runner, run, records } = fixture(t);
    const result = await run({ model, sessionId: "only-on-one", firstTokenTimeoutMs: 200, timeoutMs: 600,
      fallbacks: [{ harness: "two", model: "spare" }] });
    assert.ok(result.ok && result.fellBack, JSON.stringify(result));
    assert.equal(result.usedHarness, "two");
    assert.equal(result.fallbackReason, reason);
    assert.equal(result.text, "two|spare|hello|1");
    await runner.close();
    assert.equal(records.filter((r) => r.method === "session/load").length, 1);
    assert.equal(records.filter((r) => r.method === "session/new").length, 1);
  }
});

test("exhausted local chain opts into relay fallback only for retryable failures", async (t) => {
  const { run } = fixture(t);
  const args = { model: "busy", fallbacks: [{ harness: "two", model: "quota" }, { harness: "not-installed" }] };
  const failed = await run({ ...args, fallbackToRelayModel: true });
  assert.ok(!failed.ok && failed.fallbackToModelMode);
  assert.equal(failed.attempted.length, 3);
  assert.equal(failed.reason, "harness_unavailable");
  const local = await run({ ...args, fallbackToRelayModel: false });
  assert.ok(!local.ok && !local.fallbackToModelMode);
  const bad = await run({ prompt: "bad-request", fallbackToRelayModel: true, fallbacks: [{ harness: "two" }] });
  assert.ok(!bad.ok && !bad.fallbackToModelMode);
  assert.equal(bad.attempted.length, 1);
});

test("a failed prompt cannot replay published text or a tool side effect on another provider", async (t) => {
  for (const prompt of ["partial", "mutation"]) {
    const { run, pids } = fixture(t);
    const failed = await run({ prompt, fallbackToRelayModel: true, fallbacks: [{ harness: "two" }] });
    assert.ok(!failed.ok && !failed.fallbackToModelMode);
    assert.equal(failed.attempted.length, 1);
    assert.equal(pids.length, 1);
    if (prompt === "partial") assert.equal(failed.text, "partial answer");
  }
});

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "peer did not reach the expected state");
    await delay(5);
  }
}

test("AbortSignal and cancel(sessionKey) deliver session/cancel with no id and no retry even to an unresponsive peer", async (t) => {
  for (const behavior of ["hang", "stubborn"]) {
    const { runner, run, methods, records, live } = fixture(t, [harness("one", behavior)], { limits: { shutdownGraceMs: 150 } });
    const controller = new AbortController();
    const promise = run({ signal: controller.signal, fallbacks: [{ harness: "other" }], fallbackToRelayModel: true });
    await until(() => methods().includes("session/prompt"));
    if (behavior === "hang") controller.abort();
    else assert.equal(runner.cancel("chat"), true);
    const result = await promise;
    assert.ok(!result.ok && result.reason === "cancelled" && !result.fallbackToModelMode);
    assert.equal(result.attempted.length, 1);
    await runner.close();
    assert.equal(live.size, 0);
    assert.equal(methods().filter((m) => m === "session/cancel").length, 1);
    assert.equal(records.find((r) => r.method === "session/cancel")?.id, undefined);
    assert.equal(runner.cancel("chat"), false);
  }
});

test("auto only approves single-use safe reads, ask and unsafe requests stop without hanging or fallback", async (t) => {
  for (const [kind, permissionMode] of [["read", "auto"], ["read", "ask"], ["execute", "auto"], ["unsafe", "auto"], ["other", "auto"]] as const) {
    const { runner, run, records } = fixture(t);
    const events: string[] = [];
    const result = await run({ prompt: `permit-${kind}`, permissionMode, timeoutMs: 2000,
      onStatus: (s) => events.push(s.type), fallbackToRelayModel: true, fallbacks: [{ harness: "two" }] });
    await runner.close();
    const answer = records.find((r) => r.id === "permission");
    if (kind === "read" && permissionMode === "auto") {
      assert.equal(result.text, "approved:one");
      assert.deepEqual(answer?.result, { outcome: { outcome: "selected", optionId: "one" } });
    } else {
      assert.ok(!result.ok && result.reason === "permission_required" && !result.fallbackToModelMode);
      assert.equal(result.attempted.length, 1);
      assert.ok(events.includes("permission_required"));
      assert.deepEqual(answer?.result, { outcome: { outcome: "cancelled" } });
    }
  }
});

test("unknown peer requests get -32601, bad framing, invalid handshakes and output limits fail closed", async (t) => {
  const { run } = fixture(t);
  assert.equal((await run({ prompt: "unknown" })).text, "unsupported");
  for (const behavior of ["corrupt", "huge", "missing-id", "init-version", "die-init", "die-new", "silent", "normal"]) {
    const f = fixture(t, [harness("one", behavior)], { limits: { maxFrameBytes: 4096, maxOutputBytes: 8000, rpcTimeoutMs: 600 } });
    const failed = await f.run({ prompt: "flood" });
    assert.equal(failed.ok, false, behavior);
    assert.ok(Buffer.byteLength(failed.text) <= 8000);
    await f.runner.close();
    assert.equal(f.live.size, 0);
  }
});

test("idle eviction reopens the saved session, queue limits and pre-abort never create extra children", async (t) => {
  const { runner, run, live, methods, pids } = fixture(t, undefined, { limits: { idleMs: 40, maxSessions: 1, maxQueue: 1 } });
  const initial = await run();
  assert.ok(initial.ok);
  await until(() => live.size === 0);
  const blocked = run({ model: "hang" });
  await until(() => methods().filter((m) => m === "session/prompt").length === 2);
  const abort = new AbortController();
  const queued = run({ signal: abort.signal });
  const overloaded = await run({ sessionKey: "other" });
  assert.ok(!overloaded.ok && overloaded.reason === "queue_full");
  abort.abort();
  const cancelled = await queued;
  assert.ok(!cancelled.ok && cancelled.reason === "cancelled");
  assert.equal((await run({ signal: AbortSignal.abort() })).ok, false);
  assert.equal(pids.length, 2);
  assert.ok(methods().includes("session/load"));
  const closing = runner.close();
  assert.equal((await blocked).ok, false);
  await closing;
  assert.equal(live.size, 0);
  assert.equal((await run()).ok, false);
});

test("concurrent submissions serialize per chat, unrelated chats run in parallel, queue drains across repeated crashes", async (t) => {
  const { runner, run, live, peak, pids } = fixture(t, [harness("one"), harness("bad", "die")], {
    limits: { maxSessions: 4, maxQueue: 512, cooldownMs: 0 },
  });
  const errors: unknown[] = [];
  const unhandled = (error: unknown) => { errors.push(error); };
  process.on("unhandledRejection", unhandled);
  t.after(() => { process.off("unhandledRejection", unhandled); });
  const batch = await Promise.all(Array.from({ length: 160 }, (_, i) => run({ sessionKey: `chat-${i % 4}`, prompt: "delay" })));
  assert.ok(batch.every((r, i) => r.ok && r.text === `turn ${Math.floor(i / 4) + 1}`));
  assert.equal(peak(), 4);
  const crashes = await Promise.all(Array.from({ length: 24 }, (_, i) => run({
    harness: "bad", model: `crash-${i}`, sessionKey: `crash-${i}`, fallbacks: [{ harness: "one", model: "ok" }],
  })));
  assert.ok(crashes.every((r) => r.ok && r.fellBack && r.fallbackReason === "process_exit"));
  assert.ok(peak() <= 4);
  assert.equal(pids.length, 52);
  await Promise.all([runner.close(), runner.dispose(), runner.close()]);
  await nextTick();
  assert.deepEqual(errors, []);
  assert.equal(live.size, 0);
});

test("same-stack cancellation reaches a reserved slot before the adapter process starts", async (t) => {
  const { runner, run, pids } = fixture(t);
  const prompt = run();
  const cancelled = runner.cancel("chat");
  const result = await prompt;
  assert.equal(cancelled, true);
  assert.ok(!result.ok && result.reason === "cancelled");
  assert.equal(pids.length, 0);
});

test("a rejected or null load cannot leave a usable peer behind for a same-harness fallback", async (t) => {
  for (const behavior of ["busy-load", "null-load"]) {
    const { runner, run, methods } = fixture(t, [harness("one", behavior)]);
    const result = await run({ sessionId: "saved", model: "primary", fallbacks: [{ model: "second" }] });
    await runner.close();
    assert.ok(!result.ok);
    assert.ok(!methods().includes("session/prompt"));
    assert.ok(!methods().includes("session/set_model"));
    assert.equal(methods().filter((m) => m === "session/load").length, behavior === "busy-load" ? 2 : 1);
  }
});

test("an exited peer cannot hold a slot through a stdout pipe inherited by a separate process", async (t) => {
  const { runner, run, records } = fixture(t, [harness("one", "held-pipe"), harness("two")],
    { limits: { maxSessions: 1, shutdownGraceMs: 60 } });
  // The helper has its own process group and no RPC channel. It also exits on its own as a failsafe.
  const first = run();
  const second = run({ harness: "two", sessionKey: "after" });
  await until(() => records.some((r) => r.method === "child"));
  const pid = records.find((r) => r.method === "child")!.id;
  assert.ok(typeof pid === "number" && pid > 1 && pid !== process.pid);
  const timer = new AbortController();
  try {
    const completed = await Promise.race([Promise.all([first, second]), delay(1200, null, { signal: timer.signal })]);
    assert.ok(completed && !completed[0].ok && completed[1].ok);
  } finally {
    timer.abort();
    try { process.kill(pid, "SIGKILL"); } catch { /* helper already exited */ }
    await runner.close();
  }
});

test("click to attach and concurrent send both receive the already running provider handle", async (t) => {
  const { runner, methods } = fixture(t);
  const row = { projectId: "project", id: "pane", harness: "one", cwd: process.cwd(), sessionId: "saved", transport: "acp" as const };
  let release!: (id: string) => void;
  const late = new Promise<string>((done) => { release = done; });
  const orphans: string[] = [];
  const registry = new SleepingSessionRegistry({
    wake: async (recipe, signal) => {
      assert.ok(recipe.kind === "acp");
      await runner.resumeSession({ ...recipe, signal });
      return late;
    },
    release: (id) => { orphans.push(id); },
  }, [row]);
  const click = registry.wake(row);
  const pendingSend = registry.wake(row, "send");
  await until(() => methods().includes("session/load") && runner.snapshotSessions().length > 0);
  registry.markRunning(row, "external");
  release("late");
  assert.equal(click, pendingSend);
  assert.deepEqual(await pendingSend, { ok: true, handle: "external", reused: true });
  await nextTick();
  assert.deepEqual(orphans, ["late"]);
  assert.ok(!methods().includes("session/prompt"));
});

test("capability-aware system prompts and session/close survive eviction and repeated disposal", async (t) => {
  const { runner, run, records, methods } = fixture(t, [harness("one", "lifecycle")], { limits: { maxSessions: 1 } });
  assert.ok((await run({ system: "trusted instructions" })).ok);
  assert.ok((await run({ sessionKey: "different" })).ok);
  assert.ok((await run({ system: "trusted instructions" })).ok);
  await Promise.all([runner.close(), runner.dispose()]);
  assert.equal(methods().filter((name) => name === "session/close").length, 3);
  assert.equal(methods().filter((name) => name === "session/load").length, 1);
  for (const rpc of records.filter((r) => r.method === "session/prompt")) {
    assert.deepEqual(rpc.params?.prompt, [{ type: "text", text: "hello" }]);
  }
  assert.deepEqual(records[1]?.params?.systemPrompt, { mode: "append", content: [{ type: "text", text: "trusted instructions" }] });
  assert.deepEqual(records.find((r) => r.method === "session/load")?.params?.systemPrompt, records[1]?.params?.systemPrompt);
});

test("model pushed during a config write takes precedence over the stale response and requested alias", async (t) => {
  const { run } = fixture(t, [harness("one", "applied-model")]);
  const result = await run({ model: "alias" });
  assert.equal(result.text, "one|canonical-name|hello|1");
  assert.equal(result.usedModel, "canonical-name");
});

test("auto read permission checks both explicit paths and ACP locations against the project", async (t) => {
  for (const kind of ["inside", "outside", "location"]) {
    const { run } = fixture(t);
    const result = await run({ prompt: `permit-${kind}`, permissionMode: "auto" });
    if (kind === "inside") assert.equal(result.text, "approved:one");
    else assert.ok(!result.ok && result.reason === "permission_required");
  }
});

test("clearing a model override actually returns to the original provider default", async (t) => {
  const { run } = fixture(t);
  assert.equal((await run({ model: "vendor/override" })).usedModel, "vendor/override");
  const result = await run({ model: "" });
  assert.equal(result.usedModel, "default");
  assert.equal(result.text, "one|default|hello|2");
});

test("a harness requiring authentication before startup is unavailable for this turn", async (t) => {
  const { run } = fixture(t, [harness("one", "need-auth"), harness("two")]);
  const result = await run({ fallbacks: [{ harness: "two" }] });
  assert.ok(result.ok && result.fellBack && result.fallbackReason === "auth_required");
});
