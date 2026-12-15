import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { HcAdapter } from "../src/hc.ts";
import { Host } from "../src/host.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("HOSTD-SEEN-FASTPATH-0329: agent.seen publishes idle IMMEDIATELY before hc.label finishes, skips blocking hc.list, rolls back on label error, and acknowledges turn<=0/missing done agents", async () => {
  const frames: Array<{ type?: string; agents?: Array<{ localId: string; status: string }> }> = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on("upgrade", (req, socket, head) =>
    wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (d) => frames.push(JSON.parse(d.toString())))),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));

  const h = new Host({
    config: {
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: "t",
      deviceId: "d1",
      name: "fast-seen-host",
    },
    log: () => {},
  });

  h.hc.terminals.set("t-fast", {
    address: "t-fast",
    state: "live",
    created_ms: 100,
    status: { app: "claude-code", state: "done" },
    status_ms: 100,
    turn: 5,
    labels: {},
  });
  h.hc.terminals.set("t-no-turn", {
    address: "t-no-turn",
    state: "live",
    created_ms: 100,
    status: { app: "codex", state: "done" },
    status_ms: 100,
    labels: {},
  });
  h.hc.terminals.set("t-zero-turn", {
    address: "t-zero-turn",
    state: "live",
    created_ms: 100,
    status: { app: "antigravity", state: "done" },
    status_ms: 100,
    turn: 0,
    labels: {},
  });
  h.hc.terminals.set("t-fail", {
    address: "t-fail",
    state: "live",
    created_ms: 100,
    status: { app: "claude-code", state: "done" },
    status_ms: 100,
    turn: 3,
    labels: { "herdr.seen": "2" },
  });

  let listCalls = 0;
  h.hc.list = async () => {
    listCalls += 1;
    throw new Error("agent.seen must not block on hc.list() when terminal is already known");
  };
  h.hc.snapshotWithMeta = async () => null;
  h.hc.read = async () => ({ text: "" });
  (h.hc as unknown as { oneShot: () => Promise<unknown> }).oneShot = async () => ({
    result: { terminals: [...h.hc.terminals.values()] },
  });

  let releaseSlowLabel!: () => void;
  const labelCalls: Array<{ addr: string; labels: Record<string, string> }> = [];
  h.hc.label = async (addr, labels) => {
    labelCalls.push({ addr, labels });
    if (addr === "t-fast") {
      await new Promise<void>((r) => {
        releaseSlowLabel = r;
      });
      return;
    }
    if (addr === "t-fail") {
      throw new Error("simulated hc label timeout");
    }
  };

  try {
    (h as unknown as { connect(): void }).connect();
    for (let i = 0; i < 100 && !h.connected; i++) await wait(15);
    h.agents = h.collect();
    assert.equal(h.agents.find((a) => a.localId === "t-fast")?.status, "done");
    assert.equal(h.agents.find((a) => a.localId === "t-no-turn")?.status, "done");
    assert.equal(h.agents.find((a) => a.localId === "t-zero-turn")?.status, "done");

    // 1) Start agent.seen while hc.label is blocked: watermark + WS publish MUST happen BEFORE hc.label resolves!
    const rpcPromise = (h as unknown as { handleRpc(f: unknown): Promise<void> }).handleRpc({
      type: "rpc",
      id: "fast-1",
      from: "relay",
      method: "agent.seen",
      params: { agent: "d1/hc:t-fast", turn: 5 },
    });

    for (
      let i = 0;
      i < 40 &&
      !frames.some((f) => f.type === "agents" && f.agents?.some((a) => a.localId === "t-fast" && a.status === "idle"));
      i++
    ) {
      await wait(10);
    }
    assert.equal(h.hc.terminals.get("t-fast")?.labels?.["herdr.seen"], "5");
    assert.equal(h.agents.find((a) => a.localId === "t-fast")?.status, "idle");
    assert.equal(
      frames.some((f) => f.type === "agents" && f.agents?.some((a) => a.localId === "t-fast" && a.status === "idle")),
      true,
      "WS agents frame with idle status must be published BEFORE hc.label finishes",
    );
    assert.equal(listCalls, 0, "must never call blocking hc.list() during agent.seen fast path");

    releaseSlowLabel();
    await rpcPromise;
    assert.equal(listCalls, 0);

    // 2) Missing turn & turn === 0 done terminals MUST acknowledge cleanly (never stuck un-ackable!)
    await (h as unknown as { handleRpc(f: unknown): Promise<void> }).handleRpc({
      type: "rpc",
      id: "no-turn-1",
      from: "relay",
      method: "agent.seen",
      params: { agent: "d1/hc:t-no-turn" },
    });
    await (h as unknown as { handleRpc(f: unknown): Promise<void> }).handleRpc({
      type: "rpc",
      id: "zero-turn-1",
      from: "relay",
      method: "agent.seen",
      params: { agent: "d1/hc:t-zero-turn" },
    });
    assert.equal(h.agents.find((a) => a.localId === "t-no-turn")?.status, "idle");
    assert.equal(h.agents.find((a) => a.localId === "t-zero-turn")?.status, "idle");
    assert.equal(
      HcAdapter.status({
        address: "t-no-turn",
        status: { app: "codex", state: "done" },
        labels: { "herdr.seen": "0" },
      }),
      "idle",
    );
    // Subsequent real turn 1 still shows "done" cleanly
    assert.equal(
      HcAdapter.status({
        address: "t-no-turn",
        status: { app: "codex", state: "done" },
        turn: 1,
        labels: { "herdr.seen": "0" },
      }),
      "done",
    );

    // 3) If hc.label fails, watermark cleanly rolls back to prior value ("2") and status reverts to "done"
    await (h as unknown as { handleRpc(f: unknown): Promise<void> }).handleRpc({
      type: "rpc",
      id: "fail-1",
      from: "relay",
      method: "agent.seen",
      params: { agent: "d1/hc:t-fail", turn: 3 },
    });
    assert.equal(h.hc.terminals.get("t-fail")?.labels?.["herdr.seen"], "2");
    assert.equal(h.agents.find((a) => a.localId === "t-fail")?.status, "done");

    // 4) hc.ts tightens terminal.label oneShot timeout to 2_500ms before CLI fallback
    const hcSrc = readFileSync(resolve(import.meta.dirname, "../src/hc.ts"), "utf8");
    assert.match(hcSrc, /LABEL_ONESHOT_TIMEOUT_MS\s*=\s*2_500/);
    assert.match(hcSrc, /this\.oneShot\("terminal\.label",\s*\{\s*terminal:\s*address,\s*labels\s*\},\s*LABEL_ONESHOT_TIMEOUT_MS\)/);

    assert.deepEqual(labelCalls, [
      { addr: "t-fast", labels: { "herdr.seen": "5" } },
      { addr: "t-no-turn", labels: { "herdr.seen": "0" } },
      { addr: "t-zero-turn", labels: { "herdr.seen": "0" } },
      { addr: "t-fail", labels: { "herdr.seen": "3" } },
    ]);
  } finally {
    h.stop();
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  }
});
