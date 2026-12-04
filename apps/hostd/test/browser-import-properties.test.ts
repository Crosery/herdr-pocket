import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { CdpSession } from "../src/portal/cdpBrowser.ts";

test("full cookie import counts distinct successful domains, preserves session scope and splits rejected batches", async () => {
  const pick = seeded(791);
  for (let i = 0; i < 32; i++) {
    const ctx = `context-${i}`,
      session = new CdpSession("portal", "target", "about:blank", ctx);
    const n = 180 + pick(100),
      stored: string[] = [];
    const cookies = Array.from({ length: n }, (_, j) => ({
      name: `entry${j}`,
      value: "example",
      domain: `s${pick(22)}.example.com`,
      expires: pick(5) === 0 ? 1 : 0,
    }));
    const accepted = cookies.filter((c) => !c.expires && Number(c.name.slice(5)) % 17 !== 0);
    // The in-memory browser commits a batch atomically. Never read an OS cookie store.
    Object.defineProperty(session, "cdp", {
      value: async (method: string, params: { browserContextId: string; cookies: typeof cookies }) => {
        assert.equal(method, "Storage.setCookies");
        assert.equal(params.browserContextId, ctx);
        if (params.cookies.some((c) => Number(c.name.slice(5)) % 17 === 0)) throw Error("example rejection");
        for (const c of params.cookies) {
          assert.equal(c.expires, undefined);
          stored.push(c.name);
        }
      },
    });
    const result = await session.setCookies(cookies);
    assert.deepEqual(result, {
      applied: accepted.length,
      rejected: cookies.filter((c) => !c.expires).length - accepted.length,
      domains: new Set(accepted.map((c) => c.domain)).size,
    });
    assert.deepEqual(
      stored,
      accepted.map((c) => c.name)
    );
  }
});
