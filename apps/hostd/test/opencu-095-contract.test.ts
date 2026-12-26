import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { ComputerUseEngine, normalizeOpenCuToolInvocation as normalize } from "../src/computerUseEngine.ts";

const app = "Notes";
const text = "  第一行\n第二行  ";
const region = { x: 0, y: 0, width: 64, height: 64 };
const state = { content: [{ type: "text", text: "Window: Notes" }] };
const read = { tool: "get_app_state", args: { app } };
const click = { tool: "click", args: { target: "保存" } };

test("desktop OCR aliases, guarded actions and inline waits retain v0.9.5 options and caller data", () => {
  const options = { region, ocrSinceSignature: "cursor", waitForText: "Ready", waitTimeoutMs: 0, lossless: true, disableDiff: true };
  for (const tool of ["ocr", "read_text"]) {
    assert.deepEqual(normalize(tool, { application: app, ...options }, "macos"),
      { tool: read.tool, args: { app, ...options, includeOCR: true } });
  }
  assert.deepEqual(normalize("click", { app, ...click.args }, "macos").args, { app, ocrTarget: "保存" });
  assert.deepEqual(normalize("press_key", { app, key: "ENTER" }, "macos").args, { app, key: "Return" });
  const guard = { ocrContains: ["保存"], ocrExact: "保存", ocrNotContains: "失败", regionChanged: true, threshold: 0.5, region };
  const until = { textAppears: "成功", textGone: "保存", regionChanged: true, regionSettled: true, newDialog: true, region };
  const semantic = { method: "click", target: { role: "button", identifier: "save" } };
  const secondary = { method: "perform_secondary_action", action: "show_menu", element_index: 0 };
  const actions = [
    { action: "click", target: "保存", guard, until },
    { type: "type", value: text }, { action: "hotkey", keys: ["super", "a"] },
    { op: "shortcut", key: "ctrl+ENTER" }, { op: "paste", text },
    { action: "wait", ms: 800 }, { op: "delay", ms: 1, until }, { type: "sleep", ms: 1 },
    semantic, secondary, { op: "perform_secondary_action", action: "show_menu", element_index: 0 },
  ];
  const args = { app, actions, includeOCR: true, ...options };
  const before = structuredClone(args);
  assert.deepEqual(normalize("run_actions", args, "macos").args, {
    ...args, actions: [
      { method: "click", ocrTarget: "保存", guard, until },
      { method: "type_text", text }, { method: "press_key", key: "super+a" },
      { method: "press_key", key: "ctrl+Return" }, { method: "paste", text, format: "text" },
      { method: "wait", ms: 800 }, { method: "wait", ms: 1, until }, { method: "wait", ms: 1 },
      semantic, secondary, secondary,
    ],
  });
  assert.deepEqual(normalize("run_actions", args, "android").args, before);
  assert.deepEqual(args, before);
  for (const explicit of [{ x: 0, y: 0 }, { x: 0 }, { y: 0 }, { element_index: 0 }, { ocrTarget: { text: "取消" } }]) {
    const mixed = { ...explicit, target: "保存" };
    assert.deepEqual(normalize("click", mixed, "macos").args, mixed);
  }
});

type Call = { name: string; arguments: Record<string, unknown> };
type Reply = { result?: object; error?: { code: string; message: string } };

// A transport-only fake: no binaries, system settings, event socket or real input.
function fixture(t: TestContext) {
  const calls: Call[] = [];
  const replies: Reply[] = [];
  const children: EventEmitter[] = [];
  const engine = new ComputerUseEngine({
    enableMacEventSock: false,
    runtimeDeps: { platform: "darwin", homeDir: tmpdir(), env: {} },
    spawnOpenCu() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
      children.push(child);
      stdin.on("data", (data: Buffer) => {
        const { id, method, params } = JSON.parse(data.toString());
        if (id === undefined) return;
        if (method === "tools/call") calls.push(params);
        const reply = method === "tools/call" ? replies.shift() ?? { result: state } : { result: {} };
        stdout.write(JSON.stringify({ id, jsonrpc: "2.0", ...reply }) + "\n");
      });
      return child as unknown as ChildProcess;
    },
  });
  t.after(async () => { await engine.shutdown(); for (const child of children) child.emit("exit", 0); });
  return { engine, calls, replies, children };
}

