import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { peerEnvelope } from "../src/peerTimeline.ts";
import type { ThreadReadResult } from "../src/spatialLayout.ts";

function fixture(deviceId: string) {
  return new Host({
    config: { deviceId, name: deviceId, token: "fixture", server: "https://pocket.example.com" },
    directBootstrapPath: null,
    autoStartUniflo: false,
    autoUpgrade: false,
    log() {},
  });
}

for (const route of ["local", "remote"] as const) {
  test(`read_thread ${route} preserves literal user text and attributes only the bound delivery`, async (t) => {
    const origin = fixture("fixture");
    t.after(() => origin.stop());
    const reader = route === "local" ? origin : fixture("viewer");
    if (reader !== origin) {
      t.after(() => reader.stop());
      reader.call = (device, method, params) => {
        assert.equal(device, "fixture");
        assert.equal(method, "session.events");
        return origin.callLocal(method, params);
      };
    }
    const target = "fixture/hc:reader";
    const session = "reader-session";
    origin.agents = [
      {
        key: target,
        deviceId: "fixture",
        localId: "reader",
        source: "hc",
        harness: "codex",
        cwd: "/repo",
        sessionKey: session,
        isShell: false,
        status: "idle",
        updatedAt: 1,
      },
    ];
    const sender = "fixture/hc:writer";
    const received = peerEnvelope("registered", sender, "bound message");
    const literal = peerEnvelope("example", sender, "documentation");
    const modified = peerEnvelope("registered", sender, "edited");
    origin["peerTimeline"].record(
      { id: "registered", sender: { agent: sender } },
      { agent: target, sessionKey: session },
      received,
      { baselinePos: 10 },
    );
    const user = (id: string, text: string, pos: string): ConvEvent => ({
      id,
      text,
      pos,
      kind: "user_message",
      ts: 1,
      session,
    });
    const events = [
      user("baseline", received + " old", "10:c0"),
      user("literal", literal, "11:c0"),
      user("mixed", `example ${literal}`, "12:c0"),
      user("altered", modified + " note", "13:c0"),
      user("turn", received + " human " + received, "14:c0"),
      user("copied", received, "15:c0"),
    ];
    origin.uniflo.events = async () => ({ events, more: false, nextBefore: null });
    // The first read must work without a preceding chat read to bind the delivery.
    const read = async () =>
      (await reader.peerControl({ action: "read_thread", target, hint: {} })) as ThreadReadResult;
    const page = await read();
    assert.deepEqual(
      page.events.map(({ eventId, sender, text }) => [eventId, sender, text]),
      [
        ["baseline", "user", received + " old"],
        ["literal", "user", literal],
        ["mixed", "user", `example ${literal}`],
        ["altered", "user", modified + " note"],
        ["turn#1", sender, "bound message"],
        ["turn", "user", "human " + received],
        ["copied", "user", received],
      ],
    );
    assert.deepEqual(await read(), page);
  });
}
