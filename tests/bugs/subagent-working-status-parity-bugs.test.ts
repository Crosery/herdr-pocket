/**
 * Failing-first TDD regression suite for Bug Report C:
 * Parent Agent showing as "已完成/空闲" while its Uniflo-tracked Subagent(s)
 * are still working (`B-SUB-01`..`B-SUB-05`).
 *
 * Covers:
 *   - B-SUB-01: Hostd `UnifloAdapter` multi-level descendant rollup, sibling/grandchild
 *     transitions, live SSE child event immediacy, and shortened `is:sub` refresh cadence.
 *   - B-SUB-02: Desktop `apps/desktop/src/shell/agentInfo.ts` (`hasWorkingSubagents`,
 *     `isOnlySubagentsWorking`, `listGroup` promotion + protected-test preservation).
 *   - B-SUB-03: Desktop `ShellSidebar.tsx`, `AgentsView.tsx`, and H5 `MobileAgentsTab.tsx`
 *     visual subagent-working badges, `StatusMark` label, and status-grouping promotion.
 *   - B-SUB-04: Expo Mobile `tokens.ts` (`effectiveAgentStatus`, `agentStatusLabel`),
 *     `app/(tabs)/agents.tsx`, and `components/agents.tsx`.
 *   - B-SUB-05: Cross-platform parity contract across Hostd -> Desktop & Mobile.
 *
 * Paired bug ledger:
 *   - `tests/bugs/subagent-working-status-parity-bugs.md`
 *
 * Run standalone from repository root (zero external loader or node_modules required):
 *   node --test tests/bugs/subagent-working-status-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, AgentStatus, Device } from "../../packages/protocol/src/index.ts";
import type { UnifloSession } from "../../apps/hostd/src/uniflo.ts";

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

const HOOK_KEY = "__hpBugSubagentStatusParityHooks";

async function ensureNodeShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protocolEntryUrl = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    ["react-native-reanimated", "export const Easing = { bezier: () => (t) => t };"],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protocolEntryUrl, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith("virtual:")) {
        const key = url.slice("virtual:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureNodeShims();

const { UnifloAdapter } = await import("../../apps/hostd/src/uniflo.ts");
const agentInfoMod = (await import("../../apps/desktop/src/shell/agentInfo.ts")) as Record<string, unknown>;
const mobileTokensMod = (await import("../../apps/mobile/src/theme/tokens.ts")) as Record<string, unknown>;

const REPO_ROOT = new URL("../../", import.meta.url);
const readRepoFile = (relPath: string): string => readFileSync(fileURLToPath(new URL(relPath, REPO_ROOT)), "utf8");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

/** Extracts a balanced `(...)` call expression starting at the opening `(` of `anchorRe`. */
function extractBalancedCall(source: string, anchorRe: RegExp, label: string): string {
  const m = anchorRe.exec(source);
  assert.ok(m, `expected to find ${label} in source`);
  const openIdx = source.indexOf("(", m.index);
  assert.ok(openIdx >= 0, `expected '(' for ${label}`);

  let depth = 0;
  let i = openIdx;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(m.index, i + 1);
    }
    i += 1;
  }
  assert.fail(`unbalanced parentheses while extracting ${label}`);
}

