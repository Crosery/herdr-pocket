/**
 * T-092 Permanent Relay HTTP conditional ETag / 304 regression tests:
 * Verifies 0-byte `304 Not Modified` on unchanged `GET /v1/assistant` and private attachments,
 * immediate 200 refresh on mutation, and strict preservation of `PRIVATE_MEDIA_HEADERS`.
 */
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test } from "node:test";
import {
  computeContentEtag,
  matchesIfNoneMatch,
  sendConditionalJson,
  sendConditionalPrivateAttachment,
} from "../src/httpCacheHelpers.ts";

function fakeRes() {
  let status = 0;
  let headers: Record<string, string | number> = {};
  let body: Buffer = Buffer.alloc(0);
  const res = {
    writeHead(code: number, hdrs: Record<string, string | number>) {
      status = code;
      headers = { ...hdrs };
      return res;
    },
    end(chunk?: Buffer | Uint8Array | string) {
      if (chunk) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    },
  } as unknown as ServerResponse;
  return { res, read: () => ({ status, headers, body }) };
}

describe("T-092 Relay HTTP conditional ETag / 304 caching", () => {
  test("sendConditionalJson returns 304 (0 bytes) when ETag matches and 200 when state mutates", () => {
    const state1 = { items: [{ id: "m1", text: "hello".repeat(200) }], busy: false };
    const r1 = fakeRes();
    sendConditionalJson({ method: "GET", headers: {} } as IncomingMessage, r1.res, 200, state1);
    const out1 = r1.read();
    assert.equal(out1.status, 200);
    assert.ok(typeof out1.headers.ETag === "string" && out1.headers.ETag.startsWith('"'));
    assert.equal(out1.headers["Cache-Control"], "private, no-cache");
    assert.equal(out1.headers.Vary, "Authorization");
    assert.ok(out1.body.byteLength > 1000);

    // Matching If-None-Match -> 304, 0 bytes!
    const r2 = fakeRes();
    sendConditionalJson(
      { method: "GET", headers: { "if-none-match": String(out1.headers.ETag) } } as IncomingMessage,
      r2.res,
      200,
      state1,
    );
    const out2 = r2.read();
    assert.equal(out2.status, 304);
    assert.equal(out2.body.byteLength, 0);

    // Mutated state -> ETag changes -> 200 with full fresh JSON!
    const state2 = { ...state1, busy: true };
    const r3 = fakeRes();
    sendConditionalJson(
      { method: "GET", headers: { "if-none-match": String(out1.headers.ETag) } } as IncomingMessage,
      r3.res,
      200,
      state2,
    );
    const out3 = r3.read();
    assert.equal(out3.status, 200);
    assert.notEqual(out3.headers.ETag, out1.headers.ETag);
    assert.equal(JSON.parse(out3.body.toString("utf8")).busy, true);
  });

  test("sendConditionalPrivateAttachment returns 304 on ETag hit while preserving private no-store/CSP headers", () => {
    const bytes = Buffer.alloc(64 * 1024, 0x5a);
    const r1 = fakeRes();
    sendConditionalPrivateAttachment({ method: "GET", headers: {} } as IncomingMessage, r1.res, {
      mime: "image/png",
      bytes,
      cacheId: "att_001",
    });
    const out1 = r1.read();
    assert.equal(out1.status, 200);
    assert.equal(out1.headers["Cache-Control"], "private, no-store");
    assert.equal(out1.headers["X-Content-Type-Options"], "nosniff");
    assert.ok(String(out1.headers["Content-Security-Policy"]).includes("default-src 'none'"));

    const r2 = fakeRes();
    sendConditionalPrivateAttachment(
      { method: "GET", headers: { "if-none-match": `W/${out1.headers.ETag}` } } as IncomingMessage,
      r2.res,
      { mime: "image/png", bytes, cacheId: "att_001" },
    );
    const out2 = r2.read();
    assert.equal(out2.status, 304);
    assert.equal(out2.body.byteLength, 0);
    assert.equal(out2.headers["Cache-Control"], "private, no-store");
    assert.equal(matchesIfNoneMatch(`"other", ${computeContentEtag("abc")}`, computeContentEtag("abc")), true);
  });
});
