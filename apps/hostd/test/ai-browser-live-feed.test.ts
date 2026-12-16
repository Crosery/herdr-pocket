import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AiBrowserEngine } from "../src/aiBrowserEngine.ts";
import { findChromiumBinary } from "../src/portal/cdpBrowser.ts";
import { PortalManager } from "../src/portal/index.ts";

const CARD_HEIGHT = 320;
const PAGE_STEP = CARD_HEIGHT * 3;
const AGENT = "__assistant__";
const cards = Array.from({ length: 64 }, (_, card) =>
  Array.from({ length: 3 }, (_, part) => `第${card + 1}条第${part + 1}段：${"有风的下午，我们沿着河边一直走到桥头。".repeat(14)}段落结束。`));

// One second of silent PCM, so a regression cannot produce audible output.
function silentWav(): Buffer {
  const sampleRate = 8000;
  const bytes = sampleRate * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF");
  wav.writeUInt32LE(bytes + 36, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(bytes, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

const feed = `<!doctype html><meta charset="utf-8"><title>阅读测试</title>
<style>body,p{margin:0;font:14px/20px sans-serif}article{height:${CARD_HEIGHT}px}button{position:fixed;top:8px;right:8px}</style>
<main>${cards.map((parts, i) => `<article><div data-testid="User-Name">作者${i + 1}</div>
  <div data-testid="tweetText">${parts.map(text => `<p>${text}</p>`).join("")}</div></article>`).join("")}</main>
<button onclick="this.textContent='已收藏';window.clicks=(window.clicks||0)+1">收藏</button>
<audio autoplay loop src="/silence.wav"></audio><video autoplay playsinline></video>
<iframe srcdoc="<audio autoplay></audio>"></iframe>`;

async function waitUntil(predicate: () => Promise<boolean>) {
  const deadline = performance.now() + 5000;
  while (!(await predicate())) {
    assert.ok(performance.now() < deadline, "timed out waiting for the browser state");
    await delay(25);
  }
}

test("local feed through the real browser and portal, without a shared profile", async t => {
  const bin = await findChromiumBinary(process.platform, process.env, { preferHeadlessShell: true });
  if (!bin) return t.skip("No local headless browser available");
  const oldBin = process.env.HERDR_POCKET_CHROME_BIN;
  const oldUnmute = process.env.HERDR_POCKET_BROWSER_UNMUTE;
  // An explicit binary prevents attachment to a running browser on this computer.
  process.env.HERDR_POCKET_CHROME_BIN = bin;
  delete process.env.HERDR_POCKET_BROWSER_UNMUTE;
  const dir = mkdtempSync(join(tmpdir(), "hp-feed-"));
  let releaseNavigation: (() => void) | undefined;
  const server = createServer((req, res) => {
    if (req.url === "/silence.wav") res.writeHead(200, { "content-type": "audio/wav" }).end(silentWav());
    else if (req.url === "/pending") releaseNavigation = () => res.end("<title>Second tab</title>");
    else res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(feed);
  });
  const closed: string[] = [];
  const portal = new PortalManager({
    hostId: () => "host-test", getAgents: () => [], getTerminals: () => new Map(),
    getFilesOptions: () => ({}), getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false, stateDir: dir,
    onPortalEvent: event => {
      if (event.kind === "portal_event" && event.action === "closed") closed.push(event.item.id);
    },
  });
  const engine = new AiBrowserEngine({ profileRoot: dir });
  portal.bindAiBrowserEngine(engine);
  const pool = engine.pool as unknown as { browserProc: ChildProcess | null };
  t.after(async () => {
    const child = pool.browserProc;
    const exited = child && child.exitCode == null && !child.signalCode ? once(child, "exit", { signal: AbortSignal.timeout(5000) }) : null;
    engine.shutdown();
    portal.stop();
    server.closeAllConnections();
    server.close();
    if (oldBin == null) delete process.env.HERDR_POCKET_CHROME_BIN;
    else process.env.HERDR_POCKET_CHROME_BIN = oldBin;
    if (oldUnmute == null) delete process.env.HERDR_POCKET_BROWSER_UNMUTE;
    else process.env.HERDR_POCKET_BROWSER_UNMUTE = oldUnmute;
    await exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/`;
  const timings: Record<string, number> = {};
  const measure = async <T>(name: string, fn: () => Promise<T>) => {
    const start = performance.now();
    const value = await fn();
    timings[name] = Number((performance.now() - start).toFixed(2));
    return value;
  };
  const opened = await measure("open", () => engine.act({
    op: "open", url, agentKey: AGENT, explicitCreate: true, viewport: { width: 1280, height: 820 },
  }));
  assert.ok(opened.ok, opened.note);
  const { spaceId } = opened;
  const portalId = `ptl-aib-${spaceId}`;
  const context = { spaceId, agentKey: AGENT };
  const session = engine.getActiveSession(spaceId);
  assert.ok(session);
  const first = await measure("snapshot", () => engine.act({ ...context, op: "snapshot" }));
  assert.ok(first.ok, first.note);
  const checkBody = (snapshot: string, start: number) => {
    const actual = snapshot.split("[Readable Content]\n")[1]?.split("\n\n")[0] ?? "";
    const expected = cards.slice(start, start + 3).map((parts, i) => `- 作者${start + i + 1} · ${parts.join(" ")}`).join("\n");
    const bodyChars = cards.slice(start, start + 3).map(parts => parts.join(" ")).join("").length;
    t.diagnostic(`cards ${start + 1}–${start + 3}: body=${bodyChars}, readable=${actual.length}/${expected.length}, snapshot=${snapshot.length}`);
    assert.equal(actual.length, expected.length);
    assert.equal(actual, expected);
    assert.match(snapshot, /@e\d+ \[button\] "收藏"/);
  };
  await t.test("a full visible post survives the default text budget", () => checkBody(first.snapshot!, 0));
  await t.test("another agent cannot read, move or click the assistant feed", async () => {
    assert.equal(portal.listPortals(AGENT)[0]?.id, portalId);
    assert.equal(portal.listPortals("host-test/hc:reader").length, 0);
    for (const op of ["snapshot", "scroll", "click"] as const) {
      const rejected = await engine.act({ op, spaceId, target: "button", agentKey: "host-test/hc:reader" });
      assert.equal(rejected.code, "SPACE_LEASE_CONFLICT");
      assert.equal(rejected.snapshot, undefined);
    }
    assert.deepEqual(await session.evalJson("[scrollY,window.clicks || 0]"), [0, 0]);
  });
  const scrolled = await measure("scrollAndSnapshot", () => engine.act({
    ...context, op: "scroll", deltaY: PAGE_STEP, snapshotAfter: true,
  }));
  assert.ok(scrolled.ok && scrolled.snapshot, scrolled.note);
  await t.test("a single wheel advances the viewport and returns fresh text", async () => {
    assert.equal(await session.evalJson("scrollY"), PAGE_STEP);
    assert.deepEqual(scrolled.value, { beforeY: 0, afterY: PAGE_STEP, moved: true });
    assert.ok(!scrolled.snapshot!.includes("第1条第1段"));
    checkBody(scrolled.snapshot!, 3);
  });
  const target = /(@e\d+) \[button\] "收藏"/.exec(scrolled.snapshot)?.[1];
  assert.ok(target);
  await session.evalJson(`document.addEventListener("click", e => {
    window.hit = [e.clientX, e.clientY, e.target.tagName];
  }, { once: true, capture: true })`);
  const click = await measure("click", () => engine.act({ ...context, op: "click", target, snapshotId: scrolled.snapshotId }));
  assert.ok(click.ok, click.note);
  await t.test("the snapshot reference activates the button once at its indicated coordinates", async () => {
    assert.deepEqual(await session.evalJson("window.hit"), [click.cursor?.x, click.cursor?.y, "BUTTON"]);
    assert.equal(await session.evalJson("window.clicks"), 1);
  });
  await t.test("autoplay, frames and late-inserted media are muted at both layers", async () => {
    assert.ok(pool.browserProc?.spawnargs.includes("--mute-audio"));
    await waitUntil(() => session.evalJson<boolean>("!document.querySelector('audio').paused && document.querySelector('audio').readyState >= 2"));
    const mute = await session.evalJson(`(async () => {
      const div = document.createElement('div'); div.innerHTML = '<video autoplay></video>';
      document.body.append(div); await Promise.resolve();
      const media = [...document.querySelectorAll('audio,video'), document.querySelector('iframe').contentDocument.querySelector('audio')];
      return media.map(m => [m.muted, m.defaultMuted]);
    })()`);
    assert.deepEqual(mute, Array.from({length: 4}, () => [true, true]));
  });
  await t.test("scrolling a nested feed reports its movement even if the window stays put", async () => {
    await session.evalJson(`(async () => {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      const main = document.querySelector('main');
      main.style.cssText = 'position:fixed;inset:0;overflow:auto;overscroll-behavior:contain';
      window.scrollTo(0, 0);
      main.scrollTo(0, 0);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);
    const inner = await measure("nestedScroll", () => engine.act({ ...context, op: "scroll", deltaY: PAGE_STEP, snapshotAfter: true }));
    assert.deepEqual(await session.evalJson("[scrollY,document.querySelector('main').scrollTop]"), [0, PAGE_STEP]);
    assert.ok(inner.snapshot?.includes("第4条第1段"));
    assert.deepEqual(inner.value, { beforeY: 0, afterY: PAGE_STEP, moved: true });
  });
  await t.test("one-pixel, horizontal and blocked wheels report actual movement", async () => {
    await session.evalJson(`(async () => {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      const main = document.querySelector('main');
      main.style.cssText = 'position:fixed;inset:0;overflow:auto;overscroll-behavior:contain';
      document.querySelector('article').style.width = '200vw';
      window.scrollTo(0, 0);
      main.scrollTo(0, 0);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);
    const state = () => session.evalJson<number[]>("[document.querySelector('main').scrollLeft, document.querySelector('main').scrollTop]");
    const wheel = async (deltaX: number, deltaY: number) => {
      const [x, y] = await state();
      const result = await engine.act({ ...context, op: "scroll", deltaX, deltaY });
      assert.ok(result.ok, result.note);
      const [left, top] = await state();
      assert.equal((result.value as { moved: boolean }).moved, x !== left || y !== top);
    };
    await wheel(0, -PAGE_STEP);
    assert.deepEqual(await state(), [0, 0]);
    await wheel(0, 1);
    // Some compositors round tiny wheel inputs away. Clamp a full wheel against a non-zero remainder above Linux wheel threshold.
    await session.evalJson("document.querySelector('main').scrollTop = 40");
    assert.deepEqual(await state(), [0, 40]);
    await wheel(0, -PAGE_STEP);
    assert.deepEqual(await state(), [0, 0]);
    await wheel(CARD_HEIGHT, 0);
    assert.deepEqual(await state(), [CARD_HEIGHT, 0]);
  });
  const pending = engine.act({ ...context, op: "tabs", tabAction: "open", page: "p2", url: `${url}pending` })
    .then(value => value.ok ? "opened" : value.code, (err: { code?: string }) => err.code);
  await waitUntil(async () => Boolean(releaseNavigation));
  await measure("closeAndRelease", async () => {
    portal.closePortal(portalId, { destroyBackingSession: true });
    portal.closePortal(portalId, { destroyBackingSession: true });
    releaseNavigation!();
    assert.equal(await pending, "not_found", "a late navigation must not reopen a destroyed space");
    assert.equal(engine.pool.get(`ai-${spaceId}-p2`), undefined);
    assert.deepEqual(closed, [portalId]);
    assert.equal(session.closed, true);
    assert.equal(session.getLatestFrame(), null);
    assert.equal(session.getNetworkCount(), 0);
    assert.equal(engine.getActiveSession(spaceId), null);
    assert.equal(engine.pool.getByTargetId(session.targetId), undefined);
    await waitUntil(async () => !(await engine.pool.browserCdp("Target.getTargets")).targetInfos.some(
      (item: { targetId: string; url: string }) => item.targetId === session.targetId || item.url.startsWith(url)));
    assert.equal((await engine.getStatus()).spaces.length, 0);
    assert.equal(portal.listPortals().length, 0);
  });
  t.diagnostic(`wall ms ${JSON.stringify(timings)}`);
});
