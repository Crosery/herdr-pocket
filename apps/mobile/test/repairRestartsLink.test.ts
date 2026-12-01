import assert from "node:assert/strict";
import test from "node:test";
import { pairingMustRestartLink } from "../src/lib/linkRestart.ts";

test("re-pairing that keeps the server and device id reopens the link itself", () => {
  assert.equal(pairingMustRestartLink({ server: "https://pocket.example.com", deviceId: "dev-1" }, { server: "https://pocket.example.com", deviceId: "dev-1" }), true);
});

test("a new device id or server is left to useRelayLink, which restarts on either change", () => {
  assert.equal(pairingMustRestartLink({ server: "https://pocket.example.com", deviceId: "dev-1" }, { server: "https://pocket.example.com", deviceId: "dev-2" }), false);
  assert.equal(pairingMustRestartLink({ server: "https://a.example.com", deviceId: "dev-1" }, { server: "https://b.example.com", deviceId: "dev-1" }), false);
});

test("first pairing on a fresh phone is left to useRelayLink", () => {
  assert.equal(pairingMustRestartLink({ server: null, deviceId: null }, { server: "https://pocket.example.com", deviceId: "dev-1" }), false);
});
