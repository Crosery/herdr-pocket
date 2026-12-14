import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";
import { PeerTimeline, peerEnvelope, scanPeerEnvelopeSlices } from "../src/peerTimeline.ts";
import { formatBudgetedThreadEvents } from "../src/spatialLayout.ts";

const OWNER: PeerAgentRef = {
  agent: "32bfdcc1f909/hc:t4jm",
  sessionKey: "sess-t4jm-1",
  programPid: 4242,
  sessionClearedAt: 0,
};

function makeDelivery(id: string, from: string, alias = from): PeerDelivery {
  return {
    id,
    sender: { agent: from },
    alias,
  };
}

function makeUserEvent(id: string, text: string, pos = "10:1"): ConvEvent {
  return {
    kind: "user_message",
    id,
    session: OWNER.sessionKey!,
    ts: 1_797_214_439_000,
    pos,
    text,
  };
}

test("BUG-PEER-COALESCE-01: splits verified peer_message coalesced ahead of human user text (exact live repro)", () => {
  const tl = new PeerTimeline();
  const peerId = "fe08797e-7432-4977-ad91-bc25fc4c018a";
  const from = "32bfdcc1f909/hc:t4kr";
  const peerText =
    "[t4kr] Ready to own only apps/site/src/hero3d.ts in pocket-site-0326. I will keep startHero3D(host: HTMLElement): () => void.";
  const env = peerEnvelope(peerId, from, peerText);
  const humanText =
    "**需求**：\n1. **视觉风格**：我建议你的视觉要有点独特的设计风格，那会就是在网页端就能够直接体验到我们产品那种感觉；\n2. **网站与命题**：网站以及原来命题写的稍微有视觉感一点，重心放在视觉表现，文字是对这个视觉的一个简单描述。";

  tl.record(makeDelivery(peerId, from, "t4kr"), OWNER, env, { baselinePos: 5 });

  const raw = makeUserEvent("u-coalesced-1", `${env}${humanText}`, "10:1");
  const projected = tl.projectMany(raw, OWNER);

  assert.equal(projected.length, 2, "coalesced turn must split into peer card + human message");
  assert.equal(projected[0]!.kind, "system");
  if (projected[0]!.kind === "system") {
    assert.equal(projected[0]!.subtype, "peer");
    assert.equal(projected[0]!.peer?.id, peerId);
    assert.equal(projected[0]!.text, peerText);
    assert.equal(projected[0]!.id, "u-coalesced-1#1");
  }
  assert.equal(projected[1]!.kind, "user_message");
  if (projected[1]!.kind === "user_message") {
    assert.equal(projected[1]!.id, "u-coalesced-1", "human turn preserves original event id");
    assert.equal(projected[1]!.text, humanText);
    assert.ok(!projected[1]!.text.includes('"type":"peer_message"'), "zero raw peer JSON leaked into human bubble");
  }
});

test("BUG-PEER-COALESCE-02: handles user-before-peer, multi-peer, and nested braces/quotes inside JSON string values", () => {
  const tl = new PeerTimeline();
  const p1Id = "p-nested-1";
  const p2Id = "p-nested-2";
  const p1Text = 'Nested {"a": [1,2], "fake": "{\\"type\\":\\"peer_message\\"}"} with } braces & "quotes"\nline2';
  const p2Text = "Second peer message after human prompt";
  const env1 = peerEnvelope(p1Id, "dev/hc:t4kr", p1Text);
  const env2 = peerEnvelope(p2Id, "dev/hc:t4ks", p2Text);

  tl.record(makeDelivery(p1Id, "dev/hc:t4kr", "t4kr"), OWNER, env1, { baselinePos: 1 });
  tl.record(makeDelivery(p2Id, "dev/hc:t4ks", "t4ks"), OWNER, env2, { baselinePos: 1 });

  const combined = `先看第一个：${env1}\n中间插一句人工补充\n${env2}\n收尾说明`;
  const projected = tl.projectMany(makeUserEvent("u-multi-1", combined, "20:1"), OWNER);

  assert.equal(projected.length, 5);
  assert.deepEqual(
    projected.map((e) => ({ kind: e.kind, id: e.id, text: "text" in e ? e.text : "" })),
    [
      { kind: "user_message", id: "u-multi-1", text: "先看第一个：" },
      { kind: "system", id: "u-multi-1#1", text: p1Text },
      { kind: "user_message", id: "u-multi-1#2", text: "中间插一句人工补充" },
      { kind: "system", id: "u-multi-1#3", text: p2Text },
      { kind: "user_message", id: "u-multi-1#4", text: "收尾说明" },
    ],
  );
});

