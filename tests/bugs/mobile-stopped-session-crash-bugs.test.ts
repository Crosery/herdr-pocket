/**
 * Failing-first L3 bug reproduction ledger for Mobile Stopped-Session Tap Crash
 * (`B-MSCR-01`..`B-MSCR-06`).
 *
 * Companion ledger documentation:
 *   `tests/bugs/mobile-stopped-session-crash-bugs.md`
 * Paired package-local suite:
 *   `apps/mobile/test/mobile-stopped-session-crash.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/mobile-stopped-session-crash-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const CHAT_SESSION_STATE_PATH = path.resolve(REPO_ROOT, "apps/mobile/src/lib/chatSessionState.ts");

const HOOK_KEY = "__hpMobileStoppedSessionBugLedgerHooks";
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

function readRepoFile(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

async function loadHelper() {
  assert.ok(
    existsSync(CHAT_SESSION_STATE_PATH),
    "missing apps/mobile/src/lib/chatSessionState.ts — required to prevent render-phase setState crash on stopped sessions",
  );
  return (await import(pathToFileURL(CHAT_SESSION_STATE_PATH).href)) as {
    createInitialMobileSessionState: (input: {
      agentKey: string;
      agentSessionKey: string | undefined;
      program: string | undefined;
      exitedToShell: boolean;
      sub?: string;
    }) => {
      sessionState: {
        agentKey: string;
        propSession: string | undefined;
        session: string | undefined;
        program: string | undefined;
      };
      sessionEnded: boolean;
    };
    resolveMobileSessionTransition: (
      prevState: {
        agentKey: string;
        propSession: string | undefined;
        session: string | undefined;
        program: string | undefined;
      },
      prevEnded: boolean,
      input: {
        agentKey: string;
        agentSessionKey: string | undefined;
        program: string | undefined;
        exitedToShell: boolean;
        sub?: string;
      },
    ) => {
      nextState: {
        agentKey: string;
        propSession: string | undefined;
        session: string | undefined;
        program: string | undefined;
      };
      nextEnded: boolean;
      session: string | undefined;
      shellExited: boolean;
      stateChanged: boolean;
      endedChanged: boolean;
    };
    resolveMobileQuerySessionSync: (input: {
      agentKey: string;
      sub?: string;
      session: string | undefined;
      hasSession: boolean;
      shellExited: boolean;
      queryData: { sessionKey?: string; events?: unknown[] } | undefined;
    }) => {
      resSessionKey: string | undefined;
      sessionSwitchedByPage: boolean;
      effectiveSession: string | undefined;
      effectivePageData: { sessionKey?: string; events?: unknown[] } | undefined;
      pageEvents: unknown[] | undefined;
      conv: string;
    };
    safeDecodeAgentKey: (raw: unknown) => string;
  };
}

test("B-MSCR-01/02: stopped-session transition is idempotent and clears active sessions in exactly one step", async () => {
  const mod = await loadHelper();

  const stopped = {
    agentKey: "host-a/hc:stopped",
    agentSessionKey: undefined,
    program: "shell",
    exitedToShell: true,
  };
  const init = mod.createInitialMobileSessionState(stopped);
  assert.equal(init.sessionEnded, true);
  const pass1 = mod.resolveMobileSessionTransition(init.sessionState, init.sessionEnded, stopped);
  assert.equal(pass1.stateChanged, false);
  assert.equal(pass1.endedChanged, false);
  assert.equal(pass1.session, undefined);

  const drop = mod.resolveMobileSessionTransition(
    { agentKey: "host-a/hc:stopped", propSession: "s1", session: "s1", program: "pid:77" },
    false,
    stopped,
  );
  assert.equal(drop.stateChanged, true);
  assert.equal(drop.endedChanged, true);
  assert.equal(drop.nextState.session, undefined);
  assert.equal(drop.nextEnded, true);

  const dropFixedPoint = mod.resolveMobileSessionTransition(drop.nextState, drop.nextEnded, stopped);
  assert.equal(dropFixedPoint.stateChanged, false);
  assert.equal(dropFixedPoint.endedChanged, false);
});

test("B-MSCR-03: stale cached query data is suppressed when hasSession is false or shellExited is true", async () => {
  const mod = await loadHelper();
  const res = mod.resolveMobileQuerySessionSync({
    agentKey: "host-a/hc:stopped",
    session: undefined,
    hasSession: false,
    shellExited: true,
    queryData: { sessionKey: "stale-s1", events: [{ id: "old-1" }] },
  });
  assert.equal(res.resSessionKey, undefined);
  assert.equal(res.sessionSwitchedByPage, false);
  assert.equal(res.effectivePageData, undefined);
  assert.equal(res.pageEvents, undefined);
});

test("B-MSCR-05: safeDecodeAgentKey never throws URIError on malformed route parameters", async () => {
  const mod = await loadHelper();
  assert.equal(mod.safeDecodeAgentKey("host-a%2Fhc%3A1"), "host-a/hc:1");
  assert.equal(mod.safeDecodeAgentKey("%E0%A4%A"), "%E0%A4%A");
  assert.equal(mod.safeDecodeAgentKey(["host-a%2Fhc%3A2"]), "host-a/hc:2");
  assert.equal(mod.safeDecodeAgentKey(undefined), "");
});

test("B-MSCR-06: mobile chat.tsx and routes eliminate unconditional shellExited setState loop and ship ErrorBoundary", () => {
  const chatSrc = readRepoFile("apps/mobile/src/components/chat.tsx");
  const agentRouteSrc = readRepoFile("apps/mobile/src/app/agent/[key].tsx");
  const rootLayoutSrc = readRepoFile("apps/mobile/src/app/_layout.tsx");

  const start = chatSrc.indexOf("function SessionChatView(");
  assert.ok(start >= 0);
  const block = chatSrc.slice(start, start + 5200);

  assert.equal(
    /if\s*\([^\n]*\bshellExited\b[^\n]*\)\s*\{[\s\S]{0,260}setSessionState\s*\(/.test(block),
    false,
    "unconditional shellExited -> setSessionState loop still present in SessionChatView",
  );
  assert.ok(block.includes("resolveMobileSessionTransition("));
  assert.ok(block.includes("resolveMobileQuerySessionSync("));
  assert.ok(agentRouteSrc.includes("safeDecodeAgentKey("));
  assert.ok(/export\s+function\s+ErrorBoundary\s*\(/.test(agentRouteSrc));
  assert.ok(/export\s+function\s+ErrorBoundary\s*\(/.test(rootLayoutSrc));
});
