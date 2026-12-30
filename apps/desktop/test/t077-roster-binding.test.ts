import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { UNBOUND_BOT_REPO } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { PROJECT_BOT_API_PREFIX, PROJECT_BOT_OVERVIEW_PATH } from "@herdr-pocket/protocol";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { BotTeamRosterSection } from "/src/components/BotTeamRosterSection.tsx";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { botSideSurfaceStore } from "/src/lib/botLifecycle.ts";
import { BOT_AVATAR_OPTIONS } from "/src/lib/botAvatars.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/radio-command.css";
const root=createRoot(document.getElementById("test"));
const bots=[];
window.requests=[];
window.fetch=async(url,opts)=>{
  const path=new URL(url,location.href).pathname;
  if(path===PROJECT_BOT_API_PREFIX && opts.method==="POST"){
    const payload=JSON.parse(opts.body);
    requests.push(payload);
    if(window.rejectSave)return Response.json({error:{code:"internal",message:"private-error"}},{status:503});
    const bot={...payload,projectId:crypto.randomUUID()};
    bots.push({bot});
    return Response.json({bot});
  }
  if(path===PROJECT_BOT_OVERVIEW_PATH)return Response.json({projects:bots});
  throw Error("Unexpected request");
};
window.run=()=>{
  settingsStore.set({server:"https://pocket.example.com",deviceId:crypto.randomUUID()});
  document.getElementById("test").style.height="100vh";
  flushSync(()=>root.render(h(ToastProvider,null,
    h("aside",{className:"v3-dot-card rc-command",id:"assistant-profile",style:{overflowY:"auto"}},
      h(BotTeamRosterSection,{onCloseCard:()=>{}})))));
};
window.connect=online=>liveStore.set(online?{
  devices:{host:{id:"host",name:"展馆电脑",kind:"host",online:true}},
  spaces:{host:[{id:"expo",name:"展览策划",folder:"/workspace/demo"},{id:"empty",name:"未设目录"}]},
}:{devices:{},spaces:{}});
window.created=()=>botSideSurfaceStore.get().botId===bots.at(-1)?.bot.projectId;
window.optionsCount=BOT_AVATAR_OPTIONS.length;
window.by=id=>document.querySelector('[data-testid="'+id+'"]');
window.pick=label=>[...document.querySelectorAll('[role=option]')].find(e=>e.textContent.includes(label));
window.submit=()=>by("bot-team-create-submit-btn");
window.probe=async el=>{
  el.scrollIntoView({block:"nearest",behavior:"instant"});
  await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished));
  const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
  return {x,y,hit:el.contains(document.elementFromPoint(x,y)),inside:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight};
};
`;

test("team creation binds only the chosen workspace, supports no directory and separates the full avatar grid from submit", async t => {
  await runRendererProbe(t,{entry,entries:["src/components/BotTeamRosterSection.tsx"]},async page=>{
    const click=async (expr:string)=>{
      await page.waitFor("!!("+expr+")");
      const {x,y,hit,inside}=await page.evalJson("probe("+expr+")");
      assert.ok(hit&&inside,expr+" must be reachable");
      for(const type of ["mouseMoved","mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
    };
    const tap=(id:string)=>click("by("+JSON.stringify(id)+")");
    const enter=async (id:string,text:string)=>{
      await tap(id);
      await page.send("Input.insertText",{text});
    };
    const select=async(label:string)=>{
      await click('document.querySelector("[aria-label=绑定工作空间]")');
      await click("pick("+JSON.stringify(label)+")");
      await page.waitFor('!document.querySelector(".pk-select-item")');
    };
    const capture=async(label:string)=>{
      const dir=process.env.PROFILE_SCREENSHOT_DIR;
      if(!dir)return;
      const clip=await page.evalJson(`(async()=>{
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished));
        return document.getElementById("assistant-profile").getBoundingClientRect().toJSON();
      })()`);
      const image=await page.send("Page.captureScreenshot",{format:"png",clip:{...clip,scale:1}});
      writeFileSync(join(dir,"add-team-"+label+".png"),Buffer.from(image.data,"base64"));
    };

    await page.setViewport(1480,981);
    await page.evalJson("run()");
    await tap("bot-team-empty-add-btn");
    const form='by("bot-team-inline-create")';
    assert.match(await page.evalJson(form+".innerText"),/不绑定工作空间/);
    assert.deepEqual(await page.evalJson('[submit().disabled,!!by("bot-team-create-avatar-grid"),!!by("bot-team-create-path-input")]'),[true,false,false]);
    await capture("unbound");
    await enter("bot-team-create-name-input","展览助手");
    await tap("bot-team-avatar-toggle");
    await page.waitFor('!!by("bot-team-create-avatar-grid")');
    assert.ok(await page.evalJson(`(()=>{
      const grid=by("bot-team-create-avatar-grid"), cells=grid.querySelectorAll("[role=option]");
      const last=cells[cells.length-1].getBoundingClientRect();
      return cells.length===optionsCount && grid.scrollHeight<=grid.clientHeight && last.bottom<submit().getBoundingClientRect().top;
    })()`));
    await capture("avatars");
    const avatarId=await page.evalJson('by("bot-team-create-avatar-grid").lastElementChild.dataset.testid');
    await tap(avatarId);
    await page.waitFor('!by("bot-team-create-avatar-grid")');
    await select("手动输入本地路径");
    await enter("bot-team-create-path-input","   ");
    assert.equal(await page.evalJson("submit().disabled"),true);
    await page.evalJson('document.documentElement.dataset.theme="dark"');
    await capture("manual");
    await enter("bot-team-create-path-input","/workspace/demo");
    assert.equal(await page.evalJson("submit().disabled"),false);
    await select("不绑定工作空间");
    await click("submit()");
    await page.waitFor("requests.length===1&&created()");
    assert.deepEqual(await page.evalJson('requests.map(p=>[p.name,p.roleKind,p.repoPath,p.avatarId,!!p.deviceId,!!p.advisorEnabled])'),
      [["展览助手","specialist",UNBOUND_BOT_REPO,avatarId.replace("bot-avatar-option-",""),false,false]]);

    await page.setViewport(780,720);
    await tap("bot-team-add-toggle-btn");
    await enter("bot-team-create-name-input","展厅策划");
    await page.evalJson("connect(true)");
    await select("未设目录");
    assert.equal(await page.evalJson("submit().disabled"),true);
    await select("展览策划");
    assert.equal(await page.evalJson("submit().disabled"),false);
    await page.evalJson("connect(false)");
    await page.waitFor("submit().disabled");
    await page.evalJson("connect(true)");
    await select("展览策划");
    await capture("bound");
    await page.evalJson("window.rejectSave=true");
    await click("submit()");
    await page.waitFor('!!by("bot-team-create-error")');
    assert.doesNotMatch(await page.evalJson(form+".innerText"),/private-error/);
    await page.evalJson("window.rejectSave=false");
    await click("submit()");
    await page.waitFor("requests.length===3&&created()");
    assert.deepEqual(await page.evalJson('requests.at(-1).repoPath'),"/workspace/demo");
    assert.deepEqual(await page.evalJson('[requests.at(-1).deviceId,requests.at(-1).spaceId,requests.at(-1).name]'),["host","expo","展厅策划"]);
    await tap("bot-team-add-toggle-btn");
    await enter("bot-team-create-name-input","展览助手");
    assert.equal(await page.evalJson("submit().disabled"),true);
    await enter("bot-team-create-name-input","二组");
    await select("手动输入本地路径");
    assert.equal(await page.evalJson("submit().disabled"),true);
    await enter("bot-team-create-path-input","  /workspace/demo  ");
    await click("submit()");
    await page.waitFor("requests.length===4&&created()");
    assert.deepEqual(await page.evalJson('[requests.at(-1).repoPath,!!requests.at(-1).deviceId,!!requests.at(-1).spaceId]'),
      ["/workspace/demo",false,false]);
  });
});
