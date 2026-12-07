import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { latestRelease, VERSION } from "../src/index.ts";

test("latestRelease() without explicit channel defaults to stable even when package VERSION is a prerelease", async () => {
  let hitLatest = 0;
  let hitList = 0;
  const server = createServer((req, res) => {
    const u = req.url ?? "";
    if (u === "/repos/acme/pocket/releases/latest") {
      hitLatest += 1;
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({ tag_name: "v0.3.11", draft: false, prerelease: false, assets: [] }),
      );
      return;
    }
    if (u.startsWith("/repos/acme/pocket/releases?per_page=")) {
      hitList += 1;
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify([
          { tag_name: "v0.3.12-beta.2", draft: false, prerelease: true, assets: [] },
          { tag_name: "v0.3.11", draft: false, prerelease: false, assets: [] },
        ]),
      );
      return;
    }
    res.writeHead(404).end();
  });

  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)),
  );
  const homeDir = mkdtempSync(join(tmpdir(), "hp-rel-default-"));
  const prevEnv = {
    HERDR_POCKET_API: process.env.HERDR_POCKET_API,
    HERDR_POCKET_REPO: process.env.HERDR_POCKET_REPO,
    HERDR_POCKET_HOME: process.env.HERDR_POCKET_HOME,
    HERDR_POCKET_UPDATE_CHANNEL: process.env.HERDR_POCKET_UPDATE_CHANNEL,
  };
  process.env.HERDR_POCKET_API = `http://127.0.0.1:${port}`;
  process.env.HERDR_POCKET_REPO = "acme/pocket";
  process.env.HERDR_POCKET_HOME = homeDir;
  delete process.env.HERDR_POCKET_UPDATE_CHANNEL;

  try {
    assert.ok(VERSION.length > 0);
    const rel = await latestRelease();
    assert.equal(rel.version, "0.3.11");
    assert.equal(rel.channel, "stable");
    assert.equal(hitLatest, 1);
    assert.equal(hitList, 0);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(homeDir, { recursive: true, force: true });
  }
});
