import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { PhoneTeamSummary } from "@herdr-pocket/protocol";
import {
  assistantPhoneStore as phone, hydrateSocialPhoneSnapshot, resetAssistantPhoneSession, setAssistantPhoneOpen,
} from "../src/lib/assistantPhoneState";
import {
  backInPhone, followConversationPhone, launchPhoneSection, openInternalRoom, openPhone,
  phoneNavigationStore as nav, resetPhoneNavigation, showAssistantPhone,
} from "../src/lib/phoneNavigation";
import { mergePhoneInbox } from "../src/lib/phoneInbox";

function team(generationUid = "initial") {
  hydrateSocialPhoneSnapshot({
    assistants: ["main", "project"].map(id => ({
      id, name: id, roleLabel: id, generationUid: id === "main" ? "owner" : generationUid, connectedChannels: [],
    })),
    accounts: [], threads: [], onlineChannelCount: 0,
  });
}

afterEach(() => { resetAssistantPhoneSession(); resetPhoneNavigation(); });

test("changing chat identity moves the phone too, without showing a collapsed phone or leaking its previous room", () => {
  team();
  followConversationPhone("project");
  assert.equal(phone.get().activeAssistantId, "project");
  assert.equal(phone.get().open, false);
  openPhone("contacts");
  openInternalRoom("first");
  followConversationPhone("main");
  assert.equal(phone.get().open, true);
  assert.equal(nav.get().teamRoom, null);
  followConversationPhone("project");
  assert.equal(nav.get().teamRoom, "first");
  assert.equal(nav.get().route, "contacts");
  assert.ok(backInPhone());
  assert.equal(nav.get().route, "contacts");
  assert.equal(nav.get().teamRoom, null);
});

test("each phone can borrow a settings sheet, return to the conversation, and drop stale rooms on generation changes", () => {
  team();
  openPhone("messages", "project");
  openInternalRoom("private");
  launchPhoneSection("accounts", "main");
  assert.equal(nav.get().teamRoom, null);
  assert.ok(backInPhone());
  assert.equal(phone.get().activeAssistantId, "project");
  assert.equal(nav.get().teamRoom, "private");
  showAssistantPhone("main");
  team("recreated");
  followConversationPhone("project");
  assert.equal(nav.get().teamRoom, null);
  openInternalRoom("new");
  team("third");
  assert.equal(nav.get().teamRoom, null, "an open room must not be recycled after a delete/recreate");
  setAssistantPhoneOpen(false);
  followConversationPhone("main");
  assert.ok(!phone.get().open);
});

test("a team conversation and an IM never share a namespace; only participating assistants see the internal row", () => {
  const room: PhoneTeamSummary = { roomId:"shared", kind:"dm", sequence:1, updatedAt:3, name:"同名",
    preview:"工作交接", unread:1, members:[{id:"main", name:"主助理", enabled:true},{id:"project", generationUid:"original", name:"同名", enabled:true}] };
  const helper = { id:"project", generationUid:"original" };
  assert.deepEqual(mergePhoneInbox("team", [], null, [], [room], helper).map(x=>[x.key,x.kind]), [["team:shared","team"]]);
  assert.equal(mergePhoneInbox("social", [], null, [], [room], helper).length, 0);
  assert.equal(mergePhoneInbox("all", [], null, [], [room], {...helper,generationUid:"other"}).length, 0);
  assert.equal(mergePhoneInbox("all", [], null, [], [room], {id:"third"}).length, 0);
});
