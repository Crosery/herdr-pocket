import assert from "node:assert/strict";
import test from "node:test";
import { resolveHtmlPreview } from "../src/lib/htmlPreview.ts";

test("a local or P2P document is never bundled, even an empty one", async () => {
  for (const size of [0, 5_000_000, 144_582_244]) {
    for (const local of [true, false]) {
      const direct = { url: "https://pocket.example.com/preview", size };
      const result = await resolveHtmlPreview({
        local: local ? async () => direct : undefined,
        direct: local ? undefined : direct,
        bundle: async () => assert.fail("unexpected bundle"),
      });
      if (size) assert.deepEqual(result, direct);
      else {
        assert.equal(result.url, undefined);
        assert.match(result.message!, /空/);
      }
    }
  }
});

test("a remote bundle is complete or produces terminal feedback and never sends a local path to a fallback host", async () => {
  const html = "<h1>hello</h1>";
  assert.deepEqual(await resolveHtmlPreview({ bundle: async () => ({ html }) }), { srcDoc: html });
  assert.match((await resolveHtmlPreview({ bundle: async () => ({ html: "" }) })).message!, /空/);
  assert.match(
    (
      await resolveHtmlPreview({
        bundle: async () => {
          throw new Error("超过上限");
        },
      })
    ).message!,
    /上限/,
  );
  assert.match(
    (await resolveHtmlPreview({ local: async () => null, bundle: async () => assert.fail() })).message!,
    /本地/,
  );
  assert.ok((await resolveHtmlPreview({})).message);
});

test("the direct probe deadline also ends a pending ticket and ignores its late response", async () => {
  const { waitForDirectTicket } = await import("../src/lib/htmlPreview.ts");
  const controller = new AbortController();
  const pending = Promise.withResolvers<string>();
  const ticket = waitForDirectTicket(pending.promise, controller.signal);
  controller.abort();
  pending.resolve("late");
  await assert.rejects(ticket, { name: "AbortError" });
  assert.equal(await waitForDirectTicket(Promise.resolve("ready"), new AbortController().signal), "ready");
});

test("web preview accepts only local blobs and document capabilities never persist", async () => {
  const { isWebHtmlPreview, omitPreviewLocation } = await import("../src/lib/htmlPreview.ts");
  const origin = "https://pocket.example.com";
  assert.ok(isWebHtmlPreview(`blob:${origin}/preview`, origin));
  for (const url of ["blob:https://other.example.com/preview", "blob:null/preview", origin, "data:text/html,hello"]) {
    assert.equal(isWebHtmlPreview(url, origin), false);
  }
  for (const url of [
    `blob:${origin}/temp`,
    `http://127.0.0.1:12345/preview/${"a".repeat(32)}/document#video`,
    "pocket-local://localhost/cap/opaque/name.html",
  ]) {
    assert.equal(JSON.stringify({ url }, omitPreviewLocation), '{"url":"about:blank"}');
  }
  assert.equal(omitPreviewLocation("url", origin), origin);
});

test("download fallback refuses partial, mismatched and oversized documents before exporting a blob", async () => {
  const { receiveRelayFile } = await import("../src/lib/fileFullLoad.ts");
  const ticket = { size: 4, mime: "text/html" };
  const full = {
    size: 4,
    offset: 0,
    bytes: 4,
    eof: true,
    mime: "text/html",
    base64: "QWJjZA==",
    mtime: 1,
    path: "x.htm",
  };
  assert.equal(await (await receiveRelayFile(ticket, async () => full)).text(), "Abcd");
  for (const bad of [
    { offset: 1 },
    { size: 5 },
    { eof: false },
    { base64: "YQ==" },
    { bytes: 0 },
    { bytes: 1, base64: "YQ==" },
  ]) {
    await assert.rejects(
      receiveRelayFile(ticket, async () => ({ ...full, ...bad })),
      /不完整|变化/,
    );
  }
  let reads = 0;
  const read = async () => {
    reads++;
    return full;
  };
  await assert.rejects(receiveRelayFile({ ...ticket, size: 144_582_244 }, read), /直连/);
  assert.equal((await receiveRelayFile({ ...ticket, size: 0 }, read)).size, 0);
  assert.equal(reads, 0);
});

test("relay reassembles out-of-order reads and rejects a file modified between chunks", async () => {
  const { receiveRelayFile } = await import("../src/lib/fileFullLoad.ts");
  const size = 5 * 1024 * 1024 + 1;
  const ticket = { size, mime: "text/html" };
  const pending = Promise.withResolvers<void>();
  const read = async (offset: number, length: number) => {
    if (offset === 0) await pending.promise;
    else pending.resolve();
    return {
      offset,
      size,
      path: "x.html",
      mime: ticket.mime,
      bytes: length,
      mtime: 1,
      eof: offset + length === size,
      base64: Buffer.alloc(length, offset ? 2 : 1).toString("base64"),
    };
  };
  const data = new Uint8Array(await (await receiveRelayFile(ticket, read)).arrayBuffer());
  assert.equal(data.length, size);
  assert.equal(data[0], 1);
  assert.equal(data.at(-1), 2);
  await assert.rejects(
    receiveRelayFile(ticket, async (o, n) => ({ ...(await read(o, n)), mtime: o })),
    /变化/,
  );
});
