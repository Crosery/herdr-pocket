import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BrowserPluginError,
  getBrowserStatus,
  isAiBrowserEnabled,
  runBrowserAct,
  shutdownBrowserPluginCdp,
} from "../src/browserPlugin.ts";
import { normalizeWorktreeBranch } from "../src/create.ts";

test("AI browser plugin stays disabled by default with zero backend connections", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-browser-off-"));
  const cfgPath = join(dir, "config.json");
  try {
    writeFileSync(cfgPath, JSON.stringify({}), "utf8");
    assert.equal(isAiBrowserEnabled({ configPath: cfgPath }), false);

    const status = await getBrowserStatus({ configPath: cfgPath });
    assert.deepEqual(status, { enabled: false, backend: "none", spaces: [] });

    await assert.rejects(
      () => runBrowserAct({ op: "snapshot" }, { configPath: cfgPath }),
      (err: unknown) => err instanceof BrowserPluginError && err.code === "unsupported",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await shutdownBrowserPluginCdp();
  }
});

test("AI browser plugin forwards Bearer-authenticated status and act calls to local bridge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-browser-on-"));
  const bridgePath = join(dir, "browser-bridge.json");
  const expectedToken = "secret-bridge-token-test";
  const seenAuth: string[] = [];
  let postedBody: Record<string, unknown> = {};

  const srv = createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/browser/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          enabled: true,
          backend: "desktop",
          activeSpaceId: "sp-work",
          spaces: [
            {
              id: "sp-work",
              name: "工作空间",
              kind: "user",
              ownership: "user",
              activePage: "p1",
              pages: [{ label: "p1", title: "Example", url: "https://example.com", active: true }],
            },
          ],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/browser/act") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        postedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            spaceId: "sp-work",
            page: "p1",
            url: "https://example.com",
            title: "Example",
            ownership: "agentWorking",
            snapshot: "@e1 button Submit",
          }),
        );
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const port = (srv.address() as AddressInfo).port;
    writeFileSync(bridgePath, JSON.stringify({ port, token: expectedToken }), "utf8");

    const status = await getBrowserStatus({ enabledOverride: true, bridgePath });
    assert.equal(status.enabled, true);
    assert.equal(status.backend, "desktop");
    assert.equal(status.activeSpaceId, "sp-work");
    assert.equal(status.spaces[0]?.pages[0]?.url, "https://example.com");

    const actRes = await runBrowserAct(
      { spaceId: "sp-work", op: "snapshot", label: "Inspect page" },
      { enabledOverride: true, bridgePath },
    );
    assert.equal(actRes.ok, true);
    assert.equal(actRes.ownership, "agentWorking");
    assert.equal(actRes.snapshot, "@e1 button Submit");
    assert.deepEqual(seenAuth, [`Bearer ${expectedToken}`, `Bearer ${expectedToken}`]);
    assert.equal(postedBody?.op, "snapshot");
    assert.equal(postedBody?.spaceId, "sp-work");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    await shutdownBrowserPluginCdp();
  }
});

test("normalizeWorktreeBranch validates safe git branch names", () => {
  assert.equal(normalizeWorktreeBranch("  feat/login-ui "), "feat/login-ui");
  assert.equal(normalizeWorktreeBranch("fix_1.2"), "fix_1.2");

  for (const invalid of ["", "  ", "../escape", "--option", "feat.lock", "a//b", "foo@{1}", "has space"]) {
    assert.throws(() => normalizeWorktreeBranch(invalid), /Git 分支名称格式不对/);
  }
});

test("HTTP bridge strips previewDataUrl on status responses even if upstream bridge includes one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hp-browser-preview-strip-"));
  const bridgePath = join(dir, "browser-bridge.json");
  const token = "strip-preview-token";
  const srv = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        enabled: true,
        backend: "cdp",
        spaces: [
          {
            id: "ai-1",
            name: "Private Tab",
            kind: "user",
            ownership: "user",
            profileId: "default",
            profileLabel: "Pocket 持久",
            revision: 3,
            previewDataUrl: "data:image/jpeg;base64,SECRET_SCREENSHOT_BYTES",
            pages: [{ label: "p1", title: "Bank", url: "https://example.com/bank", origin: "https://example.com", documentGeneration: 2, active: true }],
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  try {
    const port = (srv.address() as AddressInfo).port;
    writeFileSync(bridgePath, JSON.stringify({ port, token, kind: "hostd" }), "utf8");
    const status = await getBrowserStatus({ enabledOverride: true, bridgePath });
    assert.equal(status.spaces.length, 1);
    assert.equal(status.spaces[0]?.previewDataUrl, undefined);
    assert.equal(status.spaces[0]?.profileId, "default");
    assert.equal(status.spaces[0]?.revision, 3);
    assert.equal(status.spaces[0]?.pages[0]?.origin, "https://example.com");
    assert.equal(status.spaces[0]?.pages[0]?.documentGeneration, 2);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    await shutdownBrowserPluginCdp();
  }
});

