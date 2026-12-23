/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.11` Round-3):
 * Verifies `resolveRelaySubpathUrl` preserves reverse-proxy subpaths across single-
 * and multi-segment mounts, prevents double-prefixing, accepts same-origin absolute
 * URLs, and strictly rejects cross-origin, protocol-relative, and dangerous schemes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveRelaySubpathUrl } from "../src/index.ts";

describe("P0 Protocol: resolveRelaySubpathUrl reverse-proxy subpath preservation & origin guard", () => {
  test("preserves single-segment, trailing-slash, root, and multi-segment subpaths without double-prefixing", () => {
    const streamPath = "/v1/portal-fs/stream/tok_abc123/audio.wav";

    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/pocket", streamPath),
      "https://pocket.example.com/pocket/v1/portal-fs/stream/tok_abc123/audio.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/pocket/", streamPath),
      "https://pocket.example.com/pocket/v1/portal-fs/stream/tok_abc123/audio.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com", streamPath),
      "https://pocket.example.com/v1/portal-fs/stream/tok_abc123/audio.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/a/b", streamPath),
      "https://pocket.example.com/a/b/v1/portal-fs/stream/tok_abc123/audio.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/a/b/", "/search?q=test#top"),
      "https://pocket.example.com/a/b/search?q=test#top",
    );

    // Avoids double-prefixing when pathOrUrl already carries the base subpath
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/pocket", "/pocket/v1/portal-fs/stream/tok_abc123/audio.wav"),
      "https://pocket.example.com/pocket/v1/portal-fs/stream/tok_abc123/audio.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/a/b/", "/a/b/v1/portal-fs/stream/tok/clip.mp4"),
      "https://pocket.example.com/a/b/v1/portal-fs/stream/tok/clip.mp4",
    );

    // Partial segment name overlap ("/pocket-v2/...") is NOT treated as already prefixed
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/pocket", "/pocket-v2/v1/test"),
      "https://pocket.example.com/pocket/pocket-v2/v1/test",
    );

    // Relative path without leading slash stays under subpath
    assert.equal(
      resolveRelaySubpathUrl("https://pocket.example.com/pocket", "v1/portal-fs/stream/tok/a.wav"),
      "https://pocket.example.com/pocket/v1/portal-fs/stream/tok/a.wav",
    );
  });

  test("accepts valid same-origin absolute URLs and strictly rejects cross-origin, protocol-relative, and dangerous schemes", () => {
    assert.equal(
      resolveRelaySubpathUrl(
        "https://pocket.example.com/pocket",
        "https://pocket.example.com/pocket/v1/portal-fs/stream/tok/a.wav",
      ),
      "https://pocket.example.com/pocket/v1/portal-fs/stream/tok/a.wav",
    );
    assert.equal(
      resolveRelaySubpathUrl(
        "https://pocket.example.com",
        "https://pocket.example.com/v1/portal-fs/stream/tok/a.wav?x=1",
      ),
      "https://pocket.example.com/v1/portal-fs/stream/tok/a.wav?x=1",
    );

    const rejectedTargets = [
      "",
      "   ",
      "https://evil.example.com/v1/portal-fs/stream/tok/a.wav",
      "http://pocket.example.com/pocket/v1/portal-fs/stream/tok/a.wav", // scheme mismatch = cross-origin
      "https://pocket.example.com:8443/pocket/v1/portal-fs/stream/tok/a.wav", // port mismatch = cross-origin
      "//evil.example.com/v1/portal-fs/stream/tok/a.wav",
      "//pocket.example.com/pocket/v1/portal-fs/stream/tok/a.wav",
      "/\\evil.example.com/v1/x",
      "\\evil.example.com/v1/x",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<h1>xss</h1>",
      "file:///etc/passwd",
      "https://user:pass@pocket.example.com/pocket/v1/x",
      "../outside-subpath",
    ];
    for (const bad of rejectedTargets) {
      assert.equal(
        resolveRelaySubpathUrl("https://pocket.example.com/pocket", bad),
        null,
        `Expected null for target ${JSON.stringify(bad)}`,
      );
    }

    // Malformed / non-HTTP base URLs also return null
    assert.equal(resolveRelaySubpathUrl("", "/v1/x"), null);
    assert.equal(resolveRelaySubpathUrl("not-a-url", "/v1/x"), null);
    assert.equal(resolveRelaySubpathUrl("file:///tmp", "/v1/x"), null);
    assert.equal(resolveRelaySubpathUrl("https://user:pass@pocket.example.com/pocket", "/v1/x"), null);
  });
});
