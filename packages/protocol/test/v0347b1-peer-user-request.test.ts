import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { parsePeerProtocolEnvelope, unwrapEnvelopeTitle } from "../src/index.ts";

const sender = "device/hc:fixture";
const text = '先看 "状态": 有结论再答复。';
const wrap = (body: string) => "<USER_REQUEST>\r\n" + body + "\r\n</USER_REQUEST>";
const id = randomUUID();
const messages = [
  { type: "peer_message", id, from: sender, text, replyVia: "hrp agents reply <id> <text>" },
  { type: "peer_reply", replyTo: id, from: sender, text, note: "Peer reply delivered automatically; do NOT call hrp agents reply on a peer_reply." },
];

test("one complete USER_REQUEST envelope preserves both strict peer protocols and title text", () => {
  for (const payload of messages) {
    const body = JSON.stringify(payload);
    const expected = { kind: payload.type, id, from: sender, text };
    for (const raw of [body, wrap(body), " \n" + wrap(body) + "\n ", "<USER_REQUEST>" + body + "</USER_REQUEST>"]) {
      assert.deepEqual(parsePeerProtocolEnvelope(raw), expected);
      assert.equal(unwrapEnvelopeTitle(raw), text);
    }
  }
});

test("wrapper cannot turn mixed content, spoofed senders, duplicate fields or malformed wire data into peer cards", () => {
  for (const payload of messages) {
    const body = JSON.stringify(payload);
    const bad = [
      "preface " + wrap(body), wrap(body) + " tail", wrap(wrap(body)), wrap(body) + wrap(body),
      wrap(body).replace("</USER_REQUEST>", ""), wrap(body).replace("<USER_REQUEST>", "<USER_REQUEST x>"),
      wrap(body).toLowerCase(), wrap("```json\n" + body + "\n```"), wrap(body + body),
      wrap(JSON.stringify({ ...payload, arbitrary: "noise" })), wrap(JSON.stringify({ ...payload, from: "not-a-device" })),
      wrap(JSON.stringify({ ...payload, text: null })), wrap(JSON.stringify({ ...payload, text: undefined })),
      wrap(body.replace(',"from":', ',"from":"other/hc:fixture","from":')),
      wrap(JSON.stringify({ ...payload, ...(payload.type === "peer_reply" ? { note: "unexpected" } : { id: "invalid" }) })),
    ];
    for (const raw of bad) assert.equal(parsePeerProtocolEnvelope(raw), null);
  }
});
