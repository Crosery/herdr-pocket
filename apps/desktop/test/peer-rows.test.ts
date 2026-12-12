import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, foldConvEventsIncremental } from "../src/lib/chatFold.ts";
import { foldEvents, foldMobileConvEventsIncremental } from "../../mobile/src/lib/chatFold.ts";
const sender = { agent: "host/hc:b", sessionKey: "codex:source", programPid: 1 };
const event = (id: string, pid = 1): ConvEvent => ({
  id,
  session: "codex:dest",
  ts: 1,
  kind: "system",
  subtype: "peer",
  peer: { id, sender: { ...sender, programPid: pid }, alias: "QA" },
  text: "same",
});
const human: ConvEvent = {
  kind: "user_message",
  id: "h",
  text: JSON.stringify({ type: "peer_message", from: sender.agent, id: "a", text: "same" }),
  session: "codex:dest",
  ts: 1,
};
for (const mode of ["standard", "compact", "expanded"] as const)
  test(`peer rows stay separate from human JSON and duplicate text in ${mode}`, () => {
    const page: ConvEvent[] = [
      human,
      event("a"),
      event("b"),
      { ...human, id: "real", text: "same" },
      event("c"),
      event("d", 2),
    ];
    const desk = foldConvEvents(page, mode);
    const mobile = foldEvents(page, mode);
    const expected = ["user", "peer", "user", "peer", "peer"];
    assert.deepEqual(
      desk.map((r) => r.kind),
      expected,
    );
    assert.deepEqual(
      mobile.map((r) => r.type),
      expected,
    );
    for (const r of [desk[1], mobile[1]]) {
      assert.ok(r && "messages" in r);
      assert.deepEqual(
        r.messages.map((v) => v.id),
        ["a", "b"],
      );
    }
    const initial = [
      ...page,
      { kind: "assistant_message", text: "Answer", id: "reply", session: human.session, ts: 2 } as ConvEvent,
    ];
    const extended = [...initial, event("e")];
    assert.deepEqual(
      foldConvEventsIncremental(foldConvEventsIncremental(null, initial, mode).cache, extended, mode).rows,
      foldConvEvents(extended, mode),
    );
    assert.deepEqual(
      foldMobileConvEventsIncremental(foldMobileConvEventsIncremental(null, initial, mode).cache, extended, mode).rows,
      foldEvents(extended, mode),
    );
  });

import { peerPane } from "../src/lib/peerPane.ts";
import { livePeer } from "@herdr-pocket/protocol";
test("directions follow current split, stale and duplicated senders are not actionable", () => {
  const leaf = (key: string) => ({
    type: "leaf" as const,
    id: key,
    weight: 1,
    content: { kind: "agent" as const, agentKey: key },
  });
  const split = {
    type: "split" as const,
    axis: "row" as const,
    weight: 1,
    id: "root",
    children: [leaf("a"), leaf("b")],
  };
  assert.equal(peerPane(split, "a", "b")?.side, "右侧");
  split.children.reverse();
  assert.equal(peerPane(split, "a", "b")?.side, "左侧");
  assert.equal(peerPane({ ...split, axis: "column" }, "a", "b")?.side, "上方");
  split.children.push(leaf("b"));
  assert.equal(peerPane(split, "a", "b"), undefined);
  const a = {
    ...sender,
    deviceId: "host",
    key: sender.agent,
    harness: "codex",
    localId: "b",
    source: "hc" as const,
    isShell: false,
    status: "idle" as const,
    updatedAt: 1,
  };
  assert.equal(livePeer(sender, { host: [a] }), a);
  assert.equal(livePeer(sender, { host: [a, a] }), undefined);
  assert.equal(livePeer(sender, { host: [{ ...a, programPid: 2 }] }), undefined);
  assert.equal(livePeer(sender, { host: [{ ...a, sessionKey: "other" }] }), undefined);
});
