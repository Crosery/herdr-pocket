import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Relay } from "../src/server.ts";

test("simultaneous viewer invitations correlate only the device that used each code", async (t) => {
  const adminToken = randomUUID();
  const relay = new Relay({ dbPath: ":memory:", adminToken, log: () => {} });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(() => relay.close());
  async function post(path: string, body: object) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/pair${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(path ? { Authorization: `Bearer ${adminToken}` } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  }
  const [a, b] = await Promise.all([post("/codes", { kind: "viewer" }), post("/codes", { kind: "viewer" })]);
  assert.ok(a.invitationId && a.invitationId !== b.invitationId && !a.invitationId.includes(a.code));
  for (const [i, inv] of [b, a].entries()) {
    const { device } = await post("", { code: inv.code, kind: "viewer", name: "fixture" + i });
    assert.equal(device.invitationId, inv.invitationId);
    assert.equal(relay["devices"]().find((d) => d.id === device.id)?.invitationId, inv.invitationId);
  }
});
