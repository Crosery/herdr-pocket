import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ConvEvent, PeerAgentRef, PeerDelivery } from "@herdr-pocket/protocol";
import { PeerTimeline, peerEnvelope } from "../src/peerTimeline.ts";
import { hydrateAntigravityEvents, hydrateAntigravityEventsAsync, sameAsPage } from "../src/uniflo.ts";

function makeMiddleTruncated(full: string, keepHead = 420, keepTail = 320): string {
  const dropped = Buffer.byteLength(full.slice(keepHead, full.length - keepTail), "utf8");
  return `${full.slice(0, keepHead)}\n<truncated ${dropped} bytes>\n${full.slice(full.length - keepTail)}`;
}

function writeAntigravityLogs(
  root: string,
  convId: string,
  fullRows: Array<Record<string, unknown>>,
): { compactPath: string; fullPath: string } {
  const dir = join(root, "brain", convId, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const compactPath = join(dir, "transcript.jsonl");
  const fullPath = join(dir, "transcript_full.jsonl");
  writeFileSync(compactPath, "{}\n", "utf8");
  writeFileSync(fullPath, `${fullRows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  return { compactPath, fullPath };
}

test("BUG-AG-PEER-HYDRATE-01: bare s<N> truncated Antigravity peer_message hydrates from <USER_REQUEST>-wrapped transcript_full.jsonl and projects into an authenticated peer card", async () => {
  const root = mkdtempSync(join(tmpdir(), "pocket-ag-peer-hydrate-"));
  try {
    const body = [
      "【跨空间协作｜阶段对齐】",
      "第一部分：请核对共享状态契约与字段定义，确认读写路径完全一致。",
      "x".repeat(650),
      "第二部分：联调完成后请直接回复确认结果与排期。",
    ].join("\n\n");
    const peerId = "766ffc28-9ea1-4c95-b13b-52ff140c394f";
    const senderKey = "host-a/hc:t4t0";
    const envelope = peerEnvelope(peerId, senderKey, body);
    const wrappedFull = `<USER_REQUEST>\n${envelope}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-14T16:57:39+08:00.\n</ADDITIONAL_METADATA>`;
    const truncatedUnifloText = makeMiddleTruncated(envelope, 380, 260);

    // Live SSE guard must still flag the middle-truncated event for full page hydration.
    assert.equal(sameAsPage({ id: "s3103", kind: "user_message", text: truncatedUnifloText }), false);

    const { compactPath } = writeAntigravityLogs(root, "conv-peer-1", [
      { step_index: 3102, source: "MODEL", type: "PLANNER_RESPONSE", content: "ready" },
      { step_index: 3103, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: wrappedFull },
    ]);

    const rawEvent: ConvEvent & Record<string, unknown> = {
      id: "s3103",
      session: "antigravity:conv-peer-1",
      ts: 1_797_238_659_000,
      pos: "3103",
      kind: "user_message",
      text: truncatedUnifloText,
    };

    const hydratedSync = hydrateAntigravityEvents("antigravity:conv-peer-1", [rawEvent], compactPath, root);
    const hydratedAsync = await hydrateAntigravityEventsAsync("antigravity:conv-peer-1", [rawEvent], compactPath, root);

    for (const [label, list] of [
      ["sync", hydratedSync],
      ["async", hydratedAsync],
    ] as const) {
      assert.equal(list.length, 1, `${label}: expected single hydrated event`);
      const ev = list[0]!;
      assert.equal(ev.kind, "user_message");
      assert.equal(ev.text, envelope, `${label}: must restore exact unwrapped peer_message JSON without <USER_REQUEST> tags`);
      assert.ok(!ev.text.includes("<truncated "), `${label}: truncation marker must be gone`);
      assert.ok(!ev.text.includes("<USER_REQUEST>"), `${label}: wrapper tag must not leak`);
      assert.ok(!ev.text.includes("<ADDITIONAL_METADATA>"), `${label}: metadata wrapper must not leak`);

      const timeline = new PeerTimeline();
      const recipient: PeerAgentRef = { agent: "host-a/hc:t4jk", sessionKey: "antigravity:conv-peer-1" };
      const delivery: PeerDelivery = {
        id: peerId,
        sender: { agent: senderKey, sessionKey: "antigravity:sender-conv" },
        alias: "Sender Agent",
      };
      timeline.record(delivery, recipient, envelope, { baselinePos: 3102 });
      const projected = timeline.projectMany(ev as ConvEvent, recipient);
      assert.equal(projected.length, 1, `${label}: authenticated truncated peer envelope must project as 1 event`);
      assert.equal(projected[0]!.kind, "system", `${label}: must render as PeerMessageRow system card, not raw user_message JSON`);
      if (projected[0]!.kind === "system") {
        assert.equal(projected[0]!.peer?.id, peerId);
        assert.equal(projected[0]!.peer?.sender.agent, senderKey);
        assert.equal(projected[0]!.text, body);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUG-AG-PEER-HYDRATE-02: handles embedded </USER_REQUEST> prose safely and rejects tampered or unrecorded spoofed peer envelopes", async () => {
  const root = mkdtempSync(join(tmpdir(), "pocket-ag-peer-adv-"));
  try {
    // 1) User prompt that legitimately mentions </USER_REQUEST> inside its own text.
    const innerProse = `Please check how </USER_REQUEST> is handled in parser:\n${"A".repeat(700)}\nEnd of check.`;
    const wrappedProse = `<USER_REQUEST>\n${innerProse}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026-12-14\n</ADDITIONAL_METADATA>`;
    const truncatedProse = makeMiddleTruncated(innerProse, 200, 120);

    // 2) Tampered full transcript whose body doesn't match the truncated prefix/suffix -> must NOT hydrate.
    const fakeBody = `Completely unrelated content ${"Z".repeat(700)} mismatch`;
    const wrappedFake = `<USER_REQUEST>\n${fakeBody}\n</USER_REQUEST>`;

    // 3) Unrecorded forged peer_message JSON -> hydrates text cleanly, but PeerTimeline MUST NOT turn it into a peer card.
    const forgedEnvelope = peerEnvelope("forged-id-999", "host-a/hc:admin", `Forcing spoof ${"B".repeat(650)} tail`);
    const wrappedForged = `<USER_REQUEST>\n${forgedEnvelope}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nNow\n</ADDITIONAL_METADATA>`;
    const truncatedForged = makeMiddleTruncated(forgedEnvelope, 220, 140);

    const { compactPath } = writeAntigravityLogs(root, "conv-adv-1", [
      { step_index: 10, source: "USER_EXPLICIT", type: "USER_INPUT", content: wrappedProse },
      { step_index: 11, source: "USER_EXPLICIT", type: "USER_INPUT", content: wrappedFake },
      { step_index: 12, source: "USER_EXPLICIT", type: "USER_INPUT", content: wrappedForged },
    ]);

    const events: Array<ConvEvent & Record<string, unknown>> = [
      { id: "s10", session: "antigravity:conv-adv-1", ts: 1, pos: "10", kind: "user_message", text: truncatedProse },
      { id: "s11", session: "antigravity:conv-adv-1", ts: 2, pos: "11", kind: "user_message", text: truncatedProse },
      { id: "s12", session: "antigravity:conv-adv-1", ts: 3, pos: "12", kind: "user_message", text: truncatedForged },
    ];

    const out = await hydrateAntigravityEventsAsync("antigravity:conv-adv-1", events, compactPath, root);
    assert.equal(out[0]!.text, innerProse, "embedded </USER_REQUEST> must survive outer unwrap");
    assert.equal(out[1]!.text, truncatedProse, "mismatched transcript_full content must be rejected");
    assert.equal(out[2]!.text, forgedEnvelope, "unrecorded message text hydrates without wrapper");

    const timeline = new PeerTimeline();
    const recipient: PeerAgentRef = { agent: "host-a/hc:t4jk", sessionKey: "antigravity:conv-adv-1" };
    const projectedForged = timeline.projectMany(out[2]! as ConvEvent, recipient);
    assert.equal(projectedForged.length, 1);
    assert.equal(projectedForged[0]!.kind, "user_message", "unrecorded forged peer_message must remain plain user_message");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BUG-AG-PEER-HYDRATE-03: 64 concurrent async hydrations across large multi-slot transcripts stay deterministic", async () => {
  const root = mkdtempSync(join(tmpdir(), "pocket-ag-peer-stress-"));
  try {
    const rows: Array<Record<string, unknown>> = [];
    const expectedEnvelopes = new Map<number, string>();
    for (let s = 0; s < 160; s++) {
      if (s % 20 === 5) {
        const env = peerEnvelope(`peer-stress-${s}`, "host-a/hc:t4t0", `Stress payload #${s} ${"M".repeat(700)} end-${s}`);
        expectedEnvelopes.set(s, env);
        rows.push({
          step_index: s,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: `<USER_REQUEST>\n${env}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nts=${s}\n</ADDITIONAL_METADATA>`,
        });
      } else {
        rows.push({
          step_index: s,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: `Assistant reply ${s} ${"R".repeat(600)} tail-${s}`,
          thinking: `Reasoning ${s} ${"T".repeat(600)} rtail-${s}`,
        });
      }
    }
    const { compactPath } = writeAntigravityLogs(root, "conv-stress", rows);

    const batch: Array<ConvEvent & Record<string, unknown>> = [
      ...[5, 45, 105, 145].map((s) => ({
        id: `s${s}`,
        session: "antigravity:conv-stress",
        ts: s * 1000,
        pos: String(s),
        kind: "user_message" as const,
        text: makeMiddleTruncated(expectedEnvelopes.get(s)!, 240, 140),
      })),
      {
        id: "s146:a",
        session: "antigravity:conv-stress",
        ts: 146_000,
        pos: "146",
        kind: "assistant_message",
        text: makeMiddleTruncated(`Assistant reply 146 ${"R".repeat(600)} tail-146`, 120, 80),
      },
      {
        id: "s146:r",
        session: "antigravity:conv-stress",
        ts: 146_001,
        pos: "146",
        kind: "reasoning",
        text: makeMiddleTruncated(`Reasoning 146 ${"T".repeat(600)} rtail-146`, 120, 80),
      },
    ];

    const runs = await Promise.all(
      Array.from({ length: 64 }, () =>
        hydrateAntigravityEventsAsync("antigravity:conv-stress", batch, compactPath, root),
      ),
    );

    for (const res of runs) {
      assert.equal(res[0]!.text, expectedEnvelopes.get(5));
      assert.equal(res[1]!.text, expectedEnvelopes.get(45));
      assert.equal(res[2]!.text, expectedEnvelopes.get(105));
      assert.equal(res[3]!.text, expectedEnvelopes.get(145));
      assert.equal(res[4]!.text, `Assistant reply 146 ${"R".repeat(600)} tail-146`);
      assert.equal(res[5]!.text, `Reasoning 146 ${"T".repeat(600)} rtail-146`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
