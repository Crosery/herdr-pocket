import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Use the real composer, stop/send handlers and the in-process demo relay only.
const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Tooltip from "@radix-ui/react-tooltip";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { AssistantView } from "/src/views/AssistantView.tsx";
import { assistantStore, clearAssistantThread } from "/src/lib/assistant.ts";
import { settingsStore } from "/src/lib/store.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import { createIndependentBot } from "/src/components/collabBotClient.ts";
import { openBotDirectSideSurface } from "/src/lib/botLifecycle.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
const root = createRoot(document.getElementById("test"));
const view = h(Tooltip.Provider, null, h(ToastProvider, null,
  h(AssistantView, { fullStage:true, onOpenAgent() {} })));
window.mount = enabled => flushSync(() => root.render(enabled ? view : null));
window.viewer = (deviceId, server = DEMO_URL) => flushSync(() => settingsStore.set({server, deviceId}));
window.input = () => document.querySelector('[data-conversation]:not([inert]) .composer-input-wrap textarea');
let bot;
window.openRoom = async () => {
  bot ??= await createIndependentBot("展览导赏", "作品讲解", "");
  openBotDirectSideSurface(bot.projectId);
};
window.back = () => document.querySelector('.cb-header [aria-label="返回主助理"]').click();
window.button = id => document.querySelector('[data-testid="assistant-' + id + '-btn"]');
window.clearThread = clearAssistantThread;
window.run = () => input() && assistantStore.get().loaded;
window.hasDraft = (store, text) => Object.values(store).some(v => v.includes(text));
window.viewer("viewer-a");
window.mount(true);
`;

test("unsent main text survives Stop + real reload only within the paired session; send, erase and sign-out retire it", async t => {
  await runRendererProbe(t, {entry, entries: ["src/views/AssistantView.tsx"]}, async page => {
    const reload = async () => {
      const before = await page.evalJson("performance.timeOrigin");
      await page.send("Page.reload");
      await page.waitFor(`performance.timeOrigin !== ${before} && window.run?.()`);
    };
    const type = async (text: string) => {
      await page.evalJson("input().focus(); input().select()");
      await page.send("Input.insertText", {text});
      assert.equal(await page.evalJson("input().value"), text);
    };
    const press = async (id: "stop" | "send") => {
      await page.waitFor(`button("${id}") && !button("${id}").disabled`);
      const point = await page.evalJson(`(() => {
        const control = button("${id}");
        const {left,top,width,height} = control.getBoundingClientRect();
        const x = left + width / 2, y = top + height / 2;
        return control.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      })()`);
      assert.ok(point, id + " must be clickable at its center");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", {type, ...point, button:"left", clickCount:1});
      }
    };
    await page.setViewport(1280, 800);
    await page.waitFor("run()");
    // This demo scenario holds the first turn in flight until the real stop button runs.
    await type("实时巡检家里的电脑与当前浏览器页面");
    await press("send");
    await page.waitFor("button('stop') && !input().value");
    const draft = "练习用草稿\n保留空格  ";
    await type(draft);
    await press("stop");
    await page.waitFor("!button('stop')");
    assert.equal(await page.evalJson("input().value"), draft);
    assert.equal(await page.evalJson("hasDraft(localStorage, '练习用草稿')"), false);
    await reload();
    assert.equal(await page.evalJson("input().value"), draft, "refresh must restore unsent prose, not the dispatched prompt");
    assert.equal(await page.evalJson("hasDraft(sessionStorage, '练习用草稿')"), true);
    await press("send");
    await page.waitFor("!input().value && !hasDraft(sessionStorage, '练习用草稿')");
    await reload();
    assert.equal(await page.evalJson("input().value"), "");

    await type("手动清空");
    await page.evalJson("input().select()");
    await page.send("Input.dispatchKeyEvent", {type:"keyDown", key:"Backspace", windowsVirtualKeyCode:8});
    await page.send("Input.dispatchKeyEvent", {type:"keyUp", key:"Backspace", windowsVirtualKeyCode:8});
    await page.waitFor("!input().value && !hasDraft(sessionStorage, '手动清空')");
    await type("只在此话题");
    await page.evalJson("clearThread()");
    await page.waitFor("!input().value && !hasDraft(sessionStorage, '只在此话题')");

    await type("保留在主助理");
    await page.evalJson("openRoom()");
    await page.waitFor("input()?.closest('[data-conversation=direct]')");
    assert.equal(await page.evalJson("input().value"), "");
    await type("直聊草稿");
    await page.evalJson("back()");
    await page.waitFor("input()?.closest('[data-conversation=main]')");
    assert.equal(await page.evalJson("input().value"), "保留在主助理");
    assert.equal(await page.evalJson("hasDraft(sessionStorage, '直聊草稿')"), false);
    await page.evalJson("openRoom()");
    await page.waitFor("input()?.closest('[data-conversation=direct]')");
    assert.equal(await page.evalJson("input().value"), "直聊草稿");
    await reload();
    assert.equal(await page.evalJson("input().value"), "保留在主助理");

    await type("第一位用户");
    await page.evalJson("viewer('viewer-b')");
    assert.equal(await page.evalJson("input().value"), "");
    await type("第二位用户");
    await page.evalJson("viewer('viewer-b', location.origin)");
    assert.equal(await page.evalJson("input().value"), "");
    await page.evalJson("viewer(null)");
    await type("无身份不保存");
    assert.equal(await page.evalJson("hasDraft(sessionStorage, '无身份不保存')"), false);
    await page.evalJson("viewer('viewer-a')");
    assert.equal(await page.evalJson("input().value"), "");
    await type("离开主台后注销");
    await page.evalJson("mount(false); viewer(null, null)");
    assert.equal(await page.evalJson("hasDraft(sessionStorage, '离开主台后注销')"), false);
    await reload();
    assert.equal(await page.evalJson("input().value"), "");

    // Private browsing can deny access to the entire sessionStorage property.
    await page.evalJson(`mount(false);
      Object.defineProperty(window, "sessionStorage", {
        configurable:true, get() { throw new DOMException("Unavailable", "SecurityError"); }
      });
      mount(true)`);
    await type("仅当前编辑器使用");
  });
});
