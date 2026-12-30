import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

const direct = ".assistant-pane-root[data-conversation=direct]";
const composer = direct + " .asst-composer-wrap textarea";
const send = direct + " [data-testid=assistant-send-btn]";
const roster = ".cb-team-btn[aria-label=协作助理列表]";
const confirm = ".cb-modal .cb-actions button:last-child";
const field = ".cb-modal input[aria-label=助理名称]";
const q = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;

test("two UI-created teammates: opening the other phone preserves the active direct conversation, draft and scroll", async t => {
  await checkStage(t, async ({page,click,wait}) => {
    // No seeded bot records or fake composer. The demo room transport stores history in memory.
    const isDemo = `(async()=> {
      const {settingsStore} = await import("/src/lib/store.ts");
      const {isMockServer} = await import("/src/lib/mock.ts");
      return isMockServer(settingsStore.get().server);
    })()`;
    assert.equal(await page.evalJson(isDemo),true);
    await page.send("Emulation.setFocusEmulationEnabled",{enabled:true});
    const type = async (selector:string, text:string) => {
      await click(selector);
      await page.evalJson(q(selector)+".select()");
      await page.send("Input.insertText",{text});
      await page.waitFor(q(selector)+".value === "+JSON.stringify(text));
    };
    const nextLayout = () => page.evalJson(`new Promise(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
    const chatName = "展览导赏", phoneName = "现场统筹";
    for (const name of [chatName,phoneName]) {
      await click(roster);
      await click(confirm);
      await type(field,name);
      await click(confirm);
      await page.waitFor(`${q(direct+" .cb-hero-title")}?.innerText === ${JSON.stringify(name)}`);
      await click(".cb-header [aria-label=返回主助理]");
    }
    await click(roster);
    await wait(".cb-modal .cb-member");
    const members:string[]=await page.evalJson('[...document.querySelectorAll(".cb-member strong")].map(el=>el.innerText)');
    assert.deepEqual(members.slice().sort(),[chatName,phoneName].sort());
    await click(`.cb-scroll > :nth-child(${members.indexOf(chatName)+1}) .cb-member`);
    await page.waitFor(`${q(direct+" .cb-hero-title")}?.innerText === ${JSON.stringify(chatName)}`);
    await click("assistant-phone-ear");
    await click("phone-switch-trigger");
    await wait("phone-switch-page");
    const choice = await page.evalJson(`[...document.querySelectorAll("[data-testid^=phone-switch-to-]")]
      .find(el=>el.innerText.includes(${JSON.stringify(phoneName)}))?.dataset.testid`);
    assert.ok(choice,"the second newly created assistant must be available on the phone");
    await click(choice);
    const phoneOwner=`${q(".ap-head-title")}?.innerText === ${JSON.stringify(phoneName)}`;
    await page.waitFor(phoneOwner);
    await click("assistant-phone-collapse-btn");
    await wait("assistant-phone-ear");

    const feed=q(direct+" .asst-chat-scroll");
    // Fill a real conversation until a pageful of content can be scrolled. Derive
    // the safety bound from its first rendered row, not from an arbitrary sleep.
    let limit=1;
    for (let index=1;index<=limit;index++) {
      const text=`第 ${index} 节：请整理本节的讲解重点。`;
      await type(composer,text);
      assert.equal(await page.evalJson(isDemo),true);
      await page.waitFor("!"+q(send)+".disabled");
      await click(send);
      await page.waitFor(`${feed}.innerText.includes(${JSON.stringify(text)}) && ${q(composer)}.value === ""`);
      await nextLayout();
      const {viewport,content,row}=await page.evalJson(`(()=>{
        const feed=${feed};
        return {viewport:feed.clientHeight, content:feed.scrollHeight,
          row:feed.querySelector(".bubble-row.user").getBoundingClientRect().height};
      })()`);
      assert.ok(row>0 && viewport>0);
      if(index===1)limit=Math.ceil(2*viewport/row);
      if(content>=2*viewport)break;
    }
    const state=()=>page.evalJson(`(()=>{
      const feed=${feed}, box=feed.getBoundingClientRect();
      const first=[...feed.querySelectorAll(".bubble-row.user")].find(row=>row.getBoundingClientRect().top>=box.top);
      return {name:${q(direct+" .cb-title strong")}.innerText,draft:${q(composer)}.value,
        top:feed.scrollTop,anchor:first?.querySelector(".bubble.user")?.innerText,offset:first?.getBoundingClientRect().top-box.top};
    })()`);
    for (const [width,height,theme] of [[1440,900,"light"],[780,720,"dark"]] as const) {
      await page.setViewport(width,height);
      await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
      const draft=`未发出的讲解草稿 · ${theme}`;
      await type(composer,draft);
      await nextLayout();
      const {x,y,max,top}=await page.evalJson(`(()=>{
        const f=${feed}, r=f.getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2,max:f.scrollHeight-f.clientHeight,top:f.scrollTop};
      })()`);
      assert.ok(max>0);
      const deltaY=Math.floor(max/2)-top;
      if (deltaY) await page.send("Input.dispatchMouseEvent",{type:"mouseWheel",x,y,deltaX:0,deltaY});
      await page.waitFor(`${feed}.scrollTop>0 && ${feed}.scrollTop<${max} &&
        (!${deltaY} || ${feed}.scrollTop!==${top})`);
      await nextLayout();
      const before=await state();
      assert.equal(before.draft,draft);
      assert.equal(before.name,chatName);
      assert.ok(before.anchor);
      const rail='document.querySelectorAll(".asst-party-rail button")';
      assert.equal(await page.evalJson(rail+".length"),1);
      assert.ok(await page.evalJson(rail+"[0].title.includes("+JSON.stringify(phoneName)+")"));
      await click("assistant-phone-ear");
      await page.waitFor(phoneOwner);
      await nextLayout();
      assert.equal(await page.evalJson('document.querySelectorAll(".ap-shell").length'),1);
      assert.deepEqual(await state(),before);
      await click("assistant-phone-collapse-btn");
      await wait("assistant-phone-ear");
      await nextLayout();
      assert.deepEqual(await state(),before);
      assert.equal(await page.evalJson(rail+".length"),1);
      assert.ok(await page.evalJson(rail+"[0].title.includes("+JSON.stringify(phoneName)+")"));
    }
  });
});
