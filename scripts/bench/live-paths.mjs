// Use the desktop test resolver for extensionless imports. All devices and sockets are fixtures.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Relay } from "../../apps/relay/src/server.ts";
import { Store } from "../../apps/relay/src/store.ts";
import { Screen } from "../../apps/hostd/src/vt.ts";
import { foldConvEvents } from "../../apps/desktop/src/lib/chatFold.ts";
function bench(label, reps, fn) {
  const samples = [];
  for (let r = 0; r < 11; r++) {
    const start = performance.now();
    for (let i = 0; i < reps; i++) fn();
    if (r >= 4) samples.push((performance.now() - start) / reps);
  }
  console.log(`${label}: ${samples.sort((a, b) => a - b)[3].toFixed(6)} ms/op`);
}
const store = new Store(":memory:");
try {
  const { device } = store.createDevice({ kind: "host", name: "example" });
  bench("relay lookup by device id", 1000, () => assert.equal(store.getDevice(device.id).name, "example"));
} finally {
  store.close();
}
const relay = new Relay({ dbPath: ":memory:", log: () => {} });
try {
  const frame = {
    type: "agents",
    seq: 1,
    deviceId: "host",
    agents: Array.from({ length: 500 }, (_, i) => ({
      localId: `term-${i}`,
      title: `terminal ${i}`,
      status: "working",
    })),
  };
  const host = {
    device: { id: "host" },
    ws: {
      readyState: 1,
      send() {
        throw Error("unexpected echo");
      },
    },
  };
  relay.hostConns.set("host", host);
  bench("agent snapshot broadcast / only publisher online", 150, () => relay.broadcast(frame, "host"));
  relay.hostConns.clear();
} finally {
  await relay.close();
}
const screen = new Screen(160, 40, 2000);
const paint = "\x1b[31m" + "1234567890".repeat(14) + "\x1b[0m\r\n";
screen.write(paint.repeat(2040));
bench("VT / 2000 history lines + one updated row", 8, () => {
  screen.write("\rprogress");
  assert.equal(screen.ansiLines(2000).length, 2040);
});
const events = [];
for (let i = 0; i < 2000; i++)
  events.push({
    id: `c${i}`,
    ts: i,
    session: "s",
    kind: "tool_call",
    name: "read",
    input: {},
    call_id: String(i),
  });
for (let i = 0; i < 2000; i++)
  events.push({
    id: `r${i}`,
    ts: 2000 + i,
    session: "s",
    kind: "tool_result",
    output: "ok",
    call_id: String(i),
  });
bench("desktop fold / 4000 parallel tool events", 2, () =>
  assert.equal(foldConvEvents(events)[0].tools.length, 2000)
);
