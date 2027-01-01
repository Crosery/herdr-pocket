import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  WORKSPACE_MIGRATION_BUNDLE_PATH as bundlePath, type WorkspaceMigrationBundle, type WorkspaceMigrationSelection,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { createDeviceTenantContext } from "../src/tenantIsolation.ts";

test("迁移选择在源服出站前生效；权限、缺项、空选、密钥授权不一致均拒绝", async (t) => {
  const relay = new Relay({dbPath:":memory:", releasePollIntervalMs:0, autoSyncUiBundles:false, stunPort:null, log() {}});
  t.after(() => relay.close());
  const host = "127.0.0.1";
  const origin = `http://${host}:${await relay.listen(0,host)}`;
  const viewer = relay.store.createDevice({kind:"viewer", name:"Local viewer"});
  const computer = relay.store.createDevice({kind:"host", name:"Local computer"});
  const api = (path: string, body?: unknown, token = viewer.token) => fetch(origin+path, {
    redirect:"error",
    headers: {authorization:`Bearer ${token}`,"content-type":"application/json"},
    ...(body !== undefined ? {method:"POST", body:JSON.stringify(body)} : {}),
  });
  const fact = "仅完整导出可见的记忆";
  assert.equal((await api("/v1/assistant/memories",{fact, category:"preference"})).status,200);
  assert.equal((await api("/v1/assistant/memos",{assistantId:"main",content:"仅授权备忘录"})).status,200);
  const original = await (await api(bundlePath)).json() as WorkspaceMigrationBundle;
  assert.equal(original.memories[0]?.fact,fact);
  assert.equal(original.memos.length,1);
  const selected: WorkspaceMigrationSelection = {
    memories:false, memos:true, tasks:false, collabBots:false, preferences:false, providers:false, includeSecrets:false,
  };
  for (const invalid of [
    {}, {...selected,memos:false}, {...selected,tasks:"true"}, {...selected,includeSecrets:true},
    {...selected,providers:true,includeSecrets:true}, {...selected,unknown:true},
  ]) {
    assert.equal((await api(bundlePath,invalid)).status,400);
  }
  assert.equal((await api(bundlePath,selected,computer.token)).status,403);
  const res = await api(bundlePath,selected);
  assert.equal(res.status,200);
  assert.equal(res.headers.get("cache-control"),"no-store");
  const scoped = await res.json() as WorkspaceMigrationBundle;
  assert.equal(JSON.stringify(scoped).includes(fact),false);
  assert.deepEqual(scoped.memos,original.memos);
  assert.deepEqual(scoped.assistantPreferences,{});
  assert.deepEqual(scoped.providers,[]);
  assert.equal(scoped.includesSecrets,false);
  assert.deepEqual((await (await api(bundlePath)).json() as WorkspaceMigrationBundle).memories,original.memories);
  relay.official.tenants.bindDevice(createDeviceTenantContext(viewer.device, randomUUID()), viewer.device.id,
    {proof:{kind:"device_token",token:viewer.token}});
  const sensitive = await api(bundlePath+"?includeSecrets=1",{...selected,providers:true,includeSecrets:true});
  assert.equal(sensitive.status,403);
});
