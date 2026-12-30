import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { DIRECT_PORTAL_FS_PREFIX } from "@herdr-pocket/protocol";
import { ChatInlineVideoCard } from "/src/components/ChatTimeline.tsx";
import { native } from "/src/lib/native.ts";
import { localHostIdStore } from "/src/lib/fonts.ts";
import { settingsStore,liveStore } from "/src/lib/store.ts";
import { DEMO_URL,mockApi } from "/src/lib/mock.ts";
import { startRelayLink } from "/src/lib/relay.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

const host = document.getElementById("test");
host.style.cssText = "display:block;overflow:auto;height:90vh";
const root = createRoot(host);
const nextPaint = () => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
// Create a local WebM in this renderer: no network, local files, OS codecs or user media.
async function sample() {
  const canvas=document.createElement("canvas");
  const ctx=canvas.getContext("2d");
  const stream=canvas.captureStream();
  const recorder=new MediaRecorder(stream,{mimeType:"video/webm;codecs=vp8"});
  const chunks=[];
  const finished=new Promise(resolve=>{
    recorder.ondataavailable=event=>{if(event.data.size) chunks.push(event.data)};
    recorder.onstop=()=>resolve(new Blob(chunks,{type:recorder.mimeType}));
  });
  recorder.start(0);
  const draw = () => {
    ctx.fillStyle=getComputedStyle(document.body).getPropertyValue("--ink");
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle=getComputedStyle(document.body).getPropertyValue("--surface");
    ctx.font=getComputedStyle(document.body).font;
    ctx.fillText("预览片段",canvas.width/10,canvas.height/4);
  };
  // Wait for encoded video, not just recorder.start() or a header-only stream.
  while(chunks.length<2) { draw(); stream.getVideoTracks()[0].requestFrame(); await nextPaint(); }
  recorder.stop();
  const clip = await finished;
  stream.getTracks().forEach(track=>track.stop());
  return clip;
}
const revoke=URL.revokeObjectURL.bind(URL);
const local="local",direct="direct",buffered="buffered";
const clips=new Set();
const counts = {tickets:0,downloads:0,registrations:0,revoked:0};
const now = Date.now;
let time=now();
Date.now = () => time;
const file = host => host+".webm";
let source, pending;
window.holdNext = () => {
  pending = new Promise(resolve=>{window.resume=()=>resolve()});
};
const clip = sample();
window.setup = async () => {
  const media = await clip;
  localHostIdStore.set(local);
  settingsStore.set({server:DEMO_URL,deviceId:"viewer"});
  native.available=()=>true;
  native.registerLocalMediaUrl=async()=> {
    counts.registrations++;
    const url=URL.createObjectURL(media);
    clips.add(url);
    return url;
  };
  URL.revokeObjectURL=url=>{
    if(!clips.has(url)) counts.revoked++;
    revoke(url);
  };
  const realCall=mockApi.call.bind(mockApi);
  mockApi.call=async (device,method,params)=>{
    if(method!=="portal.fileTicket") return realCall(device,method,params);
    counts.tickets++;
    const number=counts.tickets;
    if (pending) {
      const wait=pending;
      pending=null;
      await wait;
    }
    const addr = location.hostname;
    const directMap={ [direct]:addr };
    // Model a P2P route becoming HTTP-capable after the initial direct URL probe.
    // The real fallback fetch still has to obtain the entire media file as a Blob.
    liveStore.set({direct:directMap});
    return {
      token:"preview-"+number,entryPath:params.path,size:media.size,addrs:[],
      expiresAt:time+1, // one explicit clock step; no wall-clock timeout
      get port() {
        if(device===buffered) liveStore.set({direct:{...directMap,[buffered]:addr}});
        return Number(location.port);
      },
    };
  };
  const fetchNative=window.fetch.bind(window);
  window.fetch=(url,opts)=>{
    if(String(url).startsWith(location.origin+DIRECT_PORTAL_FS_PREFIX)) counts.downloads++;
    return fetchNative(url,opts);
  };
  return {prefix:DIRECT_PORTAL_FS_PREFIX,body:await new Promise(resolve=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(",")[1]);
    reader.readAsDataURL(media);
  })};
};
const draw=()=>flushSync(()=>root.render(h("div",{style:{minHeight:"300vh"}},h(ChatInlineVideoCard,source))));
window.run=(device,theme)=>{
  document.documentElement.dataset.theme=theme;
  source={deviceId:device,agentKey:"demo",target:file(device),cwd:"/workspace/demo"};
  draw();
};
window.move=patch=>{source={...source,...patch};draw()};
window.stats=()=>({...counts});
window.failures=[];
document.addEventListener("error",event=>{if(event.target.tagName==="VIDEO") failures.push(event.target.error?.message)},true);
window.roll=out=>{host.scrollTop=out ? host.scrollHeight : 0};
window.ready=()=>document.querySelector("video")?.readyState>=HTMLMediaElement.HAVE_METADATA;
window.video=()=>document.querySelector("video");
window.expire=()=>{time++};
window.reset=()=>flushSync(()=>root.render(null));
window.rotate=()=>{
  startRelayLink(DEMO_URL,crypto.randomUUID());
  liveStore.set({link:"online"});
};
window.afterPaint=nextPaint;
`;

test("video re-entry reuses working sources, but never an expired ticket or a previous identity", async t => {
  await runRendererProbe(t,{entry,entries:["src/components/ChatTimeline.tsx"]},async page=>{
    const {prefix,body}=await page.evalJson("setup()");
    assert.ok(body);
    let requests=0;
    page.ws.addEventListener("message",event=>{
      const {method,params}=JSON.parse(String(event.data));
      if(method!=="Fetch.requestPaused") return;
      requests++;
      void page.send("Fetch.fulfillRequest",{
        requestId:params.requestId,responseCode:200,body,
        responseHeaders:[{name:"Content-Type",value:"video/webm"}],
      });
    });
    await page.send("Fetch.enable",{patterns:[{urlPattern:"*"+prefix+"/*"}]});
    const active=async () => {
      await page.waitFor("ready() || !!document.querySelector('.chat-video-fallback, video:not([src])')");
      if(await page.evalJson('!!document.querySelector("video:not([src])")')) return null;
      assert.ok(await page.evalJson("ready()"),JSON.stringify({requests,len:body.length,prefix,detail:await page.evalJson("({stats:stats(),failures})")}));
      return page.evalJson("video().src");
    };
    const back=async () => {
      await page.evalJson("roll(true)");
      await page.waitFor("!video()");
      await page.evalJson("roll(false)");
      return active();
    };
    const shot=async (label:string)=>{
      if(!process.env.T077_SCREENSHOTS) return;
      const clip=await page.evalJson('document.querySelector(".chat-video-card").getBoundingClientRect().toJSON()');
      const img=await page.send("Page.captureScreenshot",{format:"png",clip:{...clip,scale:1}});
      writeFileSync(join(process.env.T077_SCREENSHOTS,label+".png"),Buffer.from(img.data,"base64"));
    };
    const delta=async (before:Record<string,number>)=>{
      const after=await page.evalJson("stats()");
      return Object.fromEntries(Object.keys(after).map(k=>[k,after[k]-before[k]]));
    };
    const samples=[];
    for (const [route,theme,width] of [["direct","light",1440],["buffered","dark",390],["local","light",390]] as const) {
      await page.setViewport(width,700);
      const initial=await page.evalJson("stats()");
      await page.evalJson(`run("${route}","${theme}")`);
      const first=await active();
      const second=await back();
      const again=await back();
      await shot(route);
      samples.push({route,reused:!!first && first===second && first===again,...await delta(initial)});
      await page.evalJson("reset()");
    }
    assert.deepEqual(samples,[
      {route:"direct",reused:true,tickets:1,downloads:0,registrations:0,revoked:0},
      {route:"buffered",reused:true,tickets:1,downloads:1,registrations:0,revoked:0},
      {route:"local",reused:true,tickets:0,downloads:0,registrations:1,revoked:0},
    ]);
    const revoked=await page.evalJson("stats().revoked");
    assert.equal(revoked,1,"only release the Blob on source disposal");
    for (const route of ["direct","local"]) {
      await page.evalJson(`run("${route}","dark")`);
      let previous=await active();
      for (const patch of [{target:"replacement.webm"},{cwd:"/workspace/elsewhere"}]) {
        await page.evalJson(`move(${JSON.stringify(patch)})`);
        const next=await active();
        assert.notEqual(previous,next);
        previous=next;
      }
      if (route==="direct") {
        await page.evalJson("expire()");
        const fresh=await back();
        assert.notEqual(previous,fresh);
        assert.equal(await back(),fresh);
        previous=fresh;
      }
      await page.evalJson("video().dispatchEvent(new Event('error'))");
      await page.waitFor(`!video() || video().src!==${JSON.stringify(previous)}`);
      const replacement=await active();
      assert.notEqual(replacement,previous);
      assert.equal(await back(),replacement);
      const initial=await page.evalJson("stats()");
      await page.evalJson("video().dispatchEvent(new Event('error'))");
      await page.waitFor(`!video() || video().src!==${JSON.stringify(replacement)}`);
      assert.notEqual(await active(),replacement);
      await page.evalJson("video().dispatchEvent(new Event('error'))");
      await page.waitFor("!!document.querySelector('.chat-video-fallback')");
      const diff=await delta(initial);
      assert.equal(diff.tickets+diff.registrations,1,"a persistent media error can renew only once per entry");
      await page.evalJson("reset()");
    }
    await page.evalJson('run("buffered","dark")');
    const first=await active();
    await page.evalJson("expire()");
    assert.equal(await back(),first,"a completed Blob does not need a fresh ticket");
    await page.evalJson('move({agentKey:"other"})');
    const other=await active();
    assert.notEqual(other,first);
    await page.evalJson("rotate()");
    await page.waitFor("stats().revoked >= 3");
    assert.notEqual(await active(),other);
    await page.evalJson("reset()");
    assert.equal(await page.evalJson("stats().revoked"),4);

    // Retire a pending request without letting it allocate a Blob for the next owner.
    const initial=await page.evalJson("stats()");
    await page.evalJson('holdNext(); run("buffered","light")');
    await page.waitFor(`stats().tickets > ${initial.tickets}`);
    await page.evalJson('move({agentKey:"replacement"})');
    const current=await active();
    await page.evalJson("resume(); afterPaint()");
    assert.equal(await active(),current);
    assert.deepEqual(await delta(initial),{tickets:2,downloads:1,registrations:0,revoked:0});
    await page.evalJson("reset()");
    assert.equal((await delta(initial)).revoked,1);
  });
});
