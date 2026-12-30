import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantConnectorConfig, AssistantItem } from "@herdr-pocket/protocol";
import { deriveLivePhoneThreadsFromItems, extractSocialPhoneAccounts, type AssistantPhoneThread } from "../src/lib/assistantPhoneTypes.ts";
import { threadAccount } from "../src/lib/phoneInbox.ts";

const channel = "qq";
const assistant = "main";
function connector(id: string): AssistantConnectorConfig {
  return { id, kind: channel, label: "工作室", enabled: true };
}
function item(id: string, origin: Partial<NonNullable<AssistantItem["origin"]>> = {}): AssistantItem {
  return { id, role: "user", text: id, ts: 0, origin: { channel, chatType: "group", sender: "同名群", ...origin } };
}
function derive(...items: AssistantItem[]) {
  return deriveLivePhoneThreadsFromItems(items, assistant, "助理");
}

test("an unknown connector is never the channel, even when a real account uses that exact id", () => {
  const configs = [connector(channel), connector("other")];
  const threads = derive(item("unbound", {threadId:"room"}), item("known", {threadId:"room",connectorId:channel}));
  assert.equal(threads.length, 2);
  const unbound = threads.find(t => t.snippet === "unbound")!;
  assert.equal(unbound.bindingId, undefined);
  assert.equal(unbound.connectorId, undefined);
  assert.equal(threadAccount(unbound, extractSocialPhoneAccounts(configs,assistant,threads)), undefined);
  const single = extractSocialPhoneAccounts(configs.slice(1),assistant,threads);
  assert.equal(threadAccount(unbound,single), single[0]);
  assert.equal(threadAccount(threads.find(t => t.snippet === "known")!,single), undefined);
  assert.equal(threadAccount({...unbound, assistantId:"other"},single), undefined);
  assert.deepEqual(deriveLivePhoneThreadsFromItems([item("foreign")],"other","伙伴"), []);
});

test("a connector, title or a sender is not a group identifier; distinct namespaces never share a draft", () => {
  const connectorId = "studio";
  const threads = derive(
    item("first", {connectorId}), item("second", {connectorId}),
    item("third", {connectorId,senderId:"owner"}), item("fourth", {connectorId,senderId:"owner"}),
    item("group", {connectorId,threadId:"owner"}), item("continued", {connectorId,threadId:"owner"}),
    item("direct", {connectorId,chatType:"dm",senderId:"owner"}),
    item("elsewhere", {connectorId:"other",threadId:"owner"}),
  );
  assert.equal(threads.length, 7);
  assert.equal(new Set(threads.map(t=>t.isolationKey)).size, threads.length);
  assert.deepEqual(threads.find(t=>t.snippet==="continued")?.messages.map(m=>m.id), ["group","continued"]);
});

test("account counts and filtering resolve one identical owner, never a stale or ambiguous binding", () => {
  const configs = [connector("first"),connector("second")];
  const [fallback] = derive(item("event",{connectorId:"second",threadId:"studio"}));
  assert.equal(fallback!.connectorId,"second");
  const pendingApproval = {approvalId:"request",version:1,expiresAtLabel:"",identityLine:"",draftText:"",reason:""};
  const selected: AssistantPhoneThread = {...fallback!,bindingId:"binding",connectorId:"second",unreadCount:1,pendingApproval};
  const accounts = extractSocialPhoneAccounts(configs,assistant,[
    selected, {...selected,bindingId:undefined}, {...selected,assistantId:"other"},
    {...selected,bindingId:"first"}, {...selected,bindingId:undefined,connectorId:undefined},
    {...selected,connectorId:"revoked"}, {...selected,channel:"wechat"},
  ]);
  assert.deepEqual(accounts.map(a=>[a.connectorId,a.unreadCount,a.pendingCount]),[["first",0,0],["second",2,2]]);
  assert.equal(threadAccount(selected,accounts), accounts[1]);
  const bound = accounts.map((a,i)=>({...a,bindingId:i?"binding":"alternate",id:"opaque-"+a.id}));
  assert.equal(threadAccount(selected,bound),bound[1]);
  assert.equal(threadAccount({...selected,connectorId:"first"},bound),undefined);
  // A legacy alias cannot be used when it names one binding and another connector.
  const collision = bound.map((a,i)=>i ? {...a,bindingId:"first"} : a);
  assert.equal(threadAccount({...selected,bindingId:"first",connectorId:"first"},collision),undefined);
  assert.equal(threadAccount({...selected,bindingId:"revoked"},bound),undefined);
  assert.equal(threadAccount({...selected,connectorId:"revoked"},accounts.slice(1)),undefined);
  assert.equal(threadAccount({...selected,bindingId:undefined},[...accounts,accounts[1]!]),undefined);
});
