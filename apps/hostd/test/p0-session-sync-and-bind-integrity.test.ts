import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const BASE_CLOCK_MS = 1_800_000_000_000;

function makeAgent(localId: string, harness: string, cwd: string, extra: Partial<Agent> = {}): Agent {
  return {
    key: `dev/hc:${localId}`,
    deviceId: "dev",
    source: "hc",
    localId,
    harness,
    cwd,
    status: "working",
    isShell: false,
    updatedAt: 0,
    ...extra,
  };
}

function makeSession(key: string, harness: string, cwd: string, extra: Partial<UnifloSession> = {}): UnifloSession {
  return {
    key,
    harness,
    cwd,
    status: "work",
    updated_at: BASE_CLOCK_MS,
    ...extra,
  };
}

test("same-cwd Antigravity windows never swap sessions when Uniflo misattributes PID or recent activity", () => {
  const u = new UnifloAdapter("https://pocket.example.com");
  u.asyncTranscriptMeta = true;
  const now = BASE_CLOCK_MS;
  const cwd = "/workspace/demo";

  const peerAlpha = makeAgent("pane-a", "antigravity", cwd, { programPid: 10101 });
  const peerBeta = makeAgent("pane-b", "antigravity", cwd, { programPid: 20202 });

  const sessAlpha = makeSession("antigravity:sess-alpha-0001", "antigravity", cwd, {
    pid: 10101,
    started_at: now - 3_600_000,
    updated_at: now - 5_000,
    title: "Alpha session",
  });
  // Uniflo transiently attributes pane-b's fresher session to pane-a's PID.
  const sessBeta = makeSession("antigravity:sess-beta-0002", "antigravity", cwd, {
    pid: 10101,
    started_at: now - 10_000,
    updated_at: now - 1_000,
    title: "Beta session",
  });

  u.sessions = [sessBeta, sessAlpha];
  const pids = new Map<string, number | undefined>([
    [peerAlpha.key, 10101],
    [peerBeta.key, 20202],
  ]);
  const hints = new Map<string, string>([[peerAlpha.key, sessAlpha.key]]);
  const created = new Map<string, number>([
    [peerAlpha.key, now - 3_600_000],
    [peerBeta.key, now - 120_000],
  ]);

  const out = u.enrich([peerAlpha, peerBeta], pids, hints, created);
  const byId = Object.fromEntries(out.map((a) => [a.localId, a.sessionKey]));
  assert.equal(byId["pane-a"], sessAlpha.key, "explicit hint must never be overridden by a misattributed newer Antigravity PID");
  assert.notEqual(byId["pane-b"], sessAlpha.key, "sibling window must never inherit pane-a's session");
});

test("fresh same-cwd live-PID window never guesses an older recently-active sibling session by cwd", () => {
  const u = new UnifloAdapter("https://pocket.example.com");
  u.asyncTranscriptMeta = true;
  const now = BASE_CLOCK_MS;
  const cwd = "/workspace/demo";

  const peerAlpha = makeAgent("pane-a", "antigravity", cwd, { programPid: 10101 });
  const peerFresh = makeAgent("pane-fresh", "antigravity", cwd, { programPid: 30303, status: "idle" });

  const sessAlpha = makeSession("antigravity:sess-alpha-0001", "antigravity", cwd, {
    pid: 10101,
    started_at: now - 3_600_000,
    updated_at: now - 500,
    title: "Alpha session",
  });
  const straySession = makeSession("antigravity:sess-stray-0003", "antigravity", cwd, {
    started_at: now - 1_800_000,
    updated_at: now - 200,
    title: "Other same-cwd session",
  });

  u.sessions = [straySession, sessAlpha];
  const pids = new Map<string, number | undefined>([
    [peerAlpha.key, 10101],
    [peerFresh.key, 30303],
  ]);
  const hints = new Map<string, string>([[peerAlpha.key, sessAlpha.key]]);
  const created = new Map<string, number>([
    [peerAlpha.key, now - 3_600_000],
    [peerFresh.key, now - 5_000],
  ]);

  const out = u.enrich([peerAlpha, peerFresh], pids, hints, created);
  const byId = Object.fromEntries(out.map((a) => [a.localId, a.sessionKey]));
  assert.equal(byId["pane-a"], sessAlpha.key);
  assert.equal(byId["pane-fresh"], undefined, "fresh live-PID window in multi-peer cwd must stay unbound rather than guessing by cwd/recent activity");
});

test("UnifloAdapter namedSession clears negative wait on SSE discovery instead of blocking 60s", async (t) => {
  let indexed = false;
  let hits = 0;
  const key = "antigravity:sess-fresh-0099";
  const now = Date.now();
  const srv = createServer((req, res) => {
    if (req.url === `/v1/sessions/${encodeURIComponent(key)}`) {
      hits += 1;
      if (!indexed) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(makeSession(key, "antigravity", "/workspace/demo", { started_at: now, updated_at: now })));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = (srv.address() as AddressInfo).port;

  const u = new UnifloAdapter(`http://127.0.0.1:${port}`);
  u.asyncTranscriptMeta = true;
  const agent = makeAgent("pane-new", "antigravity", "/workspace/demo", { programPid: 40404 });
  const hints = new Map([[agent.key, key]]);

  assert.equal(u.enrich([agent], new Map([[agent.key, 40404]]), hints)[0]?.sessionKey, undefined);
  await t.waitFor(() => assert.equal(hits, 1));

  indexed = true;
  (u as unknown as { onLiveFrame(f: { data: unknown }): void }).onLiveFrame({
    data: {
      type: "event",
      seq: 1,
      event: { id: "s1", session: key, kind: "user_message", text: "hi", ts: now },
    },
  });

  await t.waitFor(() => {
    const bound = u.enrich([agent], new Map([[agent.key, 40404]]), hints)[0]?.sessionKey;
    assert.equal(hits, 2);
    assert.equal(bound, key);
  });
});

test("UnifloAdapter.children caches unchanged partial Antigravity roster instead of rescanning 4x256 event pages", async (t) => {
  let parentEventCalls = 0;
  const parentKey = "antigravity:sess-parent-0010";
  const childKey = "antigravity:sess-child-0011";
  const now = Date.now();
  const childRow = makeSession(childKey, "antigravity", "/workspace/demo", {
    parent: parentKey,
    updated_at: now,
    status: "idle",
  });
  const srv = createServer((req, res) => {
    if (req.url?.startsWith(`/v1/sessions/${encodeURIComponent(parentKey)}/events`)) {
      parentEventCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: [], next_before: `cursor-${parentEventCalls}` }));
      return;
    }
    if (req.url?.includes("parent%3A")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([childRow]));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("[]");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const port = (srv.address() as AddressInfo).port;

  const u = new UnifloAdapter(`http://127.0.0.1:${port}`);
  u.live = true;
  (u as unknown as { subSessionsLoaded: boolean; lastSubRefreshAt: number; recordChildSession(s: UnifloSession): void }).subSessionsLoaded = true;
  (u as unknown as { lastSubRefreshAt: number }).lastSubRefreshAt = now;
  (u as unknown as { recordChildSession(s: UnifloSession): void }).recordChildSession(childRow);

  const first = await u.children(parentKey);
  assert.equal(first.length, 1);
  const callsAfterFirst = parentEventCalls;
  assert.ok(callsAfterFirst > 0);

  const second = await u.children(parentKey);
  assert.equal(second.length, 1);
  assert.equal(parentEventCalls, callsAfterFirst, "unchanged child roster must not re-scan 4x256 parent /events pages");
});
