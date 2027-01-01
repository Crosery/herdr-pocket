import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isH5Web } from "../src/lib/bridge.ts";
import { initH5Pwa, pwaStore } from "../src/lib/pwa.ts";

// Sandboxing without allow-same-origin changes the document's effective
// origin, not its https: URL. Keep both contexts secure and the URL identical.
function webHost(t: TestContext, opaque: boolean) {
  const location = new URL("https://pocket.example.com/app/");
  const timers = new Map<symbol, () => void>();
  const host = Object.assign(new EventTarget(), {
    location, origin: opaque ? "null" : location.origin, isSecureContext: true,
    setTimeout(fn: () => void) {
      const id = Symbol();
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id: symbol) { timers.delete(id); },
  });
  const top = opaque ? new EventTarget() : host;
  Object.assign(host, { self: host, top, parent: top });

  const entry = "./assets/index-AAA11111.js";
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    documentElement: { setAttribute() {} },
    querySelectorAll: (selector: string) => selector.startsWith("script")
      ? [{ getAttribute: () => entry }] : [],
  });
  const registrations: { script: string; scope: string }[] = [];
  const probes: string[] = [];
  const activity = { reads: 0, updates: 0 };
  const registration = Object.assign(new EventTarget(), {
    async update() { activity.updates++; },
  });
  const worker = Object.assign(new EventTarget(), {
    controller: {},
    async register(script: string, options: { scope: string }) {
      registrations.push({ script, scope: options.scope });
      return registration;
    },
  });
  const navigator = {
    get serviceWorker() {
      activity.reads++;
      if (opaque) throw new DOMException("Sandboxed document", "SecurityError");
      return worker;
    },
  };
  const fetch = async (url: string) => {
    probes.push(url);
    return { ok: true, text: async () => `<script type="module" src="${entry}"></script>` };
  };

  const original = pwaStore.get();
  t.after(() => pwaStore.set(original));
  for (const [key, value] of Object.entries({ window: host, document: doc, navigator, fetch })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  assert.equal(isH5Web(), true);
  return {
    activity, registrations, probes, timers, host,
    runBoot() {
      for (const [id, fn] of [...timers]) {
        timers.delete(id);
        fn();
      }
    },
    resume() {
      doc.dispatchEvent(new Event("visibilitychange"));
      host.dispatchEvent(new Event("online"));
      host.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      worker.dispatchEvent(new Event("controllerchange"));
    },
  };
}

// Let the registration promise and the in-memory response settle, without a clock budget.
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("不透明 iframe：即便地址是 HTTPS 也不碰抛错的 serviceWorker，不注册、探测或接管安装", async t => {
  const page = webHost(t, true);
  const initial = pwaStore.get();
  const cleanup = initH5Pwa();
  try {
    assert.equal(page.timers.size, 0);
    page.runBoot();
    page.resume();
    const install = new Event("beforeinstallprompt", { cancelable: true });
    page.host.dispatchEvent(install);
    await settle();
    assert.equal(install.defaultPrevented, false);
    assert.deepEqual(pwaStore.get(), initial);
    assert.deepEqual(page.activity, { reads: 0, updates: 0 });
    assert.deepEqual(page.registrations, []);
    assert.deepEqual(page.probes, []);
  } finally {
    cleanup();
  }
});

test("普通 HTTPS 页面：注册相对路径的 worker、启动更新检查，退出后停止探测", async t => {
  const page = webHost(t, false);
  const cleanup = initH5Pwa();
  try {
    await settle();
    assert.deepEqual(page.registrations, [{ script: "./sw.js", scope: "./" }]);
    assert.equal(pwaStore.get().swReady, true);
    assert.ok(page.activity.updates > 0);
    assert.ok(page.timers.size > 0);
    page.runBoot();
    await settle();
    assert.equal(page.probes.length, 1);
    const previous = page.activity.updates;
    page.resume();
    await settle();
    assert.ok(page.activity.updates > previous);
    assert.ok(page.probes.length > 1, "restoring a cached page must recheck the entry bundle");
  } finally {
    cleanup();
  }
  const before = { updates: page.activity.updates, probes: page.probes.length };
  page.resume();
  await settle();
  assert.deepEqual({ updates: page.activity.updates, probes: page.probes.length }, before);
  assert.equal(page.timers.size, 0);
});
