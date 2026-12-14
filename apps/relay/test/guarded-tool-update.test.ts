import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { runToolUpdate, type ToolUpdateRpc } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";

test(
  "paired viewer keeps its exact job and guarded mode across a host socket replacement",
  { timeout: 15000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "guarded-relay-"));
    const adminToken = randomUUID();
    const relay = new Relay({ dbPath: join(dir, "test.db"), adminToken, log() {} });
    const sockets = new Set<WebSocket>();
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await relay.close();
      await rm(dir, { recursive: true, force: true });
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const post = async (path: string, body: object, token?: string) => {
      const res = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json() as Promise<{ code: string; token: string; device: { id: string } }>;
    };
    const pair = async (kind: string) => {
      const { code } = await post("/v1/pair/codes", { kind }, adminToken);
      return post("/v1/pair", { code, name: kind, kind });
    };
    const connect = async (token: string) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws?token=${encodeURIComponent(token)}`);
      sockets.add(ws);
      const [wire] = await once(ws, "message");
      assert.equal(JSON.parse(wire.toString()).type, "welcome");
      return ws;
    };
    const host = await pair("host");
    const viewer = await connect((await pair("viewer")).token);
    const guard = { autoInstall: false, staged: {}, deferred: [] };
    const fromVersion = "1.0.0",
      toVersion = "1.1.0",
      handoffId = randomUUID(),
      jobId = randomUUID();
    const calls: { method: string; params: unknown }[] = [];
    let replaced = false;
    const listen = (socket: WebSocket) =>
      socket.on("message", (wire) => {
        const msg = JSON.parse(wire.toString());
        if (msg.type !== "rpc") return;
        const { id, method, params } = msg;
        calls.push({ method, params });
        const result =
          method === "tools.update"
            ? {
                jobId,
                handoffId,
                running: true,
                targets: ["hostd"],
                completed: [],
                hostVersion: fromVersion,
                tools: { guard },
              }
            : method === "tools.updateStatus"
            ? null
            : replaced
            ? {
                version: toVersion,
                tools: { guard: { ...guard, hostd: { id: handoffId, fromVersion, toVersion, status: "healthy" } } },
              }
            : { version: fromVersion, tools: { guard } };
        socket.send(JSON.stringify({ type: "rpc_result", id, result }));
      });
    const first = listen(await connect(host.token));
    const rpc: ToolUpdateRpc = (to, method, params) =>
      new Promise((resolve, reject) => {
        const id = randomUUID();
        const onMessage = (wire: Buffer) => {
          const reply = JSON.parse(wire.toString());
          if (reply.type !== "rpc_result" || reply.id !== id) return;
          viewer.off("message", onMessage);
          if (reply.error) reject(Error(reply.error.message));
          else resolve(reply.result);
        };
        viewer.on("message", onMessage);
        viewer.send(JSON.stringify({ type: "rpc", id, to, method, params }));
      });
    const result = await runToolUpdate({
      hostId: host.device.id,
      mode: "fleet",
      targets: ["hostd"],
      tools: { guard },
      fromVersion,
      targetVersion: toVersion,
      rpc,
      sleep: async () => {
        assert.equal(replaced, false);
        first.close();
        await once(first, "close");
        listen(await connect(host.token));
        replaced = true;
      },
    });
    assert.equal(result.status, "completed", result.message);
    assert.equal(result.receipt?.id, handoffId);
    assert.equal(result.snapshot?.hostVersion, toVersion);
    assert.deepEqual(calls, [
      { method: "host.info", params: {} },
      { method: "tools.update", params: { mode: "fleet", targets: ["hostd"], waitMs: 0 } },
      { method: "tools.updateStatus", params: { jobId } },
      { method: "host.info", params: {} },
    ]);
  },
);
