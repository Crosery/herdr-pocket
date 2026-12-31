import assert from "node:assert/strict";
import {runRendererProbe} from "./_v0347Renderer.mjs";

const entry = String.raw`
import {createElement as h} from "react";
import {createRoot} from "react-dom/client";
import {flushSync} from "react-dom";
import {Provider} from "@radix-ui/react-tooltip";
import {ToastProvider} from "/src/components/PocketUI.tsx";
import {PureAssistantStage} from "/src/components/PureAssistantStage.tsx";
import {settingsStore,liveStore} from "/src/lib/store.ts";
import {attentionStore,isRuntimeAgentAttentionDismissed} from "/src/lib/attentionCenter.ts";
import {taskBoardStore} from "/src/lib/taskBoardStore";
import {assistantPhoneStore} from "/src/lib/assistantPhoneState";
import {openPhone} from "/src/lib/phoneNavigation";
import {assistantConfigStore,assistantStore} from "/src/lib/assistant";
import {assistantSourcesStore} from "/src/lib/assistantSourcesStore";
import {setAssistantPhoneSkin,setGlobalDefaultPhoneSkin,BUILTIN_PHONE_SKINS} from "/src/lib/phoneSkinStore";
import {BOT_AVATAR_OPTIONS} from "/src/lib/botAvatars";
import {assetUrl} from "/src/lib/bridge";
import {DEMO_URL,mockApi} from "/src/lib/mock";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-pages.css";
import "/src/styles/radio-command.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-hud.css";
const root=createRoot(document.getElementById("test"));
settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
assistantConfigStore.set({loaded:true,config:mockApi.configView()});
document.documentElement.dataset.calm="";
window.run=()=>{
  flushSync(()=>root.render(h(Provider,null,h(ToastProvider,null,
    h("div",{className:"v3",style:{height:"100vh"}},h("div",{className:"v3-work"},
      h("div",{className:"v3-stage-surface is-assistant-enter"},h(PureAssistantStage))))))));
};
window.phoneFixture = {
  clear(){
    assistantSourcesStore.set({sources:[],pocketInternalEnabled:false});
    taskBoardStore.resetForTest({feeds:[],tasks:[]});
    assistantConfigStore.set({config:{...mockApi.configView(),connectors:[]}});
  },
  avatars: BOT_AVATAR_OPTIONS.map(item=>assetUrl(item.fallbackAsset)),
  fit(id,index){
    const choice=BUILTIN_PHONE_SKINS[index].id;
    if(id) setAssistantPhoneSkin(id,choice);
    else setGlobalDefaultPhoneSkin(choice);
    return choice;
  },
};
window.pin=route=>{
  flushSync(()=>{
    assistantStore.set({voice:false});
    openPhone(route);
  });
  return assistantPhoneStore.get().presenceMode;
};
window.seed=(agent)=>{
  const {deviceId}=agent;
  liveStore.set({devices:{[deviceId]:{id:deviceId,name:"测试电脑",online:true}},agents:{[deviceId]:[agent]}});
  assistantSourcesStore.set({pocketInternalEnabled:true,sources:[]});
  window.ack=()=>[isRuntimeAgentAttentionDismissed(agent),attentionStore.get().dismissSeq];
};
window.calendar=()=>taskBoardStore.resetForTest({feeds:[],tasks:[
  {id:"pending",title:"待提醒",dateKey:"2026-12-29",triggerAssistant:true,status:"open"},
  {id:"done",title:"已完成提醒",dateKey:"2026-12-29",triggerAssistant:true,status:"done"}
]});
`;

export async function checkStage(t, verify) {
  await runRendererProbe(t,{entry,entries:["src/components/PureAssistantStage.tsx"]},async page=>{
    await page.setViewport(1440,900);
    await page.evalJson("run()");
    const selector=id=>JSON.stringify(id.startsWith(".") ? id : '[data-testid="'+id+'"]');
    const el=id=>"document.querySelector("+selector(id)+")";
    const wait=id=>page.waitFor(el(id)+"?.getBoundingClientRect()?.width>0");
    const click=async id=>{
      await wait(id);
      const point=await page.evalJson(`(async()=>{
        await document.fonts.ready;
        await Promise.allSettled(document.getAnimations().filter(a=>Number.isFinite(a.effect.getComputedTiming().endTime)).map(a=>a.finished));
        const el=${el(id)};
        el.scrollIntoView({block:"center",behavior:"instant"});
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        return {x,y,hit:el.contains(document.elementFromPoint(x,y)),inside:r.top>=0&&r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight};
      })()`);
      assert.ok(point.inside && point.hit,id+" must be reachable");
      for(const type of ["mousePressed","mouseReleased"])
        await page.send("Input.dispatchMouseEvent",{type,x:point.x,y:point.y,button:"left",clickCount:1});
    };
    const open=async type=>{
      if (!await page.evalJson('!!document.querySelector(".ap-screen")')) {
        await click("assistant-phone-ear");
      }
      await click("assistant-phone-tab-settings");
      await click("phone-settings-sources-row");
      await wait("phone-source-hub");
      await click("phone-add-"+type);
      const form=type==="connection"?"social-account-inline-form":"assistant-add-source-inline";
      if(type==="connection"){
        await click("social-account-add-btn");
        await click("social-platform-qq");
      }
      await wait(form);
      assert.equal(await page.evalJson(`!!${el(form)}.closest(".ap-screen") &&
        !document.querySelector(".pk-dialog,.pk-modal,.ap-screen a[href],.v3-dot-drawer [data-space=social]")`),true);
    };
    await verify({page,click,wait,open});
  });
}

export async function checkPhoneSources(t,verify) {
  await checkStage(t,async ({page,click,wait,open})=>{
    await wait("assistant-threads-trigger");
    await verify({page,click,wait,open});
  });
}
