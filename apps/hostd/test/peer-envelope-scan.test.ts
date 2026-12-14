import assert from "node:assert/strict";
import { test } from "node:test";
import { PeerTimeline, peerEnvelope, scanPeerEnvelopeSlices } from "../src/peerTimeline.ts";

const sender = "fixture/hc:writer";
const message = 'escaped " } \\ { 文字\n' + peerEnvelope("quoted", sender, "literal");
const envelope = peerEnvelope("delivery", sender, message);
const incomplete = '{"type":"peer_message","id":"wrapper","extra":[';
const complete = '{"type":"peer_message","id":"outer","text":"ok","from":"sender","extra":[';

// Bound work, not wall time. Count only reads of this input and the total JSON passed
// to the parser during the synchronous scan. Restore the parser even on a failed assertion.
function boundedScan(input: string) {
  let reads = 0;
  let parsed = 0;
  const measured = Object.assign(new String(input), {
    charCodeAt(index: number) {
      reads++;
      return input.charCodeAt(index);
    },
  });
  const parse = JSON.parse;
  try {
    JSON.parse = (source, reviver) => {
      parsed += source.length;
      return parse(source, reviver);
    };
    const hits = scanPeerEnvelopeSlices(measured as unknown as string);
    assert.ok(reads <= input.length, `${reads} character reads for ${input.length} input characters`);
    // Allow room for a placeholder per child, but never reparse its entire body in each ancestor.
    assert.ok(parsed <= input.length * 2, `${parsed} parsed characters for ${input.length} input characters`);
    return hits;
  } finally {
    JSON.parse = parse;
  }
}

for (const [label, prefix, suffix, winner] of [
  ["closed non-peer parents", incomplete, "]}", "delivery"],
  ["closed peer parents", complete, "]}", "outer"],
  ["invalid innermost token", incomplete, "!", "delivery"],
  ["unclosed parents", incomplete, "", "delivery"],
] as const) {
  test(`peer scanner visits disjoint ranges for ${label}`, () => {
    for (const depth of [16, 32, 64, 128]) {
      const wrapped = prefix.repeat(depth) + (suffix === "!" ? "!" + envelope : envelope + suffix.repeat(depth));
      const input = `before ${wrapped} after ${envelope}`;
      const hits = boundedScan(input);
      assert.deepEqual(
        hits.map((hit) => hit.parsed.id),
        [winner, "delivery"],
      );
      assert.equal(hits[0]!.slice, winner === "outer" ? wrapped : envelope);
      assert.equal(hits[1]!.parsed.text, message);
      for (const hit of hits) assert.equal(hit.slice, input.slice(hit.start, hit.end));
    }
  });
}

test("nested metadata retains the original bytes and malformed parents cannot hide later receipts", () => {
  const outer = complete + envelope + ',{"key":[true,null]}]}';
  const invalid = complete + incomplete + "!]}]}";
  const brokenString = '{"type":"peer_message","id":"open\\';
  const hits = scanPeerEnvelopeSlices(outer + invalid + brokenString + envelope);
  assert.deepEqual(
    hits.map((hit) => hit.slice),
    [outer, envelope],
  );
});

test("a changed copy does not consume a delivery and every later copy stays literal", () => {
  const timeline = new PeerTimeline();
  const owner = { agent: "fixture/hc:reader", sessionKey: "reader" };
  timeline.record({ id: "delivery", sender: { agent: sender } }, owner, envelope, { baselinePos: 1 });
  const changed = peerEnvelope("delivery", sender, "changed");
  const tail = envelope.repeat(256);
  const event = {
    kind: "user_message" as const,
    id: "turn",
    session: "reader",
    ts: 1,
    pos: "2:c0",
    text: changed + envelope + tail,
  };
  const result = timeline.projectMany(event, owner);
  assert.deepEqual(
    result.map((e) => [e.kind, e.id, "text" in e && e.text]),
    [
      ["user_message", "turn", changed],
      ["system", "turn#1", message],
      ["user_message", "turn#2", tail],
    ],
  );
  assert.deepEqual(timeline.projectMany(event, owner), result);
  const other = { ...event, id: "other" };
  assert.deepEqual(timeline.projectMany(other, owner), [other]);
});