/** Extracts a section of source between a start anchor and an end anchor. */
function sliceBetween(source: string, startMarker: string, endMarker: string, label: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `expected start marker "${startMarker}" for ${label}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `expected end marker "${endMarker}" after "${startMarker}" for ${label}`);
  return source.slice(start, end);
}

/** Collects local variable names assigned from a pattern (e.g. `subagentsWorking`) inside a block. */
function collectAliases(block: string, sourceExprRe: RegExp): string[] {
  const aliases: string[] = [];
  const declRe = /\b(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(block)) !== null) {
    if (sourceExprRe.test(m[2]!)) {
      aliases.push(m[1]!);
    }
  }
  return aliases;
}

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: "host-1",
    name: "Dev Host",
    kind: "host",
    online: true,
    createdAt: 1000,
    lastSeenAt: 2000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-1/hc:t1",
    deviceId: "host-1",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    cwd: "/tmp/demo-project",
    status: "done",
    isShell: false,
    updatedAt: 2000,
    ...overrides,
  };
}

async function waitUntil(what: string, ok: () => boolean, ms = 3000): Promise<void> {
  const realNow = Date.now;
  const deadline = realNow() + ms;
  while (!ok()) {
    if (realNow() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function createMockUniflo(initial: { roots: UnifloSession[]; subs: UnifloSession[] }) {
  const streams: ServerResponse[] = [];
  let roots = [...initial.roots];
  let subs = [...initial.subs];
  let rootQueries = 0;
  let subQueries = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      streams.push(res);
      return;
    }
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/v1/sessions") {
      const q = url.searchParams.get("q") ?? "";
      if (q === "is:root") {
        rootQueries += 1;
        res.end(JSON.stringify(roots));
        return;
      }
      if (q === "is:sub") {
        subQueries += 1;
        res.end(JSON.stringify(subs));
        return;
      }
      res.end(JSON.stringify([...roots, ...subs]));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  let seq = 0;
  const push = (type: string, body: Record<string, unknown>) => {
    seq += 1;
    const frame = `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ type, seq, ...body })}\n\n`;
    for (const s of streams) {
      if (!s.destroyed) s.write(frame);
    }
  };
  return {
    base: `http://127.0.0.1:${addr.port}`,
    push,
    setSubs: (next: UnifloSession[]) => {
      subs = [...next];
    },
    rootQueries: () => rootQueries,
    subQueries: () => subQueries,
    connected: () => streams.filter((s) => !s.destroyed).length,
    close: async () => {
      for (const s of streams) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// B-SUB-01: Hostd UnifloAdapter multi-level descendant rollup & live child activity
// ---------------------------------------------------------------------------

test("B-SUB-01: Hostd UnifloAdapter rolls up multi-level grandchildren, propagates live child events immediately, and shortens active sub refresh cadence", async (t) => {
  const ROOT = "claude:root-b-sub-01";
  const CHILD = "claude:child-b-sub-01";
  const GRAND = "claude:grand-b-sub-01";
  const BARRIER = "claude:barrier-b-sub-01";

  const mock = await createMockUniflo({
    roots: [
      { key: ROOT, harness: "claude", cwd: "/tmp/demo-project", pid: 8101, updated_at: 1000, status: "idle" },
      { key: BARRIER, harness: "claude", cwd: "/tmp/barrier", pid: 8199, updated_at: 900, status: "idle" },
    ],
    subs: [
      { key: CHILD, harness: "claude", parent: ROOT, updated_at: 1100, status: "idle" },
      { key: GRAND, harness: "claude", parent: CHILD, updated_at: 1200, status: "work" },
    ],
  });
  const adapter = new UnifloAdapter(mock.base);
  const origDateNow = Date.now;
  t.after(async () => {
    Date.now = origDateNow;
    adapter.stop();
    await mock.close();
  });

  let barrierHits = 0;
  adapter.onEvents(BARRIER, (ev) => {
    if (ev !== null) barrierHits += 1;
  });
  adapter.start(() => {});
  await waitUntil(
    "initial uniflo sync",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && mock.connected() === 1 && adapter.sessions.some((s) => s.key === ROOT),
  );
  mock.push("hello", { version: 1 });
  await waitUntil("live", () => adapter.live);

  const flushBarrier = async (tag: string) => {
    const before = barrierHits;
    mock.push("event", {
      event: { id: `b-${tag}`, session: BARRIER, ts: 5000, kind: "assistant_message", text: "sync" },
    });
    await waitUntil(`barrier ${tag}`, () => barrierHits > before);
  };

  const agent = makeAgent({ status: "done" });
  const pids = new Map<string, number | undefined>([[agent.key, 8101]]);

  // 1. Grandchild rollup: R (idle) -> C1 (idle) -> G1 (work) must report subagents >= 2 & subagentsWorking >= 1.
  const [enriched1] = adapter.enrich([agent], pids);
  assert.ok(
    (enriched1?.subagents ?? 0) >= 2 && (enriched1?.subagentsWorking ?? 0) >= 1,
    `B-SUB-01: grandchild G1 (work) under C1 (idle) must roll up to root R (got subagents=${enriched1?.subagents}, subagentsWorking=${enriched1?.subagentsWorking})`,
  );

  // 2. Sibling/descendant transition: G1 work -> idle must drop root subagentsWorking cleanly to 0 while keeping subagents >= 2.
  mock.push("session", {
    session: { key: GRAND, harness: "claude", parent: CHILD, updated_at: 1300, status: "idle" },
  });
  await flushBarrier("g1-idle");
  const [enriched2] = adapter.enrich([agent], pids);
  assert.ok((enriched2?.subagents ?? 0) >= 2, `subagents must remain >= 2 after G1 idle (got ${enriched2?.subagents})`);
  assert.equal(enriched2?.subagentsWorking ?? 0, 0, "subagentsWorking must drop cleanly to 0 when G1 becomes idle");

  // 3. Live child event immediacy: tool_call on known idle child C1 marks root working before any session frame.
  mock.push("event", {
    event: { id: "ev-tool-1", session: CHILD, ts: 1400, kind: "tool_call", tool: "bash" },
  });
  await flushBarrier("child-tool-call");
  assert.ok(
    (adapter.childCounts.get(ROOT)?.[1] ?? 0) >= 1,
    `B-SUB-01: SSE tool_call on known child ${CHILD} must immediately mark root ${ROOT} working`,
  );

  // 4. Shortened sub refresh cadence (<= 6000ms) while subagents are working.
  const subsBefore = mock.subQueries();
  mock.setSubs([
    { key: CHILD, harness: "claude", parent: ROOT, updated_at: 1500, status: "idle" },
    { key: GRAND, harness: "claude", parent: CHILD, updated_at: 1500, status: "idle" },
  ]);
  Date.now = () => origDateNow() + 6_050;
  try {
    await (adapter as unknown as { refreshOnce(): Promise<void> }).refreshOnce();
  } finally {
    Date.now = origDateNow;
  }
  assert.ok(
    mock.subQueries() > subsBefore,
    `B-SUB-01: sub refresh cadence must shorten to <= 6000ms while subagents are working (queries remained ${mock.subQueries()})`,
  );
});

// ---------------------------------------------------------------------------
// B-SUB-02: Desktop agentInfo.ts effective group & pure helpers
// ---------------------------------------------------------------------------

test("B-SUB-02: Desktop agentInfo.ts exports hasWorkingSubagents / isOnlySubagentsWorking and promotes online agents with working subagents in listGroup", () => {
  const listGroup = agentInfoMod.listGroup as (a: Agent, devices: Record<string, Device>) => string;
  assert.equal(typeof listGroup, "function", "listGroup must remain exported from agentInfo.ts");

  // Protected-test contracts (apps/desktop/test/safety-stores-state.test.ts:367-368) must stay intact.
  const onlineDevices: Record<string, Device> = { "host-1": makeDevice({ id: "host-1", online: true }) };
  const offlineDevices: Record<string, Device> = { "host-1": makeDevice({ id: "host-1", online: false }) };

  const blockedInteraction = { kind: "permission" as const, source: "terminal" as const, prompt: "Allow command?" };
  assert.equal(
    listGroup(makeAgent({ status: "blocked", interaction: blockedInteraction, subagents: 2, subagentsWorking: 1 }), onlineDevices),
    "blocked",
    "blocked ('需要你') with real prompt evidence must always take precedence over working subagents",
  );
  assert.equal(
    listGroup(makeAgent({ status: "done", subagents: 2, subagentsWorking: 1 }), offlineDevices),
    "offline",
    "offline host must always resolve to 'offline' even when subagentsWorking > 0",
  );
  assert.equal(
    listGroup(makeAgent({ status: "done", subagents: 2, subagentsWorking: 0 }), onlineDevices),
    "done",
    "online done agent with 0 working subagents must remain 'done'",
  );

  // New pure helpers required by B-SUB-02.
  assert.equal(
    typeof agentInfoMod.hasWorkingSubagents,
    "function",
    "B-SUB-02: apps/desktop/src/shell/agentInfo.ts must export pure helper hasWorkingSubagents(a)",
  );
  assert.equal(
    typeof agentInfoMod.isOnlySubagentsWorking,
    "function",
    "B-SUB-02: apps/desktop/src/shell/agentInfo.ts must export pure helper isOnlySubagentsWorking(a)",
  );

  const hasWorkingSubagents = agentInfoMod.hasWorkingSubagents as (a: Partial<Agent>) => boolean;
  const isOnlySubagentsWorking = agentInfoMod.isOnlySubagentsWorking as (a: Partial<Agent>) => boolean;

  assert.equal(hasWorkingSubagents(makeAgent({ status: "done", subagents: 3, subagentsWorking: 1 })), true);
  assert.equal(hasWorkingSubagents(makeAgent({ status: "working", subagents: 2, subagentsWorking: 2 })), true);
  assert.equal(hasWorkingSubagents(makeAgent({ status: "done", subagents: 2, subagentsWorking: 0 })), false);
  assert.equal(hasWorkingSubagents(makeAgent({ status: "done" })), false);

  assert.equal(isOnlySubagentsWorking(makeAgent({ status: "done", subagents: 3, subagentsWorking: 1 })), true);
  assert.equal(isOnlySubagentsWorking(makeAgent({ status: "idle", subagents: 2, subagentsWorking: 2 })), true);
  assert.equal(isOnlySubagentsWorking(makeAgent({ status: "unknown", subagents: 1, subagentsWorking: 1 })), true);
  assert.equal(isOnlySubagentsWorking(makeAgent({ status: "working", subagents: 2, subagentsWorking: 1 })), false);
  assert.equal(
    isOnlySubagentsWorking(makeAgent({ status: "blocked", interaction: blockedInteraction, subagents: 2, subagentsWorking: 1 })),
    false,
  );
  assert.equal(isOnlySubagentsWorking(makeAgent({ status: "done", subagents: 2, subagentsWorking: 0 })), false);

  // Core promotion cases in listGroup.
  assert.equal(
    listGroup(makeAgent({ status: "done", subagents: 3, subagentsWorking: 1 }), onlineDevices),
    "working",
    "B-SUB-02: online done parent with subagentsWorking=1 must resolve to 'working', not 'done'",
  );
  assert.equal(
    listGroup(makeAgent({ status: "idle", subagents: 2, subagentsWorking: 2 }), onlineDevices),
    "working",
    "B-SUB-02: online idle parent with subagentsWorking=2 must resolve to 'working', not 'idle'",
  );
  assert.equal(
    listGroup(makeAgent({ status: "unknown", subagents: 1, subagentsWorking: 1 }), onlineDevices),
    "working",
    "B-SUB-02: online unknown parent with subagentsWorking=1 must resolve to 'working'",
  );
});

// ---------------------------------------------------------------------------
// B-SUB-03: Desktop Sidebar, AgentsView & H5 MobileAgentsTab visual parity
// ---------------------------------------------------------------------------

test("B-SUB-03a: Desktop ShellSidebar.tsx distinguishes subagent-only StatusMark label and renders a no-emoji subagent-working chip in SidebarAgentRow", () => {
  const src = readRepoFile("apps/desktop/src/shell/ShellSidebar.tsx");
  const statusMarkSrc = sliceBetween(src, "export function StatusMark(", "const SidebarAgentRow = memo(", "StatusMark");
  const sidebarRowSrc = sliceBetween(src, "const SidebarAgentRow = memo(", "const SidebarSpaceRow = memo(", "SidebarAgentRow");

  assert.ok(
    /import\s*\{[^}]*(?:hasWorkingSubagents|isOnlySubagentsWorking)[^}]*\}\s*from\s*["']\.\/agentInfo["']/.test(src),
    "B-SUB-03: ShellSidebar.tsx must import hasWorkingSubagents / isOnlySubagentsWorking from ./agentInfo",
  );
  assert.ok(
    /子\s*Agent\s*运行中/.test(statusMarkSrc),
    "B-SUB-03: StatusMark in ShellSidebar.tsx must distinguish aria-label/title as '子 Agent 运行中' when only subagents are working",
  );
  assert.ok(
    /(?:hasWorkingSubagents|isOnlySubagentsWorking)/.test(sidebarRowSrc),
    "B-SUB-03: SidebarAgentRow must use hasWorkingSubagents / isOnlySubagentsWorking",
  );
  assert.ok(
    /subagentsWorking/.test(sidebarRowSrc),
    "B-SUB-03: SidebarAgentRow must inspect agent.subagentsWorking for the subagent-working chip/badge",
  );
  assert.ok(
    /子任务|子\s*Agent/.test(sidebarRowSrc),
    "B-SUB-03: SidebarAgentRow must render a distinct subagent-working chip/badge (e.g. '子任务' / '子 Agent 运行中')",
  );
  assert.equal(EMOJI_RE.test(statusMarkSrc), false, "StatusMark must follow the no-emoji UI language");
  assert.equal(EMOJI_RE.test(sidebarRowSrc), false, "SidebarAgentRow must follow the no-emoji UI language");
});

