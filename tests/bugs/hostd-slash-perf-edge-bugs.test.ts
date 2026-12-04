import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, TerminalSendResult } from "@herdr-pocket/protocol";
import { DirectServer, localDirectKey, localDirectProof } from "../../apps/hostd/src/direct.ts";
import { FilesError, readFileSlice } from "../../apps/hostd/src/files.ts";
import { Host } from "../../apps/hostd/src/host.ts";
import { KittyHostStream } from "../../apps/hostd/src/kittyHost.ts";
import { SessionHints } from "../../apps/hostd/src/sessionhint.ts";
import { scanAgentSlashCommands } from "../../apps/hostd/src/slash.ts";
import { sendAndCaptureSlashCommand } from "../../apps/hostd/src/slashCapture.ts";
import {
  hydrateAntigravityEvents,
  hydrateAntigravityEventsAsync,
  readJsonlModelAndThinkingTail,
  UnifloAdapter,
  type UnifloSession,
} from "../../apps/hostd/src/uniflo.ts";
import { WebRtcDirectServer } from "../../apps/hostd/src/webrtc.ts";

const makeAgent = (overrides: Partial<Agent> = {}): Agent => ({
  key: "d/hc:t1",
  deviceId: "d",
  source: "hc",
  localId: "t1",
  harness: "claude-code",
  cwd: "/w/app",
  status: "idle",
  isShell: false,
  programPid: 4242,
  updatedAt: Date.now(),
  ...overrides,
});

const makeSession = (key: string, overrides: Partial<UnifloSession> = {}): UnifloSession => ({
  key,
  harness: "claude",
  cwd: "/w/app",
  title: key,
  updated_at: Date.now(),
  started_at: Date.now() - 10_000,
  status: "idle",
  ...overrides,
});

