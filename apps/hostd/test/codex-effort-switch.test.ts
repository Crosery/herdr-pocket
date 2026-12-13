import assert from "node:assert/strict";
import test from "node:test";
import { Host } from "../src/host.ts";
import type { Agent, RpcParams } from "@herdr-pocket/protocol";

const leaf = "gpt-6.3-astra";
const levels = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const composer = (draft = "Ask Codex to do anything") => `────────────\n› ${draft}\n────────────`;
function fixture(model = `demo/${leaf}`) {
  const raw: Agent = {
    deviceId: "remote",
    key: "remote/hc:pane",
    localId: "pane",
    source: "hc",
    harness: "codex",
    model,
    thinkingLevel: "xhigh",
    status: "idle",
    isShell: false,
    programPid: 101,
    sessionKey: "codex:fixture",
    updatedAt: 1,
  };
  const host = new Host({
    config: { deviceId: raw.deviceId, name: "fixture", server: "http://127.0.0.1:1", token: "fixture" },
    autoStartUniflo: false,
    log: () => {},
  });
  host.hc.terminals.set(raw.localId, {
    address: raw.localId,
    foreground: { pid: 101, name: "codex", argv: ["codex", "--no-daemon"] },
  });
  const writes: string[] = [];
  let screen = `${composer()}\n  GPT-6.3 Astra xhigh · ~/project\n  ? for shortcuts`;
  host["publishNow"] = () => {
    host.agents = [host["observedModels"].project(raw)];
  };
  host["publishNow"]();
  host.hc.list = async () => {};
  host.hc.input = async () => {
    throw Error("must not clear or type into a draft");
  };
  host.hc.keys = async () => assert.fail("must not reselect a model, interrupt or confirm defaults");
  host.hc.snapshotText = async () => screen;
  host.hc.snapshotWithMeta = async () => ({
    text: screen,
    ansi: screen.replace("Ask Codex", "\x1b[2mAsk Codex"),
    cursor: { x: 2, y: screen.split("\n").findLastIndex((line) => line.startsWith("›")), visible: true },
    cols: 120,
    rows: 24,
  });
  host.hc.send = async (_addr, line) => {
    writes.push(line);
    const level = line.split("=")[1];
    if (!level) throw Error("reopened ambiguous model picker");
    // The animated banner may keep the previous level in the footer.
    screen = `• Model changed to ${model} ${level} for this session only\n${composer()}\n  GPT-6.3 Astra xhigh · ~/project`;
  };
  const change = (thinkingLevel: string, extra = {}) =>
    host["handlers"]["agent.setModel"](
      { agent: raw.key, thinkingLevel, ...extra } as RpcParams<"agent.setModel">,
      "fixture",
    );
  return {
    host,
    raw,
    writes,
    change,
    screen: (value: string) => {
      screen = value;
    },
  };
}

test("remote effort-only RPC stays on the selected Codex thread for seven levels, bare and scoped", async () => {
  for (const model of [leaf, `demo/${leaf}`]) {
    const f = fixture(model);
    for (const level of ["persistent", ...levels]) {
      const r = await f.change(level);
      assert.equal(r.application, "observed");
      assert.equal(r.currentThinking, level);
      assert.equal(r.currentModel, model);
      assert.equal(f.host.agents[0]?.sessionKey, f.raw.sessionKey);
      assert.equal(f.writes.at(-1), `/model --reasoning=${level}`);
    }
    assert.equal(f.writes.length, 8);
  }
});

test("busy, changed instance, blocked and unsent terminal drafts do not receive any writes", async () => {
  for (const draft of ["UNSENT NOTE", "first line\nsecond line", "/model", "Ask Codex to do anything else"]) {
    const f = fixture();
    f.screen(`${composer(draft)}\n GPT-6.3 Astra xhigh · ~/project`);
    await assert.rejects(f.change("persistent"));
    assert.deepEqual(f.writes, []);
  }
  const f = fixture();
  for (const target of [{ programPid: 102 }, { sessionKey: "codex:else" }, { sessionClearedAt: 1 }, { model: leaf }]) {
    await assert.rejects(f.change("high", { target: { ...f.raw, ...target } }));
  }
  for (const level of ["bogus", "high --model other", "low\n/new"]) await assert.rejects(f.change(level));
  for (const status of ["working", "blocked", "unknown"] as const) {
    f.host.agents[0]!.status = status;
    await assert.rejects(f.change("persistent"));
  }
  assert.deepEqual(f.writes, []);
});

test("a delayed repaint must confirm the exact model and effort, never an old acknowledgement", async () => {
  const f = fixture();
  let reads = 0;
  const old = `• Model changed to ${f.raw.model} persistent for this session only\n${composer()}\n GPT-6.3 Astra xhigh · ~/project`;
  f.screen(old);
  f.host.hc.send = async (_id, text) => {
    f.writes.push(text);
    f.host.hc.snapshotText = async () =>
      ++reads < 3 ? old : `${composer()}\n GPT-6.3 Astra · demo persistent · ~/project`;
  };
  const res = await f.change("persistent");
  assert.equal(res.application, "observed");
  assert.equal(res.currentThinking, "persistent");
  assert.equal(f.writes.length, 1);
  assert.ok(reads >= 3);
});

test("refused command and stale model never fall back to a second command or a different provider", async () => {
  const f = fixture();
  f.host.hc.send = async (_id, text) => {
    f.writes.push(text);
    f.screen(
      `■ Model '${f.raw.model}' is unavailable. Use /model to see available models.\n${composer()}\n GPT-6.3 Astra xhigh · ~/project`,
    );
  };
  await assert.rejects(f.change("persistent"), /不可用|不支持/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.host.agents[0]!.thinkingLevel, "xhigh");
});

test("a typed placeholder is a draft, even if its plain text matches the empty hint", async () => {
  for (const x of [26, 2]) {
    const f = fixture();
    const text = await f.host.hc.snapshotText("pane");
    f.host.hc.snapshotWithMeta = async () => ({
      text,
      ansi: text,
      cols: 120,
      rows: 24,
      cursor: { x, y: 1, visible: true },
    });
    await assert.rejects(f.change("persistent"));
    assert.deepEqual(f.writes, []);
  }
});

test("standalone Enter requires the exact command, never mixed user input", async () => {
  const f = fixture();
  let enters = 0;
  f.host.hc.send = async (_id, text, _enter, options) => {
    f.screen(composer(text + " extra"));
    await options?.beforeEnter?.();
    enters++;
    throw Error("unchecked");
  };
  await assert.rejects(f.change("high"));
  assert.equal(enters, 0);
});

test("a mirrored Herdr pane uses its matching core terminal and preserves its draft guard", async () => {
  const f = fixture();
  f.raw.source = "herdr";
  f.host["publishNow"]();
  f.host.herdr.send = async () => assert.fail("do not blindly type into a plain-text mirror");
  const result = await f.change("persistent");
  assert.equal(result.application, "observed");
  assert.deepEqual(f.writes, ["/model --reasoning=persistent"]);
});
