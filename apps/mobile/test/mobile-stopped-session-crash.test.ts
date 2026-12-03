/**
 * Failing-first package-local regression tests for Mobile Stopped-Session Tap Crash
 * (`B-MSCR-01`..`B-MSCR-06`).
 *
 * Companion bug ledger:
 *   `tests/bugs/mobile-stopped-session-crash-bugs.md`
 *   `tests/bugs/mobile-stopped-session-crash-bugs.test.ts`
 *
 * Run from `apps/mobile`:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-stopped-session-crash.test.ts
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";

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

const HOOK_KEY = "__hpMobileStoppedSessionCrashShims";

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

interface MobileSessionStateShape {
  agentKey: string;
  propSession: string | undefined;
  session: string | undefined;
  program: string | undefined;
}

interface MobileSessionTransitionInputShape {
  agentKey: string;
  agentSessionKey: string | undefined;
  program: string | undefined;
  exitedToShell: boolean;
  sub?: string;
}

interface MobileSessionTransitionResultShape {
  nextState: MobileSessionStateShape;
  nextEnded: boolean;
  session: string | undefined;
  shellExited: boolean;
  stateChanged: boolean;
  endedChanged: boolean;
}

interface MobileQuerySyncDataShape {
  sessionKey?: string;
  events?: ConvEvent[];
}

interface MobileQuerySyncResultShape<TData extends MobileQuerySyncDataShape> {
  resSessionKey: string | undefined;
  sessionSwitchedByPage: boolean;
  effectiveSession: string | undefined;
  effectivePageData: TData | undefined;
  pageEvents: ConvEvent[] | undefined;
  conv: string;
}

interface ChatSessionStateModule {
  createInitialMobileSessionState: (input: MobileSessionTransitionInputShape) => {
    sessionState: MobileSessionStateShape;
    sessionEnded: boolean;
  };
  resolveMobileSessionTransition: (
    prevState: MobileSessionStateShape,
    prevEnded: boolean,
    input: MobileSessionTransitionInputShape,
  ) => MobileSessionTransitionResultShape;
  resolveMobileQuerySessionSync: <TData extends MobileQuerySyncDataShape>(input: {
    agentKey: string;
    sub?: string;
    session: string | undefined;
    hasSession: boolean;
    shellExited: boolean;
    queryData: TData | undefined;
  }) => MobileQuerySyncResultShape<TData>;
  safeDecodeAgentKey: (raw: unknown) => string;
}

async function loadChatSessionState(): Promise<ChatSessionStateModule> {
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const modUrl = new URL("../src/lib/chatSessionState.ts", import.meta.url);
  assert.ok(
    existsSync(fileURLToPath(modUrl)),
    "missing apps/mobile/src/lib/chatSessionState.ts — render-phase session transition must be pure and idempotent",
  );
  return (await import(modUrl.href)) as ChatSessionStateModule;
}

interface SimState {
  sessionState: MobileSessionStateShape;
  sessionEnded: boolean;
  synced: { conv: string; page: MobileQuerySyncDataShape | undefined };
  liveEvents: ConvEvent[];
}

/**
 * Mirrors React 19's render-phase synchronous setState loop with a strict 25-render cap
 * (React's `RE_RENDER_LIMIT`). If render-time state transitions never reach a fixed point,
 * this throws the exact same `Too many re-renders` failure that crashed the iOS/Android app.
 */
