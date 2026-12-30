import assert from "node:assert/strict";
import test from "node:test";
import type { PortalFileTicket, PortalItem } from "@herdr-pocket/protocol";
import {
  checkedMobileMediaTicket, isAuthorizedMobileStream, openMobileRemoteLink,
  resolveMobileRemoteLink, usableMobileMediaEndpoint, watchMobileRemoteSource,
} from "../src/lib/mobileRemoteLinkRouter.ts";
import { webSpans, splitWebText } from "../src/lib/markdownQuickLinks.ts";
import { buildMobileDirectStreamUrl, MOBILE_PORTAL_FS_PREFIX } from "../src/lib/videoAttachments.ts";

const source = { deviceId: "source-host", key: "source-session" };
const item: PortalItem = {
  id: "remote-page", kind: "browser", agentKey: source.key, hostId: source.deviceId,
  title: "网页", canInteract: true, createdAt: 0, updatedAt: 0,
};
const current = () => true;
const ports = [1, 80, 443, 65535]; // transport boundaries and the two web defaults

test("来源电脑地址：快捷写法、命令、路径与重复查询参数均无损，仅向原机打开 browser", async () => {
  for (const port of ports) {
    for (const host of ["", "localhost", "127.0.0.1", "[::1]", "192.0.2.1", "198.51.100.1", "203.0.113.1", "demo.lan"]) {
      for (const suffix of ["", "/预览/a%2Fb.mp4?a=1&a=2#段落", "/a_(b)?x=%23#here"]) {
        const raw = host + ":" + port + suffix;
        const url = "http://" + (host || "127.0.0.1") + ":" + port + suffix;
        assert.deepEqual(resolveMobileRemoteLink(raw), { kind: "browser", url });
        const prose = "打开（" + raw + "），再返回。";
        assert.deepEqual(webSpans(prose).map(span => span.href), [raw]);
        assert.equal(splitWebText(prose).map(part => part.text).join(""), prose);
        let calls = 0;
        const result = await openMobileRemoteLink(source, raw, async (hostId, method, params) => {
          calls++;
          assert.equal(hostId, source.deviceId);
          assert.equal(method, "portal.open");
          assert.deepEqual([params.agent, params.kind, params.url], [source.key, "browser", url]);
          return { item };
        }, current);
        assert.equal(calls, 1);
        assert.deepEqual(result, { kind: "opened", item });
      }
    }
  }
});

test("默认拒绝：文件行号、时间、任意协议、无协议相对地址、凭据和越界端口不发 RPC", async () => {
  const bad = [
    "notes.md:23", "src/App.tsx:12:3", "C:\\demo\\notes.md", "demo:123", "12:34", "//host:80",
    "javascript:alert(1)", "data:text/html,x", "file:///demo", "http://user:pass@localhost/",
    "http://@localhost/", "https://host\\@pocket.example.com/", "https://host\n/path",
    "http://", "http:localhost", "http:///localhost", ":0", ":65536", "[::1]:-1",
    "127.0.0.1:bad", "localhost:65536", "10.0.0.256:80",
  ];
  let calls = 0;
  for (const raw of bad) {
    assert.notEqual(resolveMobileRemoteLink(raw).kind, "browser", raw);
    const result = await openMobileRemoteLink(source, raw, async () => { calls++; return { item }; }, current);
    assert.equal(result.kind, "failed");
  }
  assert.equal(calls, 0);
  assert.deepEqual(webSpans("demo:123 notes.md:23 src/App.ts:77 12:34 //host:80"), []);
});

test("跨机、跨会话、缺失来源、错类型和迟到响应不能展示，失败信息不回显凭据", async () => {
  const raw = "https://pocket.example.com/preview?token=private-value#page";
  assert.deepEqual(resolveMobileRemoteLink(raw), { kind: "browser", url: raw });
  for (const patch of [{ hostId: "other" }, { agentKey: "other" }, { agentKey: undefined },
    { kind: "window" as const }, { id: "" }, { canInteract: false }, { streamError: raw }]) {
    const result = await openMobileRemoteLink(source, raw, async () => ({ item: { ...item, ...patch } }), current);
    assert.equal(result.kind, "failed");
    assert.ok(!JSON.stringify(result).includes("private-value"));
  }
  for (const code of ["forbidden", "unauthorized", "offline", "timeout", "unsupported", "internal"]) {
    const result = await openMobileRemoteLink(source, raw, async () => { throw { code, message: raw }; }, current);
    assert.equal(result.kind, "failed");
    assert.ok(!JSON.stringify(result).includes("private-value"));
  }
  let live = true;
  const result = await openMobileRemoteLink(source, raw, async () => {
    live = false;
    return { item };
  }, () => live);
  assert.deepEqual(result, { kind: "stale" });
});