test("B-SUB-03b: Desktop AgentsView.tsx promotes working subagents in counts/sections/groupOf and displays subagentsWorking + '子 Agent 运行中' on rows/pills", () => {
  const src = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
  const agentRowSrc = sliceBetween(src, "export function AgentRow(", "const ELAPSED_DURATION_TICK_MS", "AgentsView.AgentRow");
  const countsSrc = extractBalancedCall(src, /const counts\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "AgentsView.counts");
  const sectionsSrc = extractBalancedCall(src, /const sections\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "AgentsView.sections");
  const groupOfSrc = extractBalancedCall(src, /const groupOf\s*=\s*useCallback(?:<[^>]*>)?\s*\(/, "AgentsView.groupOf");

  const promotionRe = /\b(?:listGroup|groupOf|hasWorkingSubagents|isOnlySubagentsWorking)\s*\(|subagentsWorking/;

  assert.ok(
    promotionRe.test(countsSrc),
    "B-SUB-03: AgentsView counts must promote online agents with working subagents (non-blocked) to 'working'",
  );
  assert.ok(
    promotionRe.test(sectionsSrc),
    "B-SUB-03: AgentsView sections status grouping must promote online agents with working subagents (non-blocked) to 'working'",
  );
  assert.ok(
    /\b(?:listGroup|hasWorkingSubagents|isOnlySubagentsWorking)\s*\(|subagentsWorking/.test(groupOfSrc),
    "B-SUB-03: AgentsView groupOf must promote online agents with working subagents (non-blocked) to 'working'",
  );
  assert.ok(
    /subagentsWorking|hasWorkingSubagents|isOnlySubagentsWorking/.test(agentRowSrc),
    "B-SUB-03: AgentsView AgentRow must inspect subagentsWorking for active count and status pill",
  );
  assert.ok(
    /子\s*Agent\s*运行中/.test(src),
    "B-SUB-03: AgentsView must distinguish '子 Agent 运行中' state when parent is done/idle while subagents are working",
  );
  assert.equal(EMOJI_RE.test(agentRowSrc), false, "AgentsView AgentRow must follow the no-emoji UI language");
});

test("B-SUB-03c: H5 MobileAgentsTab.tsx promotes working subagents in counts & groupOf and renders subagent-working badge on rows", () => {
  const src = readRepoFile("apps/desktop/src/mobile/MobileAgentsTab.tsx");
  const agentsViewSrc = readRepoFile("apps/desktop/src/views/AgentsView.tsx");
  const sharedAgentRowSrc = sliceBetween(agentsViewSrc, "export function AgentRow(", "const ELAPSED_DURATION_TICK_MS", "AgentsView.AgentRow");

  const countsSrc = extractBalancedCall(src, /const counts\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "MobileAgentsTab.counts");
  const groupOfSrc = extractBalancedCall(src, /const groupOf\s*=\s*useCallback(?:<[^>]*>)?\s*\(/, "MobileAgentsTab.groupOf");
  const rowForSrc = sliceBetween(src, "const rowFor =", "\n  return (", "MobileAgentsTab.rowFor");

  const mobileSessionFiltersSrc = readRepoFile("apps/desktop/src/mobile/mobileSessionFilters.ts");
  assert.ok(
    /\b(?:listGroup|groupOf|hasWorkingSubagents|isOnlySubagentsWorking)\s*\(|subagentsWorking/.test(countsSrc) ||
      (/\bsummarizeSessionCounts\s*\(/.test(countsSrc) &&
        /subagentsWorking[\s\S]{0,60}["']working["']/.test(mobileSessionFiltersSrc)),
    "B-SUB-03: MobileAgentsTab counts must promote online agents with working subagents to 'working' instead of bucketing raw a.status",
  );
  assert.ok(
    /\b(?:listGroup|hasWorkingSubagents|isOnlySubagentsWorking)\s*\(|subagentsWorking/.test(groupOfSrc) ||
      (/\bclassifyDisplaySessionGroup\s*\(/.test(groupOfSrc) &&
        /subagentsWorking[\s\S]{0,60}["']working["']/.test(mobileSessionFiltersSrc)),
    "B-SUB-03: MobileAgentsTab groupOf must promote online agents with working subagents (non-blocked) to 'working'",
  );

  const delegatesToSharedRow = /<AgentRow\b/.test(rowForSrc);
  const rowSurface = delegatesToSharedRow ? `${rowForSrc}\n${sharedAgentRowSrc}` : rowForSrc;
  assert.ok(
    /subagentsWorking/.test(rowSurface),
    "B-SUB-03: MobileAgentsTab rows must render a subagent-working badge reflecting agent.subagentsWorking",
  );
  assert.ok(
    /子任务|子\s*Agent\s*运行中|运行中/.test(rowSurface),
    "B-SUB-03: MobileAgentsTab rows must show a visible subagent-working status/badge label",
  );
  assert.equal(EMOJI_RE.test(rowForSrc), false, "MobileAgentsTab rowFor must follow the no-emoji UI language");
});

// ---------------------------------------------------------------------------
// B-SUB-04: Expo Mobile tokens.ts, app/(tabs)/agents.tsx, components/agents.tsx
// ---------------------------------------------------------------------------

test("B-SUB-04a: Expo Mobile tokens.ts exports effectiveAgentStatus and updates agentStatusLabel while preserving protected-test contracts", () => {
  const statusLabel = mobileTokensMod.statusLabel as Record<AgentStatus, string>;
  const agentStatusLabel = mobileTokensMod.agentStatusLabel as (a: {
    status: AgentStatus;
    errored?: boolean;
    subagentsWorking?: number;
  }) => string;

  // Preserve protected-test contracts in apps/mobile/test/safety-extensions-store-tokens.test.ts:593-594.
  const allStatuses: AgentStatus[] = ["blocked", "working", "done", "idle", "unknown"];
  for (const st of allStatuses) {
    assert.equal(agentStatusLabel({ status: st }), statusLabel[st], `agentStatusLabel({ status: ${st} }) must remain ${statusLabel[st]}`);
    assert.equal(
      agentStatusLabel({ status: st, subagentsWorking: 0 }),
      statusLabel[st],
      `agentStatusLabel({ status: ${st}, subagentsWorking: 0 }) must remain ${statusLabel[st]}`,
    );
    assert.equal(agentStatusLabel({ status: st, errored: true }), "出错了", "errored=true must always return '出错了'");
    assert.equal(
      agentStatusLabel({ status: st, errored: true, subagentsWorking: 2 }),
      "出错了",
      "errored=true must still return '出错了' when subagentsWorking > 0",
    );
  }

  // New helper required by B-SUB-04.
  assert.equal(
    typeof mobileTokensMod.effectiveAgentStatus,
    "function",
    "B-SUB-04: apps/mobile/src/theme/tokens.ts must export effectiveAgentStatus(a)",
  );
  const effectiveAgentStatus = mobileTokensMod.effectiveAgentStatus as (a: {
    status: AgentStatus;
    subagentsWorking?: number;
  }) => AgentStatus;

  assert.equal(effectiveAgentStatus({ status: "blocked", subagentsWorking: 1 }), "blocked");
  assert.equal(effectiveAgentStatus({ status: "blocked" }), "blocked");
  assert.equal(effectiveAgentStatus({ status: "working" }), "working");
  assert.equal(effectiveAgentStatus({ status: "working", subagentsWorking: 2 }), "working");
  assert.equal(effectiveAgentStatus({ status: "done", subagentsWorking: 2 }), "working");
  assert.equal(effectiveAgentStatus({ status: "idle", subagentsWorking: 1 }), "working");
  assert.equal(effectiveAgentStatus({ status: "unknown", subagentsWorking: 1 }), "working");
  assert.equal(effectiveAgentStatus({ status: "done", subagentsWorking: 0 }), "done");
  assert.equal(effectiveAgentStatus({ status: "done" }), "done");
  assert.equal(effectiveAgentStatus({ status: "idle" }), "idle");
  assert.equal(effectiveAgentStatus({ status: "unknown" }), "unknown");

  // Updated label semantics when subagentsWorking > 0.
  assert.match(
    agentStatusLabel({ status: "done", subagentsWorking: 2 }),
    /子.*运行中|子任务中/,
    "B-SUB-04: done parent with subagentsWorking=2 must label as '子任务中' or match /子.*运行中|子任务中/",
  );
  assert.match(
    agentStatusLabel({ status: "idle", subagentsWorking: 1 }),
    /子.*运行中|子任务中/,
    "B-SUB-04: idle parent with subagentsWorking=1 must label as '子任务中' or match /子.*运行中|子任务中/",
  );
  assert.match(
    agentStatusLabel({ status: "unknown", subagentsWorking: 1 }),
    /子.*运行中|子任务中/,
    "B-SUB-04: unknown parent with subagentsWorking=1 must label as '子任务中' or match /子.*运行中|子任务中/",
  );
  assert.equal(agentStatusLabel({ status: "blocked", subagentsWorking: 1 }), "需要你", "blocked must win over subagentsWorking");
  assert.equal(agentStatusLabel({ status: "working", subagentsWorking: 1 }), "工作中", "working parent must stay '工作中'");
});

test("B-SUB-04b: Expo Mobile app/(tabs)/agents.tsx and components/agents.tsx wire effectiveAgentStatus and render active subagent working count", () => {
  const tabSrc = readRepoFile("apps/mobile/src/app/(tabs)/agents.tsx");
  const compSrc = readRepoFile("apps/mobile/src/components/agents.tsx");

  // 1. app/(tabs)/agents.tsx
  assert.ok(
    /import\s*\{[^}]*\beffectiveAgentStatus\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/theme\/tokens["']/.test(tabSrc),
    "B-SUB-04: apps/mobile/src/app/(tabs)/agents.tsx must import effectiveAgentStatus from ../../theme/tokens",
  );

  const countsSrc = extractBalancedCall(tabSrc, /const counts\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "mobile agents.counts");
  const shownSrc = extractBalancedCall(tabSrc, /const shown\s*=\s*useCallback(?:<[^>]*>)?\s*\(/, "mobile agents.shown");
  const sectionsSrc = extractBalancedCall(tabSrc, /const sections\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "mobile agents.sections");
  const spaceGroupsSrc = extractBalancedCall(tabSrc, /const spaceGroups\s*=\s*useMemo(?:<[^>]*>)?\s*\(/, "mobile agents.spaceGroups");

  const quickSessionsSrc = readRepoFile("apps/mobile/src/lib/mobileQuickSessions.ts");
  assert.ok(/\beffectiveAgentStatus\s*\(/.test(countsSrc), "B-SUB-04: mobile agents.tsx counts must use effectiveAgentStatus(a)");
  assert.ok(
    /\beffectiveAgentStatus\s*\(/.test(shownSrc) ||
      (/\bmatchesMobileAgentQuickFilter\s*\(/.test(shownSrc) &&
        /subagentsWorking[\s\S]{0,60}["']working["']/.test(quickSessionsSrc)),
    "B-SUB-04: mobile agents.tsx shown filter must use effectiveAgentStatus(a) or matchesMobileAgentQuickFilter with subagentsWorking promotion",
  );
  const projectLocatorSrc = readRepoFile("apps/mobile/src/lib/mobileProjectLocator.ts");
  assert.ok(
    /\beffectiveAgentStatus\s*\(/.test(sectionsSrc) ||
      (/\bbuildClassicAgentStatusSections\s*\(/.test(sectionsSrc) &&
        /function resolveStatus[\s\S]{0,180}subagentsWorking[\s\S]{0,60}["']working["']/.test(projectLocatorSrc)),
    "B-SUB-04: mobile agents.tsx sections grouping must use effectiveAgentStatus(a) (or buildClassicAgentStatusSections.resolveStatus)",
  );

  const spaceStatusAliases = collectAliases(spaceGroupsSrc, /\beffectiveAgentStatus\s*\(/);
  const spaceStatusToken = `(?:effectiveAgentStatus\\s*\\([^)]+\\)${spaceStatusAliases.length ? `|${spaceStatusAliases.join("|")}` : ""})`;
  const delegatedSpaceGroups =
    /\bbuildClassicAgentSpaceGroups\s*\(/.test(spaceGroupsSrc) &&
    /function resolveStatus[\s\S]{0,180}subagentsWorking[\s\S]{0,60}["']working["']/.test(projectLocatorSrc) &&
    /SPACE_ITEM_RANK\[resolveStatus\(x\)\]/.test(projectLocatorSrc) &&
    /SPACE_ITEM_RANK\[resolveStatus\(y\)\]/.test(projectLocatorSrc);
  assert.ok(
    delegatedSpaceGroups || new RegExp(`c\\[\\s*${spaceStatusToken}\\s*\\]`).test(spaceGroupsSrc),
    "B-SUB-04: mobile agents.tsx spaceGroups counts must bucket by effectiveAgentStatus(a) (or buildClassicAgentSpaceGroups.resolveStatus)",
  );
  assert.ok(
    delegatedSpaceGroups ||
      new RegExp(`RANK\\[\\s*${spaceStatusToken}\\s*\\]\\s*-\\s*RANK\\[\\s*${spaceStatusToken}\\s*\\]`).test(spaceGroupsSrc),
    "B-SUB-04: mobile agents.tsx spaceGroups RANK sort must compare effectiveAgentStatus(x) vs effectiveAgentStatus(y)",
  );

  // 2. components/agents.tsx
  assert.ok(
    /import\s*\{[^}]*\beffectiveAgentStatus\b[^}]*\}\s*from\s*["']\.\.\/theme\/tokens["']/.test(compSrc),
    "B-SUB-04: apps/mobile/src/components/agents.tsx must import effectiveAgentStatus from ../theme/tokens",
  );
  const agentRowSrc = sliceBetween(compSrc, "export const AgentRow = memo(", "const TILES:", "mobile components/agents.AgentRow");
  const effectiveStatusAliases = collectAliases(agentRowSrc, /\beffectiveAgentStatus\s*\(/);
  const statusPillPropRe = new RegExp(
    `<StatusPill\\b[^>]*\\bstatus=\\{\\s*(?:effectiveAgentStatus\\s*\\(\\s*agent\\s*\\)${
      effectiveStatusAliases.length ? `|${effectiveStatusAliases.join("|")}` : ""
    })\\s*\\}`,
  );
  assert.ok(
    statusPillPropRe.test(agentRowSrc),
    "B-SUB-04: mobile components/agents.tsx AgentRow must pass effectiveAgentStatus(agent) to <StatusPill>",
  );

  const subWorkingAliases = collectAliases(agentRowSrc, /\bsubagentsWorking\b/);
  const subWorkingRefRe = new RegExp(
    `\\b(?:subagentsWorking${subWorkingAliases.length ? `|${subWorkingAliases.join("|")}` : ""})\\b`,
  );
  const textBlocks = [...agentRowSrc.matchAll(/<Text\b[^>]*>([\s\S]*?)<\/Text>/g)].map((m) => m[1] ?? "");
  assert.ok(
    textBlocks.some((body) => subWorkingRefRe.test(body)),
    "B-SUB-04: mobile components/agents.tsx AgentRow subagent chip <Text> must visibly render the active subagentsWorking count",
  );
});

// ---------------------------------------------------------------------------
// B-SUB-05: Cross-Platform Parity Contract (Hostd -> Desktop & Mobile)
// ---------------------------------------------------------------------------

test("B-SUB-05: Desktop listGroup and Mobile effectiveAgentStatus agree on every online subagent state, including live Hostd UnifloAdapter.enrich() output", async (t) => {
  const listGroup = agentInfoMod.listGroup as (a: Agent, devices: Record<string, Device>) => string;
  assert.equal(
    typeof mobileTokensMod.effectiveAgentStatus,
    "function",
    "B-SUB-05: Mobile effectiveAgentStatus must be exported for cross-platform parity",
  );
  const effectiveAgentStatus = mobileTokensMod.effectiveAgentStatus as (a: {
    status: AgentStatus;
    subagentsWorking?: number;
  }) => AgentStatus;

  const onlineDevices: Record<string, Device> = { "host-1": makeDevice({ id: "host-1", online: true }) };

  // 1. Direct snapshot parity matrix for online host.
  const doneWithWorkingSub = makeAgent({ status: "done", subagents: 3, subagentsWorking: 1 });
  assert.equal(listGroup(doneWithWorkingSub, onlineDevices), "working", "Desktop listGroup must resolve online done+working-subagent to 'working'");
  assert.equal(effectiveAgentStatus(doneWithWorkingSub), "working", "Mobile effectiveAgentStatus must resolve done+working-subagent to 'working'");

  const doneNoWorkingSub = makeAgent({ status: "done", subagents: 3, subagentsWorking: 0 });
  assert.equal(listGroup(doneNoWorkingSub, onlineDevices), "done", "Desktop listGroup must return to 'done' once subagentsWorking drops to 0");
  assert.equal(effectiveAgentStatus(doneNoWorkingSub), "done", "Mobile effectiveAgentStatus must return to 'done' once subagentsWorking drops to 0");

  const parityCases: Array<{ label: string; agent: Agent; expected: AgentStatus }> = [
    { label: "idle + working subagents", agent: makeAgent({ status: "idle", subagents: 2, subagentsWorking: 2 }), expected: "working" },
    { label: "idle + 0 working subagents", agent: makeAgent({ status: "idle", subagents: 2, subagentsWorking: 0 }), expected: "idle" },
    {
      label: "blocked + working subagents",
      agent: makeAgent({
        status: "blocked",
        interaction: { kind: "permission", source: "terminal", prompt: "Allow command?" },
        subagents: 2,
        subagentsWorking: 1,
      }),
      expected: "blocked",
    },
    { label: "working + 0 working subagents", agent: makeAgent({ status: "working", subagents: 2, subagentsWorking: 0 }), expected: "working" },
    { label: "unknown + working subagents", agent: makeAgent({ status: "unknown", subagents: 1, subagentsWorking: 1 }), expected: "working" },
  ];
  for (const tc of parityCases) {
    assert.equal(listGroup(tc.agent, onlineDevices), tc.expected, `Desktop parity failed for ${tc.label}`);
    assert.equal(effectiveAgentStatus(tc.agent), tc.expected, `Mobile parity failed for ${tc.label}`);
  }

  // 2. End-to-end Hostd UnifloAdapter.enrich() -> Desktop listGroup & Mobile effectiveAgentStatus parity.
  const ROOT = "claude:parity-root";
  const CHILD = "claude:parity-child";
  const GRAND = "claude:parity-grand";
  const BARRIER = "claude:parity-barrier";

  const mock = await createMockUniflo({
    roots: [
      { key: ROOT, harness: "claude", cwd: "/tmp/demo-project", pid: 8201, updated_at: 1000, status: "idle" },
      { key: BARRIER, harness: "claude", cwd: "/tmp/barrier", pid: 8299, updated_at: 900, status: "idle" },
    ],
    subs: [
      { key: CHILD, harness: "claude", parent: ROOT, updated_at: 1100, status: "idle" },
      { key: GRAND, harness: "claude", parent: CHILD, updated_at: 1200, status: "work" },
    ],
  });
  const adapter = new UnifloAdapter(mock.base);
  t.after(async () => {
    adapter.stop();
    await mock.close();
  });

  let barrierHits = 0;
  adapter.onEvents(BARRIER, (ev) => {
    if (ev !== null) barrierHits += 1;
  });
  adapter.start(() => {});
  await waitUntil(
    "parity mock sync",
    () => mock.rootQueries() >= 1 && mock.subQueries() >= 1 && mock.connected() === 1 && adapter.sessions.some((s) => s.key === ROOT),
  );
  mock.push("hello", { version: 1 });
  await waitUntil("parity live", () => adapter.live);

  const parentAgent = makeAgent({ status: "done" });
  const pids = new Map<string, number | undefined>([[parentAgent.key, 8201]]);
  const [enrichedWorking] = adapter.enrich([parentAgent], pids);
  assert.ok(enrichedWorking);
  assert.equal(listGroup(enrichedWorking, onlineDevices), "working", "E2E Desktop must see 'working' while grandchild is working");
  assert.equal(effectiveAgentStatus(enrichedWorking), "working", "E2E Mobile must see 'working' while grandchild is working");

  const beforeBarrier = barrierHits;
  mock.push("session", {
    session: { key: GRAND, harness: "claude", parent: CHILD, updated_at: 1300, status: "idle" },
  });
  mock.push("event", {
    event: { id: "pb-1", session: BARRIER, ts: 5000, kind: "assistant_message", text: "sync" },
  });
  await waitUntil("parity barrier", () => barrierHits > beforeBarrier);

  const [enrichedDone] = adapter.enrich([parentAgent], pids);
  assert.ok(enrichedDone);
  assert.equal(listGroup(enrichedDone, onlineDevices), "done", "E2E Desktop must return to 'done' once grandchild finishes");
  assert.equal(effectiveAgentStatus(enrichedDone), "done", "E2E Mobile must return to 'done' once grandchild finishes");
});
