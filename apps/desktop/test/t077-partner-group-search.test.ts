import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantPhonePartnerTab } from "/src/components/AssistantPhonePartnerTab.tsx";
import { computeAssistantPhoneLayout } from "/src/lib/assistantPhoneState.ts";
import { teaHouseStore } from "/src/lib/teaHouse.ts";
import { assistantStore } from "/src/lib/assistant.ts";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-pages.css";

// Do not open a live engine; deliver snapshots directly to the real room list.
assistantStore.set({settings:{...assistantStore.get().settings,teaHouseEnabled:false}});
const rooms = [
  { id:"old",kind:"group",title:"Studio 展览",updatedAt:1 },
  { id:"recent",kind:"group",title:"STUDIO 播报",updatedAt:2 },
  { id:"other",kind:"group",title:"参观接待",updatedAt:3 },
  { id:"private",kind:"dm",title:"Studio 私信",updatedAt:4 },
];
teaHouseStore.set({ready:true, vaultLocked:false, identity:{identityId:"owner",displayName:"讲解员"},
  peers:[], rooms, messagesByRoom:{}, unreadByRoom:{}});
const root = createRoot(document.getElementById("test"));
document.documentElement.dataset.calm="";
window.run = theme => {
  document.documentElement.dataset.theme=theme;
  const width = computeAssistantPhoneLayout(innerWidth,0,true).phoneWidth;
  flushSync(()=>root.render(h(ToastProvider,null,h("div", {className:"ap-screen",style:{width,flex:"none"}},
    h(AssistantPhonePartnerTab)))));
};
window.read = () => ({
  titles:Array.from(document.querySelectorAll("[data-testid=phone-group-row] strong"),el=>el.innerText),
  notice:document.querySelector("[data-testid=assistant-phone-partners] .ap-note")?.innerText ?? "",
});
window.choose = async () => {
  const button = document.querySelector(".ap-button-pair button:last-child");
  button.scrollIntoView({block:"center"});
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  const rect=button.getBoundingClientRect(),x=rect.x+rect.width/2,y=rect.y+rect.height/2;
  return {x,y,hit:button.contains(document.elementFromPoint(x,y))};
};
window.input = document.querySelector.bind(document,"input[aria-label=搜索伙伴]");
window.clearRooms = () => flushSync(()=>teaHouseStore.set({rooms:[]}));
`;

test("group search: matching rows and the empty hint agree for mixed case, outer whitespace and live removals", async t => {
  await runRendererProbe(t,{entry,entries:["src/components/AssistantPhonePartnerTab.tsx"]},async page=>{
    const search = async (query:string) => {
      await page.evalJson("input().select()");
      if (query) await page.send("Input.insertText",{text:query});
      else for (const type of ["keyDown","keyUp"])
        await page.send("Input.dispatchKeyEvent",{type,key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8});
      await page.waitFor(`input().value === ${JSON.stringify(query)}`);
      return page.evalJson("read()");
    };
    const desired = {titles:["STUDIO 播报","Studio 展览"], notice:""};
    for (const [width,height,theme] of [[1440,900,"light"],[390,700,"dark"]] as const) {
      await page.setViewport(width,height);
      await page.evalJson(`run("${theme}")`);
      const {x,y,hit}=await page.evalJson("choose()");
      assert.equal(hit,true);
      for (const type of ["mouseMoved","mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
      await page.waitFor('document.querySelector(".ap-button-pair button:last-child").ariaPressed === "true"');
      const small = await search("studio");
      if (process.env.T077_SCREENSHOTS) {
        const clip = await page.evalJson('document.querySelector(".ap-screen").getBoundingClientRect().toJSON()');
        const shot = await page.send("Page.captureScreenshot",{format:"png",clip:{...clip,scale:1}});
        writeFileSync(join(process.env.T077_SCREENSHOTS,`group-${width}-${theme}.png`),Buffer.from(shot.data,"base64"));
      }
      assert.deepEqual({small,padded:await search("  StUdIo  ")},{small:desired,padded:desired});
      assert.deepEqual(await search("私信"),{titles:[],notice:"没有匹配的结果"});
      assert.deepEqual(await search("   "),{titles:["参观接待",...desired.titles],notice:""});
      assert.deepEqual(await search("STUDIO"),desired);
    }
    await page.evalJson("clearRooms()");
    assert.deepEqual(await page.evalJson("read()"),{titles:[],notice:"没有匹配的结果"});
    assert.deepEqual(await search(""),{titles:[],notice:"从右上角发起群聊。"});
  });
});