function simulateRenderToFixedPoint(
  mod: ChatSessionStateModule,
  initial: SimState,
  input: MobileSessionTransitionInputShape,
  queryData: MobileQuerySyncDataShape | undefined,
  maxRenders = 25,
): { state: SimState; renderCount: number; stateUpdates: number } {
  let state = initial;
  let renderCount = 0;
  let stateUpdates = 0;

  while (renderCount < maxRenders) {
    renderCount += 1;
    let scheduled = false;
    let nextSessionState = state.sessionState;
    let nextSessionEnded = state.sessionEnded;
    let nextSynced = state.synced;
    let nextLiveEvents = state.liveEvents;

    const tr = mod.resolveMobileSessionTransition(state.sessionState, state.sessionEnded, input);
    let session = tr.session;
    if (tr.stateChanged) {
      nextSessionState = tr.nextState;
      scheduled = true;
      stateUpdates += 1;
    }
    if (tr.endedChanged) {
      nextSessionEnded = tr.nextEnded;
      scheduled = true;
      stateUpdates += 1;
    }

    const hasSession = Boolean(session || input.sub);
    const qSync = mod.resolveMobileQuerySessionSync({
      agentKey: input.agentKey,
      sub: input.sub,
      session,
      hasSession,
      shellExited: tr.shellExited,
      queryData,
    });

    if (qSync.sessionSwitchedByPage || state.synced.conv !== qSync.conv || state.synced.page !== qSync.effectivePageData) {
      const fresh = qSync.sessionSwitchedByPage || state.synced.conv !== qSync.conv;
      if (qSync.sessionSwitchedByPage) {
        session = qSync.resSessionKey;
        nextSessionState = {
          agentKey: input.agentKey,
          propSession: nextSessionState.agentKey === input.agentKey ? nextSessionState.propSession : input.agentSessionKey,
          session: qSync.resSessionKey,
          program: nextSessionState.program,
        };
        scheduled = true;
        stateUpdates += 1;
      }
      nextSynced = { conv: qSync.conv, page: qSync.effectivePageData };
      scheduled = true;
      stateUpdates += 1;

      const candidateEvents = fresh ? [] : state.liveEvents;
      const merged = qSync.pageEvents?.length ? qSync.pageEvents : candidateEvents;
      if (merged !== state.liveEvents && (merged.length > 0 || state.liveEvents.length > 0)) {
        nextLiveEvents = merged;
        scheduled = true;
        stateUpdates += 1;
      }
    }

    state = {
      sessionState: nextSessionState,
      sessionEnded: nextSessionEnded,
      synced: nextSynced,
      liveEvents: nextLiveEvents,
    };

    if (!scheduled) {
      return { state, renderCount, stateUpdates };
    }
  }

  throw new Error(`Too many re-renders (${maxRenders}). Render-phase setState loop failed to converge.`);
}

function makeEvent(id: string, session: string): ConvEvent {
  return { id, session, ts: 1_700_000_000_000, pos: "1", kind: "assistant_message", text: `msg-${id}` };
}

test("B-MSCR-01: opening a stopped/exited-to-shell agent converges immediately without render-loop crash", async () => {
  const mod = await loadChatSessionState();
  const stoppedInput: MobileSessionTransitionInputShape = {
    agentKey: "dev-a/hc:stopped-1",
    agentSessionKey: undefined,
    program: "shell",
    exitedToShell: true,
    sub: undefined,
  };

  // Initial mount path: starts already at fixed point (zero render-phase setState calls).
  const init = mod.createInitialMobileSessionState(stoppedInput);
  assert.equal(init.sessionEnded, true);
  assert.equal(init.sessionState.session, undefined);
  assert.equal(init.sessionState.program, "shell");

  const mounted = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: init.sessionState,
      sessionEnded: init.sessionEnded,
      synced: { conv: `${stoppedInput.agentKey}\n\n`, page: undefined },
      liveEvents: [],
    },
    stoppedInput,
    undefined,
  );
  assert.equal(mounted.renderCount, 1, "stopped session mount must settle on first render");
  assert.equal(mounted.stateUpdates, 0, "stopped session mount must trigger zero render-time setState calls");
  assert.equal(mounted.state.sessionEnded, true);
  assert.equal(mounted.state.sessionState.session, undefined);

  // Even if sessionEnded started false (defensive check), converges in at most 2 renders and never loops.
  const defensive = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: init.sessionState,
      sessionEnded: false,
      synced: { conv: `${stoppedInput.agentKey}\n\n`, page: undefined },
      liveEvents: [],
    },
    stoppedInput,
    undefined,
  );
  assert.ok(defensive.renderCount <= 2, `expected <= 2 renders, got ${defensive.renderCount}`);
  assert.equal(defensive.state.sessionEnded, true);
});

