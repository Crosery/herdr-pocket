/**
 * Failing-first L3 cross-package bug reproduction ledger for Classic Ask Zombie Card
 * & Bounce-Back to Question 1 (`B-ASK-01`..`B-ASK-06`).
 *
 * Companion ledger documentation:
 *   `tests/bugs/ask-zombie-reset-loop-bugs.md`
 * Paired package-local suites:
 *   `apps/desktop/test/ask-zombie-reset-loop.test.ts`
 *   `apps/mobile/test/mobile-ask-zombie-reset.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/ask-zombie-reset-loop-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

const HOOK_KEY = "__hpAskZombieBugLedgerHooks";
const g = globalThis as Record<string, unknown>;
if (!g[HOOK_KEY]) {
  g[HOOK_KEY] = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(PROTO_URL, context);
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

const protocol = (await import(PROTO_URL)) as Record<string, unknown>;
const desktopAsk = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/askQuestion.ts")).href
)) as typeof import("../../apps/desktop/src/lib/askQuestion.ts");
const mobileChoices = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/mobile/src/lib/choices.ts")).href
)) as typeof import("../../apps/mobile/src/lib/choices.ts");
const desktopFold = (await import(
  pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/chatFold.ts")).href
)) as typeof import("../../apps/desktop/src/lib/chatFold.ts");

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

test("B-ASK-01/02/03/04: Desktop & Mobile parity forbids zombie Q1 resurrection across drifted results, post-submit, and working screens", () => {
  assert.equal(typeof protocol.isAskQuestionResultOutput, "function");
  assert.equal(typeof protocol.terminalScreenShowsInteractivePrompt, "function");
  assert.equal(typeof protocol.shouldSuppressAskFallback, "function");
  assert.equal(typeof protocol.shouldMarkAskCallSubmitted, "function");

  const askCall = {
    id: "s6442:c0",
    session: "antigravity:demo",
    ts: 1000,
    kind: "tool_call" as const,
    call_id: "s6442:0",
    name: "ask_question",
    input: {
      questions: JSON.stringify([
        { question: "Q1: 缓存策略？", options: ["(Recommended) 方案一", "方案二"] },
        { question: "Q2: 迁移范围？", options: ["(Recommended) 核心服务", "全部迁移"] },
      ]),
    },
  };
  const driftedResult = {
    id: "s6443",
    session: "antigravity:demo",
    ts: 2000,
    kind: "tool_result" as const,
    call_id: "s6440:0",
    name: "run_command",
    output: "Created At: 2026-12-03T12:48:30+08:00\nCompleted At: 2026-12-03T12:48:51+08:00\nA1: (Recommended) 方案一\nA2: (Recommended) 核心服务",
    is_error: false,
  };

  // Drifted result closes BOTH Desktop & Mobile open-call trackers and Desktop folded step.
  assert.equal(desktopAsk.findOpenQuestionToolCallWithId([askCall, driftedResult]), null);
  assert.equal(mobileChoices.findOpenMobileQuestionToolCall([askCall, driftedResult]), null);
  const folded = desktopFold.foldConvEvents([askCall, driftedResult], "standard");
  const askStep = folded.find((r) => r.kind === "tool");
  assert.ok(askStep && askStep.kind === "tool");
  assert.equal(askStep.step.running, false);

  // Even BEFORE tool_result arrives, post-submit or live-working-screen suppresses Q1 fallback on BOTH platforms.
  const desktopPost = desktopAsk.buildAskQuestionDeck({
    events: [askCall],
    choiceLines: [],
    choices: [],
    agentStatus: "working",
    submittedCallId: "s6442:0",
    seenLiveMenuCallId: "s6442:0",
  } as Parameters<typeof desktopAsk.buildAskQuestionDeck>[0]);
  assert.equal(desktopPost, null);

  const mobilePost = (mobileChoices.buildMobileAskState as (p: Record<string, unknown>) => unknown)({
    agent: { status: "working" },
    events: [askCall],
    tailLines: ["⣯ Running next tool... (esc to cancel)", ">"],
    liveChoices: [],
  });
  assert.equal(mobilePost, null);
});

test("B-ASK-06: Desktop & Mobile source files wire Ask lifecycle guardrails and fix inline badge wrap", () => {
  const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");
  const mobileDetail = readRepo("apps/mobile/src/components/detail.tsx");
  const css = readRepo("apps/desktop/src/styles/chat-tools.css");

  assert.ok(agentsView.includes("submittedAskCallId"));
  assert.ok(agentsView.includes("seenLiveMenuCallId"));
  assert.ok(mobileDetail.includes("submittedCallId"));
  assert.ok(mobileDetail.includes("seenLiveMenuCallId"));
  assert.ok(/\.chat-q-rec\s*\{[^}]*white-space\s*:\s*nowrap/.test(css));
});
