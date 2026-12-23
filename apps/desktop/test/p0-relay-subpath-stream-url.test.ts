/**
 * Permanent P0 Regression Suite (`v0.3.46-beta.11` Round-3):
 * Verifies Desktop `requestDesktopRelayPortalStreamUrl` preserves reverse-proxy subpaths
 * (`/pocket/v1/portal-fs/stream/...`), rejects cross-origin/unsafe stream URLs, and never
 * leaks the caller's Bearer token in the returned URL.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { requestDesktopRelayPortalStreamUrl } from "../src/lib/portalClient.ts";

describe("P0 Desktop: requestDesktopRelayPortalStreamUrl reverse-proxy subpath & token safety", () => {
  test("preserves /pocket subpath for root-relative and already-prefixed streamUrl with zero Bearer token in URL", async () => {
    const bearerToken = "hp_desktop_secret_token_must_never_appear_in_url";
    const requestedUrls: string[] = [];
    const opaqueStreamPath = "/v1/portal-fs/stream/opaque_session_tok_98765/demo.wav";

    const mockFetch: typeof fetch = async (input, init) => {
      requestedUrls.push(String(input));
      assert.equal((init?.headers as Record<string, string>)?.Authorization, `Bearer ${bearerToken}`);
      return new Response(JSON.stringify({ streamUrl: opaqueStreamPath }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const resolved = await requestDesktopRelayPortalStreamUrl({
      server: "https://pocket.example.com/pocket",
      token: bearerToken,
      deviceId: "dev-host-1",
      path: "/workspace/demo/demo.wav",
      fetchFn: mockFetch,
    });

    assert.equal(requestedUrls[0], "https://pocket.example.com/pocket/v1/portal-fs/stream-session");
    assert.equal(resolved, `https://pocket.example.com/pocket${opaqueStreamPath}`);
    assert.equal(resolved?.includes(bearerToken), false, "Returned stream URL must NEVER contain Bearer token");

    // Trailing slash on server base URL + already-prefixed streamUrl must NOT double-prefix `/pocket/pocket/...`
    const prefixedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ streamUrl: `/pocket${opaqueStreamPath}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const resolvedPrefixed = await requestDesktopRelayPortalStreamUrl({
      server: "https://pocket.example.com/pocket/",
      token: bearerToken,
      deviceId: "dev-host-1",
      path: "/workspace/demo/demo.wav",
      fetchFn: prefixedFetch,
    });
    assert.equal(resolvedPrefixed, `https://pocket.example.com/pocket${opaqueStreamPath}`);
  });

  test("rejects cross-origin, protocol-relative, javascript:, and token-leaking streamUrl responses", async () => {
    const bearerToken = "hp_desktop_secret_token_reject_check";
    const badStreamUrls = [
      "https://evil.example.com/v1/portal-fs/stream/tok/demo.wav",
      "//evil.example.com/v1/portal-fs/stream/tok/demo.wav",
      "javascript:alert(1)",
      `/v1/portal-fs/stream/tok/demo.wav?token=${bearerToken}`,
    ];

    for (const bad of badStreamUrls) {
      const res = await requestDesktopRelayPortalStreamUrl({
        server: "https://pocket.example.com/pocket",
        token: bearerToken,
        deviceId: "dev-host-1",
        path: "/workspace/demo/demo.wav",
        fetchFn: async () =>
          new Response(JSON.stringify({ streamUrl: bad }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });
      assert.equal(res, null, `Must reject unsafe streamUrl: ${bad}`);
    }
  });
});
