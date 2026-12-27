import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ASSISTANT_MEDIA_PREFIX, type AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  clearAssistantAttachmentBlobCache as clear,
  evictAssistantAttachmentBlobUrl as evict,
  getAssistantAttachmentCacheEpoch as epoch,
  getCachedAssistantAttachmentUrl as peek,
  loadAssistantAttachmentBlobUrl as load,
} from "../src/lib/assistantAttachmentCache";

// Exercise the cache itself: no relay-link lifecycle hooks can mask a broken guard.
// Identical SVG bytes deliberately yield the same data URI across credentials.
const server = "https://pocket.example.com";
const payload = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const id = "med_same_asset";
const image: AssistantItemAttachment = {
  id, kind: "svg", name: "preview.svg", mime: "image/svg+xml",
  size: Buffer.byteLength(payload), url: ASSISTANT_MEDIA_PREFIX + "/" + id,
};
const target = new URL(image.url!, server).href;
const dataUri = "data:image/svg+xml;base64," + Buffer.from(payload).toString("base64");

function preview({ redirected = false, url = target } = {}): Response {
  const response = new Response(payload, { headers: { "Content-Type": image.mime } });
  return Object.defineProperties(response, { redirected: { value: redirected }, url: { value: url } });
}

afterEach(() => clear());

test("a redirect back to the exact same media URL must be rejected before reading the body", async (t) => {
  const redirected = preview({ redirected: true });
  const responses = [redirected, preview({ url: server + "/outside" }), preview()];
  const stagedCount = responses.length;
  const request = t.mock.method(globalThis, "fetch", async () => responses.shift()!);
  assert.equal(await load(image, server, "viewer"), null);
  assert.equal(redirected.bodyUsed, false);
  assert.equal(peek(image, server), null);
  assert.equal(await load(image, server, "viewer"), null);
  assert.equal(await load(image, server, "viewer"), dataUri);
  assert.equal(request.mock.callCount(), stagedCount);
});

test("rotating or removing credentials directly cannot reuse the previous viewer's cached response", async (t) => {
  const original = "viewer-original";
  const replacement = "viewer-replacement";
  const observed: Array<string | null> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization");
    observed.push(auth);
    return auth ? preview() : new Response(null, { status: 401 });
  });
  assert.equal(await load(image, server, original), dataUri);
  const first = epoch();
  assert.equal(peek(image, server, replacement), null);
  assert.equal(peek(image, server, null), null);
  assert.equal(peek(image, server, original), dataUri);
  assert.equal(await load(image, server, replacement), dataUri);
  assert.ok(epoch() > first);
  const second = epoch();
  assert.equal(peek(image, server, original), null);
  assert.equal(await load(image, server, replacement), dataUri);
  assert.equal(epoch(), second);
  assert.equal(await load(image, server, null), null);
  assert.ok(epoch() > second);
  assert.equal(peek(image, server), null);
  assert.deepEqual(observed, ["Bearer " + original, "Bearer " + replacement, null]);
});

test("a late image error cannot evict identical content cached again in a later generation", async (t) => {
  t.mock.method(globalThis, "fetch", async () => preview());
  const oldEpoch = epoch();
  const url = await load(image, server, "viewer");
  assert.equal(url, dataUri);
  clear();
  assert.notEqual(epoch(), oldEpoch);
  assert.equal(await load(image, server, "viewer"), url);
  evict(image, server, { expectedUrl: url, expectedEpoch: oldEpoch });
  assert.equal(peek(image, server), url);
  evict(image, server, { expectedUrl: url, expectedEpoch: epoch() });
  assert.equal(peek(image, server), null);
});
