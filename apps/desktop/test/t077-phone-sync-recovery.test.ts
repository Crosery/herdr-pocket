import assert from "node:assert/strict";
import test from "node:test";
import { checkStage } from "./_phoneSourceRuntime.mjs";

test("an unavailable inbox gives in-phone account repair, relay guidance or a network reconnect", async t => {
  await checkStage(t, async ({page,click,wait}) => {
    await page.evalJson(`(async()=>{
      const api=await import(location.origin+"/src/lib/phoneSyncState.ts");
      phoneFixture.clear();
      const owner={id:"main", name:"小羊", connectedChannels:[]};
      const account={assistantId:owner.id,channel:"qq",channelLabel:"协作",displayName:"设计组",
        id:crypto.randomUUID(),liveState:"error",enabled:true,liveError:"private-transport-detail"};
      __atmamisApplyPhonePreview({assistants:[owner],accounts:[account],threads:[],open:true});
      window.fail=code=>api.phoneSyncStore.set({phase:"error",reason:code?api.phoneSyncFailure({code}):account.liveError});
      window.describeIssue=()=>{
        const el=document.querySelector(".ap-empty");
        const range=document.createRange();
        range.selectNodeContents(el.querySelector("p"));
        const lines=new Set(Array.from(range.getClientRects(),r=>Math.round(r.y)));
        return {
          rows:lines.size, clipped:el.scrollWidth>el.clientWidth||el.querySelector("p").scrollWidth>el.querySelector("p").clientWidth,
          text:el.textContent, title:el.querySelector("strong").textContent,
          outside:!!document.querySelector(".ap-screen a[href]")||!el.closest(".ap-screen")
        };
      };
    })()`);
    await wait("phone-resync");
    const check = async (title: string) => {
      const state=await page.evalJson("describeIssue()");
      assert.equal(state.title,title);
      assert.equal(state.outside,false);
      assert.equal(state.clipped,false);
      assert.doesNotMatch(state.text,/private-transport-detail|失败.*失败/);
      return state;
    };
    for (const [width,theme] of [[780,"light"],[320,"dark"]] as const) {
      await page.setViewport(width,720);
      await page.evalJson("document.documentElement.dataset.theme="+JSON.stringify(theme));
      await wait("phone-resync");
      assert.equal((await check("应用账号未连接")).rows,1);
    }
    await page.setViewport(780,720);
    await click("phone-resync");
    await wait("phone-repair-account");
    assert.match((await check("应用账号未连接")).text, /设计组/);
    await click("phone-sync-back");
    await click("phone-resync");
    await click("phone-repair-account");
    await wait("social-platform-list");
    assert.ok(await page.evalJson('!!document.querySelector(".ap-screen [data-testid=social-platform-list]")'));
    await click("phone-source-setup-back");
    await wait("phone-resync");
    for(const [code,title,action] of [
      ["unauthorized","设备授权已失效","验证授权"],
      ["forbidden","没有同步权限","验证权限"],
      ["unsupported","中继不支持手机同步","验证连接"],
    ]){
      await page.evalJson("fail("+JSON.stringify(code)+")");
      await wait("phone-sync-guide");
      await check(title);
      await click("phone-sync-guide");
      await wait("phone-resync");
      assert.equal(await page.evalJson('document.querySelector("[data-testid=phone-resync]").textContent'),action);
      await click("phone-sync-back");
      await wait("phone-sync-guide");
      await check(title);
    }
    await page.evalJson('fail("offline")');
    await wait("phone-resync");
    assert.match((await check("网络连接已中断")).text,/重新连接/);
    await click("phone-resync");
    await page.evalJson('fail(null)');
    await page.waitFor('document.querySelector(".ap-empty strong")?.textContent==="同步服务暂不可用"');
    await check("同步服务暂不可用");
    assert.deepEqual(page.pageErrors,[]);
    assert.deepEqual(page.consoleErrors,[]);
  });
});
