import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  AcpHarnessHealth, AcpHarnessInfoView, AssistantAcpConfig, Device, RpcMethod, RpcParams, RpcResult,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";
import {
  resolveRelayAcpHarnesses, resolveRelayAcpModels, type RelayCachedDeviceHarnesses,
} from "../src/assistant/acpHostRouting.ts";

function host(id: string, online = true): Device {
  return { id, name: "电脑 " + id, kind:"host", online, createdAt:1, lastSeenAt:1 };
}
const harness = "omp";
const model = "provider/selected";
function row(health: AcpHarnessHealth, picked = model, id = harness): AcpHarnessInfoView {
  const available = health === "healthy";
  return { id, label:id, command:id, args:[], available, health,
    models: available ? [{ id:picked }] : [], supportsModelSelect:available, supportsSessionResume:true };
}
function setup(t: TestContext, useDefault = false, directoryApi: "adapter" | "rpc" = "adapter") {
  const dir = mkdtempSync(join(tmpdir(), "acp-route-"));
  const store = new Store(join(dir, "relay.db"));
  const calls: Array<{deviceId: string; params: RpcParams<"acp.prompt">}> = [];
  const scans: string[] = [];
  const hosts = [host("A"),host("B"),host("C",false),{...host("viewer"),kind:"viewer" as const}];
  const directory = new Map<string,AcpHarnessInfoView[]>([
    ["A",[row("auth_required")]], ["B",[row("healthy")]], ["C",[row("healthy")]],
  ]);
  const cfg: AssistantAcpConfig = { harness, model, fallbackToModel:false };
  const io = {
    probe: async (id:string) => directory.get(id) ?? [],
    answer: async ():Promise<RpcResult<"acp.prompt">> => ({ok:true,text:"收到。",usedHarness:harness}),
  };
  const assistant = new Assistant({
    store,workspace:store.workspace(new Sealer(null)),
    executionMode: useDefault ? "model" : "acp", autoFailover:true, acp: useDefault ? undefined : cfg,
    host: {
      devices: () => hosts, agents: () => [], toViewers: () => {}, log: () => {},
      resolveAcpHarnesses: directoryApi === "rpc" ? undefined : async id => {scans.push(id);return io.probe(id);},
      call: async <M extends RpcMethod>(deviceId:string,method:M,params:RpcParams<M>):Promise<RpcResult<M>> => {
        if (method === "acp.harnesses") {
          scans.push(deviceId);
          return {harnesses:await io.probe(deviceId)} as RpcResult<M>;
        }
        if (method !== "acp.prompt") throw new Error("unexpected method");
        calls.push({deviceId,params:params as RpcParams<"acp.prompt">});
        return await io.answer() as RpcResult<M>;
      },
    },
  });
  t.after(()=>{assistant.close();store.close();rmSync(dir,{recursive:true,force:true});});
  return {
    directory, hosts, calls, scans, io,
    pin(deviceId?:string) {
      assistant.useModels({name:"搭档", voice:false, executionMode:"acp",autoFailover:true,acp:{...cfg,deviceId}});
    },
    async run() {
      assistant.say("确认进度", {id:"viewer", name:"测试"});
      await (assistant as unknown as {chain:Promise<unknown>}).chain;
      return assistant.state().items.filter(i=>i.role==="assistant").at(-1)?.text ?? "";
    },
  };
}

test("cold implicit ACP sends exactly once to a healthy matching host; cold zero-state also considers peers",async t=>{
  for (const zero of [false,true]) {
    const f = setup(t,zero);
    const reply = await f.run();
    assert.deepEqual(f.calls.map(c=>c.deviceId),["B"]);
    assert.match(reply,/收到/);
    assert.deepEqual([...new Set(f.scans)].sort(),["A","B"]);
    assert.equal(f.calls[0]!.params.harness,harness);
    assert.equal(f.calls[0]!.params.fallbacks,undefined);
  }
});

test("explicit selection never redirects, including offline or blocked owners",async t=>{
  for (const device of ["B","A","C"]) {
    const f = setup(t);
    f.pin(device);
    const reply = await f.run();
    assert.deepEqual(f.calls.map(c=>c.deviceId), device === "B" ? ["B"]:[]);
    assert.ok(f.scans.every(x=>x===device));
    if (device!=="B") assert.match(reply,device==="C"? /离线/: /登录/);
  }
});

