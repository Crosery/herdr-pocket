import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

const SESSION_KEY = "omp:working-catchup-1";

function ev(id: string, text: string) {
  return {
    id,
    session: SESSION_KEY,
    ts: Date.now(),
    kind: "assistant_message",
    text,
    pos: id,
  };
}

async function until(label: string, pred: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function fakeUniflo() {
  let page = [ev("e0#0", "initial")];
  let pageCalls = 0;
  let sseRes: ServerResponse | null = null;
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/v1/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      sseRes = res;
      res.write(`data: ${JSON.stringify({ type: "hello", version: 1, seq: 1 })}\n\n`);
      return;
    }
    if (url.includes("/events")) {
      pageCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: page, more: false, nextBefore: null }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ sessions: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    pages: () => pageCalls,
    setPage: (next: ReturnType<typeof ev>[]) => {
      page = next;
    },
    close: async () => {
      try {
        sseRes?.end();
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("working session stream catches up missed SSE events via fast poll & cache bypass while idle keeps 20s cadence", async (t) => {
  const u = await fakeUniflo();
  const h = new Host({
    config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" },
    log: () => {},
  });
  h.uniflo = new UnifloAdapter(u.base);
  // Keep default sessionPollLiveMs (>= 15_000) intact, only speed up the working catch-up timer for test speed.
  assert.ok(h.sessionPollLiveMs >= 15_000, "idle sessionPollLiveMs must remain >= 15_000");
  h.sessionPollWorkingLiveMs = 60;

  type Frame = { type: string; id?: string; event?: { kind?: string; event?: { id?: string; text?: string } } };
  const sent: Frame[] = [];
  const x = h as unknown as {
    agents: unknown[];
    send: (f: Frame) => void;
    handleStreamSubscribe: (f: unknown) => Promise<void>;
    stopStream: (id: string) => void;
  };
  x.agents = [{ key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", status: "working", sessionKey: SESSION_KEY }];
  x.send = (f) => sent.push(f);

  t.after(async () => {
    h.stop();
    await u.close();
  });

  h.uniflo.start(() => {});
  await until("uniflo live SSE", () => h.uniflo.live);

  await x.handleStreamSubscribe({
    type: "stream_subscribe",
    id: "s-work",
    from: "desktop",
    stream: "session",
    params: { agent: "d/hc:t1" },
  });
  const sessionEvents = () =>
    sent.filter((f) => f.type === "stream_event" && f.event?.kind === "session").map((f) => f.event!.event!);

  await until("initial event", () => sessionEvents().length === 1);

  // Uniflo indexes a new event WITHOUT pushing an SSE frame (missed/dropped SSE event).
  // Even though UnifloAdapter's live cache TTL is 15s, working catch-up must bypass the stale cache
  // and deliver the missed event within ~sessionPollWorkingLiveMs instead of waiting 15-20s.
  u.setPage([ev("e0#0", "initial"), ev("e1#0", "missed-by-sse")]);
  await until("missed event caught up while working", () => sessionEvents().some((e) => e.id === "e1#0"), 1_500);

  // Transition agent to idle: periodic polling must immediately fall back to sessionPollLiveMs (20s),
  // issuing zero extra page reads over a 200ms window.
  x.agents = [{ key: "d/hc:t1", localId: "t1", source: "hc", deviceId: "d", status: "idle", sessionKey: SESSION_KEY }];
  await new Promise((r) => setTimeout(r, 90));
  const pagesWhenIdle = u.pages();
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(u.pages(), pagesWhenIdle, "idle agent must stay on slow sessionPollLiveMs cadence");

  // Direct UnifloAdapter.events({ bypassCache: true }) must bypass live 15s hot cache on demand.
  u.setPage([ev("e0#0", "initial"), ev("e1#0", "missed-by-sse"), ev("e2#0", "fresh-bypass")]);
  const cachedPage = await h.uniflo.events(SESSION_KEY, 40);
  assert.equal(cachedPage.events.length, 2, "normal live read uses hot cache");
  const freshPage = await h.uniflo.events(SESSION_KEY, 40, undefined, { bypassCache: true });
  assert.equal(freshPage.events.length, 3, "bypassCache read fetches fresh Uniflo page");
  assert.equal(freshPage.events[2]?.id, "e2#0");

  x.stopStream("s-work");
});