test("discoverRunningCefCdpEndpoint verifies Bearer auth and returns live CEF CDP endpoint", async () => {
  const { discoverRunningCefCdpEndpoint } = await import("../src/portal/cdpBrowser.ts");
  const dir = mkdtempSync(join(tmpdir(), "hp-cef-bridge-test-"));
  const bridgePath = join(dir, "cef-bridge.json");
  const token = "cef-test-token-987654";
  const srv = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          cefVersion: "158.0.6",
          cdpPort: 59991,
          cdpWsUrl: "ws://127.0.0.1:59991/devtools/browser/test-id",
          profileDir: "/tmp/cef-profile",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as { port: number }).port;
  try {
    writeFileSync(
      bridgePath,
      JSON.stringify({
        controlPort: port,
        cdpPort: 59991,
        cdpWsUrl: "ws://127.0.0.1:59991/devtools/browser/test-id",
        token,
      }),
    );
    const found = await discoverRunningCefCdpEndpoint(bridgePath);
    assert.ok(found, "should discover healthy CEF bridge");
    assert.equal(found.wsEndpoint, "ws://127.0.0.1:59991/devtools/browser/test-id");
    assert.equal(found.cdpPort, 59991);
    assert.equal(found.cefVersion, "158.0.6");

    writeFileSync(bridgePath, JSON.stringify({ controlPort: port, cdpPort: 59991, token: "wrong-token" }));
    assert.equal(await discoverRunningCefCdpEndpoint(bridgePath), null, "must reject invalid token");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pickOwnCefTab returns the space's own tab, never a popup window the page opened", async () => {
  const { pickOwnCefTab } = await import("../src/portal/cdpBrowser.ts");
  const popup = { tabId: "space-1-popup-3", spaceId: "space-1", openerTabId: "space-1" };
  const tabs = [
    popup,
    { tabId: "space-1", spaceId: "space-1", targetId: "T1" },
    { tabId: "other", spaceId: "space-2" },
  ];
  assert.equal(pickOwnCefTab(tabs, "space-1")?.tabId, "space-1");
  assert.equal(pickOwnCefTab([popup], "space-1"), null, "a lone popup is not the space's tab");
  assert.equal(pickOwnCefTab(tabs, "space-2")?.tabId, "other", "falls back to any own tab of the space");
});

test("shared CEF tab of an AI page is named after the page and filed under its browser space", async (t) => {
  const { CdpBrowserPool } = await import("../src/portal/cdpBrowser.ts");
  const created: Array<Record<string, unknown>> = [];
  const tabs: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer tok") {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET" && req.url === "/v1/tabs") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tabs }));
      return;
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      created.push(parsed);
      const tab = { tabId: parsed.tabId, spaceId: parsed.spaceId, targetId: "T-1" };
      tabs.push(tab);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tab }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const root = mkdtempSync(join(tmpdir(), "hp-cef-share-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pool = new CdpBrowserPool(root);
  const internals = pool as unknown as {
    cefControl: { controlPort: number; token: string } | null;
    ensureSharedCefTabTarget(portalId: string, url: string, ephemeral: boolean, ownerSpaceId?: string): Promise<{ tabId: string; targetId: string; reused: boolean } | null>;
  };
  internals.cefControl = { controlPort: (server.address() as AddressInfo).port, token: "tok" };

  const first = await internals.ensureSharedCefTabTarget("ai-ai-7-p1", "https://example.com/", false, "ai-7");
  assert.deepEqual(first, { tabId: "ai-ai-7-p1", targetId: "T-1", reused: false });
  assert.equal(created[0]?.tabId, "ai-ai-7-p1");
  assert.equal(created[0]?.spaceId, "ai-7");

  const again = await internals.ensureSharedCefTabTarget("ai-ai-7-p1", "https://example.com/", false, "ai-7");
  assert.equal(again?.reused, true, "the same page reuses its tab");
  assert.equal(created.length, 1);
});
