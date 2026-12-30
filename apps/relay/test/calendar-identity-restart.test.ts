import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Agent, ConvEvent, Device, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const now = Date.parse("2026-12-30T11:00:00+08:00");
const oldName = "旧对账工作区";
const newName = "清结算工作区";
const taskTitle = "修复手续费结算精度";
const answer = "已修复手续费结算精度并跑通回归测试。";

function agent(overrides: Partial<Agent> = {}): Agent {
  const { deviceId = "office", localId = "t1" } = overrides;
  return {
    key:deviceId+"/hc:"+localId, deviceId, localId, source:"hc", title:"主窗口", where:oldName+" / 主窗口",
    harness:"codex", isShell:false, status:"done", updatedAt:now, spaceId:"sp_pay", tabId:"tab_"+localId,
    sessionKey:"codex:pay-"+localId, ...overrides,
  };
}

function task(overrides: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id:"task-payment", title:taskTitle, dateKey:"2026-12-30", status:"todo", priority:"p1",
    source:"manual", spaceKey:oldName, createdAt:now-1, updatedAt:now-1, ...overrides,
  };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),"pocket-calendar-identities-"));
  const dbPath = join(dir,"isolated.db");
  let closeCurrent: (()=>void)|undefined;
  t.after(() => {closeCurrent?.(); rmSync(dir,{recursive:true,force:true});});
  function boot(agents: Agent[]) {
    closeCurrent?.();
    const store = new Store(dbPath);
    const sealer = new Sealer(join(dir,"isolated.key"));
    const workspace = store.workspace(sealer);
    let live = agents;
    const control = {events: undefined as undefined|ConvEvent[], pageKey:undefined as string|null|undefined, onRead:()=>{}};
    const host: AssistantHost = {
      agents:()=>live, devices:()=>[...new Set(live.map(a => a.deviceId))].map((id):Device=>({
        id,kind:"host",name:"同名设备",platform:"darwin",online:true,createdAt:now,lastSeenAt:now,
      })),
      call:async (_device,method,params)=>{
        if (method !== "session.events") return {} as never;
        const current = live.find(a=>a.key===(params as {agent?:string}).agent)!;
        const events: ConvEvent[] = control.events ?? [{
          id:"done",kind:"assistant_message",session:current.sessionKey!,text:answer,ts:now,
        }];
        control.onRead();
        return {events, sessionKey:control.pageKey} as never;
      },
      toViewers:()=>{},log:()=>{},event:()=>{},
    };
    const assistant = new Assistant({store,workspace,host,now:()=>now,memoryMesh:store.memoryMesh(sealer)});
    function publish(next: Agent[]) {
      live = next;
      for (const id of new Set(next.map(a => a.deviceId))) assistant.onAgents(id,next.filter(a=>a.deviceId===id));
    }
    const reconcile = (a:Agent) => assistant.reconcileOpenCalendarTasksWithSessions({
      agentKeys:[a.key],allowLlmJudge:false,force:true,
    });
    closeCurrent = () => {assistant.close(); store.close(); closeCurrent = undefined;};
    return {workspace,assistant,publish,reconcile,control,close:closeCurrent};
  }
  return {boot,dbPath};
}

test("a stable space rename survives a real database close/reopen, with no workspace version churn or plaintext alias",async t=>{
  const {boot,dbPath} = fixture(t);
  const initial = agent();
  const first = boot([initial]);
  const row = first.workspace.upsertTask(task());
  first.publish([initial]);
  assert.equal(first.workspace.page(row.version).rows.length,0);
  first.close();
  assert.ok(!readFileSync(dbPath).includes(oldName));
  const renamed = agent({where:newName+" / 主窗口"});
  const second = boot([renamed]);
  second.publish([renamed]);
  const result = await second.reconcile(renamed);
  assert.deepEqual(result.completed.map(c => c.taskId),[row.id]);
  assert.equal(second.workspace.getTask(row.id)?.task.trace?.completionReceipt?.spaceName,newName);
});

test("identically named spaces on one device remain ambiguous; two tabs of one stable space do not",async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const b = agent({localId:"t2",spaceId:"sp_ops"});
  const h = boot([a,b]);
  h.workspace.upsertTask(task());
  h.publish([a,b]);
  assert.deepEqual((await h.reconcile(b)).completed,[]);
  assert.deepEqual((await h.reconcile(a)).completed,[]);
});

test("two sessions in one authoritative device/space may still prove an unassigned task",async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const b = agent({localId:"t2"});
  const h = boot([a,b]);
  h.workspace.upsertTask(task());
  h.publish([a,b]);
  assert.equal((await h.reconcile(b)).completed.length,1);
});

test("a former name cannot silently migrate to a new same-name space while the original host is offline",async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const h = boot([a]);
  h.workspace.upsertTask(task());
  h.publish([a]);
  const b = agent({deviceId:"remote"});
  const second = boot([b]);
  second.publish([b]);
  assert.deepEqual((await second.reconcile(b)).completed,[]);
});

test("a surviving assignment follows the captured session, not a recycled terminal key, tab or space",async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const h = boot([a]);
  h.publish([a]);
  const pinned = task({assigneeAgentKey:a.key});
  const row = h.workspace.upsertTask(pinned);
  assert.deepEqual(row.value,pinned);
  for (const replacement of [
    agent({sessionKey:"codex:replacement"}),agent({spaceId:"sp_unrelated"}),agent({tabId:"other_tab"}),
  ]) {
    const next = boot([replacement]);
    next.publish([replacement]);
    assert.deepEqual((await next.reconcile(replacement)).completed,[]);
    assert.equal(next.workspace.getTask(row.id)?.task.status,"todo");
  }
  const back = boot([a]);
  assert.equal((await back.reconcile(a)).completed.length,1);
});

