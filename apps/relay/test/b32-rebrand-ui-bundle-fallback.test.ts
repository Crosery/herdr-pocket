import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ReleaseCache } from "../src/releases.ts";

describe("b32 relay ReleaseCache dual-prefix UI bundle sync", () => {
  test("syncUiBundleForVersion tries atmamis-*.tar.gz first and falls back to legacy herdr-pocket-*.tar.gz", async () => {
    const work = mkdtempSync(join(tmpdir(), "atmamis-relay-ui-sync-"));
    const stage = join(work, "bundle-root");
    mkdirSync(join(stage, "apps/relay/src/web/dist"), { recursive: true });
    mkdirSync(join(stage, "apps/relay/src/admin/dist"), { recursive: true });
    writeFileSync(join(stage, "apps/relay/src/web/dist/index.html"), "<!doctype html><title>Atmamis</title>");
    writeFileSync(join(stage, "apps/relay/src/admin/dist/index.html"), "<!doctype html><title>Atmamis Admin</title>");
    const tgzPath = join(work, "bundle.tar.gz");
    const tr = spawnSync("tar", ["-czf", tgzPath, "-C", work, "bundle-root"], { encoding: "utf8" });
    assert.equal(tr.status, 0, tr.stderr);
    const tgzBytes = readFileSync(tgzPath);
    const tgzSha = createHash("sha256").update(tgzBytes).digest("hex");

    const requestedUrls: string[] = [];
    let serveOnlyLegacy = true;
    const srv = createServer((req, res) => {
      requestedUrls.push(req.url ?? "");
      if (serveOnlyLegacy && req.url === "/v0.3.46/SHA256SUMS") {
        res.statusCode = 200;
        res.end(`${tgzSha}  herdr-pocket-0.3.46.tar.gz\n`);
        return;
      }
      if (serveOnlyLegacy && req.url === "/v0.3.46/herdr-pocket-0.3.46.tar.gz") {
        res.statusCode = 200;
        res.end(tgzBytes);
        return;
      }
      if (!serveOnlyLegacy && req.url === "/v0.3.47/SHA256SUMS") {
        res.statusCode = 200;
        res.end(`${tgzSha}  atmamis-0.3.47.tar.gz\n`);
        return;
      }
      if (!serveOnlyLegacy && req.url === "/v0.3.47/atmamis-0.3.47.tar.gz") {
        res.statusCode = 200;
        res.end(tgzBytes);
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
      const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      const cache = new ReleaseCache({
        dbPath: join(work, "relay.db"),
        cacheDir: join(work, "cache"),
        upstreamBases: [base],
        serverVersion: "0.3.45",
      });

      // 1) Legacy-only release: SHA256SUMS only has herdr-pocket-0.3.46.tar.gz -> falls back cleanly
      const okLegacy = await cache.syncUiBundleForVersion("0.3.46");
      assert.equal(okLegacy, true);
      assert.ok(requestedUrls.includes("/v0.3.46/SHA256SUMS"));
      assert.ok(requestedUrls.includes("/v0.3.46/herdr-pocket-0.3.46.tar.gz"));

      // 2) Canonical atmamis-only release: succeeds on first try without hitting legacy name
      serveOnlyLegacy = false;
      requestedUrls.length = 0;
      const okNew = await cache.syncUiBundleForVersion("0.3.47");
      assert.equal(okNew, true);
      assert.ok(requestedUrls.includes("/v0.3.47/atmamis-0.3.47.tar.gz"));
      assert.ok(!requestedUrls.includes("/v0.3.47/herdr-pocket-0.3.47.tar.gz"));
    } finally {
      await new Promise<void>((res) => srv.close(() => res()));
      rmSync(work, { recursive: true, force: true });
    }
  });

  test("ReleaseCache upstream GitHub API falls back from Crosery/atmamis (404) to Crosery/herdr-pocket (200)", async () => {
    const work = mkdtempSync(join(tmpdir(), "atmamis-relay-repo-fallback-"));
    const hits: string[] = [];
    const apiSrv = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/repos/Crosery/herdr-pocket/releases/latest") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ tag_name: "v0.3.47", draft: false, prerelease: false, body: "notes" }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    try {
      await new Promise<void>((res) => apiSrv.listen(0, "127.0.0.1", () => res()));
      const apiBase = `http://127.0.0.1:${(apiSrv.address() as { port: number }).port}`;
      const cache = new ReleaseCache({
        dbPath: join(work, "relay.db"),
        cacheDir: join(work, "cache"),
        upstreamBases: [`${apiBase}/missing`],
        githubApiBase: apiBase,
        serverVersion: "0.3.45",
      });
      const snap = await cache.checkLatestRelease(true, "stable");
      assert.equal(snap.latest, "0.3.47");
      assert.ok(hits.includes("/repos/Crosery/atmamis/releases/latest"));
      assert.ok(hits.includes("/repos/Crosery/herdr-pocket/releases/latest"));
    } finally {
      await new Promise<void>((res) => apiSrv.close(() => res()));
      rmSync(work, { recursive: true, force: true });
    }
  });
});