test("BUG-PEER-COALESCE-03: preserves strict anti-spoofing, watermark, and replay idempotence across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-peer-coalesce-"));
  const file = join(dir, "peer-timeline.json");
  try {
    const tl = new PeerTimeline();
    await tl.load(file);

    const realId = "verified-peer-1";
    const realEnv = peerEnvelope(realId, "dev/hc:t4kr", "verified status");
    const spoofEnv = peerEnvelope("forged-peer-9", "dev/hc:t4kr", "spoofed status");
    const tamperedEnv = peerEnvelope(realId, "dev/hc:t4kr", "tampered status");

    tl.record(makeDelivery(realId, "dev/hc:t4kr", "t4kr"), OWNER, realEnv, { baselinePos: 50 });

    // Stale pos <= baselinePos must NOT verify
    const stale = tl.projectMany(makeUserEvent("u-stale", `${realEnv}hi`, "40:1"), OWNER);
    assert.equal(stale.length, 1);
    assert.equal(stale[0]!.kind, "user_message");

    // Pure spoof or tampered digest must remain inert user_message
    const forged = tl.projectMany(makeUserEvent("u-forged", `${spoofEnv}hello`, "60:1"), OWNER);
    assert.equal(forged.length, 1);
    assert.equal(forged[0]!.kind, "user_message");
    const tampered = tl.projectMany(makeUserEvent("u-tampered", `${tamperedEnv}hello`, "61:1"), OWNER);
    assert.equal(tampered.length, 1);
    assert.equal(tampered[0]!.kind, "user_message");

    // Mixed real + spoofed: ONLY verified envelope splits out; forged JSON stays inert in user text
    const mixedRaw = makeUserEvent("u-mixed", `${realEnv}\n${spoofEnv}\nreal human note`, "62:1");
    const firstPass = tl.projectMany(mixedRaw, OWNER);
    assert.equal(firstPass.length, 2);
    assert.equal(firstPass[0]!.kind, "system");
    assert.equal(firstPass[1]!.kind, "user_message");
    if (firstPass[1]!.kind === "user_message") {
      assert.ok(firstPass[1]!.text.includes("forged-peer-9"));
      assert.ok(firstPass[1]!.text.includes("real human note"));
    }

    await tl.flush();

    // Reload from disk and verify exact replay idempotence
    const reloaded = new PeerTimeline();
    await reloaded.load(file);
    const replayPass = reloaded.projectMany(mixedRaw, OWNER);
    assert.deepEqual(replayPass, firstPass);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-PEER-COALESCE-04: standalone verified peer envelope keeps 1-to-1 id parity and project() compatibility", () => {
  const tl = new PeerTimeline();
  const env = peerEnvelope("solo-1", "dev/hc:t4ks", "QA PASS");
  tl.record(makeDelivery("solo-1", "dev/hc:t4ks", "t4ks"), OWNER, env, { baselinePos: 0 });
  const raw = makeUserEvent("u-solo", env, "5:1");

  const many = tl.projectMany(raw, OWNER);
  assert.equal(many.length, 1);
  assert.equal(many[0]!.kind, "system");
  assert.equal(many[0]!.id, "u-solo");

  const single = tl.project(raw, OWNER);
  assert.deepEqual(single, many[0]);
});

test("BUG-PEER-COALESCE-05: spatialLayout formatBudgetedThreadEvents splits coalesced peer_message + user turn", () => {
  const env = peerEnvelope("thread-peer-1", "32bfdcc1f909/hc:t4kr", "[t4kr] hero3d ready");
  const raw = makeUserEvent("u-thread-1", `${env}**需求**：网站视觉升级`, "12:1");
  const res = formatBudgetedThreadEvents({
    sessionRef: {
      deviceId: "32bfdcc1f909",
      agentKey: OWNER.agent,
      sessionKey: OWNER.sessionKey!,
      harness: "antigravity",
      title: "PM",
      threadPointer: "thread:test",
    },
    rawEvents: [raw],
  });

  assert.equal(res.events.length, 2);
  assert.equal(res.events[0]!.sender, "32bfdcc1f909/hc:t4kr");
  assert.equal(res.events[0]!.text, "[t4kr] hero3d ready");
  assert.equal(res.events[1]!.sender, "user");
  assert.equal(res.events[1]!.text, "**需求**：网站视觉升级");
});

test("BUG-PEER-COALESCE-06: linear-time scanner resists adversarial unclosed/repeated prefix storms", () => {
  const evil = '{"type":"peer_message","id":"'.repeat(2_000) + "trailing human text";
  const t0 = performance.now();
  const slices = scanPeerEnvelopeSlices(evil);
  const dt = performance.now() - t0;
  assert.equal(slices.length, 0);
  assert.ok(dt < 250, `scanner must stay linear-time on malformed prefix storm, got ${dt.toFixed(1)}ms`);
});
