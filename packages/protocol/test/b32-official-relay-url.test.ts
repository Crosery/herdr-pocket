import assert from "node:assert/strict";
import test from "node:test";
import {
  OFFICIAL_RELAY_URL,
  isOfficialRelayConfigured,
  normalizeOfficialRelayUrl,
  readOfficialRelayUrl,
} from "../src/index.ts";

const GLOBAL_KEY = "__POCKET_OFFICIAL_RELAY_URL__";

function withInjectedRelay(value: unknown, fn: () => void) {
  const g = globalThis as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(g, GLOBAL_KEY);
  const prev = g[GLOBAL_KEY];
  if (value === undefined) {
    delete g[GLOBAL_KEY];
  } else {
    g[GLOBAL_KEY] = value;
  }
  try {
    fn();
  } finally {
    if (had) g[GLOBAL_KEY] = prev;
    else delete g[GLOBAL_KEY];
  }
}

test("uninjected official relay URL defaults to empty string and unconfigured", () => {
  assert.equal(OFFICIAL_RELAY_URL, "");
  withInjectedRelay(undefined, () => {
    assert.equal(readOfficialRelayUrl(), "");
    assert.equal(isOfficialRelayConfigured(), false);
  });
  withInjectedRelay("", () => {
    assert.equal(readOfficialRelayUrl(), "");
    assert.equal(isOfficialRelayConfigured(), false);
  });
});

test("normalizeOfficialRelayUrl rejects placeholder domains and invalid URLs", () => {
  const rejected = [
    "",
    "   ",
    null,
    undefined,
    "not-a-url",
    "ftp://relay.atmamis.app",
    "ws://relay.atmamis.app",
    "javascript:void(0)",
    "file:///etc/hosts",
    "http://relay.atmamis.app",
    "http://localhost.example.com:8787",
    "https://example.com",
    "https://pocket.example.com",
    "https://relay.example.com/",
    "https://example.com.",
    "https://example.org",
    "https://sub.example.org/relay",
    "https://example.net",
    "https://relay.example.net",
    "https://relay.example",
    "https://api.pocket.invalid",
    "https://staging.pocket.test",
    "https://placeholder.atmamis.app",
    "https://your-relay.atmamis.app",
    "https://your-domain.com",
    "https://changeme.atmamis.app",
    "https://todo.atmamis.app",
    "https://relay.local",
    "https://pocket.local",
    "https://0.0.0.0:8787",
    "https://relay",
    "https://user:pass@relay.atmamis.app",
    "https://relay.atmamis.app?invite=1",
    "https://relay.atmamis.app#frag",
    "https://relay.atmamis.app/p/MEOW-4821",
    "https://relay.atmamis.app/v1/auth/providers",
    "https://relay.atmamis.app/%2fadmin",
  ];

  for (const candidate of rejected) {
    assert.equal(
      normalizeOfficialRelayUrl(candidate as string | null | undefined),
      "",
      `expected rejection for ${JSON.stringify(candidate)}`,
    );
    assert.equal(
      isOfficialRelayConfigured(candidate as string | null | undefined),
      false,
      `expected unconfigured for ${JSON.stringify(candidate)}`,
    );
  }
});

test("normalizeOfficialRelayUrl accepts valid HTTPS URLs and loopback HTTP for dev", () => {
  assert.equal(normalizeOfficialRelayUrl("https://relay.atmamis.app"), "https://relay.atmamis.app");
  assert.equal(normalizeOfficialRelayUrl("https://relay.atmamis.app/"), "https://relay.atmamis.app");
  assert.equal(normalizeOfficialRelayUrl("  https://Relay.Atmamis.App/edge///  "), "https://relay.atmamis.app/edge");
  assert.equal(normalizeOfficialRelayUrl("https://relay.atmamis.app:8443/v2/"), "https://relay.atmamis.app:8443/v2");
  assert.equal(normalizeOfficialRelayUrl("http://localhost:8787/"), "http://localhost:8787");
  assert.equal(normalizeOfficialRelayUrl("http://127.0.0.1:8787///"), "http://127.0.0.1:8787");
  assert.equal(normalizeOfficialRelayUrl("http://[::1]:8787/"), "http://[::1]:8787");
  assert.equal(normalizeOfficialRelayUrl("https://localhost:8443/"), "https://localhost:8443");
  assert.equal(isOfficialRelayConfigured("https://relay.atmamis.app/"), true);
});

test("runtime global injection obeys normalization and placeholder rejection", () => {
  withInjectedRelay("https://cloud.atmamis.app///", () => {
    assert.equal(readOfficialRelayUrl(), "https://cloud.atmamis.app");
    assert.equal(isOfficialRelayConfigured(), true);
  });

  withInjectedRelay("https://pocket.example.com/", () => {
    assert.equal(readOfficialRelayUrl(), "");
    assert.equal(isOfficialRelayConfigured(), false);
  });

  withInjectedRelay("http://localhost:8787/", () => {
    assert.equal(readOfficialRelayUrl(), "http://localhost:8787");
    assert.equal(isOfficialRelayConfigured(), true);
  });
});
