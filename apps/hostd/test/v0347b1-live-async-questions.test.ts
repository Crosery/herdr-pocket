import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConvEvent, EventBody } from "@herdr-pocket/protocol";
import { HcAdapter, detectScreenInteraction, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { cleanTitle } from "../src/util.ts";

const ask = "functions.request_user_input_async";
const question = "先验证交互还是先做回归？";
const options = ["先验证交互", "先做回归"];
const banner = [
  "• Working (17m 15s • esc to interrupt)",
  "• Queued follow-up inputs",
  "  ? 1 question",
  "    ⇧← to answer",
  "                                     New activity · ↓ Back to bottom · esc",
  "› Ask Codex to do anything",
  "  GPT-6.3 Astra persistent · ~/workspace/demo · 阅读阶段任务书并重构核心架构",
  "  ↑ previous · ↓ next · enter collapse · esc back     Persistent (17m 15s)",
].join("\n");

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "pocket-async-question-"));
  const prior = process.env.HERDR_POCKET_HOME;
  process.env.HERDR_POCKET_HOME = base;
  const host = new Host({ config: { server: "https://pocket.example.com", token: randomUUID(), deviceId: randomUUID(), name: "fixture" }, autoStartUniflo: false, log: () => {} });
  t.after(() => {
    host.stop();
    if (prior === undefined) delete process.env.HERDR_POCKET_HOME;
    else process.env.HERDR_POCKET_HOME = prior;
    rmSync(base, { recursive: true, force: true });
  });
  const sessionKey = "codex:" + randomUUID();
  const term: HcTerminal = {
    address: "fixture", state: "live", cwd: base, title: "Action Required | 交互验证",
    status: { app: "codex", state: "working" }, status_ms: Date.now(), turn: 1, labels: {},
  };
  let screen = "• Working (esc to interrupt)";
  host.hc.terminals.set(term.address, term);
  host.hc.snapshotWithMeta = async () => ({ text: screen, cols: 100, rows: 30, altScreen: false, ansi: "" });
  host.hc.read = async () => ({ text: screen });
  host.uniflo.sessions = [{ key: sessionKey, harness: "codex", cwd: base, status: "work", updated_at: Date.now() }];
  const current = () => {
    host.agents = host.collect();
    return host.agents.find(x => x.localId === term.address)!;
  };
  const key = current().key;
  assert.equal(current().sessionKey, sessionKey);
  const callId = randomUUID();
  const emit = (event: EventBody, extras: Partial<ConvEvent> = {}) =>
    host["observeLiveSessionEvent"](sessionKey, { session: sessionKey, id: randomUUID(), ts: Date.now(), ...event, ...extras } as ConvEvent);
  const start = (id = callId, name = ask) => emit({ kind: "tool_call", name, call_id: id, input: { questions: [{ title: question, options }] } });
  const result = (output: string, id: string = callId, name?: string, error = false) =>
    emit({ kind: "tool_result", call_id: id, name, output, is_error: error });
  const ack = () => result('{"accepted":true}');
  const scan = async (next: string) => {
    await host["refreshScreenQueues"]();
    screen = next;
    await host["refreshScreenQueues"]();
    return current();
  };
  const live = () => host["liveQuestionToolByAgent"].get(key);
  return { host, term, current, sessionKey, callId, emit, start, result, ack, scan, live };
}

test("a collapsed question is not a permission menu and never supplies navigation choices", () => {
  for (const hint of ["⇧←", "⇧↵"]) {
    const screen = banner.replace("⇧←", hint);
    const interaction = detectScreenInteraction(screen, { harness: "codex", rawStatusKind: "permission" });
    assert.equal(interaction?.kind, "question");
    assert.equal(interaction?.choices, undefined);
    assert.equal(interaction?.prompt, "1 question");
  }
  const term: HcTerminal = {
    address: "fixture", status: { app: "codex", state: "blocked", kind: "permission", msg: "1 question" },
    title: "Action Required | 检查修改",
  };
  const a = HcAdapter.toAgent(term, "fixture");
  assert.equal(a.status, "blocked");
  assert.equal(a.statusKind, "question");
  assert.equal(a.title, "检查修改");
  assert.equal(HcAdapter.statusKind({ ...term, status: { ...term.status, msg: "Do you want to run this command?" } }), "permission");
  assert.equal(HcAdapter.statusKind({ ...term, status: { ...term.status, kind: "auth" } }), "auth");
});

test("title cleanup touches only a leading status decoration with useful text after it", () => {
  assert.equal(cleanTitle("✳ Action Required | 任务 A"), "任务 A");
  assert.equal(cleanTitle("报告 Action Required | 任务 A"), "报告 Action Required | 任务 A");
  assert.equal(cleanTitle("Action Required"), "Action Required");
  assert.equal(cleanTitle("Action Required | "), "Action Required |");
});

