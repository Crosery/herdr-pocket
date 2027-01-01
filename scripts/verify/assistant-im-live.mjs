// Operator-only acceptance. No scheduled sends, invitations, external groups or credentials.
// A dry run validates the recipient, not the product. Only a paired live exchange can pass.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isDirectRun, REPO_ROOT } from "./lib.mjs";
import { BENCHMARK_SUITE_TIMEOUT_MS } from "./benchmarkProbes.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const hashIds = (...ids) => digest(JSON.stringify(ids));
const valid = id => typeof id === "string" && Boolean(id.trim());
class ProbeError extends Error {}
function requireFact(value, code) { if (!value) throw new ProbeError(code); }

// Do not serialize CLI stdout/stderr/argv: chat content, URLs and account IDs stay in-process.
function read(file, args, timeout = BENCHMARK_SUITE_TIMEOUT_MS) {
  const p = spawnSync(file, args, { encoding: "utf8", timeout: Math.ceil(timeout),
    env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" } });
  if (p.error?.code === "ETIMEDOUT") throw new ProbeError("cli_timeout");
  if (p.status === 10) throw new ProbeError("confirmation_required"); // CLI high-risk approval
  requireFact(p.status === 0, file === "hrp" ? "relay_log_unavailable" : "lark_cli_failed");
  return JSON.parse(p.stdout);
}
function im(args, timeout) {
  const r = read("lark-cli", ["im", ...args, "--as", "user"], timeout);
  requireFact(r.ok && r.identity === "user", "identity_not_user");
  return r;
}
function events(since) {
  const r = read("hrp", ["logs", "--side", "relay", "--kind", "assistant.feishu", "--since", since, "--json"]);
  requireFact(r.ok && Array.isArray(r.data.entries), "relay_events_unavailable");
  return r.data.entries.filter(e => e.kind === "assistant.feishu" || e.kind === "assistant.feishu.scenario");
}
function history(chat, timeout) {
  // One most-recent page only; never fetch attachments or the user's other chats.
  return im(["+chat-messages-list", "--chat-id", chat, "--order", "desc", "--no-reactions"], timeout).data.messages;
}
// Both the base connector and the scenario dispatcher can own paired DM delivery.
const isDmEvent = e => e.msg === "feishu turn replied" || e.msg === "feishu dm replied";
function matchesApp(m, target) {
  return m.chat_id === target.chat && m.sender?.sender_type === "app" &&
    m.sender.id === target.app && m.sender.open_bot_id === target.bot;
}
function usable(m) {
  return valid(m.message_id) && !m.deleted && !m.updated && m.msg_type === "text";
}

// Three independent sources: Feishu's P2P membership, actual past recipient, relay WS identity.
// Duplicate names are NOT interchangeable. Unknown, stale or ambiguous routes fail closed.
export function pairedTargets(chats, entries, expectedName, messages) {
  const found = [];
  for (const c of chats) {
    if (!valid(expectedName) || c.name !== expectedName || c.chat_mode !== "p2p" ||
        c.p2p_target_type !== "bot" || c.external !== false || c.chat_status !== "normal" ||
        !valid(c.chat_id) || !valid(c.p2p_target_id)) continue;
    const links = new Set(entries.filter(e => isDmEvent(e) &&
      e.data.chatId === c.chat_id && valid(e.data.connectorId)).map(e => e.data.connectorId));
    for (const link of links) {
      const ws = entries.filter(e => e.data.connectorId === link && e.msg.startsWith("feishu ws "))
        .sort((a,b) => b.ts - a.ts)[0];
      if (ws?.msg !== "feishu ws connected" || !valid(ws.data.appId)) continue;
      const target = { link, chat:c.chat_id, bot:c.p2p_target_id, app:ws.data.appId };
      if (messages(c.chat_id).some(m => matchesApp(m,target) && usable(m) && valid(m.reply_to))) found.push(target);
    }
  }
  return found;
}

// Feishu returns decimal positions as strings in the CLI. Compare numbers, not lexical order.
// NaN deliberately fails the strict order check for malformed, negative or unsafe integers.
function messagePosition(value) {
  const n = typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}

export function checkTurn(rows, target, user, sent, prompt, answer) {
  const request = rows.find(m => m.message_id === sent);
  if (!request) return "pending_readback";
  if (!valid(user) || !usable(request) || request.content !== prompt || request.chat_id !== target.chat ||
      request.sender?.sender_type !== "user" || request.sender.id !== user) return "wrong_request";
  const replies = rows.filter(m => m.reply_to === sent && m.chat_id === target.chat);
  if (!replies.length) return "pending_reply";
  if (replies.length !== 1) return "duplicate_reply";
  const [reply] = replies;
  if (!matchesApp(reply,target) || !usable(reply) || reply.message_id === sent ||
      !(messagePosition(reply.message_position) > messagePosition(request.message_position))) return "wrong_reply";
  // Ignore punctuation/white space only; a copied prompt, apology, or tool trace is not an answer.
  return reply.content?.replace?.(/[\p{P}\s]/gu, "") === answer ? "verified" : "answer_mismatch";
}

export function checkPreview(r, target, user, prompt) {
  const api = r.data.api;
  const req = api?.[0];
  return r.dry_run === true && r.identity === "user" && r.data.context?.user_open_id === user &&
    api.length === 1 && req.method === "POST" && req.params?.receive_id_type === "chat_id" &&
    req.body?.msg_type === "text" && req.body.receive_id === target.chat &&
    JSON.parse(req.body.content).text === prompt;
}

function freshReceipts(entries, target, seen) {
  return entries.filter(e => e.data.connectorId === target.link && e.data.chatId === target.chat &&
    isDmEvent(e) && e.relayId != null && !seen.has(e.relayId));
}

async function run(opts, result) {
  const auth = read("lark-cli", ["auth","status","--json"]);
  const user = auth.identities?.user?.openId;
  requireFact(auth.identities?.user?.available && valid(user), "user_unavailable");
  const status = read("hrp", ["--json","status"]);
  const version = status.data?.relay?.version;
  requireFact(status.ok && valid(version), "unknown_relay_version");
  result.relayVersion = version;
  result.budgetMs = BENCHMARK_SUITE_TIMEOUT_MS;
  const old = events(opts.since);
  const list = im(["+chat-list","--types","p2p","--sort","active_time","--page-all"]).data;
  requireFact(!list.has_more, "chat_list_incomplete");
  const targets = pairedTargets(list.chats, old, opts.bot, history);
  requireFact(targets.length === 1, "missing_or_ambiguous_binding");
  const [target] = targets;
  result.binding = hashIds(target.app,target.bot,target.link,target.chat);
  const nonce = randomUUID().replaceAll("-", "");
  const plan = [
    { prompt:"联调测试：只回复收到和编号 " + nonce + "，不要调用工具或联系任何人。", answer:"收到"+nonce },
    { prompt:"上一条的编号是什么？只回复编号，不要执行操作。", answer:nonce },
  ];
  const verified = [];
  const seen = new Set(old.map(e=>e.relayId));
  for (const { prompt,answer } of plan) {
    const args = ["+messages-send","--chat-id",target.chat,"--text",prompt,"--idempotency-key",randomUUID()];
    const preview = im([...args,"--dry-run"]);
    requireFact(checkPreview(preview,target,user,prompt), "unsafe_preview");
    if (!opts.live) continue;
    const turn = { state:"sending" };
    result.turns.push(turn);
    const start = performance.now();
    const ack = im(args);
    const sent = ack.data?.message_id;
    turn.ackMs = Math.round(performance.now()-start);
    requireFact(!ack.dry_run && valid(sent) && ack.data.chat_id === target.chat, "no_matching_receipt");
    turn.requestSha256 = hashIds(sent);
    const remaining = () => BENCHMARK_SUITE_TIMEOUT_MS - (performance.now()-start);
    // Poll at most once per second (conservative operator API load), not a success criterion.
    const secondMs = 1_000;
    while (remaining() > 0) {
      const rows = history(target.chat, remaining());
      // A slow CLI read cannot turn a late answer into a pass.
      turn.elapsedMs = Math.round(performance.now()-start);
      requireFact(remaining() >= 0, "reply_deadline");
      for (const prev of verified) requireFact(checkTurn(rows,target,user,...prev) === "verified","previous_turn_changed");
      turn.state = checkTurn(rows,target,user,sent,prompt,answer);
      if (turn.state !== "pending_readback") turn.readBackMs ??= Math.round(performance.now()-start);
      if (turn.state === "verified") {
        turn.observedMs = Math.round(performance.now()-start);
        const reply = rows.find(m=>m.reply_to===sent);
        turn.replySha256 = hashIds(reply.message_id);
        const matched = freshReceipts(events(opts.since), target, seen);
        requireFact(matched.length === 1, "missing_or_ambiguous_relay_evidence");
        seen.add(matched[0].relayId);
        turn.relayReceipt = hashIds(target.link,matched[0].relayId,matched[0].ts);
        verified.push([sent,prompt,answer]);
        break;
      }
      requireFact(turn.state.startsWith("pending_"),turn.state);
      await delay(Math.min(secondMs,Math.max(0,remaining())));
    }
    turn.elapsedMs = Math.round(performance.now()-start);
    requireFact(turn.state === "verified",turn.state);
  }
  if (!opts.live) return;
  requireFact(verified.length === plan.length, "incomplete");
  result.status="PASS";
}

if (isDirectRun(import.meta.url)) {
  const { values } = parseArgs({ options:{ live:{ type:"boolean" }, bot:{ type:"string" }, since:{ type:"string" } } });
  if (!values.bot || !values.since) throw new Error("Explicit --bot <confirmed bot name> --since <relay history duration> required; dry run unless --live.");
  const result = { run:randomUUID(), mode:values.live?"live":"dry-run", status:values.live?"FAIL":"NOT_RUN",
    startedAt:new Date().toISOString(), turns:[] };
  try { await run(values,result); }
  catch (error) { result.status="BLOCKED"; result.reason=error instanceof ProbeError ? error.message : "invalid_cli_response";
    if (result.turns.length) result.status="FAIL"; }
  result.finishedAt = new Date().toISOString();
  const root = join(REPO_ROOT,"dist","benchmarks","assistant-im",result.run);
  mkdirSync(root,{recursive:true});
  const payload=JSON.stringify(result,null,2)+"\n";
  writeFileSync(join(root,"result.json"),payload,{flag:"wx"});
  writeFileSync(join(root,"SHA256SUMS"),digest(payload)+"  result.json\n",{flag:"wx"});
  console.log(payload);
  if (result.status !== "PASS") process.exitCode=1;
}