test("B-MSCR-02: live active-to-stopped transition clears session once and stays at fixed point across repeated renders", async () => {
  const mod = await loadChatSessionState();
  const activeInput: MobileSessionTransitionInputShape = {
    agentKey: "dev-a/hc:live-1",
    agentSessionKey: "sess-active-1",
    program: "pid:4242",
    exitedToShell: false,
  };
  const init = mod.createInitialMobileSessionState(activeInput);
  const liveEvent = makeEvent("e1", "sess-active-1");
  let simState: SimState = {
    sessionState: init.sessionState,
    sessionEnded: init.sessionEnded,
    synced: { conv: `${activeInput.agentKey}\n\nsess-active-1`, page: { sessionKey: "sess-active-1", events: [liveEvent] } },
    liveEvents: [liveEvent],
  };

  // Process crashes / exits to shell while the screen is open.
  const stoppedInput: MobileSessionTransitionInputShape = {
    agentKey: "dev-a/hc:live-1",
    agentSessionKey: undefined,
    program: "shell",
    exitedToShell: true,
  };
  const afterStop = simulateRenderToFixedPoint(mod, simState, stoppedInput, undefined);
  assert.ok(afterStop.renderCount <= 2, `expected <= 2 renders on active->stopped, got ${afterStop.renderCount}`);
  assert.equal(afterStop.state.sessionState.session, undefined);
  assert.equal(afterStop.state.sessionState.propSession, undefined);
  assert.equal(afterStop.state.sessionState.program, "shell");
  assert.equal(afterStop.state.sessionEnded, true);
  assert.deepEqual(afterStop.state.liveEvents, []);

  // Subsequent 50 re-renders with identical stopped snapshot MUST perform zero state updates.
  simState = afterStop.state;
  for (let i = 0; i < 50; i += 1) {
    const again = simulateRenderToFixedPoint(mod, simState, stoppedInput, undefined);
    assert.equal(again.renderCount, 1);
    assert.equal(again.stateUpdates, 0);
    simState = again.state;
  }
});

test("B-MSCR-03: stale React Query cache on stopped agent never resurrects old session or triggers ping-pong loop", async () => {
  const mod = await loadChatSessionState();
  const stoppedInput: MobileSessionTransitionInputShape = {
    agentKey: "dev-a/hc:stopped-cache",
    agentSessionKey: undefined,
    program: "shell",
    exitedToShell: true,
  };
  const staleCachedQuery: MobileQuerySyncDataShape = {
    sessionKey: "stale-old-session-99",
    events: [makeEvent("stale-1", "stale-old-session-99")],
  };

  const init = mod.createInitialMobileSessionState(stoppedInput);
  const settled = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: init.sessionState,
      sessionEnded: init.sessionEnded,
      synced: { conv: `${stoppedInput.agentKey}\n\n`, page: undefined },
      liveEvents: [],
    },
    stoppedInput,
    staleCachedQuery,
  );

  assert.ok(settled.renderCount <= 2, `expected <= 2 renders with stale q.data, got ${settled.renderCount}`);
  assert.equal(settled.state.sessionState.session, undefined, "stale q.data must never resurrect session on exited agent");
  assert.deepEqual(settled.state.liveEvents, [], "stale q.data events must never flash on exited agent");
  assert.equal(settled.state.sessionEnded, true);

  // Direct unit check on resolveMobileQuerySessionSync.
  const qSync = mod.resolveMobileQuerySessionSync({
    agentKey: stoppedInput.agentKey,
    sub: undefined,
    session: undefined,
    hasSession: false,
    shellExited: true,
    queryData: staleCachedQuery,
  });
  assert.equal(qSync.resSessionKey, undefined);
  assert.equal(qSync.sessionSwitchedByPage, false);
  assert.equal(qSync.effectivePageData, undefined);
  assert.equal(qSync.pageEvents, undefined);
});

