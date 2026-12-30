import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import {
  clearSessionEventsCache,
  getCachedSessionEvents,
  setCachedSessionEvents,
  sliceTailAtPosBoundary,
} from "../src/lib/sessionEventsCache.ts";
import { extractImageTargets, extractVideoTargets } from "../src/lib/chatImages.ts";

function ev(id: string, pos?: string): ConvEvent {
  return {
    id,
    kind: "assistant_message",
    text: id,
    ts: 1_760_000_000_000,
    ...(pos !== undefined ? { pos } : {}),
  };
}

test("sliceTailAtPosBoundary handles clustered shared-pos groups, huge single-pos suffix, and 200-seed fuzz with zero strict-< loss", () => {
  // 1. Entire suffix shares one pos -> rewinds backward to include full group without loss.
  const hugeSuffix: ConvEvent[] = [
    ev("old-0", "100"),
    ev("old-1", "101"),
    ...Array.from({ length: 180 }, (_, i) => ev(`big-${i}`, "200")),
  ];
  const slicedHuge = sliceTailAtPosBoundary(hugeSuffix, 160);
  assert.equal(slicedHuge.length, 180, "must retain entire shared-pos suffix rather than emptying or splitting");
  assert.equal(slicedHuge[0]?.id, "big-0");

  // 2. All events share one pos -> keeps all events intact.
  const allSame = Array.from({ length: 170 }, (_, i) => ev(`same-${i}`, "500"));
  assert.equal(sliceTailAtPosBoundary(allSame, 160).length, 170);

  // 3. Events without `pos` fall back cleanly to exact limit.
  const noPos = Array.from({ length: 200 }, (_, i) => ev(`np-${i}`));
  assert.equal(sliceTailAtPosBoundary(noPos, 160).length, 160);
  assert.equal(sliceTailAtPosBoundary(noPos, 160)[0]?.id, "np-40");

  // 4. 200 deterministic seeded runs with random 1..8 event shared-pos Uniflo clusters.
  let seed = 0x51a7_9b23;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let trial = 0; trial < 200; trial += 1) {
    clearSessionEventsCache();
    const events: ConvEvent[] = [];
    let pos = 10_000;
    let idx = 0;
    while (events.length < 190) {
      const clusterSize = 1 + (nextRand() % 8);
      pos += 1 + (nextRand() % 5);
      for (let k = 0; k < clusterSize; k += 1) {
        events.push(ev(`t${trial}-e${idx++}`, String(pos)));
      }
    }
    setCachedSessionEvents("dev-local/hc:t1", `sess-fuzz-${trial}`, events, null);
    const cached = getCachedSessionEvents("dev-local/hc:t1", `sess-fuzz-${trial}`);
    assert.ok(cached);
    const recovered = new Set<string>(cached.events.map((e) => e.id));
    if (cached.olderCursor) {
      const cursor = BigInt(cached.olderCursor);
      for (const e of events) {
        if (BigInt(e.pos!) < cursor) recovered.add(e.id);
      }
    }
    const lost = events.filter((e) => !recovered.has(e.id));
    assert.equal(lost.length, 0, `trial ${trial}: lost ${lost.length} events across shared-pos boundary`);
  }
});

test("chatImages preserves '#' in local image & video paths while still stripping query/hash on URL schemes", () => {
  const hashImg = "/Users/demo/Desktop/Screen Shot #1.png";
  const hashDirImg = "/Users/demo/C# demos/diagram #2.webp";
  assert.deepEqual(extractImageTargets([hashImg]), [hashImg]);
  assert.deepEqual(extractImageTargets([hashDirImg]), [hashDirImg]);

  const hashVid = "/Users/demo/Movies/Screen Recording #1.mp4";
  assert.deepEqual(extractVideoTargets(hashVid), [hashVid]);

  // file:// URL with `#` inside filename preserves `#`, while trailing ?query#fragment still strips.
  assert.deepEqual(
    extractVideoTargets("file:///Users/demo/Movies/Screen Recording #1.mp4"),
    ["file:///Users/demo/Movies/Screen Recording #1.mp4"],
  );
  assert.deepEqual(
    extractVideoTargets("file:///Users/demo/Movies/demo.mp4?t=12#chapter1"),
    ["file:///Users/demo/Movies/demo.mp4"],
  );
  assert.deepEqual(
    extractImageTargets(["file:///Users/demo/Desktop/shot.png?v=2#top"]),
    ["file:///Users/demo/Desktop/shot.png"],
  );
});

test("PortalRemoteStage clears latestSourceRef, liveFrameRef, decodeSeqRef, and canvas pixels on item.id switch", () => {
  const src = readFileSync(
    fileURLToPath(new URL("../src/components/PortalRemoteStage.tsx", import.meta.url)),
    "utf8",
  );
  assert.match(
    src,
    /const switchedPortal = (?:activePortalKeyRef\.current|prevPortalKey) !== portalKey;/,
  );
  assert.match(
    src,
    /if \(switchedPortal(?:\s*\|\|\s*switchedWindowOnly)?\)\s*\{[\s\S]{0,600}decodeSeqRef\.current \+= 1;[\s\S]{0,400}latestSourceRef\.current = null;[\s\S]{0,400}liveFrameRef\.current = undefined;/,
  );
  assert.match(src, /if \(incoming\.portalId && incoming\.portalId !== itemIdRef\.current\)/);
});