test("a real async question outlives its accepted receipt, running work, unrelated results and sync fallback TTL", async t => {
  const h = fixture(t);
  h.start();
  assert.equal(h.current().interaction?.prompt, question);
  h.ack();
  assert.equal(h.live()?.callId, h.callId);
  h.emit({ kind: "reasoning", text: "继续处理其他工作" });
  h.emit({ kind: "assistant_message", text: "我在等你选择。" });
  const other = randomUUID();
  h.emit({ kind: "tool_call", name: "exec_command", call_id: other, input: {} });
  h.result("done", other, "exec_command");
  h.result("done", "", "exec_command");
  h.result("other", randomUUID(), ask);
  h.live()!.detectedAt -= 60_000; // elapsed minute of concurrent work, not a timer or a deadline
  const current = h.current();
  assert.equal(current.status, "blocked");
  assert.equal(current.statusKind, "question");
  assert.equal(current.interaction?.source, "structured_tool");
  assert.equal(current.interaction?.prompt, question);
  assert.equal(current.interaction?.choices, undefined, "structured options must never masquerade as a visible keyboard menu");
  h.emit({ kind: "user_message", text: options[0]! });
  assert.equal(h.live(), undefined);
  assert.equal(h.current().interaction, undefined);
});

test("the real current question supersedes the collapsed count, but not an actual auth or permission menu", async t => {
  const h = fixture(t);
  h.term.status = { app: "codex", state: "blocked", kind: "permission", msg: "1 question" };
  h.start();
  h.ack();
  const live = await h.scan(banner);
  assert.equal(live.statusKind, "question");
  assert.equal(live.interaction?.prompt, question);
  assert.equal(live.statusNote, question);
  assert.equal(live.interaction?.source, "structured_tool");
  assert.equal(live.interaction?.choices, undefined);
  h.emit({ kind: "turn_end" });
  assert.equal(h.live()?.callId, h.callId);
  h.term.status = { app: "codex", state: "blocked", kind: "auth", msg: "Sign in" };
  assert.equal(h.current().statusKind, "auth");
  h.term.status = { app: "codex", state: "blocked", kind: "permission", msg: "Do you want to run this command?" };
  const permission = await h.scan("Do you want to run this command?\n› 1. Allow once\n  2. No\nEnter to select");
  assert.equal(permission.interaction?.kind, "permission");
  assert.equal(permission.interaction?.choices?.length, 2);
  h.term.status = { app: "codex", state: "working" };
  const expanded = await h.scan(["Question 1/1", question, "› 1. " + options[0], "  2. " + options[1], "Enter to select"].join("\n"));
  assert.equal(expanded.interaction?.source, "terminal");
  assert.deepEqual(expanded.interaction?.choices?.map(x => x.label), options);
});

test("only the current ask can settle, on real answer, explicit failure or terminal exit, never on a late previous result", async t => {
  const h = fixture(t);
  h.start();
  h.ack();
  const latest = randomUUID();
  h.start(latest);
  h.result('{"accepted":true,"answers":["old"]}', h.callId, ask);
  assert.equal(h.live()?.callId, latest);
  h.result('{"accepted":true,"answers":["choice"]}', latest);
  assert.equal(h.live(), undefined);
  h.start();
  h.result('{"accepted":true}', h.callId, ask, true);
  assert.equal(h.live(), undefined);
  h.start();
  h.ack();
  h.term.status = { app: "codex", state: "done" };
  assert.equal(h.current().interaction, undefined);
  assert.equal(h.live(), undefined);
  h.term.status = { app: "codex", state: "working" };
  h.start(h.callId, "request_user_input");
  h.ack();
  assert.equal(h.live(), undefined, "sync tools do not have async acknowledgements");
});

test("new session on the same terminal never inherits an unresolved async question", async t => {
  const h = fixture(t);
  h.start();
  h.ack();
  assert.ok(h.live());
  const next = "codex:" + randomUUID();
  h.host.uniflo.sessions = [{ key: next, harness: "codex", cwd: h.term.cwd!, status: "work", updated_at: Date.now() }];
  const current = h.current();
  assert.equal(current.sessionKey, next);
  assert.equal(current.interaction, undefined);
  assert.equal(h.live(), undefined);
});

test("an acknowledged question cannot be resurrected by its last collapsed screen after an answer", async t => {
  const h = fixture(t);
  h.start();
  h.ack();
  assert.equal((await h.scan(banner)).interaction?.prompt, question);
  h.emit({ kind: "user_message", text: options[0]! });
  assert.equal(h.live(), undefined);
  assert.equal((await h.scan(banner)).interaction, undefined);
  h.start(randomUUID());
  assert.equal((await h.scan(banner)).interaction?.prompt, question);
});

test("an older user event, injected notice or anonymous unrelated tool cannot settle an async question", async t => {
  const h = fixture(t);
  const earlier = Date.now();
  h.emit({ kind: "tool_call", call_id: h.callId, name: ask, input: { title: question } }, { pos: "2" });
  h.ack();
  h.emit({ kind: "user_message", text: "earlier" }, { pos: "1", ts: earlier });
  h.emit({ kind: "user_message", text: "not a reply", synthetic: true });
  h.result("not the same operation", "");
  assert.equal(h.live()?.callId, h.callId);
  h.emit({ kind: "user_message", text: "actual reply" }, { pos: "3" });
  assert.equal(h.live(), undefined);
});