test("B-MSCR-04: recovery, subagent isolation, program/agent switches, and 2000-step deterministic fuzz all converge", async () => {
  const mod = await loadChatSessionState();

  // 1. Stopped -> restarted with brand-new session clears sessionEnded and follows new sessionKey.
  const restart = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: { agentKey: "dev-a/hc:r1", propSession: undefined, session: undefined, program: "shell" },
      sessionEnded: true,
      synced: { conv: "dev-a/hc:r1\n\n", page: undefined },
      liveEvents: [],
    },
    {
      agentKey: "dev-a/hc:r1",
      agentSessionKey: "sess-restarted-2",
      program: "pid:9001",
      exitedToShell: false,
    },
    { sessionKey: "sess-restarted-2", events: [makeEvent("r1", "sess-restarted-2")] },
  );
  assert.ok(restart.renderCount <= 2);
  assert.equal(restart.state.sessionEnded, false);
  assert.equal(restart.state.sessionState.session, "sess-restarted-2");
  assert.equal(restart.state.liveEvents.length, 1);

  // 2. Subagent viewing remains functional even when parent agent exitedToShell.
  const subEv = makeEvent("sub-e1", "sub-child-1");
  const subView = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: { agentKey: "dev-a/hc:p1", propSession: undefined, session: undefined, program: "shell" },
      sessionEnded: false,
      synced: { conv: "dev-a/hc:p1\nsub-child-1\n", page: undefined },
      liveEvents: [],
    },
    {
      agentKey: "dev-a/hc:p1",
      agentSessionKey: undefined,
      program: "shell",
      exitedToShell: true,
      sub: "sub-child-1",
    },
    { sessionKey: "sub-child-1", events: [subEv] },
  );
  assert.ok(subView.renderCount <= 2);
  assert.equal(subView.state.liveEvents.length, 1);
  assert.equal(subView.state.liveEvents[0]?.id, "sub-e1");

  // Mismatched subagent response is filtered out cleanly.
  const subMismatch = mod.resolveMobileQuerySessionSync({
    agentKey: "dev-a/hc:p1",
    sub: "sub-child-1",
    session: undefined,
    hasSession: true,
    shellExited: false,
    queryData: { sessionKey: "sub-other-9", events: [makeEvent("wrong", "sub-other-9")] },
  });
  assert.equal(subMismatch.pageEvents, undefined);

  // 3. Active session rotation reported by q.data updates session once and converges.
  const rotated = simulateRenderToFixedPoint(
    mod,
    {
      sessionState: { agentKey: "dev-a/hc:rot", propSession: "s1", session: "s1", program: "pid:50" },
      sessionEnded: false,
      synced: { conv: "dev-a/hc:rot\n\ns1", page: undefined },
      liveEvents: [makeEvent("old", "s1")],
    },
    {
      agentKey: "dev-a/hc:rot",
      agentSessionKey: "s1",
      program: "pid:50",
      exitedToShell: false,
    },
    { sessionKey: "s2", events: [makeEvent("new", "s2")] },
  );
  assert.ok(rotated.renderCount <= 2);
  assert.equal(rotated.state.sessionState.session, "s2");
  assert.equal(rotated.state.liveEvents[0]?.id, "new");

  // 4. 2,000-step deterministic seeded fuzz across full state space.
  let seed = 0x51f2_c0de;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[nextRand() % arr.length]!;

  const agentKeys = ["dev-a/hc:t1", "dev-a/hc:t2", "dev-b/hc:t3"] as const;
  const sessionKeys = [undefined, "s1", "s2", "s3"] as const;
  const programs = [undefined, "shell", "pid:101", "pid:202"] as const;
  const subs = [undefined, undefined, undefined, "sub-1"] as const;

  let cur: SimState = {
    sessionState: { agentKey: agentKeys[0], propSession: undefined, session: undefined, program: undefined },
    sessionEnded: false,
    synced: { conv: `${agentKeys[0]}\n\n`, page: undefined },
    liveEvents: [],
  };

  for (let step = 0; step < 2000; step += 1) {
    const exitedToShell = (nextRand() & 1) === 1;
    const agentSessionKey = exitedToShell && (nextRand() & 3) !== 0 ? undefined : pick(sessionKeys);
    const program = exitedToShell ? "shell" : pick(programs);
    const input: MobileSessionTransitionInputShape = {
      agentKey: pick(agentKeys),
      agentSessionKey,
      program,
      exitedToShell,
      sub: pick(subs),
    };
    const qSess = pick(sessionKeys);
    const qData: MobileQuerySyncDataShape | undefined =
      (nextRand() & 3) === 0
        ? undefined
        : {
            sessionKey: qSess,
            events: qSess ? [makeEvent(`ev-${step}`, qSess)] : [],
          };

    const res = simulateRenderToFixedPoint(mod, cur, input, qData, 10);
    assert.ok(res.renderCount <= 3, `step ${step} took ${res.renderCount} renders to converge`);
    // Immediately re-rendering with identical props/queryData MUST be a strict fixed point.
    const stable = simulateRenderToFixedPoint(mod, res.state, input, qData, 5);
    assert.equal(stable.renderCount, 1, `step ${step} did not reach strict fixed point`);
    assert.equal(stable.stateUpdates, 0, `step ${step} mutated state at fixed point`);
    cur = stable.state;
  }
});

