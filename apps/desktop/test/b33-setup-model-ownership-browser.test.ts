import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Keep the hook, directory cache, pairing fences and revision retry client intact.
// Only the response boundary runs in memory on this isolated renderer.
const entry = `
import { createElement as h, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
const policy = document.createElement("meta");
policy.httpEquiv = "Content-Security-Policy";
policy.content = "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'";
document.head.append(policy);
const unexpected = [], writes = [], reads = [];
const devices = Object.fromEntries(["a","b"].map(id => [id,{id, name:id, online:true, kind:"host"}]));
const service = id => ({ id, label:id, protocol:"openai", baseUrl:location.origin, auth:"none", key:{set:false} });
const original = {
  rev:1, onboardingCompleted:true, executionMode:"acp",
  acp:{ deviceId:"a", harness:"codex", model:"a/pinned" },
  models:[{provider:"first",model:"same",effort:"high"},{provider:"second",model:"same",effort:"low"}],
  providers:[service("first"),service("second")],
};
const family = {id:"codex", label:"Codex", available:true, health:"healthy", supportsModelSelect:true};
const catalog = id => ["default","pinned","another"].map(name=>({id:id+"/"+name,isDefault:name==="default"}));
let reply = "cold", unblock, cfg, conflict;
window.fetch = async (url, init) => {
  const { origin, pathname, searchParams } = new URL(url,location.href);
  if (origin !== location.origin) { unexpected.push("external"); throw new Error("unexpected external URL"); }
  const deviceId = searchParams.get("deviceId");
  const json = value => Response.json(value);
  if (pathname === "/v1/assistant/acp/harnesses") {
    reads.push(deviceId);
    if (reply === "hold") await new Promise(resolve => { unblock = resolve; });
    if (reply === "error") return Response.json({error:{code:"unavailable"}},{status:503});
    const models = reply === "cold" ? [] : reply === "missing" ? catalog(deviceId).slice(0,1) : catalog(deviceId);
    return json({deviceId, stale:reply === "stale", harnesses:[{...family,models}]});
  }
  if (pathname === "/v1/assistant/acp/models") {
    reads.push("models:"+deviceId);
    return json({deviceId,harness:family.id,health:reply === "deny" ? "quota_exhausted" : "healthy",
      models:reply === "deny" ? [] : catalog(deviceId)});
  }
  if (pathname === "/v1/assistant/prompts") return json([]);
  if (pathname === "/v1/assistant/config") {
    if (init.method !== "POST") return json(cfg);
    const patch = JSON.parse(init.body);
    writes.push(patch);
    if (conflict) {
      conflict = false;
      cfg = {...cfg, rev:cfg.rev+1, models:[...cfg.models,{provider:"first",model:"late",effort:"medium"}]};
      return Response.json({error:{code:"conflict"}},{status:409});
    }
    cfg = {...cfg,...patch,rev:cfg.rev+1};
    return json(cfg);
  }
  unexpected.push(pathname);
  return Response.json({}, { status:404 });
};

const { liveStore, settingsStore } = await import("/src/lib/store.ts");
settingsStore.set({server:location.origin,deviceId:"viewer"});
const { assistantConfigStore, clearAcpDiscoveryCache, fetchAcpModels } = await import("/src/lib/assistant.ts");
const { MAX_MODELS } = await import("/src/views/settings/modelTests.ts");
const { asPrimary, promoteApiModel, useSetupModel } = await import("/src/components/useSetupModel.ts");
const root = createRoot(document.getElementById("test"));
let model;
function Harness() {
  const result = useSetupModel();
  useLayoutEffect(()=>{ model = result; });
  return h("output",null,result.selected?.modelId ?? "");
}
window.run = {
  reads, writes, unexpected, original,
  mount(state) {
    flushSync(()=>root.render(null));
    clearAcpDiscoveryCache();
    reply = "cold";
    cfg = structuredClone(original);
    const online = state === "local";
    if (state === "cloud" || state === "locked") cfg.executionMode = "model";
    if (state === "locked") delete cfg.providers[0].auth;
    if (state === "empty") { cfg.models = []; cfg.onboardingCompleted = false; }
    assistantConfigStore.set({config:cfg,loaded:true});
    liveStore.set({devices:online ? devices : {}});
    flushSync(()=>root.render(h(Harness)));
  },
  get state() {
    return { device:model.deviceId, selected:model.selected?.modelId, provider:model.selected?.providerId,
      manual:model.manual, busy:model.scanning, ready:model.ready, error:!!model.error, ids:model.harnesses.map(h=>h.id) };
  },
  choose(id) { flushSync(()=>model.onSelect({...model.selected, modelId:id, recommended:false})); },
  browse() { reply = "hold"; flushSync(()=>model.onDeviceChange("b")); },
  pending() { return !!unblock; },
  back() { reply = "ready"; flushSync(()=>model.cancelBrowse()); },
  async release() {
    unblock();
    await new Promise(done => requestAnimationFrame(()=>done()));
  },
  async health(next) { reply = next; await fetchAcpModels(family.id, model.deviceId, true); },
  refresh(next) { reply = next; flushSync(()=>model.onRefresh()); },
  offline() { flushSync(()=>liveStore.set({devices:{}})); },
  async promote() { conflict = true; await promoteApiModel({provider:"second",model:"same"}); },
  async repeat() { await promoteApiModel({provider:"second",model:"same"}); },
  chain() {
    const refs = Array.from({length:MAX_MODELS},(_,n)=>({provider:"first",model:"option-"+n,effort:"medium"}));
    const [first, second] = original.models;
    refs.splice(0,2,first,second);
    const full = {...original,models:refs};
    const rejected = (config,ref) => { try { asPrimary(config,ref); return false; } catch { return true; } };
    return {
      before:refs,
      moved:asPrimary(full,{...second,effort:"high"}),
      fromEmpty:asPrimary({...original,models:[]},first),
      rejected:[
        rejected(full,{provider:"first",model:"new"}),
        rejected(original,{provider:"gone",model:"same"}),
        rejected(original,{provider:"first",model:" "}),
        rejected({...original,providers:[{...service("first"),auth:"bearer"}]}, first),
      ],
    };
  },
};
`;

