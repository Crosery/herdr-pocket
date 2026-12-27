import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Relay } from "../src/server.ts";
import { IMAGE_FIXTURE_PNG_BASE64 } from "./imageUploadFixture.ts";

const sample = Buffer.from(IMAGE_FIXTURE_PNG_BASE64, "base64");

for (const kind of ["upload", "generated", "ticket"] as const) {
  test("private media cannot be replayed from the browser HTTP cache after changing viewers: " + kind, async t => {
    const relay = new Relay({
      dbPath: ":memory:", adminToken: randomUUID(), log: () => {},
      autoSyncUiBundles: false, releasePollIntervalMs: 0, pluginModelSyncIntervalMs: 0,
    });
    t.after(() => relay.close());
    const root = "http://localhost:" + await relay.listen(0, "localhost");
    const viewer = relay.store.createDevice({ kind: "viewer", name: "预览端" });
    const headers = { authorization: "Bearer " + viewer.token };
    const original = kind === "upload"
      ? relay.assistantAttachments.saveImageBatch([{ name: "test.png", mime: "image/png", data: IMAGE_FIXTURE_PNG_BASE64 }])[0]!.url
      : relay.assistantMediaStore.save({ bytes: sample, mimeType: "image/png", kind: "image", label: "test.png" }).url;
    assert.ok(original);
    const unauthorized = await fetch(root + original);
    assert.equal(unauthorized.status, 401);
    await unauthorized.body?.cancel();
    let src = original;
    if (kind === "ticket") {
      const signed = await fetch(root + original + "/ticket", { headers, method: "POST" });
      assert.equal(signed.status, 200);
      assert.match(signed.headers.get("cache-control") ?? "", /no-store/);
      src = (await signed.json() as { url: string }).url;
    }
    const cases: { method: string; range?: string; status: number }[] = [
      { method: "GET", status: 200 }, { method: "HEAD", status: 200 },
    ];
    if (kind !== "upload") {
      cases.push({ method: "GET", range: "bytes=0-0", status: 206 },
        { method: "GET", range: "bytes=" + sample.length + "-", status: 416 });
    }
    for (const { method, status, range } of cases) {
      const res = await fetch(root + src, {
        headers: { ...(kind === "ticket" ? {} : headers), ...(range ? { range } : {}) }, method,
      });
      assert.equal(res.status, status);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.match(res.headers.get("vary") ?? "", /(?:^|,\s*)authorization(?:,|$)/i);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const file = Buffer.from(await res.arrayBuffer());
      if (method === "HEAD") assert.equal(file.length, 0);
      else if (status !== 416) assert.deepEqual(file, range ? sample.subarray(0, 1) : sample);
    }
  });
}
