import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  WORKSPACE_MIGRATION_BUNDLE_PATH, WORKSPACE_MIGRATION_IMPORT_PATH, WORKSPACE_MIGRATION_SCHEMA_VERSION,
  type WorkspaceMigrationSelection,
} from "@herdr-pocket/protocol";
import {
  runOneClickServerMigration, serverProfilesStore, switchToServerProfile, upsertServerProfile,
} from "../src/lib/serverProfiles.ts";
import { settingsStore } from "../src/lib/store.ts";

function setup(t: test.TestContext) {
  const sourceServer = "https://source.pocket.example.com", targetServer = "https://target.pocket.example.com";
  const originalFetch = globalThis.fetch;
  const previous = serverProfilesStore.get();
  const calls: {url: URL; method: string; body: any}[] = [];
  const opts = { sourceServer, targetServer, sourceToken: randomUUID(), targetToken: randomUUID(), hosts: [], includeWorkspace: true };
  const full: WorkspaceMigrationSelection = {
    memories: true, memos: true, tasks: true, collabBots: true, preferences: true, providers: true, includeSecrets: false,
  };
  const fixture = { failure: 0 };
  const provider = randomUUID(), apiKey = randomUUID(), model = {provider, model: randomUUID()};
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const method = init?.method ?? "GET";
    calls.push({url,method,body});
    if (fixture.failure) return Response.json({error: { message: "unavailable" }}, {status: fixture.failure});
    if (url.origin === sourceServer && url.pathname === WORKSPACE_MIGRATION_BUNDLE_PATH) {
      // An over-broad response must still be filtered before crossing the target boundary.
      return Response.json({
        schemaVersion: WORKSPACE_MIGRATION_SCHEMA_VERSION, exportedAt: Date.now(), includesSecrets: true,
        memories: [{fact: "private"}], memos: [{content:"private"}], tasks:[{title:"selected"}],
        collabBots:[{name:"Bot", providerId:provider, model:model.model}],
        assistantPreferences:{name:"Owner", models:[model], subAssistant:{enabled:true,model}},
        providers:[{id:provider, apiKey}],
      });
    }
    if (url.origin === targetServer && url.pathname === WORKSPACE_MIGRATION_IMPORT_PATH) return Response.json({ok:true});
    throw new Error("unexpected route");
  };
  t.after(() => { globalThis.fetch = originalFetch; serverProfilesStore.set(previous); });
  return {opts,full,calls,fixture,provider,apiKey};
}

test("明确全选兼容 GET，敏感密钥独立授权；部分范围只 POST 选项，再过滤过宽响应", async (t) => {
  const {opts,full,calls,apiKey} = setup(t);
  for (const includeSecrets of [false,true]) {
    const result = await runOneClickServerMigration({...opts,workspaceOptions:{...full,includeSecrets}});
    assert.ok(result.workspace?.ok);
    const [read,write] = calls.splice(0);
    assert.equal(read.method,"GET");
    assert.equal(read.url.searchParams.get("includeSecrets"),includeSecrets ? "1" : null);
    assert.equal(write.body.bundle.providers[0].apiKey,includeSecrets ? apiKey : undefined);
  }
  const chosen = {...full,memories:false,memos:false,collabBots:false,preferences:false,providers:false};
  const result = await runOneClickServerMigration({...opts,workspaceOptions:chosen});
  assert.ok(result.workspace?.ok);
  assert.equal(calls[0].method,"POST");
  assert.deepEqual(calls[0].body,chosen);
  const {bundle} = calls[1].body;
  assert.deepEqual(bundle.tasks,[{title:"selected"}]);
  for (const key of ["memos","memories","collabBots","providers"]) assert.deepEqual(bundle[key],[]);
  assert.deepEqual(bundle.assistantPreferences,{});
});

test("官方目标在发给来源前就排除服务商，移除偏好、从助理、协作助理中的模型引用", async (t) => {
  const {opts,full,calls,provider,apiKey} = setup(t);
  upsertServerProfile({server:opts.targetServer,token:opts.targetToken,deviceId:randomUUID(),deviceName:"Viewer",isOfficial:true});
  const result = await runOneClickServerMigration({...opts,workspaceOptions:{...full,includeSecrets:true}});
  assert.ok(result.workspace?.ok);
  assert.equal(calls[0].method,"POST");
  assert.equal(calls[0].url.search,"");
  assert.deepEqual(calls[0].body,{...full,providers:false});
  const payload = calls[1].body;
  assert.deepEqual(payload.options,calls[0].body);
  assert.equal(JSON.stringify(payload).includes(provider),false);
  assert.equal(JSON.stringify(payload).includes(apiKey),false);
  assert.equal(payload.bundle.assistantPreferences.name,"Owner");
  assert.deepEqual(payload.bundle.collabBots,[{name:"Bot"}]);
});

test("旧服拒绝部分导出时不请求全量、不操作电脑，单独授权电脑仍可排队", async (t) => {
  const {opts,full,calls,fixture} = setup(t);
  const hosts = [{id:randomUUID(),name:"Computer",online:false,lastSeenAt:Date.now()}];
  for (const status of [404,405]) {
    fixture.failure=status;
    const result = await runOneClickServerMigration({...opts,hosts,workspaceOptions:{...full,tasks:false}});
    assert.match(result.workspaceError ?? "",/升级来源服务器/);
    assert.deepEqual(calls.splice(0).map(c=>c.method),["POST"]);
    assert.equal(serverProfilesStore.get().pendingOffline.length,0);
  }
  const hostOnly=await runOneClickServerMigration({...opts,hosts,includeWorkspace:false});
  assert.equal(hostOnly.queuedOffline,1);
  assert.equal(calls.length,0);
});

test("回切前验证档案；来源凭证被拒时不覆盖当前连接", async (t) => {
  const {opts,fixture} = setup(t);
  const before=settingsStore.get();
  t.after(()=>settingsStore.set(before));
  settingsStore.set({server:opts.targetServer});
  upsertServerProfile({server:opts.sourceServer,token:opts.sourceToken,deviceId:randomUUID(),deviceName:"Viewer"});
  fixture.failure=401;
  await assert.rejects(switchToServerProfile(opts.sourceServer), /unavailable/);
  assert.equal(settingsStore.get().server,opts.targetServer);
});
