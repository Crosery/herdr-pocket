import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function fixture(t: TestContext, autoUpgrade = false) {
  const root = mkdtempSync(join(tmpdir(), "pocket-upstream-order-"));
  const cachePath = join(root, "upstream.json");
  const host = new Host({
    config: { deviceId: "fixture", name: "host", token: "fixture", server: "http://127.0.0.1" },
    autoStartUniflo: false,
    autoUpgrade,
    log() {},
  });
  t.after(() => {
    host.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const snapshot = async () => ({
    tools: (await host.callLocal("host.info", {})).tools!,
    cache: JSON.parse(readFileSync(cachePath, "utf8")),
  });
  return { host, cachePath, snapshot };
}

test("a delayed disk check cannot undo a newer live Uniflo acknowledgement or overwrite upstream.json", async (t) => {
  const { host, cachePath, snapshot } = fixture(t);
  let live = "1.0.0";
  const disk = "1.1.0";
  const http = createServer((req, res) => {
    assert.equal(req.url, "/v1/health");
    res.end(JSON.stringify({ ok: true, version: live }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  const { port } = http.address() as { port: number };
  host.uniflo = new UnifloAdapter(`http://127.0.0.1:${port}`);
  host.sources.push("uniflo");
  (host as unknown as { toolVersions: { uniflo: string } }).toolVersions = { uniflo: live };
  const entered = gate(),
    release = gate();
  const check = (hold: boolean) =>
    host.checkUpstream({
      cachePath,
      appVersion: async () => undefined,
      // Deliberately make the earlier request appear to come from the future.
      now: () => (hold ? Date.UTC(2030, 0) : Date.UTC(2029, 0)),
      runCheck: async () => {
        if (hold) {
          entered.open();
          await release.wait;
        }
        return { code: 0, stdout: JSON.stringify({ method: "binary", current: disk, latest: disk }) };
      },
    });
  const first = check(true);
  await entered.wait;
  live = disk;
  await check(false);
  const good = await snapshot();
  assert.equal(good.tools.uniflo, disk);
  assert.equal(good.tools.guard?.staged.uniflo, undefined);
  assert.equal(good.cache.have.uniflo, disk);
  release.open();
  await first;
  assert.deepEqual(await snapshot(), good);
  // A real subsequent downgrade must still be visible. Semver is not a sequence number.
  live = "1.0.0";
  await check(false);
  assert.equal((await snapshot()).tools.guard?.staged.uniflo, disk);
});

test("late local hc and app probes cannot publish versions or trigger an obsolete scheduled installation", async (t) => {
  const { host, cachePath, snapshot } = fixture(t, true);
  const entered = gate(),
    release = gate();
  const refresh = host.checkUpstream.bind(host);
  let runs = 0,
    installs = 0;
  host.hc.version = "1.0.0";
  host.hc.hello = async () => ({ version: runs === 1 ? "1.0.0" : "1.1.0", generation: 1 });
  host.toolUpdater.scheduleAutomatic = async () => {
    installs++;
  };
  host.checkUpstream = () => {
    const stale = ++runs === 1;
    return refresh({
      cachePath,
      appVersion: async () => {
        if (stale) {
          entered.open();
          await release.wait;
        }
        return stale ? "1.0.0" : "1.1.0";
      },
      fetchText: async () => JSON.stringify({ version: stale ? "2.0.0" : "1.2.0", generation: 1 }),
    });
  };
  const scheduled = host.checkAndInstallUpstream();
  await entered.wait;
  await host.checkUpstream();
  const good = await snapshot();
  release.open();
  await scheduled;
  assert.deepEqual(await snapshot(), good);
  assert.equal(good.tools.hc, "1.1.0");
  assert.equal(good.tools.app, "1.1.0");
  assert.equal(installs, 0);
});

test("a relay release received while checking tools survives in host.info and the committed cache", async (t) => {
  const { host, cachePath, snapshot } = fixture(t);
  const entered = gate(),
    release = gate();
  const check = host.checkUpstream({
    cachePath,
    appVersion: async () => "1.0.0",
    fetchText: async () => {
      entered.open();
      await release.wait;
      return JSON.stringify({ version: "1.1.0" });
    },
  });
  await entered.wait;
  host.recordRelayRelease("99.1.0");
  release.open();
  await check;
  const current = await snapshot();
  assert.equal(current.tools.latest?.hostd, "99.1.0");
  assert.equal(current.cache.latest.hostd, "99.1.0");
});
