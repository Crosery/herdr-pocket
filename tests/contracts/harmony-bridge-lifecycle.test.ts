import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";

// The bridge has no ArkUI syntax. Use Node's TypeScript loader on the real class.
// Only the OS adapters are simulated. This is not a device/ArkWeb acceptance run.
async function loadBridge() {
  const target = new URL("../../apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets", import.meta.url);
  const kits = new Map([
    ["@kit.AbilityKit","export const abilityAccessCtrl={}, bundleManager={}, common={}, Permissions={}, Want={};"],
    ["@kit.ArkData","export const preferences={};"],
    ["@kit.BasicServicesKit","export const BusinessError={}, deviceInfo={}, pasteboard={};"],
    ["@kit.NotificationKit","export const notificationManager={};"],
  ]);
  const hooks = registerHooks({
    resolve(id, context, next) {
      const stub = context.parentURL === target.href && kits.get(id);
      return stub ? {url:"data:text/javascript,"+encodeURIComponent(stub), shortCircuit:true} : next(id,context);
    },
    load(url,context,next) {
      return next(url,url === target.href ? {...context,format:"module-typescript"} : context);
    },
  });
  try {
    const { PocketHarmonyBridge } = await import("../../apps/harmony/entry/src/main/ets/bridge/PocketHarmonyBridge.ets");
    return PocketHarmonyBridge;
  } finally {
    hooks.deregister();
  }
}

test("鸿蒙：页面未就绪时先缓存链接，回调失败不重入，重挂仅重放一次", async () => {
  const Bridge = await loadBridge();
  const bridge = new Bridge();
  const link = () => new URL(randomUUID(), "https://pocket.example.com/").href;
  const first = link(), next = link();
  const received: string[] = [];
  bridge.setPendingOpenUrl(first);
  bridge.setOpenUrlListener((url:string) => {
    received.push(url);
    // A failed ArkWeb dispatch must not recursively notify the same listener.
    if (received.length === 1) bridge.bufferPendingOpenUrl(url);
  });
  assert.deepEqual(received,[first]);
  bridge.setOpenUrlListener(null);
  const consume = (url:string) => { received.push(url); };
  bridge.setOpenUrlListener(consume);
  bridge.setOpenUrlListener(consume);
  assert.deepEqual(received,[first,first]);
  assert.equal(bridge.takePendingOpenUrl(),"");
  bridge.setPendingOpenUrl(next);
  assert.deepEqual(received,[first,first,next]);
});

test("鸿蒙：主题刷新仅向当前页面重放有效模式，回到跟随系统不强制暗色", async () => {
  const Bridge = await loadBridge();
  const bridge = new Bridge();
  const writes: boolean[] = [], observed: string[] = [];
  const original = Object.getOwnPropertyDescriptor(globalThis,"AppStorage");
  Object.defineProperty(globalThis,"AppStorage",{configurable:true,value:{
    setOrCreate(_key:string,dark:boolean){ writes.push(dark); },
  }});
  try {
    bridge.setTheme(" DARK ");
    bridge.setThemeListener((mode:string)=>observed.push(mode));
    bridge.setTheme(randomUUID());
    assert.equal(bridge.getTheme(),"dark");
    bridge.setTheme("light");
    bridge.setTheme("system");
    bridge.setThemeListener(null);
    bridge.setThemeListener((mode:string)=>observed.push(mode));
    assert.deepEqual(writes,[true,false]);
    assert.deepEqual(observed,["dark","light","system"]);
    assert.equal(bridge.getTheme(),"system");
  } finally {
    if (original) Object.defineProperty(globalThis,"AppStorage",original);
    else Reflect.deleteProperty(globalThis,"AppStorage");
  }
});
