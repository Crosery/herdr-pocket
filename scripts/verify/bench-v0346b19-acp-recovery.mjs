// Real relay prompt formatting, Host RPC/runner, child processes, stdio JSON-RPC
// and atomic disk cache. The protocol peer is controlled, not a live vendor.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AcpAssistantRunner, ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS, loadAcpSavedSessions, persistAcpSavedSessions,
} from "../../apps/hostd/src/acpAssistantRunner.ts";
import { ownerHost } from "../../apps/hostd/test/ownerOperationsHarness.ts";
import { createAcpBackedLlm } from "../../apps/relay/src/assistant/acpLlmBridge.ts";

const peer = fileURLToPath(new URL("./bench-v0346b19-acp-peer.mjs", import.meta.url));
const sessionKey = "assistant:main";
const harness = "local";
const previous = "已核对输入边界，接着看下一步";
const turns = ["对照第二次结果", "这次只列差异", "重启后核对最后一步"];
const privateToolData = randomUUID();
const history = [
  { role: "user", content: previous },
  { role: "assistant", content: [{ type: "tool_use", name: "read", id: "proof", input: { value: privateToolData } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "proof", content: privateToolData }] },
  { role: "assistant", content: "收到" },
];
const options = { timeout: ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS };

async function setup(t, scenario) {
  const fixture = ownerHost(t);
  const { host, base, rpc, deviceId } = fixture;
  const audit = join(base, "audit.jsonl"), file = join(base, "sessions.json");
  const saved = randomUUID(), fresh = randomUUID();
  const unrelated = { sessionKey: "assistant:other", cwd: base, harness, sessionId: randomUUID(), turnCount: 1 };
  persistAcpSavedSessions(file, [unrelated, { ...unrelated, sessionKey, sessionId: saved }]);
  const rotations = [], diagnostics = [], revisions = [], results = [];
  const read = () => loadAcpSavedSessions(file);
  const main = () => read().find(s => s.sessionKey === sessionKey);
  const packets = () => existsSync(audit) ? readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const restart = async () => {
    await host.acpRunner.dispose();
    host.acpRunner = new AcpAssistantRunner({
      harnesses: [{ id: harness, command: process.execPath, args: [peer, audit, scenario, saved, fresh] }],
      env: { HOME: base, USERPROFILE: base, HERDR_POCKET_HOME: base, PATH: dirname(process.execPath) },
      sessions: read(),
      onResumeFailure: info => diagnostics.push(info),
      onSessionsChange(entries) {
        persistAcpSavedSessions(file, entries);
        revisions.push(read().map(s => s.sessionId));
      },
    });
  };
  await restart();
  const ask = async text => {
    const llm = createAcpBackedLlm({
      sessionKey, timeoutMs: ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS, getAcpConfig: () => ({ harness, fallbackToModel: false }),
      resolveHostDevice: () => ({ id: deviceId, name: "工作机", kind: "host", online: true, createdAt: Date.now(), lastSeenAt: Date.now() }),
      hasStatefulSession: () => !!main(), onSessionRotated: data => rotations.push(data),
      callAcpPrompt: async (target, params) => {
        assert.equal(target, deviceId);
        const result = await rpc("relay", "acp.prompt", { ...params, cwd: base });
        results.push(result);
        return result;
      },
    });
    return llm({ system: "按步骤核对", messages: [...history, { role: "user", content: text }], tools: [] });
  };
  const dispose = async () => {
    await host.acpRunner.dispose();
    const publicTrace = JSON.stringify([...fixture.logs, ...diagnostics, ...rotations]);
    for (const privateValue of [base, saved, fresh, privateToolData, ...turns]) assert.ok(!publicTrace.includes(privateValue));
    assert.ok(read().some(s => s.sessionId === unrelated.sessionId));
    assert.deepEqual(fixture.unsafe, []);
  };
  return { saved, fresh, packets, ask, rotations, diagnostics, revisions, results, main, restart, dispose };
}

for (const stage of ["load", "resume"]) {
  test("recover missing id via session/" + stage + " once; continue in place then reopen from disk", options, async t => {
    const f = await setup(t, stage);
    try {
      for (const text of turns) {
        if (text === turns.at(-1)) await f.restart();
        const reply = await f.ask(text);
        assert.equal(reply.content[0].text, "本轮已核对");
      }
      const audit = f.packets();
      const prompts = audit.filter(p => p.method === "session/prompt");
      assert.equal(prompts.length, turns.length);
      assert.equal(audit.filter(p => p.method === "session/new").length, 1);
      assert.equal(audit.filter(p => p.sessionId === f.saved).length, 1);
      assert.equal(prompts[0].pid, prompts[1].pid);
      assert.notEqual(prompts[1].pid, prompts[2].pid);
      assert.ok(prompts.every(p => p.sessionId === f.fresh && !p.text.includes(privateToolData)));
      assert.ok(prompts[0].text.includes(previous) && prompts[0].text.endsWith(turns[0]));
      assert.ok(prompts.slice(1).every((p, i) => p.text.endsWith(turns[i + 1]) && !p.text.includes(previous)));
      assert.deepEqual(f.diagnostics, [{ stage: "session/" + stage, issue: "missing", code: -32603 }]);
      assert.equal(f.rotations.length, 1);
      assert.ok(f.revisions[0].length === 1 && f.revisions.every(ids => !ids.includes(f.saved)));
      assert.equal(f.main()?.sessionId, f.fresh);
      assert.equal(f.main()?.turnCount, turns.length);
      t.diagnostic("3 prompts / 1 rotation / 1 disk restore / 0 replays / 0 leaked tool blocks");
    } finally { await f.dispose(); }
  });
}

for (const [scenario, expected] of [["service", "upstream_unavailable"], ["auth", "auth_required"], ["after_prompt", "rpc_error"]]) {
  test("no replacement or duplicate submission on " + scenario, options, async t => {
    const f = await setup(t, scenario);
    try {
      await assert.rejects(f.ask(turns[0]));
      assert.equal(f.results.length, 1);
      assert.equal(f.results[0].reason, expected);
      assert.equal(f.rotations.length, 0);
      assert.equal(f.main()?.sessionId, f.saved);
      assert.equal(f.packets().filter(p => p.method === "session/new").length, 0);
      assert.equal(f.packets().filter(p => p.method === "session/prompt").length, scenario === "after_prompt" ? 1 : 0);
    } finally { await f.dispose(); }
  });
}
