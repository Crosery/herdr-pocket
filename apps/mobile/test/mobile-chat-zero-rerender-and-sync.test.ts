import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import type {
  MobileIncrementalFoldCache,
  ReconcileMobilePageResult,
  Row,
} from "../src/lib/chatFold.ts";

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
interface ChatFoldExports {
  foldMobileConvEventsIncremental: (
    cache: MobileIncrementalFoldCache | null,
    events: ConvEvent[],
    mode: "standard" | "compact" | "verbose",
  ) => { rows: Row[]; cache: MobileIncrementalFoldCache };
  mergeEvents: (old: ConvEvent[], add: ConvEvent[]) => ConvEvent[];
  reconcileMobileSessionPage: (
    prevEvents: ConvEvent[],
    incomingPage: ConvEvent[],
    opts?: { nextMore?: boolean },
  ) => ReconcileMobilePageResult;
}

const HOOK_KEY = "__hpMobileZeroRerenderHooks";
const SESSION = "omp:mobile-rerender-test";

async function loadChatFoldModule(): Promise<ChatFoldExports> {
  const g = globalThis as Record<string, unknown>;
  if (!g[HOOK_KEY]) {
    g[HOOK_KEY] = true;
    const modSpec = "node:module";
    const fsSpec = "node:fs";
    const urlSpec = "node:url";
    // Platform-specific Node test hook required because apps/mobile runs outside the root pnpm workspace.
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
  const chatFoldSpec = "../src/lib/chatFold.ts";
  // Loaded after registering workspace protocol resolver hooks above.
  return (await import(chatFoldSpec)) as ChatFoldExports;
}

function buildRichSessionPage(count: number): ConvEvent[] {
  const out: ConvEvent[] = [];
  for (let i = 0; i < count; i += 1) {
    const pos = String(i + 1).padStart(4, "0");
    if (i % 3 === 0) {
      out.push({
        id: `u-${i}`,
        session: SESSION,
        ts: 1_700_000_000_000 + i * 1000,
        pos,
        kind: "user_message",
        text: `Prompt turn ${i}`,
      });
    } else if (i % 3 === 1) {
      out.push({
        id: `tc-${i}`,
        session: SESSION,
        ts: 1_700_000_000_000 + i * 1000,
        pos,
        kind: "tool_call",
        call_id: `call-${i}`,
        name: "bash",
        input: { command: `echo step-${i}`, opts: { cwd: "/tmp", nested: [1, 2, i] } },
      });
    } else {
      out.push({
        id: `a-${i}`,
        session: SESSION,
        ts: 1_700_000_000_000 + i * 1000,
        pos,
        kind: "assistant_message",
        text: `Assistant reply ${i}`,
      });
    }
  }
  return out;
}

test("mergeEvents & reconcileMobileSessionPage preserve exact array and object references across full-page (>16) JSON-cloned refetches including tool_call inputs", async () => {
  const { foldMobileConvEventsIncremental, mergeEvents, reconcileMobileSessionPage } = await loadChatFoldModule();
  const cached = buildRichSessionPage(60);
  const clonedPage = JSON.parse(JSON.stringify(cached)) as ConvEvent[];
  assert.notEqual(clonedPage[1], cached[1], "JSON clone creates distinct tool_call object references");

  const merged = mergeEvents(cached, clonedPage);
  assert.equal(merged, cached, "identical full-page refetch must return exact previous array reference (0 re-renders)");

  const reconciled = reconcileMobileSessionPage(cached, clonedPage, { nextMore: true });
  assert.equal(reconciled.action, "merge");
  assert.equal(reconciled.events, cached, "reconcileMobileSessionPage must return exact previous array on identical refetch");

  const firstFold = foldMobileConvEventsIncremental(null, cached, "standard");
  const secondFold = foldMobileConvEventsIncremental(firstFold.cache, reconciled.events, "standard");
  assert.equal(secondFold.rows.length, firstFold.rows.length);
  for (let i = 0; i < firstFold.rows.length; i += 1) {
    assert.equal(secondFold.rows[i], firstFold.rows[i], `row ${i} reference must remain stable across refetch`);
  }

  const withNewTail: ConvEvent[] = [
    ...(JSON.parse(JSON.stringify(cached)) as ConvEvent[]),
    {
      id: "a-60",
      session: SESSION,
      ts: 1_700_000_061_000,
      pos: "0061",
      kind: "assistant_message",
      text: "Brand new tail message",
    },
  ];
  const appended = mergeEvents(cached, withNewTail);
  assert.notEqual(appended, cached);
  assert.equal(appended.length, 61);
  for (let i = 0; i < 60; i += 1) {
    assert.equal(appended[i], cached[i], `existing event ${i} must preserve exact object reference`);
  }
  assert.equal(appended[60]?.id, "a-60");

  const mutatedClone = JSON.parse(JSON.stringify(cached)) as ConvEvent[];
  const toolEv = mutatedClone[1] as Extract<ConvEvent, { kind: "tool_call" }>;
  toolEv.input = { command: "echo mutated", opts: { cwd: "/tmp", nested: [1, 2, 999] } };
  const updated = mergeEvents(cached, mutatedClone);
  assert.notEqual(updated, cached, "mutated tool_call input must trigger update");
  assert.deepEqual((updated[1] as Extract<ConvEvent, { kind: "tool_call" }>).input, toolEv.input);
});

test("Mobile SessionChatView wires warm fold cache across remounts, working-stream stall catchup, and stable FlashList props", () => {
  const chatSrc = readFileSync(new URL("../src/components/chat.tsx", import.meta.url), "utf8");
  assert.match(chatSrc, /const MOBILE_WORKING_STREAM_STALL_POLL_MS = 6_000;/);
  assert.match(chatSrc, /lastLiveStreamEventAtRef\.current = Date\.now\(\)/);
  assert.match(chatSrc, /getWarmMobileFoldCache\(foldCacheKey\)/);
  assert.match(chatSrc, /setWarmMobileFoldCache\(foldCacheKey, res\.cache\)/);
  assert.match(chatSrc, /keyExtractor=\{extractListRowKey\}/);
  assert.match(chatSrc, /contentContainerStyle=\{CHAT_LIST_CONTENT_STYLE\}/);
  assert.match(chatSrc, /ListFooterComponent=\{listFooterElement\}/);
  assert.match(chatSrc, /const EMPTY_SUB_CALL_MAP = new Map<string, SubSession>\(\)/);
});
