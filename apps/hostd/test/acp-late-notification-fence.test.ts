import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { AcpAssistantRunner } from "../src/acpAssistantRunner.ts";

// Fragment a trailing update across the turn boundary. The second half is only released
// when the peer receives another request, so no sleep or scheduler luck can hide the race.
const peer = String.raw`
const input = require('node:readline').createInterface({ input: process.stdin });
const sessionId = 'persistent';
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const output = (text, _meta) => ({ method: 'session/update', params: { sessionId, _meta,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let tail, previous, count = 0;
input.on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    if (result?.outcome?.outcome !== 'cancelled') process.exit(22);
    return;
  }
  const ok = result => send({ id, result });
  if (method === 'initialize') return ok({ protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') return ok({ sessionId });
  if (tail) {
    process.stdout.write(tail); tail = undefined;
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: {type:'text', text:'stale'} } } });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'old', kind:'read', title:'stale' } } });
  }
  if (method !== 'session/prompt') {
    if (process.argv[1] === 'success') return ok({});
    return send({id, error: {code: -32601, message:'Method not found'}});
  }
  if (previous) {
    send(output('old-tagged', previous));
    send({id: 'stale', method: 'session/request_permission', params: {sessionId, _meta:previous,
      toolCall: {toolCallId:'old', kind:'read'}, options:[{kind:'allow_once',optionId:'yes'}]}});
  }
  previous = params._meta;
  send(output('fresh-' + ++count, params._meta));
  ok({ stopReason:'end_turn' });
  const bytes = Buffer.from(JSON.stringify({jsonrpc:'2.0', ...output('迟到')}) + '\n');
  const cut = bytes.indexOf(Buffer.from('迟')) + 1;
  process.stdout.write(bytes.subarray(0, cut)); tail = bytes.subarray(cut);
});`;

for (const reply of ["unsupported", "success"]) {
  test(`late chunks never reach the next prompt on one process (${reply} barrier reply)`, async t => {
    let launches = 0;
    const runner = new AcpAssistantRunner({
      harnesses: [{ id: "local", command: process.execPath, args: ["-e", peer, "--", reply] }],
      spawn(command, args, options) {
        launches++;
        return spawn(command, args, options);
      },
    });
    t.after(() => runner.close());
    const deltas: string[] = [], thoughts: string[] = [], tools: string[] = [];
    const expected = Array.from({ length: 64 }, (_, i) => `fresh-${i + 1}`);
    const results = await Promise.all(expected.map(prompt => runner.runPromptWithFallback({
      sessionKey: "same", harness: "local", prompt, permissionMode: "auto",
      onDelta: text => deltas.push(text), onReasoning: text => thoughts.push(text),
      onToolStep: step => tools.push(step.toolCallId),
    })));
    assert.equal(launches, 1);
    for (const [index, result] of results.entries()) {
      assert.ok(result.ok);
      assert.equal(result.sessionId, "persistent");
      assert.equal(result.text, expected[index]);
      assert.deepEqual(result.steps, []);
    }
    assert.deepEqual(deltas, expected);
    assert.deepEqual(thoughts, []);
    assert.deepEqual(tools, []);
  });
}

// CDP has the same ordering hazard: an input reply can precede the page's notification.
// Drive the real page helper one frame at a time, without sleeps or a browser dependency.
test("wheel ACK before dispatch never doubles a delayed scroll or bypasses a page veto", async () => {
  const { runInNewContext } = await import("node:vm");
  const { buildPageHelperBootstrap } = await import("../src/aiBrowserEngine.ts");
  for (const mode of ["lost", "late", "blocked", "replaced", "hidden", "failed", "horizontal"]) {
    const frames: (() => void)[] = [];
    const listeners = new Set<() => void>();
    const writes: number[][] = [];
    const main = {
      tagName: "MAIN", isConnected: true, scrollTop: 40, scrollLeft: 0,
      scrollHeight: 4000, clientHeight: 800, scrollWidth: 2000, clientWidth: 1000,
      contains: (el: unknown) => el === main,
      scrollTo({ left, top }: { left: number; top: number }) {
        writes.push([left, top]);
        main.scrollTop = Math.max(0, top);
        main.scrollLeft = left;
      },
    };
    let hit: typeof main | null = main;
    const window = {
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      requestAnimationFrame: (fn: () => void) => frames.push(fn), cancelAnimationFrame() {},
      setTimeout, clearTimeout,
      getComputedStyle: () => ({ overflowX: "auto", overflowY: mode === "hidden" ? "hidden" : "auto" }),
    };
    const helper = runInNewContext(buildPageHelperBootstrap(), { window, document: { elementFromPoint: () => hit } });
    helper.beginScroll(500, 400);
    const done = mode === "failed" ? helper.finishScroll() : mode === "horizontal" ? helper.finishScroll(320, 0) : helper.finishScroll(0, -960);
    if (mode !== "failed") frames.shift()!();
    if (mode === "late" || mode === "blocked") for (const received of listeners) received();
    if (mode === "late") main.scrollTop = 19;
    if (mode === "replaced") hit = null;
    while (frames.length) frames.shift()!();
    const motion = await done;
    assert.equal(motion.moved, ["lost", "late", "horizontal"].includes(mode), mode);
    assert.equal(main.scrollTop, mode === "lost" ? 0 : mode === "late" ? 19 : 40, mode);
    assert.deepEqual(writes, mode === "lost" ? [[0, -920]] : mode === "horizontal" ? [[320, 40]] : [], mode);
    assert.equal(listeners.size, 0);
  }
});
