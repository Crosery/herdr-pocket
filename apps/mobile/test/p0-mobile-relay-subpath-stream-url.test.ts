/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.11` Round-3):
 * Verifies Mobile `requestMobileRelayMediaStreamSession` preserves reverse-proxy subpaths
 * (`/pocket/v1/portal-fs/stream/...`), rejects cross-origin/unsafe stream URLs, and never
 * leaks the caller's Bearer token.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { requestMobileRelayMediaStreamSession } from "../src/lib/videoAttachments.ts";

test("P0 Mobile: requestMobileRelayMediaStreamSession preserves /pocket subpath without double-prefixing and rejects unsafe/cross-origin streamUrl", async () => {
    const token = "hp_mobile_secret_token_never_leak_999";
    const streamPath = "/v1/portal-fs/stream/opaque_mobile_tok_12345/clip.mp4";
    const seenUrls: string[] = [];

    const res = await requestMobileRelayMediaStreamSession({
      server: "https://pocket.example.com/pocket/",
      token,
      deviceId: "dev-host-1",
      path: "/workspace/demo/clip.mp4",
      fetchFn: async (input) => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ streamUrl: streamPath, size: 1024, mime: "video/mp4" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    assert.equal(seenUrls[0], "https://pocket.example.com/pocket/v1/portal-fs/stream-session");
    assert.equal(res.status, "ok");
    if (res.status === "ok") {
      assert.equal(res.session.streamUrl, `https://pocket.example.com/pocket${streamPath}`);
      assert.equal(res.session.streamUrl.includes(token), false);
    }

    const crossOrigin = await requestMobileRelayMediaStreamSession({
      server: "https://pocket.example.com/pocket",
      token,
      deviceId: "dev-host-1",
      path: "/workspace/demo/clip.mp4",
      fetchFn: async () =>
        new Response(JSON.stringify({ streamUrl: "https://evil.example.com/v1/portal-fs/stream/tok/clip.mp4" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.equal(crossOrigin.status, "error");
});
