import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import { SITE, commandHtml, commandPrompt, fillCommand, parseServer, releaseAssetUrl } from "../../apps/site/src/config.ts";
import { getLang, initI18n, setLang } from "../../apps/site/src/i18n.ts";
import { RELEASE_REPO } from "../../packages/protocol/src/index.ts";

// Resolve only the site's extensionless Vite imports. The real modules run unchanged.
async function siteSections() {
  const site = new URL("../../apps/site/src/", import.meta.url).href;
  const hooks = registerHooks({
    resolve(id, context, next) {
      return next(context.parentURL?.startsWith(site) && ["./config", "./util", "./i18n", "./videoModal"].includes(id)
        ? id + ".ts" : id, context);
    },
  });
  try {
    return await import("../../apps/site/src/sections.ts");
  } finally {
    hooks.deregister();
  }
}

const { initCommands, initDownloads } = await siteSections();

// Node-only host: selector, storage and clipboard edges, not a layout or visual check.
class Control {
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children = new Map<string, Control[]>();
  classes = new Set<string>();
  classList = {
    toggle: (name: string, on: boolean) => on ? this.classes.add(name) : this.classes.delete(name),
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
  };
  value = "";
  href = "";
  textContent = "";
  innerHTML = "";
  focused = false;
  listeners = new Map<string, Array<(event: { currentTarget: Control }) => unknown>>();
  addEventListener(name: string, fn: (event: { currentTarget: Control }) => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  async fire(name: string) {
    for (const fn of this.listeners.get(name) ?? []) await fn({ currentTarget: this });
  }
  setAttribute(key: string, value: string) { this.attrs.set(key, value); }
  getAttribute(key: string) { return this.attrs.get(key) ?? null; }
  focus() { this.focused = true; }
  scrollIntoView() {}
  querySelectorAll(selector: string) { return this.children.get(selector) ?? []; }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  add(selector: string, node = new Control()) {
    this.children.set(selector, [...this.querySelectorAll(selector), node]);
    return node;
  }
}

function globals(t: TestContext, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test("官网首次部署：无效地址不可复制，合法地址填入命令，语言切换和迟到回执不串用", async (t) => {
  const root = new Control();
  const document = Object.assign(root, { documentElement: new Control(), title: "" });
  const input = root.add("#server-input");
  const admin = root.add("#srv-admin");
  const title = root.add("[data-i18n]");
  title.dataset.i18n = "hero.ctaDownload";
  const original = "下载 " + SITE.name;
  title.innerHTML = original;
  const box = root.add("[data-cmd]");
  box.dataset.cmd = "computerInstall";
  const display = box.add(".cmd-text");
  const copy = box.add(".cmd-copy");
  const label = copy.add(".copy-label");
  box.add(".copy-label", label);
  const storage = new Map<string, string>();
  const writes: string[] = [];
  let finish: (() => void) | undefined;
  globals(t, {
    document,
    navigator: { platform: "Linux", clipboard: {
      writeText(text: string) {
        writes.push(text);
        return new Promise<void>((resolve) => { finish = resolve; });
      },
    } },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });

  assert.equal(initI18n(), "zh");
  initCommands();
  await copy.fire("click");
  assert.ok(input.focused);
  assert.deepEqual(writes, []);
  for (const bad of ["pocket.example.com", "https://user@relay.test", "ftp://relay.test", "relay.test?next=other", "relay.test/extra"]) {
    input.value = bad;
    await input.fire("input");
    await copy.fire("click");
    assert.equal(input.getAttribute("aria-invalid"), "true", bad);
    assert.equal(storage.has(SITE.serverStorageKey), false);
    assert.ok(!admin.innerHTML.includes("href="));
    assert.deepEqual(writes, []);
  }

  input.value = " HTTPS://Relay.Test:443/ ";
  await input.fire("input");
  assert.equal(input.getAttribute("aria-invalid"), "false");
  assert.equal(storage.get(SITE.serverStorageKey), "https://relay.test");
  assert.ok(admin.innerHTML.includes('href="https://relay.test/admin"'));
  assert.ok(admin.innerHTML.includes('rel="noopener"'));
  const pending = copy.fire("click");
  assert.equal(writes.length, 1);
  assert.ok(writes[0]!.endsWith("--server https://relay.test"));
  assert.ok(writes[0]!.includes("/scripts/install-host.sh"));
  assert.ok(!writes[0]!.includes("<span"));

  input.value = "next.test";
  await input.fire("input");
  setLang("en");
  assert.notEqual(title.innerHTML, original);
  assert.ok(title.innerHTML.includes(SITE.name));
  const ready = label.textContent;
  assert.ok(finish);
  finish();
  await pending;
  assert.equal(copy.dataset.state, undefined, "a stale write must not mark the new address as copied");
  assert.equal(label.textContent, ready);
  const fresh = copy.fire("click");
  assert.equal(writes.length, 2);
  assert.ok(writes[1]!.endsWith("--server https://next.test"));
  finish();
  await fresh;
  assert.equal(copy.dataset.state, "copied");
  assert.notEqual(label.textContent, ready);
  setLang("zh");
  assert.equal(getLang(), "zh");
  assert.equal(title.innerHTML, original);
  assert.equal(copy.dataset.state, undefined);
  assert.ok(display.innerHTML.includes("next.test"));
  assert.ok(!display.innerHTML.includes("relay.test"));
  input.value = "";
  await input.fire("input");
  assert.equal(storage.has(SITE.serverStorageKey), false);
  assert.ok(!admin.innerHTML.includes("href="));
});

test("安装指南：平台命令区分域名与完整地址，中英文占位文本仅作展示", () => {
  const server = parseServer("http://Relay.Test:7420/");
  assert.deepEqual(server, { host: "relay.test", url: "http://relay.test:7420" });
  assert.ok(server && typeof server === "object");
  for (const lang of ["zh", "en"] as const) {
    const install = fillCommand(SITE.commands.computerInstallWindows, server, lang);
    assert.ok(install.endsWith("-Server " + server.url));
    assert.ok(install.includes("/scripts/install-host.ps1"));
    const domain = fillCommand(SITE.commands.serverScript, server, lang);
    assert.ok(domain.endsWith("--domain " + server.host));
    const placeholder = fillCommand(SITE.commands.computerInstall, null, lang);
    assert.ok(placeholder.includes(SITE.serverPlaceholder[lang]));
    const rendered = commandHtml(placeholder, commandPrompt("computerInstall"));
    assert.ok(!rendered.includes(SITE.serverPlaceholder[lang]));
    assert.ok(rendered.includes("&lt;") && rendered.includes("&gt;"));
  }
  assert.equal(parseServer("pocket.example.org."), "example");
  assert.equal(parseServer("   "), null);
});

test("官方下载链接：固定版本和带 v 标签一致，平台安装包指向同一个公开发布仓库", () => {
  for (const version of [SITE.latestVersion, SITE.stableVersion]) {
    for (const suffix of ["-android-arm64.apk", "-harmonyos-arm64.hap", "-ios-arm64.ipa", "-macos-arm64.dmg",
      "-macos-x64.dmg", "-windows-x64-setup.exe", "-windows-x64.msi", "-linux-x64.deb", "-linux-x64.AppImage", ".tar.gz"]) {
      const href = releaseAssetUrl(suffix, version);
      assert.equal(releaseAssetUrl(suffix, " v" + version + " "), href);
      assert.equal(href, "https://github.com/" + RELEASE_REPO + "/releases/download/v" + version + "/atmamis-" + version + suffix);
    }
  }
});

test("离线访问下载入口：优先识别移动系统，不误荐桌面安装包，也不请求发布服务", (t) => {
  const root = new Control();
  const platforms = ["android", "harmony", "ios", "macos", "windows", "linux"];
  const cards = platforms.map((os) => {
    const card = root.add(".dl-hub-card[data-os]");
    card.dataset.os = os;
    return card;
  });
  const visitor = { userAgent: "" };
  let requests = 0;
  globals(t, { document: root, location: { protocol: "file:" }, navigator: visitor,
    fetch: async () => { requests++; throw new Error("offline"); } });
  for (const [agent, expected] of [
    ["Linux Android", "android"], ["Linux Android OpenHarmony", "harmony"], ["iPhone like Mac OS", "ios"],
    ["Macintosh", "macos"], ["Windows", "windows"], ["Linux X11", "linux"],
  ]) {
    visitor.userAgent = agent!;
    initDownloads();
    assert.deepEqual(cards.filter(card => card.classes.has("is-recommended")).map(card => card.dataset.os), [expected]);
  }
  assert.equal(requests, 0);
});
