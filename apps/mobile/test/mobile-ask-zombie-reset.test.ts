/**
 * Failing-first package-local Mobile regression tests for Classic Ask Zombie Card
 * & Bounce-Back to Question 1 (`B-ASK-01`..`B-ASK-06` mobile parity).
 *
 * Companion bug ledger:
 *   `tests/bugs/ask-zombie-reset-loop-bugs.md`
 *   `tests/bugs/ask-zombie-reset-loop-bugs.test.ts`
 *
 * Run from `apps/mobile`:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-ask-zombie-reset.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileAskZombieResetHooks";

async function readRepoText(relPathFromMobileTest: string): Promise<string> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { readFileSync } = (await import(fsSpec)) as {
    readFileSync: (p: string, enc: string) => string;
  };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  return readFileSync(fileURLToPath(new URL(relPathFromMobileTest, import.meta.url)), "utf8");
}

async function ensureProtocolHook(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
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
    load(url, context, nextLoad) {
      return nextLoad(url, context);
    },
  });
}

await ensureProtocolHook();

const choicesMod = (await import("../src/lib/choices.ts")) as typeof import("../src/lib/choices.ts");
const { buildMobileAskState, findOpenMobileQuestionToolCall, parseChoices } = choicesMod;

function makeTwoQuestionCall(callId = "s6442:0"): ConvEvent {
  return {
    id: "s6442:c0",
    session: "antigravity:s1",
    ts: 1000,
    kind: "tool_call",
    call_id: callId,
    name: "ask_question",
    input: {
      questions: JSON.stringify([
        { question: "如何处理缓存占用？", options: ["(Recommended) 立即加固", "暂不动"] },
        { question: "是否包含额外子项目？", options: ["(Recommended) 仅核心 5 个", "全部迁入"] },
      ]),
    },
  };
}

test("B-ASK-01 (Mobile): drifted A1/A2 tool_result closes findOpenMobileQuestionToolCall and buildMobileAskState", () => {
  const askCall = makeTwoQuestionCall("s6442:0");
  const events: ConvEvent[] = [
    askCall,
    {
      id: "s6443",
      session: "antigravity:s1",
      ts: 2000,
      kind: "tool_result",
      call_id: "s6440:0", // drifted call_id!
      name: "run_command",
      output: "Created At: 2026-12-03T12:48:30+08:00\nCompleted At: 2026-12-03T12:48:51+08:00\nA1: (Recommended) 立即加固\nA2: (Recommended) 仅核心 5 个",
      is_error: false,
    },
  ];
  assert.equal(findOpenMobileQuestionToolCall(events), null);
  assert.equal(
    buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: [],
      liveChoices: [],
    }),
    null,
  );
});

test("B-ASK-02/03/04 (Mobile): submittedCallId, seenLiveMenuCallId, and working terminal screen prevent Q1 bounce-back while keeping Submit step", () => {
  const askCall = makeTwoQuestionCall("s6442:0");
  const buildAny = buildMobileAskState as (params: Record<string, unknown>) => ReturnType<typeof buildMobileAskState>;

  // 1. After final question submitted & terminal menu closed -> MUST return null!
  assert.equal(
    buildAny({
      agent: { status: "working" },
      events: [askCall],
      tailLines: [],
      liveChoices: [],
      submittedCallId: "s6442:0",
      seenLiveMenuCallId: "s6442:0",
    }),
    null,
  );

  // 2. Live working screen with (esc to cancel) spinner and no choice menu -> MUST return null!
  assert.equal(
    buildAny({
      agent: { status: "working" },
      events: [askCall],
      tailLines: ["● Read(config.ts)", "⣯ Working on fix... (esc to cancel) 8s", ">"],
      liveChoices: [],
    }),
    null,
  );

  // 3. Claude Code live "Submit answers" menu still renders after Q2 submission!
  const submitLines = ["Ready to submit?", "❯ 1. Submit answers", "  2. Cancel"];
  const submitState = buildAny({
    agent: { status: "blocked" },
    events: [askCall],
    tailLines: submitLines,
    liveChoices: parseChoices(submitLines),
    submittedCallId: "s6442:0",
    seenLiveMenuCallId: "s6442:0",
  });
  assert.ok(submitState);
  assert.equal(submitState.isSubmitStep, true);
});

test("B-ASK-06 (Mobile): detail.tsx WaitingCard wires lifecycle locks and hides empty working fallback", async () => {
  const detailSrc = await readRepoText("../src/components/detail.tsx");
  const chatSrc = await readRepoText("../src/components/chat.tsx");
  assert.ok(detailSrc.includes("seenLiveMenuCallId"), "mobile detail.tsx must track seenLiveMenuCallId");
  assert.ok(detailSrc.includes("submittedCallId"), "mobile detail.tsx must track submittedCallId");
  assert.ok(detailSrc.includes("shouldMarkAskCallSubmitted("), "mobile detail.tsx must call shouldMarkAskCallSubmitted");
  assert.ok(
    /if\s*\(\s*!askState\s*&&\s*agent\.status\s*!==\s*["']blocked["']/.test(detailSrc),
    "mobile WaitingCard must return null when !askState while agent is working",
  );
  assert.ok(
    chatSrc.includes("isAskQuestionResultOutput("),
    "mobile chat.tsx foldEvents must pair drifted A1/A2 ask results with open ask_question tool rows",
  );
});

test("B-ASK-07 (Mobile Extreme): 1000-step multi-question fuzz matches Desktop anti-zombie invariants", () => {
  const buildAny = buildMobileAskState as (params: Record<string, unknown>) => ReturnType<typeof buildMobileAskState>;
  let seed = 0x7711_beef;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let i = 0; i < 1000; i += 1) {
    const callId = `m-ask-${i}`;
    const callEv = makeTwoQuestionCall(callId);
    const liveQ1 = parseChoices(["? 如何处理缓存占用？", "❯ (Recommended) 立即加固", "  暂不动", "  Other"]);
    const s1 = buildAny({
      agent: { status: "blocked" },
      events: [callEv],
      tailLines: ["? 如何处理缓存占用？", "❯ (Recommended) 立即加固", "  暂不动", "  Other"],
      liveChoices: liveQ1,
    });
    assert.ok(s1 && s1.currentQuestionIndex === 0);

    // Mid-transition gap after seeing live menu -> null (never bounce to Q1).
    assert.equal(
      buildAny({
        agent: { status: "working" },
        events: [callEv],
        tailLines: [],
        liveChoices: [],
        seenLiveMenuCallId: callId,
      }),
      null,
    );

    // Post-submit under working OR lagging blocked -> null.
    const st = (rnd() & 1) === 0 ? "working" : "blocked";
    assert.equal(
      buildAny({
        agent: { status: st },
        events: [callEv],
        tailLines: st === "working" ? ["⣯ Running... (esc to cancel)", ">"] : [],
        liveChoices: [],
        seenLiveMenuCallId: callId,
        submittedCallId: callId,
      }),
      null,
    );
  }
});
