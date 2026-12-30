import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = String.raw`
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { settingsStore, liveStore } from "/src/lib/store.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import { usePhoneTeam } from "/src/lib/phoneTeamClient.ts";
import { PhoneTeamDemo } from "/src/lib/phoneTeamDemo.ts";
import { communicationEvents } from "/src/lib/phoneCommunicationFeed.ts";
settingsStore.set({server:DEMO_URL, deviceId:"viewer"});
const calls = [];
for (const action of ["page", "command", "overview"]) {
  const run = PhoneTeamDemo.prototype[action];
  PhoneTeamDemo.prototype[action] = function(...args) {
    calls.push(action);
    return run.apply(this, args);
  };
}
const root = createRoot(document.getElementById("test"));
const main = { id:"main", name:"主助理" };
const reviewer = { id:"reviewer", name:"复核", generationUid:"first" };
const other = { id:"other", name:"专项", generationUid:"other" };
let team, room;
function Probe({who, version}) {
  const roster = [main,{...reviewer, generationUid:version},other];
  team = usePhoneTeam(roster.find(p=>p.id===who), roster, true);
  return null;
}
window.run = async (who, version="first") => {
  flushSync(()=>root.render(h(Probe,{who,version})));
  await new Promise(done => requestAnimationFrame(done));
  return team?.messagesByRoom.size;
};
window.ready = () => team && !team.loading && !team.error;
window.seed = async () => {
  for (const peer of team.contacts) {
    const data = await team.command({action:"direct",peer:{id:peer.id,generationUid:peer.generationUid}});
    const roomId = data.room.roomId;
    for (let i=0; i<2; i++) await team.command({action:"takeover", roomId, text:peer.name+i, requestId:peer.id+i});
    if (peer.id===reviewer.id) room = roomId;
  }
  return true;
};
window.readPage = async () => (await team.page(room)).messages.length;
window.feed = () => {
  const start = calls.length;
  const events = communicationEvents({...team, threads:[], items:[], traces:[], partners:null, ownerName:team.name, accounts:[]});
  return { extraCalls:calls.slice(start), unread:team.unread, count:events.length, pages:team.messagesByRoom.size,
    details:events.map(e=>e.detail).sort(), summaries:events.filter(e=>e.source.includes("摘要")).length };
};
window.logout = () => {
  flushSync(()=>liveStore.set({link:"unauthorized"}));
  return team.messagesByRoom.size;
};
`;

test("feed reuses only the current phone's pages without per-thread reads or consuming unread messages", async t => {
  await runRendererProbe(t, { entry, entries: ["src/lib/phoneTeamClient.ts", "src/lib/phoneCommunicationFeed.ts"] }, async page => {
    const run = async (who: string, version = "first") => {
      const retained = await page.evalJson("run(" + JSON.stringify(who) + "," + JSON.stringify(version) + ")");
      assert.deepEqual(page.pageErrors, []);
      assert.deepEqual(page.consoleErrors, []);
      assert.equal(retained, 0);
      await page.waitFor("ready()");
    };
    await run("main");
    await page.evalJson("seed()");
    await page.waitFor("feed().count===4");
    assert.deepEqual(await page.evalJson("feed()"), {
      extraCalls: [], unread: 0, count: 4, pages: 2, details: ["专项0", "专项1", "复核0", "复核1"], summaries: 0,
    });
    await run("reviewer");
    assert.deepEqual(await page.evalJson("feed()"), {
      extraCalls: [], unread: 2, count: 1, pages: 0, details: ["机主代发 · 复核1"], summaries: 1,
    });
    assert.equal(await page.evalJson("readPage()"), 2);
    await page.waitFor("feed().pages===1");
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await page.evalJson("feed()"), {
        extraCalls: [], unread: 2, count: 2, pages: 1, details: ["复核0", "复核1"], summaries: 0,
      });
    }
    await run("reviewer", "replacement");
    assert.equal(await page.evalJson("feed().count"), 0);
    await run("other", "replacement");
    assert.equal(await page.evalJson("feed().unread"), 2);
    assert.equal(await page.evalJson("logout()"), 0);
    await page.waitFor("ready()");
    assert.equal(await page.evalJson("feed().count"), 0);
  });
});
