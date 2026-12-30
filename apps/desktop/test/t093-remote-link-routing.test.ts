import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, Device, PortalItem } from "@herdr-pocket/protocol";
import {
  openChatOrDocUrl, openRemoteSourceFile, resolveLinkRouteDecision, type InAppLinkRouterDeps,
} from "../src/lib/inAppLinkRouter.ts";
import {
  findRemoteAddresses, normalizeRemoteAddress, openSourceBrowser, type RemoteLinkRuntime,
  type RemoteLinkSource, type RemotePortalOpen,
} from "../src/lib/remoteLinkRouter.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { shellStore } from "../src/shell/shellStore.ts";

const source = { deviceId: "origin", agentKey: "origin/hc:source" };
const item: PortalItem = {
  id: "view", kind: "browser", hostId: source.deviceId, agentKey: source.agentKey, canInteract: true,
  title: "网页", createdAt: 0, updatedAt: 0,
};
const privateQuery = "?opaque=demo%2Bdata&param=a&param=b#part";
const page = "https://pocket.example.com/path%2Fkept" + privateQuery;
const viewer = "other-host";
function fixture(open: RemotePortalOpen) {
  const messages: string[] = [], copied: string[] = [], local: string[] = [];
  const actions: Array<() => void> = [];
  const remote: RemoteLinkRuntime = {
    open, validate: () => null,
    copy: async text => { copied.push(text); return true; },
  };
  const captured: RemoteLinkSource = {
    ...source, notify(message, opts) {
      messages.push(message);
      if (opts?.action) actions.push(opts.action.onClick);
    },
  };
  const deps: InAppLinkRouterDeps = {
    remote, localDeviceId: () => viewer, getSelectedSpace: () => "active", getWorkbenchMode: () => "work",
    isInAppAvailable: () => true,
    openExternal: url => { local.push(url); }, openWorkWebTab: url => { local.push(url); },
    openAssistantWebView: url => { local.push(url); },
  };
  return { remote, captured, messages, copied, actions, local, deps };
}