test("setup model ownership follows live tool health, ignores late hosts and keeps the exact saved selection and all backups", async t => {
  await runRendererProbe(t, {
    entry, entries: ["src/components/useSetupModel.ts", "src/components/AssistantAvatarChooser.tsx"],
  }, async page => {
    const run = (expr: string) => page.evalJson("run." + expr);
    const settled = () => page.waitFor("!run.state.busy");
    await run('mount("local")');
    await settled();
    assert.deepEqual(await run("reads"), ["a", "models:a"]);
    assert.equal(await run("state.selected"), "a/pinned");
    assert.equal(await run("state.ready"), true);
    await run('choose("a/another")');
    await run("browse()");
    await page.waitFor("run.pending()");
    assert.equal(await run("state.device"), "b");
    assert.deepEqual(await run("state.ids"), []);
    await run("back()");
    await settled();
    await run("release()");
    const chosen = await run("state");
    assert.equal(chosen.selected, "a/another");
    assert.ok(chosen.manual && chosen.ready && chosen.device === "a");
    await run('health("deny")');
    await page.waitFor("!run.state.ready && run.state.error");
    await run('health("ready")');
    await page.waitFor("run.state.ready");
    assert.deepEqual(await run("state"), chosen);
    for (const invalid of ["stale","error","missing"]) {
      await run(`refresh("${invalid}")`);
      await settled();
      const denied = await run("state");
      assert.equal(denied.selected, chosen.selected, invalid);
      assert.ok(denied.error && !denied.ready, invalid);
      if (invalid !== "missing") assert.deepEqual(denied.ids, []);
      await run('refresh("ready")');
      await settled();
      assert.deepEqual(await run("state"), chosen);
    }
    await run("offline()");
    assert.equal(await run("state.ready"), false);
    assert.equal(await run("state.selected"), chosen.selected);
    for (const mode of ["locked", "offline", "empty"]) {
      await run(`mount("${mode}")`);
      assert.equal(await run("state.ready"), false, mode);
    }
    await run('mount("cloud")');
    assert.equal(await run("state.provider"), "first");
    assert.equal(await run("state.ready"), true);
    assert.deepEqual(await run("writes"), [], "browsing and refreshing are read-only");
    const [first, second] = await run("original.models");
    const { before, moved, rejected, fromEmpty } = await run("chain()");
    assert.ok(rejected.every(Boolean));
    assert.deepEqual(fromEmpty, [first]);
    assert.deepEqual(moved, [second, first, ...before.slice(2)]);
    await run("promote()");
    await run("repeat()");
    const writes = await run("writes");
    assert.deepEqual(writes, [
      {rev:1,models:[second,first]},
      {rev:2,models:[second,first,{provider:"first",model:"late",effort:"medium"}]},
    ]);
    assert.deepEqual(await run("unexpected"), []);
  });
});
