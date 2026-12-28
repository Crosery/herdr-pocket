import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AcpHarnessInfoView, Device } from "@herdr-pocket/protocol";

import test from "node:test";
import { createAcpCatalogClient } from "../src/lib/acpCatalogClient.ts";
import { verifyAcpReadOwnership } from "../../mobile/test/_v0347AcpCacheContract.ts";

test("desktop: an authoritative ACP refusal fences old model and directory reads",async()=>{
  await verifyAcpReadOwnership(requestApi=>createAcpCatalogClient({
    requestApi,getServer:()=>"https://pocket.example.com",getEpoch:()=>0,isMock:()=>false,
    mockHarnesses:()=>({deviceId:null,harnesses:[]}),
  }));
});

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const {outputText} = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return {format:"module",source:outputText,shortCircuit:true};
  },
});

const host = (id:string,online=true):Device => ({id,name:id,kind:"host",online,createdAt:0,lastSeenAt:0});
const rows: AcpHarnessInfoView[] = [
  {id:"codex",label:"Codex",command:"codex",args:[],available:true,health:"healthy",
    supportsModelSelect:true,supportsSessionResume:true,models:[{id:"Work Pro"}]},
  {id:"omp",label:"OMP",command:"omp",args:[],available:true,supportsModelSelect:true,supportsSessionResume:true},
];
const denied: AcpHarnessInfoView = {...rows[0]!,available:false,health:"quota_exhausted",models:[]};

test("desktop: denied harness can't offer the current model or static alternatives even with a warm parent",async()=>{
  const {AssistantUnifiedModelPopover}=await import("../src/components/AssistantUnifiedModelPopover");
  const {mergeAcpHarnessCatalog}=await import("../src/components/AcpHarnessGridPicker");
  const poisoned={...denied,available:true,models:rows[0]!.models};
  const result=mergeAcpHarnessCatalog([poisoned]).find(h=>h.id===denied.id)!;
  assert.equal(result.available,false);
  assert.ok(!result.models?.length);
  const markup=renderToStaticMarkup(createElement(AssistantUnifiedModelPopover,{
    embedded:true,acpOnly:true,cfg:null,driverMode:"model",activeAgentKey:null,
    selectedAcp:{harness:"codex",model:"Work Pro"},harnesses:[poisoned],
    onSelectAcp:assert.fail,onSelectHttpModel:assert.fail,
  }));
  assert.match(markup,/额度已用尽/u);
  assert.doesNotMatch(markup,/Work Pro|跟随智能体默认模型|role="option"/u);
});

test("desktop: device chooser shows verified counts only, faults on their owner and offline pins; Auto survives JSON",async()=>{
  const {AcpDevicePicker, acpDeviceOptions, switchAcpDevice}=await import("../src/components/AcpDevicePicker");
  const devices=[host("work"),host("laptop"),host("studio"),host("absent",false),{...host("phone"),kind:"viewer" as const}];
  const read=(id:string)=>id==="work"?rows:id==="laptop"?[denied]:[{...denied,health:"auth_required" as const}];
  const options=acpDeviceOptions(devices,"absent","codex",read);
  assert.deepEqual(options.map(o=>o.value),["","work","laptop","studio","absent"]);
  assert.match(options[1]!.badge!,/1 就绪/);
  assert.match(options[2]!.badge!,/额度/);
  assert.match(options[3]!.badge!,/登录/);
  assert.match(options[4]!.badge!,/离线/);
  assert.equal(acpDeviceOptions(devices,"","codex",read).some(o=>o.value==="absent"),false);
  assert.equal(acpDeviceOptions(devices,"lost","codex",read).at(-1)?.value,"lost");
  const first={deviceId:"work",harness:"codex",model:"Work Pro",effort:"high"};
  const pinned=switchAcpDevice(first,"laptop",read);
  assert.equal(pinned.deviceId,"laptop");
  assert.equal(first.deviceId,"work");
  assert.deepEqual(pinned, {...first, deviceId:"laptop", model:"", effort:""});
  assert.equal(switchAcpDevice(first,"other",()=>rows).model,first.model);
  assert.equal(switchAcpDevice(first,"other",()=>[]).model,first.model,"a missing scan is not proof of revocation");
  assert.equal(switchAcpDevice(first,"other",()=>[{...rows[0]!,models:[{id:"Travel"}]}]).model,"");
  assert.equal(switchAcpDevice(first,"other",()=>[{...rows[0]!,authRequired:true}]).model,"");
  assert.equal(switchAcpDevice(first,"other",()=>[{...rows[0]!,health:"unavailable"}]).model,"");
  const automatic=JSON.parse(JSON.stringify(switchAcpDevice(pinned,"",read)));
  assert.equal(automatic.deviceId,"","undefined would retain the old pin after merging");
  const markup=renderToStaticMarkup(createElement(AcpDevicePicker,{
    hosts:devices, selected:"absent",harness:"codex",disabled:false,onSelect:assert.fail,
  }));
  assert.match(markup,/role="combobox"/u);
  assert.match(markup,/aria-label="运行电脑"/u);
  assert.match(markup,/离线/u);
  assert.match(markup,/class="pk-select-trigger/u);
  // The primitive may include its own hidden form mirror; it must not be focusable.
  for (const [tag] of markup.matchAll(/<select\b[^>]*>/giu)) {
    assert.match(tag,/aria-hidden="true"/u);
    assert.match(tag,/tabindex="-1"/iu);
  }
});

test("desktop: wide labels and missing hosts never migrate badges or saved choices to adjacent computers", async () => {
  const { acpDeviceOptions, switchAcpDevice } = await import("../src/components/AcpDevicePicker");
  // Exhaust the Cartesian product, not just one favorable device ordering.
  const states = ["healthy", "auth_required", "quota_exhausted", "unavailable", "waiting", "offline"] as const;
  const tags = { healthy: "1 就绪", auth_required: "需登录", quota_exhausted: "无额度",
    unavailable: "不可用", waiting: "待检测", offline: "离线" };
  const ids = ["local", "remote", "backup"];
  const active = { harness: "codex", deviceId: ids[0]!, model: "Work Pro", effort: "high" };
  for (const a of states) for (const b of states) for (const c of states) {
    const facts = [a, b, c];
    const devices = ids.map((id, i) => ({ ...host(id, facts[i] !== "offline"), name: "工作电脑 · " + id }));
    const read = (id: string) => {
      const health = facts[ids.indexOf(id)];
      assert.ok(health && health !== "offline", "offline pins must not be probed");
      return health === "waiting" ? [] : [{ ...rows[0]!, health }];
    };
    for (const order of [devices, [...devices].reverse()]) {
      const opts = acpDeviceOptions(order, active.deviceId, active.harness, read);
      assert.equal(opts[0]?.badge, devices.filter(h => h.online).length + " 在线");
      for (const [i, device] of devices.entries()) {
        const state = facts[i]!;
        const opt = opts.find(o => o.value === device.id);
        if (state === "offline" && device.id !== active.deviceId) {
          assert.equal(opt, undefined);
          continue;
        }
        assert.equal(opt?.label, device.name);
        assert.ok(opt?.badge?.includes(tags[state]));
        if (device.id === active.deviceId) continue;
        const changed = switchAcpDevice(active, device.id, read);
        const keep = state === "healthy" || state === "waiting";
        assert.equal(changed.deviceId, device.id);
        assert.equal(changed.model, keep ? active.model : "");
        assert.equal(changed.effort, keep ? active.effort : "");
      }
    }
  }
});