test("a pre-existing session snapshot can restore a rename but is not a free assignment to a new session", async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const h = boot([]);
  h.workspace.upsertTask(task({trace:{messages:[],sessionSnapshot:{
    agentKey:a.key,deviceId:a.deviceId,sessionKey:a.sessionKey,spaceName:oldName,title:a.title!,capturedAt:now-1,
  }}}));
  const other = agent({sessionKey:"codex:replacement"});
  const second = boot([other]);
  assert.deepEqual((await second.reconcile(other)).completed,[]);
  const renamed = agent({where:newName+" / 主窗口"});
  const third = boot([renamed]);
  assert.equal((await third.reconcile(renamed)).completed.length,1);
});

test("stale event pages and a live terminal swap during the read do not authorize completion", async t=>{
  const {boot} = fixture(t);
  const a = agent();
  const h = boot([a]);
  h.publish([a]);
  h.workspace.upsertTask(task({assigneeAgentKey:a.key}));
  h.control.events=[{kind:"assistant_message", id:"stale", session:"codex:stale", ts:now, text:answer}];
  assert.deepEqual((await h.reconcile(a)).completed,[]);
  h.control.events=undefined;
  h.control.onRead=()=>h.publish([agent({sessionKey:"codex:replacement"})]);
  assert.deepEqual((await h.reconcile(a)).completed,[]);
});

test("a live roster at attach suffices before the first heartbeat; same-name tabs cannot steal a private pin",async t=>{
  const {boot} = fixture(t);
  const initial = agent();
  const first = boot([initial]);
  const pinned = task({assigneeAgentKey:initial.key});
  first.workspace.upsertTask(pinned);
  const replacement = agent({sessionKey:"codex:replacement"});
  const next = boot([replacement]);
  assert.deepEqual((await next.reconcile(replacement)).completed,[]);
  assert.deepEqual(next.workspace.getTask(pinned.id)?.task,pinned);
});

test("a rejected workspace CAS and a rolled-back batch cannot rebind; explicit redispatch and delete/recreate can",async t=>{
  const {boot}=fixture(t);
  const initial = agent();
  const a = boot([initial]);
  a.publish([initial]);
  const pinned = task({assigneeAgentKey:initial.key});
  const row = a.workspace.write({kind:"task",value:pinned,id:pinned.id,mutation:"created",base:0});
  assert.ok(row.receipt.saved);
  const next = agent({sessionKey:"codex:replacement"});
  const b = boot([next]);
  b.publish([next]);
  const redispatched = {...pinned,dispatchedAt:now};
  const stale = b.workspace.write({kind:"task",value:redispatched,id:pinned.id,mutation:"stale",base:0});
  assert.equal(stale.receipt.saved,false);
  assert.throws(()=>b.workspace.upsertTasks([redispatched,task({dateKey:"invalid",id:"bad"})]));
  assert.deepEqual((await b.reconcile(next)).completed,[]);
  b.workspace.upsertTasks([redispatched]);
  assert.equal((await b.reconcile(next)).completed.length,1);
  const later = task({id:"next-task",assigneeAgentKey:next.key});
  b.workspace.upsertTask(later);
  assert.ok(b.workspace.deleteTask(later.id));
  const c = boot([initial]);
  c.publish([initial]);
  c.workspace.upsertTask(later);
  assert.equal((await c.reconcile(initial)).completed.length,1);
});

test("a page-level session change fences even an apparently matching transcript and completion preview",async t=>{
  const {boot} = fixture(t);
  const a = agent({preview:answer});
  const h = boot([a]);
  h.publish([a]);
  h.workspace.upsertTask(task({assigneeAgentKey:a.key}));
  for(const key of [null,"codex:other"]) {
    h.control.pageKey=key;
    assert.deepEqual((await h.reconcile(a)).completed,[]);
  }
  h.control.pageKey=a.sessionKey;
  assert.equal((await h.reconcile(a)).completed.length,1);
});

test("an unobserved rename cannot be guessed from a similar title, same terminal label, or the working directory",async t=>{
  const {boot} = fixture(t);
  const first = boot([]);
  first.workspace.upsertTask(task());
  const stranger = agent({where:newName+" / 主窗口",cwd:"/workspace/"+oldName});
  const h = boot([stranger]);
  assert.deepEqual((await h.reconcile(stranger)).completed,[]);
});

test("a cwd substring without a known display or stable identity is not proof of a task's space",async t=>{
  const {boot} = fixture(t);
  const stranger = agent({where:undefined,cwd:"/workspace/"+oldName+"-copy"});
  const h = boot([stranger]);
  h.workspace.upsertTask(task());
  assert.deepEqual((await h.reconcile(stranger)).completed,[]);
});

test("an unreadable identity cache suspends auto-completion without breaking the owner's workspace",async t=>{
  const {boot,dbPath} = fixture(t);
  const a = agent();
  const first = boot([a]);
  const row = first.workspace.upsertTask(task({assigneeAgentKey:a.key}));
  first.close();
  const db = new DatabaseSync(dbPath);
  try {db.exec("UPDATE assistant_calendar_identity SET payload='{}'");} finally {db.close();}
  const h = boot([a]);
  assert.deepEqual(h.workspace.getTask(row.id)?.task,row.value);
  assert.deepEqual((await h.reconcile(a)).completed,[]);
});