test("model membership outranks host order and unverified caches; explicit overrides are not reinterpreted",async t=>{
  const f = setup(t);
  f.directory.set("A",[row("healthy","other/selected"),row("healthy",model,"codex")]);
  await f.run();
  assert.deepEqual(f.calls.map(x=>x.deviceId),["B"]);
  f.pin("A");
  await f.run();
  assert.deepEqual(f.calls.map(x=>x.deviceId),["B","A"]);
  assert.equal(f.calls.at(-1)?.params.model,model,"free-form model IDs remain valid");
  f.pin();
  f.directory.set("A",[{...row("healthy"),health:undefined}]);
  await f.run();
  assert.equal(f.calls.at(-1)?.deviceId,"B");
});

test("no prompt with only rejected devices; expose safe specific reasons, never upstream diagnostics",async t=>{
  const f = setup(t);
  f.directory.set("A",[{...row("auth_required"),available:true,models:[{id:model}],probeError:"private-marker"}]);
  f.directory.set("B",[row("quota_exhausted")]);
  const reply = await f.run();
  assert.equal(f.calls.length,0);
  assert.match(reply,/登录/);
  assert.match(reply,/额度/);
  assert.doesNotMatch(reply,/private-marker/);
});

test("one failed preflight skips the host; changed device incarnation is rechecked before any write",async t=>{
  for (const change of ["disconnect","replaced","failed"]) {
    const f = setup(t);
    f.directory.set("A",[row("healthy")]);
    f.io.probe = async id=>{
      if (id==="A") {
        if (change==="failed") throw new Error("private-marker");
        if (change==="disconnect") f.hosts[0]!.online=false;
        else f.hosts[0] = {...host("A"),createdAt:f.hosts[0]!.createdAt+1};
      }
      return f.directory.get(id)!;
    };
    await f.run();
    assert.deepEqual(f.calls.map(c=>c.deviceId),["B"]);
  }
});

test("after dispatch a lost receipt never replays the same prompt on another computer",async t=>{
  const f = setup(t);
  f.directory.set("A",[row("healthy")]);
  f.io.answer=async()=>{throw new Error("connection closed after sending");};
  await f.run();
  assert.deepEqual(f.calls.map(c=>c.deviceId),["A"]);
});

test("both HTTP discovery routes retire stale models and order concurrent reads by device and harness",async()=>{
  for (const oldKind of ["models","harnesses"]) for (const newKind of ["models","harnesses"]) {
    const cache = new Map<string,RelayCachedDeviceHarnesses>();
    const opts={requestedDeviceId:"A",onlineHosts:[host("A")],cache,refresh:false};
    let resolve!:()=>void;
    const ready = new Promise<void>(done=>{resolve=done;});
    async function read(kind:string, health:AcpHarnessHealth, hold=false) {
      const result = row(health);
      if (kind==="harnesses") {
        return (await resolveRelayAcpHarnesses({...opts,fetchFromHost:async()=>{
          if(hold) await ready;
          return {harnesses:[result]};
        }})).harnesses[0]!.models;
      }
      return (await resolveRelayAcpModels({...opts,harness,fetchFromHost:async()=>{
        if(hold) await ready;
        return {harness,health,models:result.models!};
      }})).models;
    }
    await read("harnesses","healthy");
    const late=read(oldKind,"healthy",true);
    const negative=await read(newKind,"quota_exhausted");
    resolve();
    const prior=await late;
    assert.deepEqual(negative,[]);
    assert.deepEqual(prior,[]);
    const entry=()=>cache.get("A")!.harnesses[0]!;
    assert.equal(entry().health,"quota_exhausted");
    assert.deepEqual(entry().models,[]);
    assert.equal(entry().available,false);
    const recovered=await read("models","healthy");
    assert.deepEqual(recovered,[{id:model}]);
    assert.equal(entry().available,true);
    assert.equal(entry().probeError,undefined);
    assert.equal(entry().health,"healthy");
  }
});

import { ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS } from "@herdr-pocket/protocol";
// No live session, no credential, no connection: exercise the exact owner and dispatch boundaries.
test("a route cannot pick an uninspected peer when all positively known peers declined", async t => {
  // The relay directory adapter reports a failed multi-host lookup,
  // whereas an RPC-only host can return a successful *empty* directory.
  for (const api of ["adapter", "rpc"] as const) {
    const f = setup(t, false, api);
    f.directory.set("B", []);
    const answer = await f.run();
    assert.deepEqual([...new Set(f.scans)].sort(), ["A", "B"]);
    assert.equal(f.calls.length, 0);
    assert.match(answer, /检测/);
    assert.match(answer, /登录/);
  }
});

test("after a transport failure even a configured cloud fallback needs a confirmed negative receipt", async () => {
  const {createAcpBackedLlm}=await import("../src/assistant/acpLlmBridge.ts");
  const calls: string[] = [];
  const llm=createAcpBackedLlm({
    sessionKey:"assistant:main", timeoutMs:ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS,
    getAcpConfig:()=>({harness, fallbackToModel:true}),resolveHostDevice:()=>host("A"),
    callAcpPrompt:async id=>{calls.push(id);throw new Error("timeout: private-marker");},
    fallbackLlm:async()=>{calls.push("cloud");throw new Error("not authorized to replay");},
  });
  await assert.rejects(llm({system:"",messages:[{role:"user",content:"应用更改"}],tools:[]}), (e:Error)=>{
    assert.doesNotMatch(e.message,/private-marker|timeout/);
    return /确认/.test(e.message);
  });
  assert.deepEqual(calls,["A"]);
});

test("a probe ending after an Auto or owner change cannot use the previous consent; registered streams always close", async () => {
  const {createAcpBackedLlm}=await import("../src/assistant/acpLlmBridge.ts");
  for(const change of ["auto","owner","lookup"]){
    const calls:string[]=[];
    let enabled=true,valid=true;
    const llm=createAcpBackedLlm({
      sessionKey:"assistant:main", timeoutMs:ACP_ZERO_STATE_DISCOVERY_TIMEOUT_MS,getAcpConfig:()=>({harness,fallbackToModel:true}),
      resolveHostDevice:async()=>{
        if(change==="owner") {valid=false;return;}
        if(change==="auto") enabled=false;
        return host("A");
      },
      currentOwner:()=>valid,isAutoFailoverEnabled:()=>enabled,
      registerStream:()=>{calls.push("open");return ()=>{calls.push("close");};},
      resolveAutoFallbacks:async()=>{if(change==="lookup") throw new Error("lookup");return [];},
      callAcpPrompt:async ()=>{calls.push("sent");return {ok:true,text:"unexpected"};},
      fallbackLlm:async()=>{calls.push("cloud");throw new Error("not authorized");},
    });
    await assert.rejects(llm({system:"",messages:[{role:"user",content:"总结进度"}],tools:[]}));
    assert.deepEqual(calls.filter(x=>x==="sent"||x==="cloud"),[],change);
    assert.equal(calls.filter(x=>x==="open").length,calls.filter(x=>x==="close").length,change);
  }
});

test("directory reads prefer the requested healthy harness; unrelated later scans cannot revive its refusal",async()=>{
  const cache=new Map<string,RelayCachedDeviceHarnesses>();
  const opts={onlineHosts:[host("A"),host("B")],cache,refresh:false};
  const fetchFromHost=async (id:string)=>({harnesses:id==="A"
    ?[row("auth_required"),row("healthy",model,"other")]:[row("healthy")]});
  const best=await resolveRelayAcpHarnesses({...opts,preferredHarness:harness,fetchFromHost});
  assert.equal(best.deviceId,"B");
  const pin={...opts,requestedDeviceId:"A"};
  await resolveRelayAcpHarnesses({...pin,fetchFromHost:async()=>({harnesses:[row("healthy",model,"other")]})});
  const denied=await resolveRelayAcpModels({...pin,harness,fetchFromHost:async()=>({harness,models:[{id:model}]})});
  assert.equal(denied.health,"auth_required");
  assert.deepEqual(denied.models,[]);
  for(const fetchFromHost of [async()=>{throw new Error("private-marker");},async()=>({harness,models:[],error:"private-marker"})]){
    const output=await resolveRelayAcpModels({...pin,harness:"other",fetchFromHost});
    assert.doesNotMatch(JSON.stringify(output),/private-marker/);
  }
  const output=await resolveRelayAcpHarnesses({...pin,fetchFromHost:async()=>{throw new Error("private-marker");}});
  assert.doesNotMatch(JSON.stringify(output),/private-marker/);
});