test("MCP receives canonical actions and only inherits a confirmed app from the current session", async t => {
  const { engine, calls, replies } = fixture(t);
  const session = await engine.act({ tool: "ocr", args: { app } });
  assert.deepEqual(calls[0], { name: "get_app_state", arguments: { app, includeOCR: true } });
  await engine.act({ tool: "run_actions", args: { actions: [{ action: "click", ...click.args }, { action: "wait", ms: 800 }] } });
  assert.deepEqual(calls[1], { name: "run_actions", arguments: { app, actions: [{ method: "click", ocrTarget: "保存" }, { method: "wait", ms: 800 }] } });
  await assert.rejects(engine.act({ ...click, sessionId: session.sessionId + "-stale" }), { code: "conflict" });
  assert.equal((await engine.act({ ...click, agentKey: "another" })).errorCode, "OBSERVATION_REQUIRED");
  replies.push({ result: { ...state, _meta: { "opencu/agentDesktop": { consentPending: true } } } });
  await engine.act({ tool: "read_text", args: { app } });
  assert.equal((await engine.act(click)).errorCode, "OBSERVATION_REQUIRED");
  replies.push({ result: { ...state, _meta: { "opencu/agentDesktop": { consentPending: false } } } });
  await engine.act({ tool: "agent_desktop", args: { action: "status" } });
  assert.equal((await engine.act(click)).errorCode, "OBSERVATION_REQUIRED");
  assert.deepEqual(calls.map(c => c.name), ["get_app_state", "run_actions", "get_app_state", "agent_desktop"]);
});

test("v0.9.5 state failures give actionable diagnostics without a mutation replay", async t => {
  const { engine, replies, calls } = fixture(t);
  for (const [code, expected] of [
    ["OCR_AMBIGUOUS", /多处.*includeOCR.*region.*element_index/],
    ["OCR_NOT_FOUND", /未找到.*includeOCR.*region.*element_index/],
    ["MACRO_GUARD_FAILED", /界面已变化.*get_app_state.*不要重放/],
    ["MACRO_DRIFT", /界面已变化.*get_app_state.*不要重放/],
    ["SCREENSHOT_REQUIRED", /includeScreenshot.*ocrTarget.*guard/],
    ["WINDOW_CHANGED", /窗口已切换.*get_app_state/],
    ["SCREEN_CAPTURE_PROTECTED", /防录屏.*亲自处理/],
  ] as const) {
    await engine.act(read);
    const before = calls.length;
    replies.push({ result: { isError: true, _meta: { "opencu/error": code }, content: [{ type: "text", text: "screen recording" }] } });
    const res = await engine.act(click);
    assert.equal(res.errorCode, code);
    assert.match(res.errorMessage!, expected);
    if (!code.startsWith("OCR_")) {
      assert.equal((await engine.act({ ...click, args: { app, ...click.args } })).errorCode, "OBSERVATION_REQUIRED");
    }
    assert.equal(calls.length, before + 1);
  }
});

test("focus breaker retires only the damaged connection; no reconnect, stale binding or physical desktop fallback", async t => {
  const { engine, replies, calls, children } = fixture(t);
  const desktop = { tool: "agent_desktop", args: { action: "start" } };
  await engine.act(desktop);
  const first = await engine.act(read);
  const other = await engine.act({ ...read, agentKey: "another" });
  const code = "OPAQUE_FOCUS_STOLE";
  replies.push({ result: { isError: true, content: [{ type: "text", text: code + ": lost" }] } });
  const failed = await engine.act(click);
  assert.match(failed.errorMessage!, /click.*焦点.*get_app_state/);
  assert.equal(engine.getSession(first.sessionId)?.targetApp, undefined);
  assert.equal(engine.getSession(other.sessionId)?.targetApp, app);
  const before = calls.length;
  assert.equal((await engine.act(click)).errorCode, "OBSERVATION_REQUIRED");
  assert.equal((await engine.act(read)).errorCode, "OBSERVATION_REQUIRED");
  assert.equal(calls.length, before);
  assert.equal(children.length, 2);
  await engine.act(desktop);
  assert.equal(children.length, 3);
  assert.ok((await engine.act(read)).ok);
  children[0]!.emit("exit", 0);
  assert.ok((await engine.act(click)).ok);
  replies.push({ error: { code, message: "lost" } });
  assert.match((await engine.act(click)).errorMessage!, /click.*焦点/);
  await engine.stop({ actor: "user", sessionId: first.sessionId });
  assert.equal((await engine.act({ ...desktop, ownerDelegatedResume: true })).ownership, "stoppedByPerson");
  assert.equal(children.length, 3);
});