test("source takes precedence over the focused tab, modifiers, explicit callback and native capabilities", async () => {
  const requests: Array<[string, string | undefined, string]> = [];
  const { local, captured, deps } = fixture(async (host, params, publish) => {
    requests.push([host, params.agent, params.url]);
    publish({ item });
    return { item };
  });
  for (const workbenchMode of ["work", "assistant"] as const) {
    for (const available of [true, false]) {
      for (const modifiers of [{}, { forceExternal: true }, { event: { shiftKey: true } }, { event: { altKey: true } },
        { onOpenExternal: deps.openExternal }]) {
        const opts = { workbenchMode, inAppAvailable: available, ...modifiers };
        const before = requests.length;
        const result = openChatOrDocUrl(page, { ...opts, source: captured }, deps);
        assert.equal(result.action, "remote");
        assert.equal(requests.length, before + 1);
        assert.deepEqual(requests[before], [source.deviceId, source.agentKey, page]);
        assert.deepEqual(local, []);
        const localOpts = { ...opts, source: { deviceId: viewer } };
        assert.deepEqual(resolveLinkRouteDecision(page, localOpts, deps), resolveLinkRouteDecision(page, opts, deps));
        openChatOrDocUrl(page, localOpts, deps);
        assert.deepEqual(local.splice(0), [page]);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
  }
});

test("HTTP and port shorthand retain path bytes and UTF-16 offsets across prose and code", () => {
  for (const host of ["", "localhost", "127.0.0.1", "[::1]", "192.0.2.1", "build.lan", "build.local", "build.internal"]) {
    for (const port of [1, 80, 443, 65535]) {
      for (const prefix of host ? ["", "https://", "http://"] : [""]) {
        const raw = prefix + host + ":" + port + "/片段_(a)/%2f" + privateQuery;
        const url = prefix ? raw : "http://" + (host || "127.0.0.1") + raw.slice(host.length);
        assert.equal(normalizeRemoteAddress(raw), url);
        const text = "入口（" + raw + "）或 \x60" + page + "\x60";
        const spans = findRemoteAddresses(text);
        assert.deepEqual(spans.map(x => text.slice(x.start, x.end)), [raw, page]);
        assert.deepEqual(spans.map(x => x.raw), [raw, page]);
      }
    }
  }
});

test("invalid and ambiguous targets never turn into a new local request", () => {
  let called = 0;
  const { deps, captured, local, messages } = fixture(async () => { called++; return { item }; });
  for (const raw of ["", "javascript:1", "data:text/html,x", "file:///preview", "12:34", "src/test.ts:4:5",
    ":0", ":65536", "ftp://localhost:80", "http:/localhost", "http:///localhost", "http://foo@localhost",
    "//pocket.example.com:80", "http://localhost\\@pocket.example.com", "http://localhost\n/main", "http://[::1]:"]) {
    assert.equal(normalizeRemoteAddress(raw), null, raw);
    assert.equal(openChatOrDocUrl(raw, { source: captured, forceExternal: true }, deps).action, "blocked");
  }
  assert.deepEqual(findRemoteAddresses("12:34 src/test.ts:4:5 ssh://localhost:22 user@localhost:80"), []);
  assert.ok(messages.length);
  assert.equal(called, 0);
  assert.deepEqual(local, []);
});

test("mismatched, stale, noninteractive, ticket-bearing or failed responses stop before publication", async () => {
  for (const patch of [{ hostId: viewer }, { agentKey: "other-agent" }, { agentKey: undefined },
    { kind: "file" as const }, { streamError: page }, { id: "" }, { canInteract: false }, { ticket: {} }, { moved: true }]) {
    let published = false, present = false, current = true;
    const { captured, messages, remote, copied } = fixture(async (_host, _params, publish) => {
      const response = { item: { ...item, ...patch }, ...("ticket" in patch ? { ticket: {} } : {}) };
      if ("moved" in patch) current = false;
      publish(response);
      published = true;
      return response;
    });
    assert.equal(await openSourceBrowser({ ...captured, isCurrent: () => current, present: () => { present = true; } }, page, remote), false);
    assert.equal(published || present, false);
    assert.deepEqual(copied, []);
    assert.equal(messages.length, 1);
    assert.ok(!messages[0]!.includes(privateQuery));
  }
});

test("refusal and offline stay on the source; only a user action copies the original", async () => {
  for (const code of ["forbidden", "offline", "timeout", "unsupported", "unknown"]) {
    let calls = 0;
    const { captured, remote, messages, actions, copied, deps, local } = fixture(async () => {
      calls++;
      throw { code, message: page };
    });
    openChatOrDocUrl(page, { source: captured, inAppAvailable: false }, deps);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(local, []);
    assert.deepEqual(copied, []);
    assert.equal(actions.length, 1);
    assert.ok(!messages.join("").includes(privateQuery));
    actions[0]!();
    assert.deepEqual(copied, [page]);
    remote.validate = () => "offline";
    assert.equal(await openSourceBrowser(captured, page, remote), false);
    assert.equal(calls, 1);
  }
});

test("image, audio and video file clicks retain the captured agent and reject an offline or rebound owner", () => {
  const live = liveStore.get(), shell = shellStore.get();
  const host = { id: source.deviceId, kind: "host", online: true } as Device;
  const agent = { key: source.agentKey, deviceId: source.deviceId, cwd: "/workspace/demo" } as Agent;
  try {
    liveStore.set({ link: "online", devices: { [host.id]: host }, agents: { [host.id]: [agent] } });
    shellStore.set({ selectedSpace: "other", active: null, tabs: [] });
    for (const name of ["poster.png", "recording.wav", "preview.mp4"]) {
      const raw = "file:///workspace/demo/" + name;
      assert.ok(openRemoteSourceFile(source, raw));
      const { active, tabs } = shellStore.get();
      const tab = tabs.find(t => t.id === active);
      assert.ok(tab?.kind === "file");
      assert.equal(tab.agentKey, source.agentKey);
      assert.equal(tab.absPath, "/workspace/demo/" + name);
    }
    const before = shellStore.get();
    for (const raw of [page, ":3000/video.mp4", "file://viewer/test.mp4", "//viewer/share/recording.wav"]) {
      assert.equal(openRemoteSourceFile(source, raw), false);
    }
    liveStore.set({ agents: { [viewer]: [{ ...agent, deviceId: viewer }] } });
    assert.equal(openRemoteSourceFile(source, "file:///workspace/demo/other.png"), false);
    liveStore.set({ link: "offline" });
    assert.equal(openRemoteSourceFile(source, "file:///workspace/demo/other.png"), false);
    assert.equal(shellStore.get(), before);
  } finally {
    liveStore.set(live);
    shellStore.set(shell);
  }
});

test("a pending click is coalesced, not cached after completion or shared with another source", async () => {
  const requests: string[] = [], shown: string[] = [];
  const deferred = Promise.withResolvers<void>();
  const { deps, captured } = fixture(async (host, params, publish) => {
    requests.push(host);
    await deferred.promise;
    const response = { item: { ...item, hostId: host, agentKey: params.agent } };
    publish(response);
    return response;
  });
  const first = { ...captured, present: (value: PortalItem) => shown.push(value.hostId) };
  const second = { ...first, deviceId: "other", agentKey: "other/hc:parallel" };
  for (const clicked of [first, first, second, second]) openChatOrDocUrl(page, { source: clicked }, deps);
  assert.deepEqual(requests, [first.deviceId, second.deviceId]);
  deferred.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(shown, requests);
  openChatOrDocUrl(page, { source: first }, deps);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.deepEqual(shown, requests);
});

test("viewer, relay or session A→B→A retires in-flight work, not cosmetic updates", async () => {
  const live = liveStore.get(), settings = settingsStore.get();
  const a = { deviceId: source.deviceId, key: source.agentKey, sessionKey: "reading" } as Agent;
  const update = (agent: Agent) => liveStore.set({ agents: { [agent.deviceId]: [agent] } });
  const viewerA = { server: "https://pocket.example.com", deviceId: viewer };
  const changes = {
    viewer: () => settingsStore.set({ deviceId: "away" }),
    relay: () => settingsStore.set({ server: null }),
    session: () => update({ ...a, sessionKey: "new" }),
    clear: () => update({ ...a, sessionClearedAt: 1 }),
    death: () => liveStore.set({ agents: {} }),
    process: () => update({ ...a, programPid: 1 }),
    normal: () => update({ ...a, preview: "新进度" }),
  };
  try {
    for (const [key, change] of Object.entries(changes)) {
      settingsStore.set(viewerA);
      update(a);
      const deferred = Promise.withResolvers<void>();
      const stages: string[] = [];
      const { captured, deps } = fixture(async (_host, _params, publish) => {
        stages.push("call");
        await deferred.promise;
        publish({ item });
        stages.push("commit");
        return { item };
      });
      openChatOrDocUrl(page, { source: { ...captured, present: () => stages.push("watch") } }, deps);
      change();
      settingsStore.set(viewerA);
      update(a);
      deferred.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(stages, key === "normal" ? ["call", "commit", "watch"] : ["call"], key);
    }
  } finally {
    liveStore.set(live);
    settingsStore.set(settings);
  }
});
