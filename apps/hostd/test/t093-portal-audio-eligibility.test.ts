import assert from "node:assert/strict";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { CdpBrowserPool, CdpSession, MUTE_MEDIA_SCRIPT } from "../src/portal/cdpBrowser.ts";

const BLANK = "about:blank";
const MUTING = ["Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"];

// Only the browser process is simulated. Real page sockets exercise connect(), script
// installation and ordered CDP events, with no browser, user pages or external network.
async function fixture(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    for (const socket of server.clients) socket.terminate();
    server.close(() => resolve());
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const host = address.address + ":" + address.port;
  const pages = new Map<string, { socket: WebSocket; muting: string[] }>();
  const settings = {
    info: {} as Record<string, unknown>,
    networkAvailable: true,
    infoAvailable: true,
    onNetwork: () => {},
  };
  server.on("connection", (socket, request) => {
    const targetId = request.url?.split("/").at(-1);
    assert.ok(targetId);
    const muting: string[] = [];
    pages.set(targetId, { socket, muting });
    socket.on("message", (raw) => {
      const { id, method, params } = JSON.parse(String(raw));
      if (params.source === MUTE_MEDIA_SCRIPT || params.expression === MUTE_MEDIA_SCRIPT) muting.push(method);
      if (method === "Network.enable") {
        settings.onNetwork();
        if (!settings.networkAvailable) {
          socket.send(JSON.stringify({ id, error: { message: "Network unavailable" } }));
          return;
        }
      }
      socket.send(JSON.stringify({ id, result: {} }));
    });
  });

  const pool = new CdpBrowserPool(tmpdir(), { persistentProfile: true });
  const proc = { pid: process.pid, killed: false, exitCode: null, signalCode: null, spawnargs: ["--mute-audio"] };
  const browserWs = { readyState: WebSocket.OPEN, url: "ws://" + host + "/devtools/browser/fixture" };
  const created: string[] = [];
  const inspected: string[] = [];
  Object.assign(pool, {
    browserProc: proc,
    browserHost: host,
    browserWs,
    hasExplicitChromeOverride: () => true,
    ensureSharedBrowser: async () => {},
    scheduleStandbyRefill: () => {},
    resolvePageWsUrl: async (id: string) => "ws://" + host + "/devtools/page/" + id,
    browserCdpRaw: async (method: string, { targetId }: { targetId: string }) => {
      if (method === "Target.createTarget") {
        const id = "page-" + created.length;
        created.push(id);
        return { targetId: id };
      }
      if (method === "Target.getTargetInfo") {
        inspected.push(targetId);
        if (!settings.infoAvailable) throw new Error("Target inspection unavailable");
        return { targetInfo: { targetId, type: "page", url: BLANK, attached: false, ...settings.info } };
      }
      return {};
    },
  });
  const open = async (portal: string, requested = true, browserContextId?: string) => {
    const result = await pool.open(portal, BLANK, {
      ...(requested ? { viewerAudioCandidate: true } : {}),
      fastOpen: true,
      browserContextId,
    });
    const session = pool.get(portal);
    const page = pages.get(result.targetId);
    assert.ok(session && page);
    return { result, session, ...page, current: () => pool.isExclusiveAudioTarget(portal, session) };
  };
  return { pool, open, proc, browserWs, settings, inspected, created };
}

test("only fresh opt-in pages skip both media scripts; standby and subsequent navigation never upgrade", async (t) => {
  const { pool, open, inspected, created } = await fixture(t);
  await pool.warmupStandbyPage();
  const fresh = await open("fresh");
  assert.equal(fresh.result.audioCandidate, true);
  assert.equal(fresh.current(), true);
  assert.deepEqual(fresh.muting, []);
  assert.notEqual(fresh.result.targetId, created[0]);
  const standby = await open("standby", false);
  assert.equal(standby.result.targetId, created[0]);
  const ordinary = await open("ordinary", false);
  for (const page of [standby, ordinary, await open("standby"), await open("ordinary")]) {
    assert.equal(page.current(), false);
    assert.equal(page.result.audioCandidate, undefined);
    assert.deepEqual(page.muting, MUTING);
  }
  assert.deepEqual(inspected, [fresh.result.targetId]);
  assert.equal((await open("fresh")).result.audioCandidate, undefined);
  assert.equal(fresh.current(), false);
});

