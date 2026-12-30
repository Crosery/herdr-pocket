import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import {
  PORTAL_AUDIO_BASE64_SIZE, PORTAL_AUDIO_BYTES, PORTAL_AUDIO_ENCODING,
  PORTAL_AUDIO_FRAMES, PORTAL_AUDIO_RATE, isPortalAudioEvent, isPortalAudioNonce,
  type PortalAudioEvent, type PortalAudioStatus,
} from "../src/portalAudio.ts";

// Synthetic UUID-shaped subscription identifier; no host or session is involved.
const nonce = "01234567-89ab-4cde-8fab-0123456789ab";
const header = { kind: "portal_audio", portalId: "calibration", audioNonce: nonce, seq: 1 } as const;

// One non-repeating calibration ramp, from the signed PCM16 minimum to maximum.
// Encode little-endian explicitly so native typed-array endianness cannot mask a mismatch.
const sampleBytes = Int16Array.BYTES_PER_ELEMENT;
const signedLimit = 1 << 15;
const samples = Array.from({ length: PORTAL_AUDIO_FRAMES }, (_, frame) =>
  Math.round(frame * (2 * signedLimit - 1) / (PORTAL_AUDIO_FRAMES - 1)) - signedLimit);
const bytes = Buffer.alloc(samples.length * sampleBytes);
samples.forEach((value, frame) => bytes.writeInt16LE(value, frame * sampleBytes));
const pcm = bytes.toString("base64");
const packet = { ...header, state: "pcm", pcm } satisfies PortalAudioEvent;

test("portal audio: UUID nonce has exactly five hexadecimal groups, including on the wire", () => {
  for (const audioNonce of [nonce, nonce.toUpperCase()]) {
    assert.ok(isPortalAudioNonce(audioNonce));
    assert.ok(isPortalAudioEvent({ ...packet, audioNonce }));
  }
  for (const audioNonce of [
    undefined, null, 1, {}, "", nonce.slice(1), nonce + "0", nonce + "\n",
    " " + nonce, "g" + nonce.slice(1), nonce.replaceAll("-", ""),
    nonce.replace("-", "_"), nonce.replace("7-8", "-78"),
  ]) {
    assert.equal(isPortalAudioNonce(audioNonce), false);
    assert.equal(isPortalAudioEvent({ ...packet, audioNonce }), false);
  }
});

test("portal audio v1: one mono PCM16LE packet survives JSON and base64 roundtrip sample-for-sample", () => {
  assert.equal(PORTAL_AUDIO_ENCODING, "element-pcm-v1");
  assert.equal(PORTAL_AUDIO_RATE, 24_000);
  assert.equal(PORTAL_AUDIO_FRAMES, 1024);
  assert.equal(PORTAL_AUDIO_BYTES, PORTAL_AUDIO_FRAMES * sampleBytes);
  assert.equal(PORTAL_AUDIO_BASE64_SIZE, Math.ceil(PORTAL_AUDIO_BYTES / 3) * 4);
  assert.equal(pcm.length, PORTAL_AUDIO_BASE64_SIZE);
  const received: unknown = JSON.parse(JSON.stringify(packet));
  assert.ok(isPortalAudioEvent(received) && received.state === "pcm");
  const decoded = Buffer.from(received.pcm, "base64");
  assert.equal(decoded.byteLength, PORTAL_AUDIO_BYTES);
  const view = new DataView(decoded.buffer, decoded.byteOffset, decoded.byteLength);
  assert.deepEqual(samples.map((_, frame) => view.getInt16(frame * sampleBytes, true)), samples);
});

test("portal audio: status packets are disjoint from PCM and unknown states fail closed", () => {
  const states = {
    waiting: true, paused: true, seeking: true, ended: true, denied: true,
    unsupported: true, changed: true, busy: true, interrupted: true,
  } satisfies Record<PortalAudioStatus, true>;
  for (const state of Object.keys(states)) {
    const status = { ...header, state };
    assert.ok(isPortalAudioEvent(status), state);
    for (const data of [pcm, "", null, undefined]) {
      assert.equal(isPortalAudioEvent({ ...status, pcm: data }), false, state);
    }
  }
  for (const state of ["", "PCM", "playing", "waiting ", null, [], 0]) {
    assert.equal(isPortalAudioEvent({ ...header, state }), false);
    assert.equal(isPortalAudioEvent({ ...packet, state }), false);
  }
});

test("portal audio: reject missing fields, wrong envelopes and non-positive or unsafe sequences", () => {
  for (const key of Object.keys(packet)) {
    const incomplete: Record<string, unknown> = { ...packet };
    delete incomplete[key];
    assert.equal(isPortalAudioEvent(incomplete), false, key);
  }
  for (const value of [null, undefined, [], "portal_audio", { ...packet, kind: "portal_frame" }]) {
    assert.equal(isPortalAudioEvent(value), false);
  }
  for (const portalId of ["", null, 1, {}]) assert.equal(isPortalAudioEvent({ ...packet, portalId }), false);
  for (const event of [packet, { ...header, state: "waiting" }]) {
    for (const seq of [1, Number.MAX_SAFE_INTEGER]) assert.ok(isPortalAudioEvent({ ...event, seq }));
    for (const seq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1", null]) {
      assert.equal(isPortalAudioEvent({ ...event, seq }), false);
    }
  }
});

test("portal audio: reject wrong byte counts, foreign alphabets and noncanonical padding bits", () => {
  for (const data of [
    null, bytes, [], "", pcm.slice(4), "AAAA" + pcm,
    bytes.subarray(1).toString("base64"), Buffer.concat([bytes, Buffer.of(0)]).toString("base64"),
    pcm.slice(0, -1), pcm.slice(0, -1) + "A", pcm.slice(0, -2) + "==",
    ...["-", "_", " ", "\n", "="].map(char => char + pcm.slice(1)),
  ]) {
    assert.equal(isPortalAudioEvent({ ...packet, pcm: data }), false);
  }
  // Two trailing bytes leave two unused low bits. A permissive decoder
  // accepts all 64 final sextets, but only canonical encodings may pass.
  assert.equal(bytes.length % 3, 2);
  for (const sextet of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") {
    const candidate = pcm.slice(0, -2) + sextet + "=";
    const canonical = Buffer.from(candidate, "base64").toString("base64");
    assert.equal(isPortalAudioEvent({ ...packet, pcm: candidate }), candidate === canonical, sextet);
  }
});