test("B-MSCR-05: safeDecodeAgentKey handles encoded, raw, array, empty, and malformed percent sequences without throwing", async () => {
  const mod = await loadChatSessionState();
  assert.equal(mod.safeDecodeAgentKey("dev-a%2Fhc%3At1"), "dev-a/hc:t1");
  assert.equal(mod.safeDecodeAgentKey("dev-a/hc:t1"), "dev-a/hc:t1");
  assert.equal(mod.safeDecodeAgentKey(["dev-a%2Fhc%3At2", "ignored"]), "dev-a/hc:t2");
  assert.equal(mod.safeDecodeAgentKey("%E0%A4%A"), "%E0%A4%A");
  assert.equal(mod.safeDecodeAgentKey("bad%ZZkey"), "bad%ZZkey");
  assert.equal(mod.safeDecodeAgentKey(undefined), "");
  assert.equal(mod.safeDecodeAgentKey(null), "");
});

test("B-MSCR-06: source guardrails verify SessionChatView uses pure idempotent transitions and routes export ErrorBoundary", async () => {
  const chatSrc = await readRepoText("../src/components/chat.tsx");
  const agentRouteSrc = await readRepoText("../src/app/agent/[key].tsx");
  const rootLayoutSrc = await readRepoText("../src/app/_layout.tsx");

  const sessionStart = chatSrc.indexOf("function SessionChatView(");
  assert.ok(sessionStart >= 0, "expected SessionChatView in chat.tsx");
  const sessionBlock = chatSrc.slice(sessionStart, sessionStart + 5200);

  // 1. chat.tsx must wire resolveMobileSessionTransition + resolveMobileQuerySessionSync.
  assert.ok(
    sessionBlock.includes("resolveMobileSessionTransition("),
    "SessionChatView must delegate render-phase session tracking to resolveMobileSessionTransition",
  );
  assert.ok(
    sessionBlock.includes("resolveMobileQuerySessionSync("),
    "SessionChatView must gate React Query page sync through resolveMobileQuerySessionSync",
  );

  // 2. Regression ban: never reintroduce unconditional `if (... || shellExited || ...) { ... setSessionState(`!
  assert.equal(
    /if\s*\([^\n]*\bshellExited\b[^\n]*\)\s*\{[\s\S]{0,260}setSessionState\s*\(/.test(sessionBlock),
    false,
    "SessionChatView must never unconditionally call setSessionState on shellExited during render",
  );

  // 3. setSessionState and setSessionEnded during render must be guarded by stateChanged / endedChanged.
  assert.ok(
    /if\s*\([^)]*stateChanged[^)]*\)\s*(?:\{\s*)?setSessionState\s*\(/.test(sessionBlock),
    "SessionChatView render-phase setSessionState must be guarded by stateChanged",
  );
  assert.ok(
    /if\s*\([^)]*endedChanged[^)]*\)\s*(?:\{\s*)?setSessionEnded\s*\(/.test(sessionBlock),
    "SessionChatView render-phase setSessionEnded must be guarded by endedChanged",
  );

  // 4. agent/[key].tsx must use safeDecodeAgentKey and export an Expo Router ErrorBoundary.
  assert.ok(
    agentRouteSrc.includes("safeDecodeAgentKey("),
    "apps/mobile/src/app/agent/[key].tsx must decode route params via safeDecodeAgentKey",
  );
  assert.equal(
    /\bdecodeURIComponent\s*\(\s*String\s*\(\s*params\.key\s*\)\s*\)/.test(agentRouteSrc),
    false,
    "apps/mobile/src/app/agent/[key].tsx must not call raw unguarded decodeURIComponent(String(params.key))",
  );
  assert.ok(
    /export\s+function\s+ErrorBoundary\s*\(/.test(agentRouteSrc),
    "apps/mobile/src/app/agent/[key].tsx must export an Expo Router ErrorBoundary fallback",
  );

  // 5. Root layout _layout.tsx must also export an Expo Router ErrorBoundary fallback.
  assert.ok(
    /export\s+function\s+ErrorBoundary\s*\(/.test(rootLayoutSrc),
    "apps/mobile/src/app/_layout.tsx must export an Expo Router ErrorBoundary fallback",
  );
});

test("B-MSCR-07 (Extreme): every transition branch, reference identity preservation, whitespace/null query keys, and 5000-step chaos fuzz", async () => {
  const mod = await loadChatSessionState();

  // 1. Strict object identity preserved when stateChanged === false (zero unnecessary allocation).
  const fixedPrev: MobileSessionStateShape = {
    agentKey: "dev-a/hc:1",
    propSession: "s1",
    session: "s1",
    program: "pid:42",
  };
  const noChange = mod.resolveMobileSessionTransition(fixedPrev, false, {
    agentKey: "dev-a/hc:1",
    agentSessionKey: "s1",
    program: "pid:42",
    exitedToShell: false,
  });
  assert.equal(noChange.stateChanged, false);
  assert.equal(noChange.endedChanged, false);
  assert.equal(noChange.nextState, fixedPrev, "nextState must keep exact prevState reference when unchanged");

  // 2. pidDropped clears session & program, marks sessionEnded=true if hadSession, keeps false if !hadSession.
  const pidDropWithSess = mod.resolveMobileSessionTransition(fixedPrev, false, {
    agentKey: "dev-a/hc:1",
    agentSessionKey: undefined,
    program: undefined,
    exitedToShell: false,
  });
  assert.equal(pidDropWithSess.stateChanged, true);
  assert.equal(pidDropWithSess.endedChanged, true);
  assert.equal(pidDropWithSess.nextState.session, undefined);
  assert.equal(pidDropWithSess.nextState.program, undefined);
  assert.equal(pidDropWithSess.nextEnded, true);
  assert.equal(
    mod.resolveMobileSessionTransition(pidDropWithSess.nextState, pidDropWithSess.nextEnded, {
      agentKey: "dev-a/hc:1",
      agentSessionKey: undefined,
      program: undefined,
      exitedToShell: false,
    }).stateChanged,
    false,
  );

  const pidDropNoSess = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:1", propSession: undefined, session: undefined, program: "pid:42" },
    false,
    { agentKey: "dev-a/hc:1", agentSessionKey: undefined, program: undefined, exitedToShell: false },
  );
  assert.equal(pidDropNoSess.stateChanged, true);
  assert.equal(pidDropNoSess.nextEnded, false);

  // 3. droppedToEmpty: propSession drops to undefined at shell (even with exitedToShell: false) -> clears & marks ended.
  const dropEmpty = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:1", propSession: "s1", session: "s1", program: "shell" },
    false,
    { agentKey: "dev-a/hc:1", agentSessionKey: undefined, program: "shell", exitedToShell: false },
  );
  assert.equal(dropEmpty.stateChanged, true);
  assert.equal(dropEmpty.nextState.session, undefined);
  assert.equal(dropEmpty.nextEnded, true);

  // 4. Transient undefined agent.sessionKey while SAME non-shell program runs MUST preserve last known session.
  const transientBlip = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:1", propSession: undefined, session: "s-live", program: "pid:42" },
    false,
    { agentKey: "dev-a/hc:1", agentSessionKey: undefined, program: "pid:42", exitedToShell: false },
  );
  assert.equal(transientBlip.stateChanged, false);
  assert.equal(transientBlip.session, "s-live");

  // 5. Lagging propSession equal to prevState.propSession MUST NOT revert newer query-discovered session.
  const laggingProp = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:1", propSession: "s1", session: "s2", program: "pid:42" },
    false,
    { agentKey: "dev-a/hc:1", agentSessionKey: "s1", program: "pid:42", exitedToShell: false },
  );
  assert.equal(laggingProp.stateChanged, false);
  assert.equal(laggingProp.session, "s2");

  // 6. Program discovery (undefined -> pid:500) updates program once and settles.
  const progDiscover = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:1", propSession: "s1", session: "s1", program: undefined },
    false,
    { agentKey: "dev-a/hc:1", agentSessionKey: "s1", program: "pid:500", exitedToShell: false },
  );
  assert.equal(progDiscover.stateChanged, true);
  assert.equal(progDiscover.nextState.program, "pid:500");
  assert.equal(
    mod.resolveMobileSessionTransition(progDiscover.nextState, false, {
      agentKey: "dev-a/hc:1",
      agentSessionKey: "s1",
      program: "pid:500",
      exitedToShell: false,
    }).stateChanged,
    false,
  );

  // 7. Agent switches reset sessionEnded accurately (ended -> non-ended, active -> exitedToShell).
  const switchToFresh = mod.resolveMobileSessionTransition(
    { agentKey: "dev-a/hc:old", propSession: undefined, session: undefined, program: "shell" },
    true,
    { agentKey: "dev-a/hc:new", agentSessionKey: undefined, program: undefined, exitedToShell: false },
  );
  assert.equal(switchToFresh.nextEnded, false);
  assert.equal(switchToFresh.endedChanged, true);

  const switchToStopped = mod.resolveMobileSessionTransition(fixedPrev, false, {
    agentKey: "dev-a/hc:stopped",
    agentSessionKey: undefined,
    program: "shell",
    exitedToShell: true,
  });
  assert.equal(switchToStopped.nextEnded, true);
  assert.equal(switchToStopped.endedChanged, true);

  // 8. Query sync whitespace / null / hasSession=false suppression.
  const wsQuery = mod.resolveMobileQuerySessionSync({
    agentKey: "dev-a/hc:1",
    session: "s1",
    hasSession: true,
    shellExited: false,
    queryData: { sessionKey: "  s2  ", events: [makeEvent("w1", "s2")] },
  });
  assert.equal(wsQuery.resSessionKey, "s2");
  assert.equal(wsQuery.sessionSwitchedByPage, true);
  assert.equal(wsQuery.effectiveSession, "s2");

  const emptyWsQuery = mod.resolveMobileQuerySessionSync({
    agentKey: "dev-a/hc:1",
    session: "s1",
    hasSession: true,
    shellExited: false,
    queryData: { sessionKey: "   ", events: [] },
  });
  assert.equal(emptyWsQuery.resSessionKey, undefined);
  assert.equal(emptyWsQuery.sessionSwitchedByPage, false);

  const noSessionCache = mod.resolveMobileQuerySessionSync({
    agentKey: "dev-a/hc:1",
    session: undefined,
    hasSession: false,
    shellExited: false,
    queryData: { sessionKey: "stale-before-clear", events: [makeEvent("x1", "stale-before-clear")] },
  });
  assert.equal(noSessionCache.resSessionKey, undefined);
  assert.equal(noSessionCache.effectivePageData, undefined);
  assert.equal(noSessionCache.pageEvents, undefined);

  // Even if hasSession is transiently true while shellExited is true, stale query data MUST still be suppressed.
  const exitedEvenWithSession = mod.resolveMobileQuerySessionSync({
    agentKey: "dev-a/hc:1",
    session: "stale-s1",
    hasSession: true,
    shellExited: true,
    queryData: { sessionKey: "stale-s2", events: [makeEvent("x2", "stale-s2")] },
  });
  assert.equal(exitedEvenWithSession.resSessionKey, undefined);
  assert.equal(exitedEvenWithSession.sessionSwitchedByPage, false);
  assert.equal(exitedEvenWithSession.effectivePageData, undefined);
  assert.equal(exitedEvenWithSession.pageEvents, undefined);

  // 9. Extra safeDecodeAgentKey edge cases (CJK UTF-8, trailing %, empty array, number).
  assert.equal(mod.safeDecodeAgentKey("%E6%B5%8B%E8%AF%95%2Fagent"), "测试/agent");
  assert.equal(mod.safeDecodeAgentKey("abc%"), "abc%");
  assert.equal(mod.safeDecodeAgentKey([]), "");
  assert.equal(mod.safeDecodeAgentKey(12345), "12345");

  // 10. 5,000-step extreme chaos fuzz across full state + query cache space.
  let seed = 0xdead_beef;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[rnd() % arr.length]!;
  const keys = ["d1/a", "d1/b", "d2/c"] as const;
  const sessions = [undefined, "s1", "s2", "s3"] as const;
  const progs = [undefined, "shell", "pid:1", "pid:2"] as const;
  const subs = [undefined, undefined, "sub-x", "sub-y"] as const;

  let st: SimState = {
    sessionState: { agentKey: keys[0], propSession: undefined, session: undefined, program: undefined },
    sessionEnded: false,
    synced: { conv: `${keys[0]}\n\n`, page: undefined },
    liveEvents: [],
  };
  for (let i = 0; i < 5000; i += 1) {
    const exited = (rnd() & 1) === 1;
    const input: MobileSessionTransitionInputShape = {
      agentKey: pick(keys),
      agentSessionKey: exited && (rnd() & 3) !== 0 ? undefined : pick(sessions),
      program: exited ? "shell" : pick(progs),
      exitedToShell: exited,
      sub: pick(subs),
    };
    const qS = pick(sessions);
    const qData = (rnd() & 2) === 0 ? undefined : { sessionKey: qS, events: qS ? [makeEvent(`c-${i}`, qS)] : [] };
    const r1 = simulateRenderToFixedPoint(mod, st, input, qData, 10);
    assert.ok(r1.renderCount <= 3, `chaos step ${i} exceeded 3 renders: ${r1.renderCount}`);
    const r2 = simulateRenderToFixedPoint(mod, r1.state, input, qData, 5);
    assert.equal(r2.renderCount, 1);
    assert.equal(r2.stateUpdates, 0);
    st = r2.state;
  }
});
