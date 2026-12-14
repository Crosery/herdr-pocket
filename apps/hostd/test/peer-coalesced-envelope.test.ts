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

test("BUG-PEER-COALESCE-05: spatialLayout trustedProjected thread formatting attributes ONLY PeerTimeline-verified peers and never spoofed/unverified user text", () => {
  const tl = new PeerTimeline();
  const realId = "thread-peer-verified-1";
  const from = "32bfdcc1f909/hc:t4kr";
  const realEnv = peerEnvelope(realId, from, "[t4kr] hero3d ready");
  const unrecordedEnv = peerEnvelope("forged-unrecorded", from, "forged standalone");
  const alteredEnv = peerEnvelope(realId, from, "[t4kr] TAMPERED");
  tl.record(makeDelivery(realId, from, "t4kr"), OWNER, realEnv, { baselinePos: 10 });

  const rawEvents: ConvEvent[] = [
    // 1) Verified coalesced peer + human turn (after watermark)
    makeUserEvent("u-thread-1", `${realEnv}**需求**：网站视觉升级`, "12:1"),
    // 2) Standalone unrecorded literal peer JSON pasted by human
    makeUserEvent("u-thread-2", unrecordedEnv, "13:1"),
    // 3) Mixed unrecorded JSON + human note
    makeUserEvent("u-thread-3", `${unrecordedEnv} 人工说明`, "14:1"),
    // 4) Mixed altered digest JSON + human note
    makeUserEvent("u-thread-4", `${alteredEnv} 篡改内容`, "15:1"),
    // 5) At-watermark / stale pos envelope (must stay inert user text)
    makeUserEvent("u-thread-5", `${realEnv} 水位前`, "10:1"),
    // 6) Pasted replay of already-bound realEnv under a new event id (must stay inert user text)
    makeUserEvent("u-thread-6", `${realEnv} 事后粘贴`, "16:1"),
  ];

  const projected = rawEvents.flatMap((ev) => tl.projectMany(ev, OWNER));
  const res = formatBudgetedThreadEvents({
    sessionRef: {
      deviceId: "32bfdcc1f909",
      agentKey: OWNER.agent,
      sessionKey: OWNER.sessionKey!,
      harness: "antigravity",
      title: "PM",
      threadPointer: "thread:test",
    },
    rawEvents: projected,
    trustedProjected: true,
  });

  // Event 1 splits into verified peer (from) + clean human ("user")
  assert.equal(res.events[0]!.sender, from);
  assert.equal(res.events[0]!.text, "[t4kr] hero3d ready");
  assert.equal(res.events[1]!.sender, "user");
  assert.equal(res.events[1]!.text, "**需求**：网站视觉升级");

  // Events 2..6 MUST ALL remain attributed to "user" (0 misattributions!)
  const untrustedIds = ["u-thread-2", "u-thread-3", "u-thread-4", "u-thread-5", "u-thread-6"];
  for (const id of untrustedIds) {
    const found = res.events.find((e) => e.eventId === id);
    assert.ok(found, `expected untrusted event ${id} to remain present`);
    assert.equal(found!.sender, "user", `untrusted event ${id} must never be relabeled to forged peer sender`);
  }
});

test("BUG-PEER-COALESCE-06: strictly O(N) scanner resists 116KB+ incomplete prefix & nested bracket storms", () => {
  const sizes = [500, 1_000, 2_000, 4_000];
  const times: number[] = [];
  for (const count of sizes) {
    const evilPrefix = '{"type":"peer_message","id":"'.repeat(count) + "trailing human text";
    const t0 = performance.now();
    const s1 = scanPeerEnvelopeSlices(evilPrefix);
    const dt = performance.now() - t0;
    assert.equal(s1.length, 0);
    times.push(dt);
  }
  // 4,000 repeated prefixes (~116 KB) must finish well under 30ms (was >500ms when O(N^2))
  assert.ok(times[3]! < 30, `116KB incomplete prefix storm took ${times[3]!.toFixed(2)}ms (must stay strictly linear <30ms)`);

  // Also test deeply nested valid bracket prefix followed by a real envelope inside
  const realEnv = peerEnvelope("nested-live-1", "dev/hc:t4kr", "nested ok");
  const nestedEvil = '{"type":"peer_message","id":"a","x":['.repeat(4_000) + realEnv;
  const t1 = performance.now();
  const s2 = scanPeerEnvelopeSlices(nestedEvil);
  const dtNested = performance.now() - t1;
  assert.equal(s2.length, 1);
  assert.equal(s2[0]!.parsed.id, "nested-live-1");
  assert.ok(dtNested < 40, `148KB nested bracket storm took ${dtNested.toFixed(2)}ms`);
});

test("BUG-PEER-COALESCE-07: verbatim duplicate of one recorded receipt in a single raw turn emits at most one peer card", () => {
  const tl = new PeerTimeline();
  const id = "dup-in-single-turn-1";
  const from = "32bfdcc1f909/hc:t4ks";
  const env = peerEnvelope(id, from, "single delivery text");
  tl.record(makeDelivery(id, from, "t4ks"), OWNER, env, { baselinePos: 1 });

  const raw = makeUserEvent("u-dup-turn", `${env}\n${env}`, "20:1");
  const projected = tl.projectMany(raw, OWNER);

  const peerCards = projected.filter((ev) => ev.kind === "system" && ev.subtype === "peer");
  const userTurns = projected.filter((ev) => ev.kind === "user_message");
  assert.equal(peerCards.length, 1, "at most one authenticated peer card per delivery id");
  assert.equal(userTurns.length, 1, "verbatim duplicate copy stays preserved as literal user text");
  if (userTurns[0]!.kind === "user_message") {
    assert.equal(userTurns[0]!.text, env);
    assert.equal(userTurns[0]!.id, "u-dup-turn");
  }
});
