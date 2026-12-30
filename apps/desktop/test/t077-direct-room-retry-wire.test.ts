import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:http";
import test from "node:test";
import {botRoomRetryPath, type BotRoomRetryRequest} from "@herdr-pocket/protocol";
import {collabClient} from "../src/components/collabBotClient.ts";
import {botCollaborationStore, normalizeBotRoomRecord} from "../src/lib/botCollaborationClient.ts";
import {settingsStore} from "../src/lib/store.ts";

test("direct retry wire: dropped connection, dedup, conflict, legacy and late replies never resend the prompt", async t => {
  const botId = "review";
  const roomId = "review/topic";
  const question = {messageId:"question",role:"user",runId:"initial",text:"核对附件",sequence:1,
    attachments:[{id:"image",kind:"image",mime:"image/png",name:"图.png",size:1}]};
  const failure = {messageId:"receipt",role:"system",botId,replyToMessageId:question.messageId,
    runId:question.runId,text:"未完成",runStatus:"failed",failureCode:"rate_limited_429",sequence:2};
  const room = normalizeBotRoomRecord({
    roomId, kind:"direct", directBotId:botId, memberBotIds:[botId], messages:[question,failure], sequence:2,
  })!;
  const target = {roomId, receiptId:failure.messageId, runId:failure.runId, messageId:question.messageId};
  const posts: Array<{path:string; body:BotRoomRetryRequest}> = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  type Step = "disconnect" | "accepted" | "conflict" | "legacy" | "late";
  let step: Step = "disconnect";
  const server = createServer(async (req,res) => {
    const json = (status:number, value:unknown) => {
      res.writeHead(status,{"content-type":"application/json"});
      res.end(JSON.stringify(value));
    };
    if (req.method === "GET") return json(200,{room,messages:room.messages});
    let text = "";
    for await (const chunk of req) text += chunk;
    posts.push({path:req.url!,body:JSON.parse(text)});
    if (step === "disconnect") return res.destroy();
    if (step === "legacy") return json(405,{});
    if (step === "conflict") return json(409,{error:{code:"conflict"}});
    if (step === "late") {
      started.resolve();
      await release.promise;
    }
    return json(202,{room,runId:"next"});
  });
  const prevSettings = settingsStore.get();
  const prevRooms = botCollaborationStore.get();
  t.after(() => {
    release.resolve();
    server.closeAllConnections();
    server.close();
    botCollaborationStore.set(prevRooms);
    settingsStore.set(prevSettings);
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  settingsStore.set({...prevSettings, server:"http://127.0.0.1:" + addr.port});
  botCollaborationStore.set({...prevRooms,rooms:[room],activeRoomId:roomId});
  const client = collabClient(botId);
  await assert.rejects(client.retry(target));
  assert.equal(posts.length,1);
  step = "accepted";
  assert.equal((await client.retry(target)).status,"accepted");
  assert.equal(posts.length,2);
  assert.ok(posts[0]!.body.requestId);
  assert.deepEqual(posts[0],posts[1]);
  assert.equal(posts[0]!.path,botRoomRetryPath(roomId));
  assert.deepEqual(posts[0]!.body,{requestId:posts[0]!.body.requestId,messageId:question.messageId,runId:failure.runId});
  step = "conflict";
  assert.equal((await client.retry(target)).status,"rejected");
  step = "legacy";
  assert.deepEqual(await client.retry(target),{status:"unsupported",question:question.text,hasImages:true});
  step = "late";
  const pending = client.retry(target);
  await started.promise;
  const blocked = await client.retry(target);
  assert.equal(blocked.status,"rejected");
  const other = {...room,roomId:"other",messages:[]};
  botCollaborationStore.set({...botCollaborationStore.get(),rooms:[other],activeRoomId:other.roomId});
  release.resolve();
  await assert.rejects(pending);
  assert.deepEqual(botCollaborationStore.get().rooms,[other]);
  assert.equal(posts.length,5);
  assert.ok(posts.every(p=>p.path===botRoomRetryPath(roomId)));
  assert.equal(room.messages[1]?.failureCode,"rate_limited_429");
  t.diagnostic("Loopback: disconnect → 202 same requestId; 409, 405, late 202; 5 POSTs, no normal send, no topic contamination.");
});
