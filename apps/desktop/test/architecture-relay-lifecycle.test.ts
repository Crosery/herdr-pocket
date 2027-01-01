import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { startRelayLink, stopRelayLink } from "../src/lib/relay.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { getAssistantStateEtag, recordAssistantStateEtag } from "../src/lib/assistantStateEtag.ts";

test("desktop bootstrap hydrates on initial welcome and reconnect, rejects old socket frames and clears validators", async t => {
  const server = "https://pocket.example.com";
  const previous = settingsStore.get();
  const ws = globalThis.WebSocket;
  let socket!: Socket;
  class Socket {
    static OPEN = ws.OPEN;
    readyState: number = Socket.OPEN;
    onmessage?: (event: { data: string }) => void;
    constructor() { socket = this; }
    send() {}
    close() { this.readyState = ws.CLOSED; }
    receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  }
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    paths.push(new URL(input).pathname);
    return Response.json({ items: [], busy: false, state: {} });
  });
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.after(() => {
    stopRelayLink();
    globalThis.WebSocket = ws;
    settingsStore.set(previous);
  });
  await import("../src/lib/desktopRelayFeatures.ts");
  const { assistantStore } = await import("../src/lib/assistant.ts");
  settingsStore.set({ server, notifications: false });
  let oldSocket: Socket | undefined;
  for (const phase of ["initial", "reconnect"]) {
    const token = randomUUID();
    paths.length = 0;
    startRelayLink(server, token);
    socket.receive({ type: "welcome", serverVersion: "0.0.1" });
    await drain();
    assert.equal(liveStore.get().link, "online", phase);
    assert.ok(paths.includes("/v1/assistant"), phase);
    assert.ok(paths.includes("/v1/assistant/config"), phase);
    socket.receive({ type: "assistant_busy", busy: true });
    oldSocket?.receive({ type: "assistant_busy", busy: false });
    assert.equal(assistantStore.get().busy, true, phase);
    socket.receive({ type: "assistant_busy", busy: false });
    assert.equal(assistantStore.get().busy, false, phase);
    oldSocket = socket;
    const etag = randomUUID();
    recordAssistantStateEtag(server, token, etag);
    assert.equal(getAssistantStateEtag(server, token), etag);
    stopRelayLink();
    assert.equal(getAssistantStateEtag(server, token), null);
  }
});
