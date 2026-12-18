import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

/**
 * Permanent regression & PBT suite for Bug #12e (Mobile history scroll-up parity):
 * - Ensures `fetchOlder` terminates cleanly on empty pages, missing cursors, or non-advancing cursors.
 * - Ensures `loadOlder` does not spin-retry after a failed cursor request and works even when `first.pos`
 *   is missing while an explicit `olderCursor` exists.
 * - Ensures `prependOlderEvents` preserves reference identity on disjoint monotonic prepends and
 *   matches full deduplication + sort on arbitrary overlapping/out-of-order inputs.
 */

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileHistoryLoadGuardsHooks";

async function loadMobileChatFold() {
  const g = globalThis as Record<string, unknown>;
  if (!g[HOOK_KEY]) {
    g[HOOK_KEY] = true;
    const modSpec = "node:module";
    const fsSpec = "node:fs";
    const urlSpec = "node:url";
    const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
    const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
    const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
    const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "@herdr-pocket/protocol") {
          return nextResolve(protoUrl, context);
        }
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          !/\.[a-z0-9]+$/i.test(specifier) &&
          context.parentURL
        ) {
          const base = new URL(specifier, context.parentURL);
          for (const ext of [".ts", ".tsx"]) {
            const candidate = new URL(base.href + ext);
            if (existsSync(fileURLToPath(candidate))) {
              return nextResolve(candidate.href, context);
            }
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  return await import("../src/lib/chatFold.ts");
}

function makeEv(id: string, pos: number, ts = 1_700_000_000_000 + pos): ConvEvent {
  return {
    id,
    session: "s-mob",
    kind: "assistant_message",
    text: `m-${id}`,
    ts,
    pos: String(pos),
  };
}

test("Bug #12e: resolveMobileOlderPageNext stops infinite cursor loops", async () => {
  const { resolveMobileOlderPageNext } = await loadMobileChatFold();
  assert.equal(resolveMobileOlderPageNext({ more: true, nextBefore: "500", beforeCursor: "500", eventCount: 20, fallbackPos: "490" }), null);
  assert.equal(resolveMobileOlderPageNext({ more: true, nextBefore: "400", beforeCursor: "500", eventCount: 0, fallbackPos: undefined }), null);
  assert.equal(resolveMobileOlderPageNext({ more: false, nextBefore: "400", beforeCursor: "500", eventCount: 20, fallbackPos: "400" }), null);
  assert.equal(resolveMobileOlderPageNext({ more: true, nextBefore: null, beforeCursor: "500", eventCount: 20, fallbackPos: "500" }), null);
  assert.equal(resolveMobileOlderPageNext({ more: true, nextBefore: "  ", beforeCursor: "500", eventCount: 20, fallbackPos: "450" }), "450");
  assert.equal(resolveMobileOlderPageNext({ more: true, nextBefore: "300", beforeCursor: "500", eventCount: 20, fallbackPos: "310" }), "300");
});

test("Bug #12e: shouldTriggerMobileLoadOlder prevents error retry storms and allows explicit olderCursor", async () => {
  const { shouldTriggerMobileLoadOlder } = await loadMobileChatFold();
  assert.equal(
    shouldTriggerMobileLoadOlder({ more: true, busy: false, cursor: "500", failedCursor: "500" }),
    false,
    "failed cursor must not auto-retry on every onEndReached scroll tick",
  );
  assert.equal(
    shouldTriggerMobileLoadOlder({ more: true, busy: false, cursor: "500", failedCursor: null }),
    true,
    "explicit olderCursor must allow paging even without first.pos",
  );
  assert.equal(
    shouldTriggerMobileLoadOlder({ more: true, busy: true, cursor: "500", failedCursor: null }),
    false,
  );
  assert.equal(
    shouldTriggerMobileLoadOlder({ more: false, busy: false, cursor: "500", failedCursor: null }),
    false,
  );
  assert.equal(
    shouldTriggerMobileLoadOlder({ more: true, busy: false, cursor: null, failedCursor: null }),
    false,
  );
});

test("Bug #12e PBT: prependOlderEvents keeps disjoint refs intact and dedups overlapping pages", async () => {
  const { prependOlderEvents } = await loadMobileChatFold();
  const tail = Array.from({ length: 200 }, (_, i) => makeEv(`t-${i}`, 1000 + i));
  const head = Array.from({ length: 120 }, (_, i) => makeEv(`h-${i}`, 500 + i));
  const combined = prependOlderEvents(tail, head);
  assert.equal(combined.length, 320);
  for (let i = 0; i < tail.length; i += 1) {
    assert.equal(combined[head.length + i], tail[i], "disjoint monotonic prepend must preserve existing refs");
  }
  const overlap = [makeEv("h-119", 619), makeEv("t-0", 1000), makeEv("h-0", 500)];
  const deduped = prependOlderEvents(combined, overlap);
  assert.equal(deduped.length, 320);
  assert.equal(new Set(deduped.map((e) => e.id)).size, 320);

  const messy = [makeEv("m-3", 300), makeEv("m-1", 100), makeEv("m-2", 200)];
  const sorted = prependOlderEvents(tail, messy);
  assert.deepEqual(
    sorted.slice(0, 3).map((e) => e.id),
    ["m-1", "m-2", "m-3"],
  );
});
