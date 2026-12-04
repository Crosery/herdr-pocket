import { on, once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { clipText } from "../src/eventlog.ts";
import { sendVerdict, CONN_BUFFER_CLOSE_FACTOR } from "../src/server.ts";
import { seeded } from "../../../tests/_seed.ts";

test("Unicode log previews match array-of-code-points semantics at every generated bound", () => {
  const pick = seeded(502);
  for (let i = 0; i < 1500; i++) {
    const s = Array.from(
      { length: pick(70) },
      () => ["x", "😀", "\u0301", "\ud800", "\udfff", "文"][pick(6)]
    ).join("");
    const chars = [...s];
    for (const n of [0, 1, chars.length - 1, chars.length, chars.length + 1, 4.5, -2, Infinity, NaN]) {
      assert.equal(clipText(s, n), chars.length > n ? chars.slice(0, n).join("") + "…" : s);
    }
  }
});

test("backpressure is monotone in occupancy; only stream events may drop between send and close", () => {
  const pick = seeded(316);
  for (let i = 0; i < 700; i++) {
    const limit = 1 + pick(4000),
      soft = limit,
      hard = limit * CONN_BUFFER_CLOSE_FACTOR;
    for (const total of [soft - 1, soft, soft + 1, hard - 1, hard, hard + 1]) {
      const prior = pick(total + 1);
      assert.equal(sendVerdict(prior, total - prior, "rpc_result", limit), total > hard ? "close" : "send");
      assert.equal(
        sendVerdict(prior, total - prior, "stream_event", limit),
        total > hard ? "close" : total > soft ? "drop" : "send"
      );
    }
  }
});

test(
  "simultaneous viewers can reuse request ids; shuffled host completions recover the original caller and id",
  { timeout: 10000 },
  async (t) => {
    const { Relay } = await import("../src/server.ts");
    const { WebSocket } = await import("ws");
    const pick = seeded(387);
    const relay = new Relay({ dbPath: ":memory:", log: () => {} });
    const port = await relay.listen(0, "localhost");
    const sockets: InstanceType<typeof WebSocket>[] = [];
    try {
      async function peer(kind: "host" | "viewer", name: string) {
        const { device, token } = relay.store.createDevice({ name, kind });
        const ws = new WebSocket(`ws://localhost:${port}/v1/ws`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        sockets.push(ws);
        const events = on(ws, "message", { signal: t.signal });
        async function next(type: string) {
          for (;;) {
            const item = await events.next();
            if (item.done) throw Error("closed");
            const f = JSON.parse(item.value[0].toString());
            if (f.type === type) return f;
          }
        }
        await once(ws, "open");
        await next("snapshot");
        return { ws, device, next };
      }
      const host = await peer("host", "example-host"),
        viewers = await Promise.all([peer("viewer", "example-left"), peer("viewer", "example-right")]);
      const size = 40;
      for (const [v, viewer] of viewers.entries())
        for (let n = 0; n < size; n++)
          viewer.ws.send(
            JSON.stringify({
              type: "rpc",
              id: `request-${n}`,
              to: host.device.id,
              method: "spaces.list",
              params: { marker: v * size + n },
            })
          );
      const replies = [];
      for (let n = 0; n < 2 * size; n++) replies.push(await host.next("rpc"));
      assert.equal(new Set(replies.map((r) => r.id)).size, replies.length);
      for (let j = replies.length - 1; j > 0; j--) {
        const k = pick(j + 1);
        [replies[k], replies[j]] = [replies[j], replies[k]];
      }
      for (const r of replies)
        host.ws.send(JSON.stringify({ type: "rpc_result", id: r.id, result: r.params.marker }));
      for (const [v, viewer] of viewers.entries()) {
        const seen = new Set();
        for (let n = 0; n < size; n++) {
          const r = await viewer.next("rpc_result");
          assert.equal(r.id, `request-${r.result - v * size}`);
          seen.add(r.result);
        }
        assert.deepEqual(
          [...seen].sort((a, b) => Number(a) - Number(b)),
          Array.from({ length: size }, (_, j) => v * size + j)
        );
      }
    } finally {
      for (const ws of sockets) ws.terminate();
      await relay.close();
    }
  }
);
