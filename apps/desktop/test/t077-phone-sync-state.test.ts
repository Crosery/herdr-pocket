import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { SOCIAL_PHONE_PROTOCOL_VERSION } from "@herdr-pocket/protocol";
import { applyAssistantPhonePreviewSeed, assistantPhoneStore, resetAssistantPhoneSession } from "../src/lib/assistantPhoneState.ts";
import {
  clearSocialPhoneUnsupported,
  isSocialPhoneUnsupportedForServer,
  loadSocialPhoneState,
} from "../src/lib/assistantPhoneClient.ts";
import { DEMO_URL } from "../src/lib/mock.ts";
import { startRelayLink, stopRelayLink } from "../src/lib/relay.ts";
import { settingsStore, liveStore } from "../src/lib/store.ts";

const snapshot = (name: string) => Response.json({
  ok: true, version: SOCIAL_PHONE_PROTOCOL_VERSION,
  assistants: [{ id: "main", name, kind: "main", connectedChannels: [] }],
  accounts: [], threads: [], approvals: [], recentActivity: [], onlineChannelCount: 0,
  generatedAt: Date.now(),
});

test("phone state only publishes a current viewer's snapshot; explicit retry bypasses legacy backoff", async t => {
  const { phoneSyncStore, retryPhoneSync } = await import("../src/lib/phoneSyncState.ts");
  const originalSocket = globalThis.WebSocket;
  const settings = settingsStore.get();
  const server = "https://pocket.example.com";
  const deviceId = randomUUID();
  const marker = randomUUID();
  const requests: string[] = [];
  let respond: () => Promise<Response> = async () => snapshot("新记录");
  class Socket {
    static OPEN = 1;
    readyState = 0;
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!url.endsWith("/social-phone/state")) return Response.json({});
    requests.push(url);
    return respond();
  });
  t.after(() => {
    stopRelayLink();
    clearSocialPhoneUnsupported();
    globalThis.WebSocket = originalSocket;
    settingsStore.set(settings);
    resetAssistantPhoneSession();
  });

  settingsStore.set({server,deviceId,notifications:false});
  assert.equal(await retryPhoneSync(),false);
  settingsStore.set({server:DEMO_URL});
  assert.equal(await retryPhoneSync(),false);
  assert.equal(phoneSyncStore.get().phase,"idle");
  settingsStore.set({server});
  startRelayLink(server,randomUUID());
  applyAssistantPhonePreviewSeed({});
  assert.equal(await retryPhoneSync(),false);
  resetAssistantPhoneSession();
  assert.deepEqual(requests,[]);

  respond = async () => Response.json({error:{code:"not_found",message:marker}},{status:404});
  assert.equal(await loadSocialPhoneState(),false);
  assert.equal(phoneSyncStore.get().phase,"error");
  assert.match(phoneSyncStore.get().reason,/不支持|升级/);
  assert.equal(isSocialPhoneUnsupportedForServer(server),true);
  assert.equal(await loadSocialPhoneState(),false);
  assert.equal(requests.length,1);

  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  respond = () => { started.resolve(); return pending.promise; };
  const retries = [retryPhoneSync(),retryPhoneSync()];
  await started.promise;
  assert.deepEqual(phoneSyncStore.get(),{phase:"loading",reason:""});
  pending.resolve(snapshot("最新"));
  assert.deepEqual(await Promise.all(retries),[true,true]);
  assert.deepEqual(phoneSyncStore.get(),{phase:"ready",reason:""});
  assert.equal(requests.length,2);
  assert.equal(isSocialPhoneUnsupportedForServer(server),false);
  assert.equal(assistantPhoneStore.get().assistants[0]?.name,"最新");

  for (const [status,code,expected] of [
    [401,"unauthorized",/授权|身份|登录|配对/],
    [403,"forbidden",/权限|授权/],
    [504,"timeout",/超时/],
    [503,"internal",/服务/],
    [0,"offline",/连接|网络/],
  ] as const) {
    respond = async () => {
      if (!status) throw new TypeError("network unavailable");
      return Response.json({error:{code,message:marker}},{status});
    };
    assert.equal(await retryPhoneSync(),false);
    assert.equal(phoneSyncStore.get().phase,"error");
    assert.match(phoneSyncStore.get().reason,expected);
    assert.ok(!phoneSyncStore.get().reason.includes(marker));
    assert.equal(assistantPhoneStore.get().assistants[0]?.name,"最新");
  }

  for (const stale of [snapshot("过期记录"),Response.json({},{status:404})]) {
    const late = Promise.withResolvers<Response>();
    respond = () => late.promise;
    const earlier = loadSocialPhoneState();
    settingsStore.set({deviceId: randomUUID()});
    settingsStore.set({deviceId});
    assert.equal(phoneSyncStore.get().phase,"idle");
    respond = async () => snapshot("当前记录");
    const current = loadSocialPhoneState();
    late.resolve(stale);
    assert.deepEqual(await Promise.all([earlier,current]),[false,true]);
    assert.equal(phoneSyncStore.get().phase,"ready");
    assert.equal(assistantPhoneStore.get().assistants[0]?.name,"当前记录");
    assert.equal(isSocialPhoneUnsupportedForServer(server),false);
  }
  const stalePreview = Promise.withResolvers<Response>();
  respond = () => stalePreview.promise;
  const beforePreview = loadSocialPhoneState();
  applyAssistantPhonePreviewSeed({});
  resetAssistantPhoneSession();
  stalePreview.resolve(snapshot("旧预览"));
  assert.equal(await beforePreview, false);
  assert.equal(phoneSyncStore.get().phase, "idle");
  assert.equal(assistantPhoneStore.get().assistants.length, 0);

  respond = async () => snapshot("在线");
  assert.equal(await retryPhoneSync(), true);
  liveStore.set({link:"offline"});
  assert.match(phoneSyncStore.get().reason, /连接|网络/);
  liveStore.set({link:"unauthorized"});
  assert.match(phoneSyncStore.get().reason, /授权/);
  const count = requests.length;
  settingsStore.set({server: server + "/other"});
  assert.equal(await retryPhoneSync(),false,"a token must never cross server boundaries");
  assert.equal(requests.length,count);
  assert.equal(phoneSyncStore.get().phase, "error");
});