test("pre-attached, non-top-level, reused, mismatched and unverifiable targets stay muted", async (t) => {
  const { settings, open } = await fixture(t);
  for (const [index, info] of [
    { attached: true }, { attached: undefined }, { type: "iframe" }, { openerId: "popup" },
    { openerFrameId: "frame" }, { parentFrameId: "frame" }, { subtype: "prerender" },
    { targetId: "other" }, { url: "https://pocket.example.com" }, { browserContextId: "other" },
  ].entries()) {
    settings.info = info;
    const page = await open("rejected-" + index, true, "browserContextId" in info ? "private" : undefined);
    assert.equal(page.result.audioCandidate, undefined);
    assert.equal(page.current(), false);
    assert.deepEqual(page.muting, MUTING);
  }
  settings.info = { browserContextId: "private" };
  assert.equal((await open("matching", true, "private")).current(), true);
  settings.infoAvailable = false;
  assert.deepEqual((await open("no-inspection")).muting, MUTING);
  settings.infoAvailable = true;
  settings.networkAvailable = false;
  const unsupported = await open("no-network");
  assert.deepEqual(unsupported.muting, MUTING);
  assert.equal(unsupported.result.audioCandidate, undefined);
});

test("external browser, missing process mute and connection fallback never confer eligibility", async (t) => {
  const { pool, open, proc, inspected, browserWs } = await fixture(t);
  proc.spawnargs = [];
  const unmuted = await open("unmuted");
  assert.equal(unmuted.result.audioCandidate, undefined);
  assert.deepEqual(unmuted.muting, []); // preserve the original launch policy
  proc.spawnargs.push("--mute-audio");
  Object.assign(pool, { attachedExternalCef: true });
  assert.equal((await open("external")).current(), false);
  Object.assign(pool, { attachedExternalCef: false, browserWs: { ...browserWs, url: "ws://pocket.example.com" } });
  assert.equal((await open("wrong-host")).current(), false);
  assert.deepEqual(inspected, []);
  Object.assign(pool, { browserWs });
  const original = CdpSession.prototype.connect;
  let rejected = false;
  t.mock.method(CdpSession.prototype, "connect", async function (this: CdpSession, ...args: Parameters<typeof original>) {
    if (!rejected) {
      rejected = true;
      throw new Error("direct socket rejected");
    }
    return original.apply(this, args);
  });
  const fallback = await open("fallback");
  assert.equal(fallback.result.audioCandidate, undefined);
  assert.deepEqual(fallback.muting, MUTING);
});

test("same-target sharing permanently revokes only that page; process and channel replacement revoke ownership", async (t) => {
  const { pool, open, proc, browserWs } = await fixture(t);
  const first = await open("first");
  const second = await open("second");
  assert.equal(first.current(), true);
  assert.equal(second.current(), true);
  assert.equal(pool.isExclusiveAudioTarget("first", second.session), false);
  assert.equal(await pool.attachExistingTarget("alias", first.result.targetId), first.session);
  assert.equal(first.current(), false);
  pool.close("alias");
  assert.equal(first.current(), false);
  assert.equal(second.current(), true);
  Object.assign(pool, { browserProc: { ...proc } });
  assert.equal(second.current(), false);
  Object.assign(pool, { browserProc: proc });
  assert.equal(second.current(), false);
  const third = await open("third");
  assert.equal(third.current(), true);
  Object.assign(pool, { browserWs: { ...browserWs } });
  assert.equal(third.current(), false);
  Object.assign(pool, { browserWs });
  assert.equal(third.current(), false);
  const fourth = await open("fourth");
  pool.close("fourth");
  assert.equal(fourth.current(), false);
});

test("process switch while attaching restores both scripts before navigation", async (t) => {
  const { settings, pool, proc, open } = await fixture(t);
  settings.onNetwork = () => { Object.assign(pool, { browserProc: { ...proc } }); };
  const page = await open("interrupted");
  assert.equal(page.result.audioCandidate, undefined);
  assert.deepEqual(page.muting, MUTING);
});

test("only cross-origin or malformed live Media redirects permanently revoke a candidate", async (t) => {
  const { open } = await fixture(t);
  const same = "https://pocket.example.com/media";
  const other = "https://media.example.com/media";
  for (const destination of [other, "invalid"]) {
    const page = await open(destination === other ? "redirect" : "malformed");
    const redirect = async (type: string, url: string) => {
      page.socket.send(JSON.stringify({
        method: "Network.requestWillBeSent",
        params: { requestId: type, type, redirectResponse: { url: same }, request: { url } },
      }));
      await page.session.rawCdp("Page.getFrameTree"); // ordered socket barrier
    };
    await redirect("Image", other);
    await redirect("Media", same + "/next");
    assert.equal(page.current(), true);
    await redirect("Media", destination);
    assert.equal(page.current(), false);
    await redirect("Media", same);
    assert.equal(page.current(), false);
  }
});