describe("hostd slash, session rotation, and extreme edge-case bug ledger", () => {
  test("BUG-HSP-01 (RC-3/RC-4): explicit hint miss must NOT fall back to old PID/cwd session, clearNamedNegativeCache unblocks rotation, and /clear emits session_cleared without killing stream", async () => {
    const now = Date.now();
    const u = new UnifloAdapter("http://127.0.0.1:1");
    const oldSession = makeSession("claude:old-1111-1111-1111-111111111111", {
      pid: 4242,
      updated_at: now - 1000,
      started_at: now - 30_000,
    });
    const newSession = makeSession("claude:new-2222-2222-2222-222222222222", {
      pid: 4242,
      updated_at: now + 500,
      started_at: now + 100,
    });
    u.sessions = [oldSession];

    let allowNew = false;
    let fetchCount = 0;
    (u as unknown as { get: (p: string) => Promise<unknown> }).get = async (p) => {
      fetchCount += 1;
      if (allowNew && p === `/v1/sessions/${encodeURIComponent(newSession.key)}`) return newSession;
      throw new Error("404");
    };
    let onChanges = 0;
    (u as unknown as { onChange: () => void }).onChange = () => {
      onChanges += 1;
    };

    const agent = makeAgent({ key: "d/hc:t1", programPid: 4242 });
    const pids = new Map([[agent.key, 4242]]);
    const hints = new Map([[agent.key, newSession.key]]);
    const created = new Map([[agent.key, now - 60_000]]);

    // Step 1: Explicit hint points to newSession which is NOT in Uniflo yet -> MUST stay undefined (NEVER fall through to oldSession via PID or cwd!).
    const pass1 = u.enrich([agent], pids, hints, created);
    assert.equal(
      pass1[0]!.sessionKey,
      undefined,
      "BUG-HSP-01: explicit hint miss must NOT fall through to Pass 1a/1b/2 and re-bind oldSession",
    );
    await new Promise((r) => setTimeout(r, 15));

    // Step 2: New session becomes available in Uniflo; clearNamedNegativeCache bypasses 60s namedWait lockout!
    allowNew = true;
    assert.equal(typeof (u as unknown as { clearNamedNegativeCache?: (k?: string) => void }).clearNamedNegativeCache, "function");
    (u as unknown as { clearNamedNegativeCache: (k?: string) => void }).clearNamedNegativeCache(newSession.key);
    const prevFetch = fetchCount;
    u.enrich([agent], pids, hints, created);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(fetchCount > prevFetch, "clearNamedNegativeCache must allow immediate re-lookup");
    assert.ok(onChanges >= 1);
    const pass2 = u.enrich([agent], pids, hints, created);
    assert.equal(pass2[0]!.sessionKey, newSession.key);

    // Step 3: Host terminal.send("/clear") emits session_cleared on active session stream, sets sessionClearedAt, and does NOT kill stream with not_found!
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      send: (f: Record<string, unknown>) => void;
      handleRpc: (f: Record<string, unknown>, reply: (r: Record<string, unknown>) => void) => Promise<void>;
      handleStreamSubscribe: (f: Record<string, unknown>) => Promise<void>;
      publishNow: () => void;
      streamMeta: Map<string, unknown>;
      streamStops: Map<string, () => void>;
    };
    const sentFrames: Array<Record<string, unknown>> = [];
    x.send = (f) => sentFrames.push(f);
    h.uniflo.live = true;
    h.uniflo.events = async () => ({ events: [], more: false, nextBefore: null });
    h.uniflo.onEvents = () => () => {};
    h.hc.terminals.set("t1", {
      address: "t1",
      state: "live",
      cwd: "/w/app",
      foreground: { pid: 4242, name: "claude", argv: ["claude", "--resume", "old-1111-1111-1111-111111111111"] },
      status: { app: "claude-code", state: "idle" },
    });
    h.hc.send = async () => {};
    h.hc.snapshotText = async () => "❯ ";
    h.uniflo.sessions = [oldSession];
    h.agents = h.collect();
    assert.equal(h.agents[0]?.sessionKey, oldSession.key);

    await x.handleStreamSubscribe({
      type: "stream_subscribe",
      id: "sess-clear",
      from: "desktop",
      stream: "session",
      params: { agent: "d/hc:t1" },
    });

    const replies: Array<Record<string, unknown>> = [];
    await x.handleRpc(
      { type: "rpc", id: "rpc-clear", from: "desktop", method: "terminal.send", params: { agent: "d/hc:t1", text: "/clear" } },
      (r) => replies.push(r),
    );
    const sendResult = replies[0]?.result as TerminalSendResult | undefined;
    assert.equal(sendResult?.ok, true);
    assert.equal(sendResult?.commandEffect?.kind, "session_cleared");
    assert.equal(sendResult?.commandEffect?.command, "/clear");
    assert.equal(sendResult?.commandEffect?.nextSessionKey, null);

    // Active session stream must receive session_cleared, NOT not_found crash!
    const clearedEv = sentFrames.find(
      (f) => f.type === "stream_event" && f.id === "sess-clear" && (f.event as { kind?: string })?.kind === "session_cleared",
    );
    assert.ok(clearedEv, "active session stream must emit session_cleared on /clear");
    const crashErr = sentFrames.find((f) => f.type === "stream_open" && f.id === "sess-clear" && Boolean(f.error));
    assert.equal(crashErr, undefined, "/clear must NOT terminate active session stream with not_found error");

    // Re-collecting & publishing must carry sessionClearedAt and keep the stream alive (and not re-bind oldSession via stale --resume argv!).
    x.publishNow();
    const afterCollect = h.agents.find((a) => a.key === "d/hc:t1");
    assert.ok(typeof afterCollect?.sessionClearedAt === "number" && afterCollect.sessionClearedAt > 0);
    assert.equal(afterCollect?.sessionKey, undefined, "oldSession must not be re-bound after /clear");
    assert.equal(x.streamMeta.has("sess-clear"), true, "session stream stays open after clean /clear");
    h.stop();
  });

  test("BUG-HSP-02 (RC-5): in-place transcript truncation/rewind emits session_replace on active session stream", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      send: (f: Record<string, unknown>) => void;
      handleStreamSubscribe: (f: Record<string, unknown>) => Promise<void>;
    };
    const S = "claude:rewind-1111-1111-1111-111111111111";
    x.agents = [makeAgent({ sessionKey: S })];
    const sent: Array<Record<string, unknown>> = [];
    x.send = (f) => sent.push(f);
    h.sessionPollLiveMs = 30;
    h.uniflo.live = true;
    let page: ConvEvent[] = [
      { id: "e1", session: S, ts: 1000, kind: "user_message", text: "first" },
      { id: "e2", session: S, ts: 2000, kind: "assistant_message", text: "reply1" },
      { id: "e3", session: S, ts: 3000, kind: "user_message", text: "second" },
      { id: "e4", session: S, ts: 4000, kind: "assistant_message", text: "reply2" },
    ];
    let liveCb: ((e: ConvEvent | null) => void) | null = null;
    h.uniflo.events = async () => ({ events: page, more: false, nextBefore: null });
    h.uniflo.onEvents = (_k, fn) => {
      liveCb = fn;
      return () => {
        liveCb = null;
      };
    };

    try {
      await x.handleStreamSubscribe({
        type: "stream_subscribe",
        id: "sess-rw",
        from: "desktop",
        stream: "session",
        params: { agent: "d/hc:t1" },
      });
      await new Promise((r) => setTimeout(r, 40));

      // Rewind in-place: e3 & e4 disappear from the same sessionKey!
      page = page.slice(0, 2);
      liveCb?.(null);
      await new Promise((r) => setTimeout(r, 60));

      const replaceFrame = sent.find(
        (f) => f.type === "stream_event" && f.id === "sess-rw" && (f.event as { kind?: string })?.kind === "session_replace",
      );
      assert.ok(replaceFrame, "session stream must emit session_replace when previously seen event IDs disappear");
      const ev = replaceFrame!.event as { sessionKey: string; events: ConvEvent[]; reason?: string };
      assert.equal(ev.sessionKey, S);
      assert.equal(ev.reason, "rewind");
      assert.deepEqual(
        ev.events.map((e) => e.id),
        ["e1", "e2"],
      );
    } finally {
      h.stop();
    }
  });

  test("BUG-HSP-03 (RC-6): interactive pickers are NOT killed with Esc, herdr & hc emit commandEffect, /reasoning captures errors, and loading panels extend polling", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      handleRpc: (f: Record<string, unknown>, reply: (r: Record<string, unknown>) => void) => Promise<void>;
    };

    const keysSent: string[][] = [];
    let screen = "❯ ";
    h.hc.snapshotText = async () => screen;
    h.hc.keys = async (_id, keys) => {
      keysSent.push(keys);
    };
    h.hc.dismissSubscreens = async () => {
      keysSent.push(["dismiss"]);
      return "viewer";
    };
    h.hc.send = async (_id, text) => {
      if (text.trim() === "/resume" || text.trim() === "/review") {
        screen = "Select session / review target\n1. Option A\nEsc to cancel";
      } else if (text.trim().startsWith("/reasoning ")) {
        screen = "❯ \nError: reasoning level `bogus` is not supported.";
      } else {
        screen = "❯ ";
      }
    };

    const hcClaude = makeAgent({ key: "d/hc:t1", localId: "t1", source: "hc", harness: "claude-code", status: "idle", sessionKey: "claude:s1" });
    const hcCodex = makeAgent({ key: "d/hc:t2", localId: "t2", source: "hc", harness: "codex", status: "idle", sessionKey: "codex:s2" });
    const herdrAgent = makeAgent({ key: "d/herdr:h1", localId: "h1", source: "herdr", harness: "claude-code", status: "idle", sessionKey: "claude:s3" });
    x.agents = [hcClaude, hcCodex, herdrAgent];
    (h as unknown as { collect: () => Agent[] }).collect = () => x.agents;
    h.herdr.send = async () => {};

    let rpcSeq = 0;
    const callSend = async (agent: string, text: string): Promise<TerminalSendResult> => {
      const out: Array<Record<string, unknown>> = [];
      await x.handleRpc(
        { type: "rpc", id: `r-${++rpcSeq}`, from: "desktop", method: "terminal.send", params: { agent, text } },
        (r) => out.push(r),
      );
      return out[0]?.result as TerminalSendResult;
    };

    try {
      // 1. /resume on Claude MUST keep picker open (ZERO Esc sent!).
      const resResume = await callSend("d/hc:t1", "/resume");
      assert.equal(keysSent.length, 0, "interactive picker /resume must NOT be killed with Esc");
      assert.equal(resResume.commandCapture?.panelState, "interactive_open");
      assert.equal(resResume.commandEffect?.kind, "interactive_open");

      // 2. Codex bare /review MUST also keep picker open (ZERO Esc sent!).
      screen = "❯ ";
      const resReview = await callSend("d/hc:t2", "/review");
      assert.equal(keysSent.length, 0, "Codex bare /review interactive picker must NOT be killed with Esc");
      assert.equal(resReview.commandCapture?.panelState, "interactive_open");
      assert.equal(resReview.commandEffect?.kind, "interactive_open");

      // 3. /reasoning <invalid> MUST capture inline error (isModelArgCmd includes /reasoning).
      screen = "❯ ";
      const resReason = await callSend("d/hc:t1", "/reasoning bogus");
      assert.equal(resReason.commandCapture?.isError, true);
      assert.match(resReason.commandCapture?.output ?? "", /not supported/);

      // 4. herdr agent produces structured commandEffect for /clear, /compact, /plan, /exit!
      const hClear = await callSend("d/herdr:h1", "/clear");
      assert.equal(hClear.commandEffect?.kind, "session_cleared");
      const hCompact = await callSend("d/herdr:h1", "/compact");
      assert.equal(hCompact.commandEffect?.kind, "session_compacted");
      const hPlan = await callSend("d/herdr:h1", "/plan");
      assert.equal(hPlan.commandEffect?.kind, "mode_toggled");
      const hExit = await callSend("d/herdr:h1", "/exit");
      assert.equal(hExit.commandEffect?.kind, "exited");

      // 5. Loading screen extends polling past initial 5 polls and settles on real output.
      let polls = 0;
      let loadScreen = "❯ ";
      const loadRes = await sendAndCaptureSlashCommand(
        {
          snapshotText: async () => {
            if (loadScreen === "❯ ") return loadScreen;
            polls += 1;
            if (polls <= 5) return "╭─ Usage ─╮\n│ Loading… │\n╰─ Esc to close ─╯";
            return "╭─ Usage ─╮\n│ Used: 42% │\n╰─ Esc to close ─╯";
          },
          send: async () => {
            loadScreen = "loading";
          },
          keys: async () => {},
          dismissSubscreens: async () => "viewer",
        },
        "t1",
        { harness: "codex", isShell: false },
        "/usage",
        { pollDelaysMs: [1, 1, 1, 1, 1], loadingPollDelaysMs: [1, 1, 1, 1, 1] } as never,
      );
      assert.match(loadRes?.output ?? "", /Used: 42%/, "loading screen must extend polling past first 5 intervals");
    } finally {
      h.stop();
    }
  });

  test("BUG-HSP-04 (EB-16): dismissSubscreens 'none'/'blocked' vetoes NEVER send raw Esc; blocked agents never run slashCapture; sends serialize through sendQueues", async () => {
    // Part 1: closeViewer MUST NOT fall through to raw Esc on "none" (approval Hard Veto) or "blocked" (Esc-Esc safety guard).
    for (const veto of ["none", "blocked"] as const) {
      const rawEscSent: string[][] = [];
      let screen = "❯ ";
      const res = await sendAndCaptureSlashCommand(
        {
          snapshotText: async () => screen,
          send: async () => {
            screen = "╭─ Status ─╮\n│ ok │\n╰─ Esc to close ─╯";
          },
          keys: async (_id, k) => {
            rawEscSent.push(k);
          },
          dismissSubscreens: async () => veto,
        },
        "t1",
        { harness: "claude-code", isShell: false },
        "/status",
        { pollDelaysMs: [1, 1] } as never,
      );
      assert.deepEqual(rawEscSent, [], `dismissSubscreens returning '${veto}' must NEVER fall through to raw Esc`);
      assert.equal(res?.panelState, "interactive_open");
    }

    // Part 2: When agent.status === "blocked", terminal.send MUST NOT run slashCapture (no Esc/dismissSubscreens).
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      handleRpc: (f: Record<string, unknown>, reply: (r: Record<string, unknown>) => void) => Promise<void>;
    };
    const events: string[] = [];
    h.hc.snapshotText = async () => {
      events.push("snapshot");
      return "Allow once? [y/n]";
    };
    h.hc.dismissSubscreens = async () => {
      events.push("dismiss");
      return "none";
    };
    h.hc.keys = async () => {
      events.push("keys");
    };
    h.hc.send = async (_id, text) => {
      events.push(`send:${text}`);
    };
    x.agents = [makeAgent({ key: "d/hc:t1", status: "blocked", statusKind: "permission" })];
    try {
      const out: Array<Record<string, unknown>> = [];
      await x.handleRpc(
        { type: "rpc", id: "r-blk", from: "desktop", method: "terminal.send", params: { agent: "d/hc:t1", text: "/status" } },
        (r) => out.push(r),
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.includes("snapshot"), false, "blocked agent must NEVER enter slashCapture");
      assert.equal(events.includes("keys"), false, "blocked agent must NEVER receive Esc from slashCapture");

      // Part 3: Serialization through sendQueues — concurrent slash + normal send must NOT interleave!
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => (releaseFirst = r));
      x.agents = [makeAgent({ key: "d/hc:t1", status: "idle" })];
      h.hc.send = async (_id, text) => {
        order.push(`start:${text}`);
        if (text === "first") await firstGate;
        order.push(`end:${text}`);
      };
      h.hc.snapshotText = async () => "❯ ";
      const p1 = x.handleRpc(
        { type: "rpc", id: "q1", from: "desktop", method: "terminal.send", params: { agent: "d/hc:t1", text: "first" } },
        () => {},
      );
      await new Promise((r) => setTimeout(r, 5));
      const p2 = x.handleRpc(
        { type: "rpc", id: "q2", from: "desktop", method: "terminal.send", params: { agent: "d/hc:t1", text: "/clear" } },
        () => {},
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(order, ["start:first"], "slash send must wait in sendQueues behind in-flight send");
      releaseFirst();
      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(order, ["start:first", "end:first", "start:/clear", "end:/clear"]);
    } finally {
      h.stop();
    }
  });

  test("BUG-HSP-05 (EB-02 P0): KittyHostStream preserves Chinese 3-byte & 4-byte UTF-8 ending in 0x9F followed by 'G'", () => {
    const cases = [
      "原生Git 终端输出全被吞掉 hello world",
      "系统Git 加速GPU 延迟Go 手感Good 也Go 真Good 星G 原G",
      "\u{1F61F}G trailing text after 4-byte emoji ending in 0x9F",
      "\u{2001F}G trailing text after 4-byte CJK ext-B ending in 0x9F",
    ];
    for (const sample of cases) {
      const stream = new KittyHostStream();
      const input = Buffer.from(sample, "utf8");
      const res = stream.push(input);
      assert.deepEqual(res.outBytes, input, `corrupted UTF-8 output for: ${sample}`);
      assert.equal(res.outBytes.toString("utf8"), sample);
      assert.deepEqual(res.autoReplies, []);

      // Exhaustively verify EVERY 2-chunk split boundary (including fast-path chunk ending mid-UTF-8
      // right before 0x9F + 'G', e.g. "系统Git hello world" split at byte 5).
      for (let split = 1; split < input.length; split++) {
        const s2 = new KittyHostStream();
        const a = s2.push(input.subarray(0, split));
        const b = s2.push(input.subarray(split));
        const combined = Buffer.concat([a.outBytes, b.outBytes]);
        assert.deepEqual(
          combined,
          input,
          `corrupted UTF-8 across 2-chunk split=${split} for: ${sample}`,
        );
        assert.deepEqual([...a.autoReplies, ...b.autoReplies], []);
      }

      // 1-byte-at-a-time streaming must also preserve UTF-8 without misparsing 0x9F + 'G'.
      const sByte = new KittyHostStream();
      const byteOuts: Buffer[] = [];
      for (let idx = 0; idx < input.length; idx++) {
        const step = sByte.push(input.subarray(idx, idx + 1));
        if (step.outBytes.length) byteOuts.push(step.outBytes);
        assert.deepEqual(step.autoReplies, []);
      }
      assert.deepEqual(Buffer.concat(byteOuts), input, `corrupted 1-byte stream for: ${sample}`);
    }

    // Chunk boundary right after `生` (0xE7 0x94 0x9F) must NOT stash 0x9F into pendingPrefix!
    const splitStream = new KittyHostStream();
    const p1 = splitStream.push(Buffer.from("原生", "utf8"));
    assert.equal(p1.outBytes.toString("utf8"), "原生");
    const p2 = splitStream.push(Buffer.from("Git ok", "utf8"));
    assert.equal(p2.outBytes.toString("utf8"), "Git ok");

    // Genuine C1 APC (\x9fGa=q...) after ASCII still triggers APC parsing.
    const apcStream = new KittyHostStream();
    const rawApc = Buffer.concat([
      Buffer.from("hi", "ascii"),
      Buffer.from([0x9f, 0x47]),
      Buffer.from("a=q,t=d,i=11;AAAA\x1b\\done", "ascii"),
    ]);
    const apcRes = apcStream.push(rawApc);
    assert.deepEqual(
      apcRes.autoReplies.map((b) => b.toString("utf8")),
      ["\x1b_Gi=11;OK\x1b\\"],
    );
  });

  test("BUG-HSP-06 (EB-04 P0): DirectServer rejects malformed WebSocket upgrade URL cleanly without crashing", async () => {
    const server = new DirectServer({
      port: 0,
      hostId: () => "h1",
      onFrame: () => {},
      onClose: () => {},
    });
    await server.start();
    try {
      const response = await new Promise<string>((resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port: server.port! }, () => {
          sock.write("GET http://[bad HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        });
        let data = "";
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        sock.on("end", () => resolve(data));
        sock.on("close", () => resolve(data));
        sock.on("error", reject);
      });
      assert.match(response, /^HTTP\/1\.1 400\b/, `expected 400 Bad Request, got: ${JSON.stringify(response)}`);
    } finally {
      server.stop();
    }
  });

  test("BUG-HSP-07 (EB-07 P0): JSON null / non-object frames never crash Host, DirectServer, or WebRtcDirectServer", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const fakePeer = { tag: "direct1:", deviceId: "v1", send: () => {}, close: () => {} };
    try {
      // 1. Host.onDirectFrame with null / primitives / arrays must not throw.
      const onDirectFrame = (h as unknown as { onDirectFrame: (p: unknown, f: unknown) => void }).onDirectFrame.bind(h);
      assert.doesNotThrow(() => onDirectFrame(fakePeer, null));
      assert.doesNotThrow(() => onDirectFrame(fakePeer, 42));
      assert.doesNotThrow(() => onDirectFrame(fakePeer, []));

      // 2. DirectServer sealed "null" frame must not reach onFrame or crash.
      const directFrames: unknown[] = [];
      const ds = new DirectServer({
        port: 0,
        hostId: () => "h1",
        onFrame: (_p, f) => directFrames.push(f),
        onClose: () => {},
      });
      await ds.start();
      try {
        const { WebSocket } = await import("ws");
        const { DIRECT_FROM_PHONE, DIRECT_PATH, DirectCipher } = await import("../../packages/protocol/src/index.ts");
        const { nodeAead } = await import("../../apps/hostd/src/direct.ts");
        const nonce = "0123456789abcdef0123456789abcdef";
        const proof = localDirectProof(ds.localBootstrapToken!, nonce);
        const key = localDirectKey(ds.localBootstrapToken!, nonce);
        const ws = new WebSocket(`ws://127.0.0.1:${ds.port}${DIRECT_PATH}?local=1&nonce=${nonce}&proof=${proof}&device=v1`);
        await new Promise<void>((r, rej) => {
          ws.once("open", () => r());
          ws.once("error", rej);
        });
        const cipher = new DirectCipher(nodeAead, new Uint8Array(key), DIRECT_FROM_PHONE);
        ws.send(cipher.seal("null"), { binary: true });
        ws.send(cipher.seal("123"), { binary: true });
        ws.send(cipher.seal("[]"), { binary: true });
        ws.send(cipher.seal(JSON.stringify({ type: "ping", t: 1 })), { binary: true });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(directFrames.length, 1);
        assert.equal((directFrames[0] as { type?: string }).type, "ping");
        ws.close();
      } finally {
        ds.stop();
      }

      // 3. WebRtcDirectServer RPC + __chunk + hp-put + hp-get DataChannels with "null" must not throw.
      const rtcFrames: unknown[] = [];
      const rtc = new WebRtcDirectServer({
        hostId: () => "h1",
        onFrame: (_p, f) => rtcFrames.push(f),
        onClose: () => {},
        chunkedPut: { openDirectStream: () => null } as never,
        portalTickets: { openDirectRead: async () => null } as never,
      });
      const makeFakeDc = () => {
        const subs: Array<(m: unknown) => void> = [];
        return {
          readyState: "open",
          stateChanged: { subscribe: () => ({ unsubscribe: () => {} }) },
          onMessage: { subscribe: (fn: (m: unknown) => void) => subs.push(fn) },
          send: () => {},
          close: () => {},
          emit: (m: unknown) => {
            for (const fn of subs) fn(m);
          },
        };
      };
      const dcRpc = makeFakeDc();
      const active = {
        id: "p1",
        deviceId: "v1",
        pc: {},
        peer: fakePeer,
        rpcDc: dcRpc,
        fastDc: null,
        bulkDc: null,
        fastRpcIds: new Set<string>(),
        closed: false,
      };
      (rtc as unknown as { attachControlChannel: (...a: unknown[]) => void }).attachControlChannel(
        active,
        dcRpc,
        "rpc",
        () => {},
        () => {},
        () => {},
      );
      assert.doesNotThrow(() => dcRpc.emit("null"));
      assert.doesNotThrow(() => dcRpc.emit("[]"));
      assert.doesNotThrow(() =>
        dcRpc.emit(JSON.stringify({ type: "__chunk", id: "c1", idx: 0, total: 1, part: "null" })),
      );
      assert.equal(rtcFrames.length, 0);

      const dcGet = makeFakeDc();
      (rtc as unknown as { attachGetChannel: (...a: unknown[]) => void }).attachGetChannel(dcGet, () => {});
      assert.doesNotThrow(() => dcGet.emit("null"));

      const dcPut = makeFakeDc();
      (rtc as unknown as { attachPutChannel: (...a: unknown[]) => void }).attachPutChannel(dcPut, () => {});
      assert.doesNotThrow(() => dcPut.emit("null"));
    } finally {
      h.stop();
    }
  });

  test("BUG-HSP-08 (EB-10): Antigravity full-transcript bsearch handles >32 KiB lines without discarding left half & invalidates cache on ino change", async () => {
    const root = mkdtempSync(join(tmpdir(), "pocket-eb10-"));
    try {
      const logDir = join(root, "brain", "conv-big", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const compactPath = join(logDir, "transcript.jsonl");
      const fullPath = join(logDir, "transcript_full.jsonl");
      writeFileSync(compactPath, '{"step_index":1}\n');

      // Build >300 KiB file where middle step 40 is a 64 KiB line (>32 KiB BSEARCH_WINDOW_BYTES).
      const lines: string[] = [];
      const earlyFull = `EARLY-HEAD-${"E".repeat(1200)}-EARLY-TAIL`;
      const bigFull = `BIG-HEAD-${"B".repeat(64 * 1024)}-BIG-TAIL`;
      for (let i = 1; i <= 80; i++) {
        if (i === 5) {
          lines.push(JSON.stringify({ step_index: i, content: earlyFull }));
        } else if (i === 40) {
          lines.push(JSON.stringify({ step_index: i, content: bigFull }));
        } else {
          lines.push(JSON.stringify({ step_index: i, content: `STEP-${i}-${"x".repeat(3200)}-END` }));
        }
      }
      writeFileSync(fullPath, `${lines.join("\n")}\n`);

      const evEarly = {
        id: "s5:a",
        session: "antigravity:conv-big",
        ts: 1000,
        kind: "assistant_message" as const,
        text: "EARLY-HEAD-\n<truncated 1200 bytes>\n-EARLY-TAIL",
      };
      const evBig = {
        id: "s40:a",
        session: "antigravity:conv-big",
        ts: 2000,
        kind: "assistant_message" as const,
        text: "BIG-HEAD-\n<truncated 65536 bytes>\n-BIG-TAIL",
      };

      // Sync hydration must find BOTH the 64 KiB line AND step 5 in the left half!
      const syncOut = hydrateAntigravityEvents("antigravity:conv-big", [evEarly, evBig], compactPath, root);
      assert.equal((syncOut[0] as { text?: string }).text, earlyFull, "sync bsearch discarded left half before >32KB line");
      assert.equal((syncOut[1] as { text?: string }).text, bigFull, "sync bsearch failed to hydrate >32KB line");

      // Replace file with a brand-new inode of LARGER size and check cache invalidation (async path).
      const replacedEarly = `EARLY-HEAD-${"Z".repeat(1400)}-EARLY-TAIL`;
      const newLines = lines.map((l, idx) => (idx === 4 ? JSON.stringify({ step_index: 5, content: replacedEarly }) : l));
      rmSync(fullPath);
      writeFileSync(fullPath, `${newLines.join("\n")}\n`);

      const asyncOut = await hydrateAntigravityEventsAsync("antigravity:conv-big", [evEarly, evBig], compactPath, root);
      assert.equal(
        (asyncOut[0] as { text?: string }).text,
        replacedEarly,
        "cache must invalidate on file inode replacement even when new size >= old size",
      );
      assert.equal((asyncOut[1] as { text?: string }).text, bigFull, "async bsearch failed to hydrate >32KB line");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("BUG-HSP-09 (EB-11): Uniflo live SSE does not leak subagent/longer keys into shorter keys, and lookups prefer exact match", async () => {
    const u = new UnifloAdapter("http://127.0.0.1:1");
    const olderExact = makeSession("pi:abc1", {
      harness: "pi",
      title: "exact-session",
      updated_at: 1000,
      usage: { steps: 3, input: 10, output: 20, cost_usd: 0.01 },
    });
    const newerLonger = makeSession("pi:abc12", {
      harness: "pi",
      title: "longer-sibling",
      updated_at: 2000,
      usage: { steps: 9, input: 99, output: 88, cost_usd: 0.99 },
    });
    u.sessions = [newerLonger, olderExact]; // newest first

    const meta = await u.getSessionMeta("pi:abc1");
    assert.equal(meta?.key, "pi:abc1", "getSessionMeta must prefer exact match over newer prefix match");
    const summary = u.cachedSessionSummary("pi:abc1");
    assert.equal(summary?.steps, 3, "cachedSessionSummary must prefer exact match over newer prefix match");

    const receivedShort: unknown[] = [];
    const receivedRoot: unknown[] = [];
    u.onEvents("pi:abc1", (e) => receivedShort.push(e));
    u.onEvents("claude:abc123", (e) => receivedRoot.push(e));

    const onLiveFrame = (u as unknown as { onLiveFrame: (f: string) => void }).onLiveFrame.bind(u);
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: { id: "e-sib", session: "pi:abc12", ts: 1, kind: "assistant_message", text: "from sibling" },
      })}`,
    );
    onLiveFrame(
      `data: ${JSON.stringify({
        type: "event",
        event: { id: "e-sub", session: "claude:abc123:sub1", ts: 2, kind: "assistant_message", text: "from subagent" },
      })}`,
    );
    assert.equal(receivedShort.length, 0, "longer sibling SSE event must NOT leak into pi:abc1");
    assert.equal(receivedRoot.length, 0, "subagent SSE event must NOT leak into claude:abc123");
  });

  test("BUG-HSP-10 (EB-12): SessionHints invalidates on (mtimeMs, size, ino), never caches parse failures, and markSessionReset drops argv --resume pin", () => {
    const home = mkdtempSync(join(tmpdir(), "pocket-eb12-"));
    try {
      const dir = join(home, ".claude", "sessions");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "4242.json");
      const fixedTime = new Date(1_700_000_000_000);

      // 1. Mid-write truncated JSON at fixed mtimeMs must NOT poison cache.
      writeFileSync(file, '{"pid":4242,"sessionId":');
      utimesSync(file, fixedTime, fixedTime);
      const hints = new SessionHints(home);
      assert.equal(hints.claudeSession(4242), undefined);

      // Complete write at the SAME mtimeMs (different size) must immediately read valid ID.
      const sid1 = "11111111-1111-1111-1111-111111111111";
      writeFileSync(file, JSON.stringify({ pid: 4242, sessionId: sid1 }));
      utimesSync(file, fixedTime, fixedTime);
      assert.equal(hints.claudeSession(4242), sid1);

      // Same-tick rewrite with different size/ino at identical mtimeMs must pick up new sessionId.
      const sid2 = "22222222-2222-2222-2222-222222222222";
      writeFileSync(file, JSON.stringify({ pid: 4242, sessionId: sid2, rotated: true }));
      utimesSync(file, fixedTime, fixedTime);
      assert.equal(hints.claudeSession(4242), sid2);

      // 2. argv --resume pinning is cleared after markSessionReset(agentKey).
      const oldArgv = ["codex", "resume", sid1];
      assert.equal(hints.key("codex", oldArgv, 5555, { agentKey: "d/hc:t2" } as never), `codex:${sid1}`);
      (hints as unknown as { markSessionReset: (k: string, pid?: number, argv?: string[]) => void }).markSessionReset(
        "d/hc:t2",
        5555,
        oldArgv,
      );
      assert.equal(
        hints.key("codex", oldArgv, 5555, { agentKey: "d/hc:t2" } as never),
        undefined,
        "after markSessionReset, stale --resume argv must stop pinning old session",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("BUG-HSP-11 (EB-13): handleStreamSubscribe error catch must NEVER delete another viewer's active stream metadata or routing", async () => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
    const x = h as unknown as {
      agents: Agent[];
      send: (f: Record<string, unknown>) => void;
      handleStreamSubscribe: (f: Record<string, unknown>, reply?: (x: Record<string, unknown>) => void) => Promise<void>;
      streamMeta: Map<string, unknown>;
      streamStops: Map<string, () => void>;
      streamReply: Map<string, unknown>;
    };
    x.agents = [makeAgent({ key: "d/hc:t1" })];
    h.hc.watch = async () => () => {};
    const relaySent: Array<Record<string, unknown>> = [];
    const viewerASent: Array<Record<string, unknown>> = [];
    const viewerBSent: Array<Record<string, unknown>> = [];
    x.send = (f) => relaySent.push(f);

    try {
      await x.handleStreamSubscribe(
        { type: "stream_subscribe", id: "s1", from: "viewer-A", stream: "terminal", params: { agent: "d/hc:t1", rows: true } },
        (f) => viewerASent.push(f),
      );
      assert.equal(x.streamMeta.has("s1"), true);
      assert.equal(x.streamReply.has("s1"), true);

      // Viewer B tries to subscribe with duplicate id "s1" -> rejected with bad_request.
      await x.handleStreamSubscribe(
        { type: "stream_subscribe", id: "s1", from: "viewer-B", stream: "terminal", params: { agent: "d/hc:t1", rows: true } },
        (f) => viewerBSent.push(f),
      );
      assert.equal((viewerBSent[0]?.error as { code?: string })?.code, "bad_request");

      // Viewer A's streamMeta, streamStops, and streamReply MUST remain intact!
      assert.equal(x.streamMeta.has("s1"), true, "EB-13: failed duplicate subscribe deleted Viewer A streamMeta");
      assert.equal(x.streamStops.has("s1"), true, "EB-13: failed duplicate subscribe lost Viewer A streamStops");
      assert.equal(x.streamReply.has("s1"), true, "EB-13: failed duplicate subscribe deleted Viewer A direct streamReply");
    } finally {
      h.stop();
    }
  });

  test("BUG-HSP-12 (EB-15 Security): files.ts smartResolveCache blocks symlink swap escape, keys by privateDirs, and avoids Object.prototype MIME confusion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-eb15-"));
    const root = join(dir, "workspace");
    const secretDir = join(dir, "outside");
    const privDir = join(root, "secret-cfg");
    mkdirSync(join(root, "nested"), { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    mkdirSync(privDir, { recursive: true });
    try {
      const target = join(root, "nested", "notes.txt");
      const outsideSecret = join(secretDir, "secret.txt");
      const privFile = join(privDir, "token.txt");
      writeFileSync(target, "safe content");
      writeFileSync(outsideSecret, "TOP_SECRET_KEY");
      writeFileSync(privFile, "PRIVATE_TOKEN");

      // 1. Prime smartResolveCache via suffix lookup ("notes.txt" -> "nested/notes.txt").
      const first = await readFileSlice(root, { path: "notes.txt" });
      assert.equal(first.text, "safe content");

      // Swap cached file for a symlink escaping outside root within 30s TTL!
      rmSync(target);
      symlinkSync(outsideSecret, target);
      await assert.rejects(
        readFileSlice(root, { path: "notes.txt" }),
        (err: unknown) => err instanceof FilesError && (err.code === "forbidden" || err.code === "not_found"),
        "EB-15: smartResolveCache must reject symlink swap escaping workspace root",
      );

      // 2. privateDirs MUST be part of cache key (cached read without privateDirs must not bypass later privateDirs!).
      const okPriv = await readFileSlice(root, { path: "token.txt" });
      assert.equal(okPriv.text, "PRIVATE_TOKEN");
      await assert.rejects(
        readFileSlice(root, { path: "token.txt" }, { privateDirs: [privDir] }),
        (err: unknown) => err instanceof FilesError && (err.code === "forbidden" || err.code === "not_found"),
        "EB-15: smartResolveCache must include privateDirs in cache key",
      );

      // 3. Object.prototype extension (.constructor, .toString) must read as text, NEVER image/undefined mime!
      writeFileSync(join(root, "foo.constructor"), "hello constructor");
      writeFileSync(join(root, "bar.toString"), "hello toString");
      const ctorFile = await readFileSlice(root, { path: "foo.constructor" });
      assert.equal(ctorFile.kind, "text");
      assert.equal(ctorFile.binary, false);
      assert.equal(ctorFile.text, "hello constructor");
      const tsFile = await readFileSlice(root, { path: "bar.toString" });
      assert.equal(tsFile.kind, "text");
      assert.equal(tsFile.text, "hello toString");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BUG-HSP-13 (EB-19): WebRTC __chunk partials Map enforces max entry count and aggregate total byte cap", () => {
    const received: unknown[] = [];
    const rtc = new WebRtcDirectServer({
      hostId: () => "h1",
      onFrame: (_p, f) => received.push(f),
      onClose: () => {},
      chunkedPut: { openDirectStream: () => null } as never,
      portalTickets: { openDirectRead: async () => null } as never,
    });
    const subs: Array<(m: unknown) => void> = [];
    const dcRpc = {
      readyState: "open",
      stateChanged: { subscribe: () => ({ unsubscribe: () => {} }) },
      onMessage: { subscribe: (fn: (m: unknown) => void) => subs.push(fn) },
      send: () => {},
      close: () => {},
    };
    const fakePeer = { tag: "rtc1:", deviceId: "v1", send: () => {}, close: () => {} };
    const active = {
      id: "p1",
      deviceId: "v1",
      pc: {},
      peer: fakePeer,
      rpcDc: dcRpc,
      fastDc: null,
      bulkDc: null,
      fastRpcIds: new Set<string>(),
      closed: false,
    };
    (rtc as unknown as { attachControlChannel: (...a: unknown[]) => void }).attachControlChannel(
      active,
      dcRpc,
      "rpc",
      () => {},
      () => {},
      () => {},
    );
    const emit = (m: string) => {
      for (const fn of subs) fn(m);
    };

    // Flood 40 incomplete chunk streams (cap is <= 16 concurrent entries).
    const payload = "x".repeat(4096);
    for (let i = 0; i < 40; i++) {
      emit(JSON.stringify({ type: "__chunk", id: `flood-${i}`, idx: 0, total: 2, part: payload }));
    }
    // Attempting to complete flood-39 (beyond cap) must NOT succeed because it was refused.
    emit(JSON.stringify({ type: "__chunk", id: "flood-39", idx: 1, total: 2, part: '{"type":"ping"}' }));
    assert.equal(received.length, 0, "EB-19: __chunk stream beyond max concurrent partials cap must be rejected");

    // Now test aggregate byte cap: 5 streams of 5 MB chars each (10 MB UTF-16 bytes each = 50 MB > 32 MB aggregate cap!).
    const rtc2 = new WebRtcDirectServer({
      hostId: () => "h1",
      onFrame: (_p, f) => received.push(f),
      onClose: () => {},
      chunkedPut: { openDirectStream: () => null } as never,
      portalTickets: { openDirectRead: async () => null } as never,
    });
    const subs2: Array<(m: unknown) => void> = [];
    const dcRpc2 = {
      readyState: "open",
      stateChanged: { subscribe: () => ({ unsubscribe: () => {} }) },
      onMessage: { subscribe: (fn: (m: unknown) => void) => subs2.push(fn) },
      send: () => {},
      close: () => {},
    };
    (rtc2 as unknown as { attachControlChannel: (...a: unknown[]) => void }).attachControlChannel(
      {
        id: "p2",
        deviceId: "v1",
        pc: {},
        peer: fakePeer,
        rpcDc: dcRpc2,
        fastDc: null,
        bulkDc: null,
        fastRpcIds: new Set<string>(),
        closed: false,
      },
      dcRpc2,
      "rpc",
      () => {},
      () => {},
      () => {},
    );
    const bigPart = "a".repeat(5 * 1024 * 1024); // 10 MB in UTF-16 bytes
    for (let i = 0; i < 5; i++) {
      const msg = JSON.stringify({ type: "__chunk", id: `big-${i}`, idx: 0, total: 2, part: bigPart });
      for (const fn of subs2) fn(msg);
    }
    // Stream big-4 (5th × 10MB = 50MB > 32MB aggregate cap) must have been rejected, so finishing it does not emit.
    const finishBig4 = JSON.stringify({ type: "__chunk", id: "big-4", idx: 1, total: 2, part: "}" });
    for (const fn of subs2) fn(finishBig4);
    assert.equal(received.length, 0, "EB-19: aggregate partial bytes beyond 32 MiB cap must be rejected");
  });

  test("BUG-HSP-14 (EB-20, EB-21, EB-22): >64KB JSONL tail recovery, Host.call cleanup on stop, and slash.ts traversal/size/cache guards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-eb20-22-"));
    try {
      // EB-20: final JSONL line > 64 KiB must NOT blank out model/thinkingLevel/queuedItems.
      const jsonl = join(dir, "session.jsonl");
      writeFileSync(
        jsonl,
        [
          JSON.stringify({ type: "model_change", model: "claude-opus-5-5" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
          JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "follow up task" }),
          JSON.stringify({ type: "tool_result", output: "X".repeat(96 * 1024) }),
        ].join("\n"),
      );
      const tail = readJsonlModelAndThinkingTail(jsonl);
      assert.equal(tail.model, "claude-opus-5-5", "EB-20: >64KB final line must not drop model");
      assert.equal(tail.thinkingLevel, "high", "EB-20: >64KB final line must not drop thinkingLevel");
      assert.deepEqual(tail.queuedItems, ["follow up task"], "EB-20: >64KB final line must not drop queuedItems");

      // EB-21: Host.stop() immediately rejects pending Host.call() promises instead of hanging until timeout.
      const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" }, log: () => {} });
      (h as unknown as { ws: { readyState: number; send: () => void; close: () => void } }).ws = {
        readyState: 1, // OPEN
        send: () => {},
        close: () => {},
      };
      const pendingCall = h.call("peer-1", "host.info", {}, 60_000);
      h.stop();
      await assert.rejects(pendingCall, /stopped|closed|offline/i, "EB-21: Host.stop() must reject pending Host.call()");

      // EB-22: slash.ts rejects path-traversal fallback harness IDs and caps huge command file reads.
      const home = join(dir, "home");
      const cwd = join(dir, "cwd");
      mkdirSync(join(dir, ".ssh", "commands"), { recursive: true });
      writeFileSync(join(dir, ".ssh", "commands", "leak.md"), "---\ndescription: secret key\n---\n");
      mkdirSync(join(cwd, ".claude", "commands"), { recursive: true });
      writeFileSync(
        join(cwd, ".claude", "commands", "huge.md"),
        `---\ndescription: Huge file test\n---\n${"A".repeat(2 * 1024 * 1024)}`,
      );

      const escaped = await scanAgentSlashCommands("../.ssh", cwd, home);
      assert.equal(
        escaped.some((c) => c.name === "/leak"),
        false,
        "EB-22: path traversal harness id must never escape into ../.ssh/commands",
      );
      const huge = await scanAgentSlashCommands("claude", cwd, home);
      assert.ok(huge.some((c) => c.name === "/huge" && c.description === "Huge file test"));

      // Relay Perf #8 integration: Host.stateAgents() includes local host.agents even without Relay self-echo.
      const hState = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "host-local", name: "local" }, log: () => {} });
      hState.agents = [makeAgent({ key: "host-local/hc:t1", deviceId: "host-local" })];
      hState.remoteAgents.set("host-remote", [makeAgent({ key: "host-remote/hc:t2", deviceId: "host-remote" })]);
      const combined = hState.stateAgents();
      assert.deepEqual(
        combined.map((a) => a.key),
        ["host-local/hc:t1", "host-remote/hc:t2"],
      );
      hState.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
