import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { AgentSessionRestorer, type PersistedAgentEntry } from "../src/sessionRestore.ts";
import { buildSessionPageSnapshot, compareSessionPos, detectSessionPageRewind } from "../src/sessionRewind.ts";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import { computeStreamCatchupDelivery, parseSessionStreamCatchupParams } from "../src/sessionSyncHelpers.ts";
import { UnifloAdapter, coalesceLocalCommandEvents, toConvEvent } from "../src/uniflo.ts";
import { Host } from "../src/host.ts";

const BASE_TS = Date.UTC(2030, 0, 1);

function makeEvent(seq: number, session = "codex:rootA", kind: ConvEvent["kind"] = "user_message", extra: Record<string, unknown> = {}): ConvEvent {
  return {
    session,
    kind,
    id: `${session}-${seq}`,
    ts: BASE_TS + seq,
    pos: String(seq),
    ...(kind === "user_message" || kind === "assistant_message" ? { text: `note ${seq}` } : {}),
    ...extra,
  } as ConvEvent;
}

describe("t078 history operations & stream edge regressions", () => {
  it("AgentSessionRestorer never closes blocked, mutated-during-spawn, or failed-close targets and validates address entry sessionKey", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t078-restore-"));
    try {
      const runCase = async (mode: "blocked" | "became-working" | "became-blocked" | "different-owner" | "close-rejected" | "entry-lifetime") => {
        const statePath = join(dir, `${mode}.json`);
        const baseAgent: Agent = {
          key: "dev-1/hc:pane-a",
          deviceId: "dev-1",
          localId: "pane-a",
          source: "hc",
          harness: "codex",
          status: mode === "blocked" ? "blocked" : "idle",
          isShell: false,
          programPid: 101,
          sessionKey: "codex:original-owner",
          updatedAt: BASE_TS,
        };
        let current: Agent = { ...baseAgent };
        const closed: string[] = [];
        const resolvedKeys: string[] = [];
        const restorer = new AgentSessionRestorer({
          statePath,
          deviceId: () => "dev-1",
          getTerminals: () =>
            new Map([
              [
                current.localId,
                {
                  address: current.localId,
                  pid: current.programPid,
                  state: "live",
                  status: { app: "codex", state: current.status },
                  foreground: { pid: current.programPid, argv: ["codex"] },
                } as never,
              ],
            ]),
          refreshLiveTerminals: async () => {},
          listAllTerminals: async () => [],
          setKeep: async () => {},
          sendToTerminal: async () => {},
          closeTerminal: async (addr) => {
            closed.push(addr);
            if (mode === "close-rejected") throw new Error("synthetic close refusal");
          },
          snapshotTerminalTail: async () => "",
          respawnTerminal: async () => {
            if (mode === "became-working") current = { ...current, status: "working" };
            if (mode === "became-blocked") current = { ...current, status: "blocked" };
            if (mode === "different-owner") {
              current = { ...current, sessionKey: "codex:peer-owner", programPid: 202 };
              (restorer as unknown as { state: { entries: Record<string, PersistedAgentEntry> } }).state.entries["pane-a"] = {
                address: "pane-a",
                harness: "codex",
                sessionKey: "codex:peer-owner",
                lastSeenAt: BASE_TS,
              };
            }
            return { space: "sp-1", tab: "tb-1", terminal: "pane-new" };
          },
          unifloReady: () => true,
          listRecentUnifloSessions: async () => [],
          unifloResume: async (key) => {
            resolvedKeys.push(key);
            return { supported: true, argv: ["codex", "resume", key.split(":")[1]!] };
          },
          installedLaunchers: async () => ["codex"],
          collectAgents: () => [current],
          log: () => {},
          now: () => BASE_TS,
        });
        try {
          const entries = (restorer as unknown as { state: { entries: Record<string, PersistedAgentEntry> } }).state.entries;
          entries["pane-a"] = {
            address: "pane-a",
            harness: "codex",
            sessionKey: "codex:original-owner",
            lastSeenAt: BASE_TS,
          };
          if (mode === "entry-lifetime") {
            entries["historic-pane"] = {
              address: "historic-pane",
              harness: "codex",
              sessionKey: "codex:different-owner",
              lastSeenAt: BASE_TS,
            };
          }
          const res = await restorer.resumeSession({
            id: mode === "entry-lifetime" ? "term:historic-pane" : "uniflo:codex:chosen-run",
            ...(mode === "entry-lifetime" ? { address: "historic-pane" } : {}),
            sessionKey: "codex:chosen-run",
            targetAddress: "pane-a",
            replaceTarget: true,
            expectedTargetSessionKey: "codex:original-owner",
          });
          return { res, closed, resolvedKeys, keptOriginal: Boolean(entries["pane-a"]) };
        } finally {
          restorer.stop();
        }
      };

      for (const m of ["blocked", "became-working", "became-blocked", "different-owner"] as const) {
        const out = await runCase(m);
        assert.deepEqual(out.closed, [], `${m} must not close original target`);
        assert.equal(out.res.replacedAddress, undefined, `${m} must not report replacedAddress`);
        assert.equal(out.res.resumed[0]?.inPlace, false, `${m} must not report inPlace`);
        assert.equal(out.keptOriginal, true, `${m} must retain original persisted entry`);
      }

      const closeFail = await runCase("close-rejected");
      assert.deepEqual(closeFail.closed, ["pane-a"]);
      assert.equal(closeFail.res.replacedAddress, undefined);
      assert.equal(closeFail.res.resumed[0]?.inPlace, false);
      assert.equal(closeFail.keptOriginal, true);

      const lifetime = await runCase("entry-lifetime");
      assert.deepEqual(lifetime.resolvedKeys, ["codex:chosen-run"]);
      assert.equal(lifetime.res.replacedAddress, "pane-a");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compareSessionPos and detectSessionPageRewind order composite :cN and #N cursors numerically", () => {
    for (const suffix of ["", ":c0", "#1"]) {
      assert.equal(compareSessionPos(`999${suffix}`, `1039${suffix}`), -1);
      assert.equal(compareSessionPos(`1039${suffix}`, `999${suffix}`), 1);
      const low = Array.from({ length: 40 }, (_, i) => makeEvent(960 + i, "codex:A", "user_message", { pos: `${960 + i}${suffix}` }));
      const high = Array.from({ length: 40 }, (_, i) => makeEvent(1000 + i, "codex:A", "user_message", { pos: `${1000 + i}${suffix}` }));
      assert.equal(detectSessionPageRewind(buildSessionPageSnapshot(low, true), { events: high, more: true }), "none");
      assert.equal(detectSessionPageRewind(buildSessionPageSnapshot(high, true), { events: low, more: true }), "rewind");
    }
    assert.equal(compareSessionPos("999:c2", "999:c10"), -1);
    assert.equal(compareSessionPos("999#2", "999#10"), -1);
  });

  it("SessionRpcReader skips all-filtered empty upstream pages without breaking older pagination", async () => {
    const owner: Agent = {
      key: "dev-1/hc:p1",
      deviceId: "dev-1",
      localId: "p1",
      source: "hc",
      harness: "codex",
      status: "idle",
      isShell: false,
      programPid: 55,
      sessionKey: "codex:A",
      updatedAt: BASE_TS,
    };
    const seenCursors: Array<string | undefined> = [];
    const reader = new SessionRpcReader({
      target: async () => ({ agent: owner, owner: sessionOwner(owner), key: "codex:A" }),
      current: () => owner,
      revision: () => 1,
      observe: () => {},
      project: (e) => [e],
      missing: () => {},
      read: async (_key, _limit, before) => {
        seenCursors.push(before);
        if (before === "401") return { events: [], more: true, nextBefore: "201" };
        if (before === "201") return { events: [makeEvent(1, "codex:A"), makeEvent(2, "codex:A")], more: false, nextBefore: null };
        return { events: [makeEvent(401, "codex:A")], more: true, nextBefore: "401" };
      },
    });
    const page = await reader.events({ agent: owner.key, before: "401", limit: 200 });
    assert.deepEqual(seenCursors, ["401", "201"]);
    assert.equal(page.events[0]?.pos, "1");
    assert.equal(page.more, false);
    assert.equal(page.nextBefore, null);
  });

  it("coalesceLocalCommandEvents and SSE live coalescing keep output id/pos so window shift-1 never duplicates cards", () => {
    const rawCmd = { id: "cmd-1", session: "claude:s1", ts: BASE_TS + 1, pos: "1", kind: "user_message", text: "<command-name>/status</command-name>" };
    const rawOut = { id: "out-2", session: "claude:s1", ts: BASE_TS + 2, pos: "2", kind: "user_message", text: "<local-command-stdout>preview ok</local-command-stdout>" };
    const httpCoalesced = coalesceLocalCommandEvents([rawCmd, rawOut].map((x) => toConvEvent(x as never)).filter((e): e is ConvEvent => e !== null));
    const shifted = coalesceLocalCommandEvents([rawOut].map((x) => toConvEvent(x as never)).filter((e): e is ConvEvent => e !== null));
    assert.equal(httpCoalesced.length, 1);
    assert.equal(shifted.length, 1);
    assert.equal(httpCoalesced[0]?.id, "out-2");
    assert.equal(httpCoalesced[0]?.pos, "2");
    assert.equal(httpCoalesced[0]?.id, shifted[0]?.id);
    assert.equal(httpCoalesced[0]?.kind, "system");
    if (httpCoalesced[0]?.kind === "system") assert.equal(httpCoalesced[0].summary, "/status");

    const adapter = new UnifloAdapter("http://127.0.0.1:0");
    try {
      const sse: ConvEvent[] = [];
      adapter.onEvents("claude:s1", (ev) => {
        if (ev) sse.push(ev);
      });
      const emit = (adapter as unknown as { onLiveFrame: (f: string) => void }).onLiveFrame.bind(adapter);
      emit(`data: ${JSON.stringify({ type: "event", event: rawCmd })}`);
      emit(`data: ${JSON.stringify({ type: "event", event: rawOut })}`);
      const cmdOut = sse.find((e): e is Extract<ConvEvent, { kind: "system" }> => e.kind === "system" && e.subtype === "command_output");
      assert.equal(cmdOut?.id, "cmd-1");
      assert.equal(cmdOut?.pos, "1");
      assert.equal(cmdOut?.summary, "/status");
    } finally {
      adapter.stop();
    }
  });

  it("computeStreamCatchupDelivery delivers interleaved open partials ahead of anchor and replaces when missing off-window", () => {
    const parsed = parseSessionStreamCatchupParams({ resync: true, afterId: "codex:A-2", afterPos: "2", pendingPartialIds: ["codex:A-1"] });
    assert.deepEqual(parsed?.pendingPartialIds, ["codex:A-1"]);

    const finalA = makeEvent(1, "codex:A", "assistant_message", { text: "done", partial: false });
    const anchorB = makeEvent(2, "codex:A", "tool_call", { name: "read", call_id: "c1", input: {} });
    const followup = makeEvent(3, "codex:A", "assistant_message", { text: "next" });

    const delta = computeStreamCatchupDelivery([finalA, anchorB, followup], parsed!, false);
    assert.equal(delta.mode, "delta");
    if (delta.mode === "delta") {
      assert.deepEqual(delta.events.map((e) => e.id), ["codex:A-1", "codex:A-2", "codex:A-3"]);
    }

    const offWindow = computeStreamCatchupDelivery([anchorB, followup], parsed!, true);
    assert.equal(offWindow.mode, "replace");
  });

  it("Host session.rewind enforces expectedSessionKey/programPid guards and preserves UTF-16 surrogate roundtrip past 20,000 chars", async () => {
    const isoDir = mkdtempSync(join(tmpdir(), "hp-t078-host-"));
    const prevHome = process.env.HOME;
    const prevPocketHome = process.env.HERDR_POCKET_HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.HOME = isoDir;
    process.env.HERDR_POCKET_HOME = isoDir;
    process.env.XDG_CONFIG_HOME = isoDir;
    let host: Host | undefined;
    try {
      host = new Host({
        config: {
          server: "https://pocket.example.com",
          token: "test-token",
          deviceId: "dev-iso",
          name: "iso-host",
        },
        autoStartUniflo: false,
        log: () => {},
      });
      host.sources = ["hc"];
      let currentAgent: Agent = {
        key: "dev-iso/hc:pane1",
        deviceId: "dev-iso",
        localId: "pane1",
        source: "hc",
        harness: "codex",
        status: "idle",
        isShell: false,
        programPid: 777,
        sessionKey: "codex:A",
        updatedAt: BASE_TS,
      };
      const sent: string[] = [];
      let mutateBeforeExec: (() => void) | null = null;
      const h = host as unknown as {
        resolve: (k: string) => Agent;
        writable: () => void;
        handleSessionReset: () => void;
        enqueueSerializedTask: (_a: Agent, _l: string, fn: () => Promise<unknown>) => Promise<unknown>;
        hc: { send: (id: string, text: string) => Promise<void>; keys: () => Promise<void>; snapshot: () => Promise<string>; stop: () => void };
        handlers: Record<string, (p: unknown) => Promise<unknown>>;
      };
      h.resolve = () => currentAgent;
      h.writable = () => {};
      h.handleSessionReset = () => {};
      h.enqueueSerializedTask = async (_a, _l, fn) => {
        mutateBeforeExec?.();
        return fn();
      };
      h.hc = {
        send: async (_id, text) => { sent.push(text); },
        keys: async () => {},
        snapshot: async () => "❯ ",
        stop: () => {},
      };

      // 1) Reject stale expectedSessionKey before sending /new
      currentAgent = { ...currentAgent, sessionKey: "codex:B" };
      await assert.rejects(
        () => h.handlers["session.rewind"]!({ agent: currentAgent.key, mode: "context_reset_replay", expectedSessionKey: "codex:A", messageText: "hi" }),
        (err: unknown) => (err as { code?: string }).code === "conflict",
      );
      assert.equal(sent.length, 0);

      // 2) Reject mid-queue session rotation before executeSlashCommand runs (even without expectedSessionKey)
      currentAgent = { ...currentAgent, sessionKey: "codex:A" };
      mutateBeforeExec = () => {
        currentAgent = { ...currentAgent, sessionKey: "codex:B" };
      };
      await assert.rejects(
        () => h.handlers["session.rewind"]!({ agent: currentAgent.key, mode: "context_reset_replay", messageText: "hi" }),
        (err: unknown) => (err as { code?: string }).code === "conflict",
      );
      mutateBeforeExec = null;
      assert.equal(sent.length, 0);

      // 3) Surrogate-safe 20,001 roundtrip and >262,144 surrogate-boundary clipping
      currentAgent = { ...currentAgent, sessionKey: "codex:A" };
      const text20001 = "x".repeat(19_999) + "🌕";
      const okRes = (await h.handlers["session.rewind"]!({
        agent: currentAgent.key,
        mode: "context_reset_replay",
        expectedSessionKey: "codex:A",
        expectedProgramPid: 777,
        messageText: text20001,
      })) as { restoredText?: string };
      assert.equal(okRes.restoredText, text20001);
      assert.equal((okRes.restoredText as unknown as { isWellFormed(): boolean }).isWellFormed(), true);

      const overCap = "y".repeat(262_143) + "🌕";
      const clipRes = (await h.handlers["session.rewind"]!({
        agent: currentAgent.key,
        mode: "context_reset_replay",
        expectedSessionKey: "codex:A",
        messageText: overCap,
      })) as { restoredText?: string };
      assert.equal(clipRes.restoredText?.length, 262_143);
      assert.equal((clipRes.restoredText as unknown as { isWellFormed(): boolean }).isWellFormed(), true);
    } finally {
      host?.stop();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevPocketHome === undefined) delete process.env.HERDR_POCKET_HOME; else process.env.HERDR_POCKET_HOME = prevPocketHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
      rmSync(isoDir, { recursive: true, force: true });
    }
  });
});
