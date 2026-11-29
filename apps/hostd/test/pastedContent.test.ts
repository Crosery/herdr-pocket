import { test } from "node:test";
import assert from "node:assert/strict";
import { sameMessage, textWithFiles, unwrapPastedContent, type Agent, type ConvEvent } from "@herdr-pocket/protocol";
import { InputWaits } from "../src/waiting.ts";
import { cleanEvent } from "../src/uniflo.ts";

const BODY = [
  "可以的，这个方案没问题，请基于我们目前已经存在的服务继续梳理",
  "",
  "依赖外部的接口有哪些请盘清楚",
  "",
  "然后说明 RSS 来源的信息是怎么进入消息队列的，过滤具体怎么走",
  "还有工具包、好友记录、记忆和任务模块",
].join("\n");

/** The transcript copy of a Chat UI send when the TUI input box already held stray keys (`draft`). */
const wrapped = (body: string, prefix = "draft", closeWithId = true) =>
  `${prefix ? `${prefix}\n\n` : ""}<pasted_content id="3ffa">\n${body}\n</pasted_content${closeWithId ? ' id="3ffa"' : ""}>`;

test("unwrapPastedContent removes paste tags and keeps every body in place", () => {
  assert.deepEqual(unwrapPastedContent("没有标签的普通消息"), { text: "没有标签的普通消息", pasted: [] });
  const a = unwrapPastedContent(wrapped(BODY));
  assert.equal(a.text, `draft\n\n${BODY}`);
  assert.deepEqual(a.pasted, [BODY]);
  const b = unwrapPastedContent(wrapped(BODY, "", false));
  assert.equal(b.text, BODY);
  const two = unwrapPastedContent('<pasted_content id="a">\n第一段\n</pasted_content>\n中间\n<pasted_content id="b">第二段</pasted_content>');
  assert.equal(two.text, "第一段\n中间\n第二段");
  assert.deepEqual(two.pasted, ["第一段", "第二段"]);
  // Unclosed tag: not a block, left untouched.
  const open = '<pasted_content id="x">\n只有开头';
  assert.deepEqual(unwrapPastedContent(open), { text: open, pasted: [] });
});

test("sameMessage matches a paste-wrapped transcript copy with stray prefix keys (image-2 case)", () => {
  assert.equal(sameMessage(wrapped(BODY), BODY), true);
  assert.equal(sameMessage(wrapped(BODY, "draft", false), BODY), true);
  assert.equal(sameMessage(wrapped(BODY, ""), BODY), true);
  // CRLF and PTY whitespace shifts inside the block still match.
  assert.equal(sameMessage(wrapped(BODY).replace(/\n/g, "\r\n"), BODY), true);
  assert.equal(sameMessage(wrapped(BODY.replace(/\n\n/g, "\n")), BODY), true);
  // Symmetric: the wrapped copy as the "sent" side.
  assert.equal(sameMessage(BODY, wrapped(BODY)), true);
  // Short single-line sends too (no fuzzy length heuristics involved).
  assert.equal(sameMessage(wrapped("好"), "好"), true);
  // Attachments sent inside the paste.
  const withPic = textWithFiles("看看这张图", ["/tmp/pocket-test/image-1.png"]);
  assert.equal(sameMessage(wrapped(withPic), withPic, true), true);
});

test("sameMessage never pairs a paste-wrapped copy with different words", () => {
  assert.equal(sameMessage(wrapped(BODY), `${BODY}，再补充一句`), false);
  assert.equal(sameMessage(wrapped("不好"), "好"), false);
  // Only the stray prefix: that was never what the client sent.
  assert.equal(sameMessage(wrapped(BODY), "draft"), false);
  // Plain suffix matches without a paste boundary stay unmatched (no fuzzy endsWith).
  assert.equal(sameMessage("不好", "好"), false);
  assert.equal(sameMessage(`draft\n\n${BODY}`, BODY), false);
});

test("cleanEvent keeps paste tags in user_message text so clients can still see the paste boundary", () => {
  const raw = { id: "u1", session: "claude:s", ts: 1, kind: "user_message", text: wrapped(BODY) } as ConvEvent & Record<string, unknown>;
  const out = cleanEvent(raw);
  assert.equal(out?.kind, "user_message");
  assert.equal(out && "text" in out ? out.text : "", wrapped(BODY));
});

test("InputWaits drops a waiting send once the transcript shows it paste-wrapped behind stray keys", async () => {
  const agent: Agent = {
    key: "d/hc:t1",
    deviceId: "d",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    status: "working",
    isShell: false,
    updatedAt: 0,
    sessionKey: "claude:s",
  };
  const w = new InputWaits();
  w.add(agent.key, "q1", "好", 1_000);
  w.add(agent.key, "q2", textWithFiles("看看这张图", ["/tmp/pocket-test/image-1.png"]), 1_000);
  const events: ConvEvent[] = [
    { id: "u1", session: "claude:s", ts: 2_000, kind: "user_message", text: wrapped("好") },
    {
      id: "u2",
      session: "claude:s",
      ts: 2_500,
      kind: "user_message",
      text: wrapped(textWithFiles("看看这张图", ["/tmp/pocket-test/image-1.png"])),
    },
  ];
  assert.equal(await w.settle([agent], async () => events, 3_000), true);
  assert.equal(w.list(agent.key).length, 0);
});

test("InputWaits keeps a paste-sized send waiting while the transcript has no copy of it", async () => {
  const agent: Agent = {
    key: "d/hc:t1",
    deviceId: "d",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    status: "working",
    isShell: false,
    updatedAt: 0,
    sessionKey: "claude:s",
  };
  const w = new InputWaits();
  w.add(agent.key, "q1", BODY, 1_000);
  const events: ConvEvent[] = [{ id: "u0", session: "claude:s", ts: 500, kind: "user_message", text: "另一条更早的消息" }];
  await w.settle([agent], async () => events, 3_000);
  assert.equal(w.list(agent.key).length, 1);
});