test("媒体只认来源票据候选端或绑定中继的短时流，拒绝手机回环、越域、错票和过期", () => {
  const now = 0;
  const endpoint = { addr: "192.0.2.1", port: 443 };
  const ticket: PortalFileTicket = {
    token: "ticket", entryPath: "preview.mp4", addrs: [endpoint.addr, "127.0.0.1"],
    isDir: false, mime: "video/mp4", size: 1, port: endpoint.port, expiresAt: now + 1,
  };
  const relay = "https://pocket.example.com/subpath";
  const prefix = MOBILE_PORTAL_FS_PREFIX + "/stream";
  const valid = (source: "direct" | "relay-stream", streamUrl: string) =>
    isAuthorizedMobileStream({ source, streamUrl }, endpoint, ticket, relay, MOBILE_PORTAL_FS_PREFIX, prefix, now);
  const direct = buildMobileDirectStreamUrl(endpoint, ticket)!;
  const viaRelay = relay + prefix + "/opaque/preview.mp4";
  assert.deepEqual(checkedMobileMediaTicket(ticket, now).addrs, [endpoint.addr]);
  assert.throws(() => checkedMobileMediaTicket(ticket, ticket.expiresAt));
  for (const addr of ["127.0.0.1", "localhost", "::1", "[::]", "127.1", "0.0.0.0", "host/path", "user@host"]) {
    assert.equal(usableMobileMediaEndpoint({ ...endpoint, addr }), false, addr);
  }
  assert.equal(valid("direct", direct), true);
  assert.equal(valid("direct", direct.replace(ticket.token, "other")), false);
  assert.equal(valid("direct", direct.replace(endpoint.addr, "127.0.0.1")), false);
  assert.equal(valid("relay-stream", viaRelay), true);
  assert.equal(valid("relay-stream", viaRelay.replace("pocket.", "other.")), false);
  assert.equal(valid("relay-stream", viaRelay.replace("/subpath", "")), false);
  assert.equal(valid("relay-stream", viaRelay + "?token=private-value"), false);
  assert.equal(valid("relay-stream", direct), false);
  for (const fallbackReason of ["relay_stream_error", "legacy_relay"] as const) {
    const cache = { source: "relay-cache" as const, streamUrl: null, fallbackReason };
    assert.equal(isAuthorizedMobileStream(cache, endpoint, ticket, relay, MOBILE_PORTAL_FS_PREFIX, prefix, now),
      fallbackReason === "legacy_relay");
  }
});

type LiveSnapshot = ReturnType<Parameters<typeof watchMobileRemoteSource>[1]>;
const viewer = { server: "https://pocket.example.com", viewer: "viewer" };
const host = { kind: "host", id: source.deviceId, online: true };
const original: LiveSnapshot = {
  ...viewer, host, agent: source, self: viewer.viewer, link: "online", direct: false,
};
const invalidations: Partial<LiveSnapshot>[] = [
  { agent: undefined }, { agent: { ...source, deviceId: "moved" } },
  { agent: { ...source, key: "other-session" } }, { agent: { ...source, sessionKey: "next" } },
  { host: undefined }, { host: { ...host, kind: "viewer" } }, { host: { ...host, id: "other" } },
  { host: { ...host, online: false } }, { viewer: "another-viewer" }, { self: "another-viewer" },
  { server: "https://other.example.com" }, { link: "offline" }, { link: "unauthorized", direct: true },
];

function sourceLease() {
  let state = original;
  let changed: (() => void) | undefined;
  let calls = 0;
  const losses: string[] = [];
  const guard = watchMobileRemoteSource({ ...source, ...viewer }, () => state, notify => {
    changed = notify;
    return () => { changed = undefined; };
  }, reason => losses.push(reason));
  return {
    update(patch: Partial<LiveSnapshot>, notify = true) {
      state = { ...original, ...patch };
      if (notify) changed?.();
    },
    open() {
      const claim = guard.claim();
      // The real caller awaits this RPC; the test interleaves changes before its microtask resumes.
      return openMobileRemoteLink(source, "localhost:443/demo", async () => {
        calls++;
        return { item };
      }, claim.valid);
    },
    calls: () => calls, losses, close: guard.close,
  };
}

test("点击和收到回执时各取一次当前来源，即使还没有重绘也不接受失效来源", async () => {
  for (const patch of invalidations) {
    const session = sourceLease();
    session.update(patch, false);
    assert.equal((await session.open()).kind, "stale");
    assert.equal(session.calls(), 0);
    session.update({}, false);
    const inFlight = session.open();
    session.update(patch, false);
    assert.equal((await inFlight).kind, "stale");
    assert.equal(session.calls(), 1);
    session.close();
  }
});

test("同一挂载中身份/连接 A→B→A 不复活旧响应，恢复后能重新打开，卸载丢弃在途回执", async () => {
  for (const patch of invalidations) {
    const session = sourceLease();
    const first = session.open();
    session.update(patch);
    session.update({});
    const second = session.open();
    assert.equal((await first).kind, "stale");
    assert.equal((await second).kind, "opened");
    assert.equal(session.losses.length, 1);
    const last = session.open();
    session.close();
    assert.equal((await last).kind, "stale");
  }
});

test("同一来源普通快照替换、有效直连和无缝切回中继不撤销打开", async () => {
  const session = sourceLease();
  const first = session.open();
  session.update({ agent: { ...source }, host: { ...host } });
  session.update({ link: "offline", direct: true });
  assert.equal((await first).kind, "opened");
  const second = session.open();
  session.update({});
  assert.equal((await second).kind, "opened");
  assert.deepEqual(session.losses, []);
  session.close();
});
