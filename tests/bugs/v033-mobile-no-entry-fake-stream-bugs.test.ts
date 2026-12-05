import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "../..");
const PROTO_URL = pathToFileURL(path.resolve(ROOT, "packages/protocol/src/index.ts")).href;
const DESKTOP_PKG_URL = pathToFileURL(path.resolve(ROOT, "apps/desktop/package.json")).href;
const desktopRequire = createRequire(path.resolve(ROOT, "apps/desktop/package.json"));
const REACT_URL = pathToFileURL(desktopRequire.resolve("react")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "react") {
      return { url: REACT_URL, shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        if (existsSync(base + ext)) return { url: pathToFileURL(base + ext).href, shortCircuit: true };
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("node:")) {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      }
      throw err;
    }
  },
});

const desktopSmooth = (await import(
  pathToFileURL(path.resolve(ROOT, "apps/desktop/src/lib/smoothStream.ts")).href
)) as typeof import("../../apps/desktop/src/lib/smoothStream.ts");
const mobileSmooth = (await import(
  pathToFileURL(path.resolve(ROOT, "apps/mobile/src/lib/smoothStream.ts")).href
)) as typeof import("../../apps/mobile/src/lib/smoothStream.ts");
const mobileFold = (await import(
  pathToFileURL(path.resolve(ROOT, "apps/mobile/src/lib/chatFold.ts")).href
)) as typeof import("../../apps/mobile/src/lib/chatFold.ts");

describe("B-330-MOB-01: Opening a working 1-2 row chat or stale thinking block NEVER triggers fake char-0 replay on entry", () => {
  for (const [label, mod] of [
    ["Desktop", desktopSmooth],
    ["Mobile", mobileSmooth],
  ] as const) {
    test(`${label}: initial hydrate while isWorking=true with 1-2 recent rows or missing-ts thinking produces ZERO freshIds`, () => {
      const now = 1_760_000_000_000;
      const tracker = mod.createLiveArrivalTracker("agent-enter::s1");

      const onEnter = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-enter::s1",
        items: [
          { id: "u1", streamable: false, ts: now - 2000 },
          { id: "a1", streamable: true, ts: now - 500 },
        ],
        isWorking: true,
        isVisible: true,
        nowMs: now,
      });
      assert.equal(onEnter.size, 0, `${label}: entering a 2-row working chat must NEVER fake-stream existing reply`);

      const onEnterThink = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-enter::s2",
        items: [{ id: "th-1", streamable: true }],
        isWorking: true,
        isVisible: true,
        nowMs: now + 100,
      });
      assert.equal(onEnterThink.size, 0, `${label}: entering a working thinking-only chat must NEVER fake-stream`);

      const afterNew = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-enter::s2",
        items: [
          { id: "th-1", streamable: true },
          { id: "a-new", streamable: true, ts: now + 500 },
        ],
        isWorking: true,
        isVisible: true,
        nowMs: now + 600,
      });
      assert.equal(afterNew.has("a-new"), true, `${label}: genuinely new post-hydration reply still streams smoothly`);
      assert.equal(afterNew.has("th-1"), false, `${label}: previously seen row stays static`);
    });

    test(`${label}: buffered SSE events arriving before initialPageSettled (isVisible=false) are absorbed silently`, () => {
      const now = 1_760_000_100_000;
      const tracker = mod.createLiveArrivalTracker("agent-buf::s1");
      const whileLoading = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-buf::s1",
        items: [{ id: "e-tail", streamable: true, ts: now - 300 }],
        isWorking: true,
        emptyReady: false,
        isVisible: false,
        nowMs: now,
      });
      assert.equal(whileLoading.size, 0);

      const afterSettled = mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "agent-buf::s1",
        items: [
          { id: "u-0", streamable: false, ts: now - 60_000 },
          { id: "a-0", streamable: true, ts: now - 50_000 },
          { id: "u-1", streamable: false, ts: now - 20_000 },
          { id: "e-tail", streamable: true, ts: now - 300 },
        ],
        isWorking: true,
        emptyReady: false,
        isVisible: true,
        nowMs: now + 200,
      });
      assert.equal(afterSettled.size, 0, `${label}: settling initial page after buffered SSE must never replay history`);
    });
  }
});

describe("B-330-MOB-02: Mobile chatFold preserves thinking row ts and chat.tsx gates tracker on initialPageSettled", () => {
  test("foldEvents preserves numeric ts on standalone reasoning & inline thinking rows", () => {
    const folded = mobileFold.foldEvents(
      [
        { id: "u1", kind: "user_message", text: "turn 1", ts: 1_760_000_000_000 },
        { id: "r1", kind: "reasoning", text: "planning step", ts: 1_760_000_001_000 },
        { id: "a0", kind: "assistant_message", text: "turn 1 answer", ts: 1_760_000_001_500 },
        { id: "u2", kind: "user_message", text: "turn 2", ts: 1_760_000_001_800 },
        { id: "a1", kind: "assistant_message", text: "<think>inline thought</think>\nfinal answer", ts: 1_760_000_002_000 },
      ],
      "compact",
    );
    const thinkRows = folded.filter((r): r is Extract<mobileFold.Row, { type: "thinking" }> => r.type === "thinking");
    assert.equal(thinkRows.length, 2);
    assert.equal(thinkRows[0]!.ts, 1_760_000_001_000);
    assert.equal(thinkRows[1]!.ts, 1_760_000_002_000);
  });

  test("apps/mobile/src/components/chat.tsx gates live arrival tracker on initialPageSettled and forwards thinking ts", () => {
    const src = readFileSync(path.resolve(ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");
    assert.ok(src.includes("const initialPageSettled = q.data !== undefined"), "chat.tsx must compute initialPageSettled");
    assert.ok(src.includes("isVisible: active && initialPageSettled"), "chat.tsx must pass initialPageSettled into tracker isVisible");
    assert.ok(src.includes("items.push({ id: r.id, streamable: true, ts: r.ts })"), "chat.tsx must pass thinking row ts");
  });
});
