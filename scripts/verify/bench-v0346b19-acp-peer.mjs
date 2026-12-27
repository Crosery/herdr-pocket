// Disposable stdio adapter used only by the recovery benchmark. No network,
// CLI credential store, user profile, model, tool calls or terminal access.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [audit, scenario, saved, fresh] = process.argv.slice(2);
if (!audit || !scenario || !saved || !fresh) throw new Error("Run the ACP recovery benchmark instead");
const emit = data => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method, params } = JSON.parse(line);
  const send = result => emit({ id, result });
  const reject = (code, message, details) => emit({ id, error: { code, message, data: { details } } });
  const sessionId = params?.sessionId;
  const text = params?.prompt?.filter(b => b.type === "text").map(b => b.text).join("\n");
  appendFileSync(audit, JSON.stringify({ pid: process.pid, method, sessionId, text }) + "\n");
  if (id == null) continue;
  switch (method) {
    case "initialize":
      send({
        protocolVersion: params.protocolVersion,
        agentCapabilities: { loadSession: scenario !== "resume", sessionCapabilities: { resume: {} } },
      });
      break;
    case "session/load":
    case "session/resume":
      if (sessionId === saved && scenario === "service") {
        reject(-32603, "Internal error", "Service unavailable");
      } else if (sessionId === saved && scenario === "auth") {
        reject(-32603, "Internal error", "Authentication required");
      } else if (sessionId === fresh || (scenario === "after_prompt" && sessionId === saved)) {
        send({ sessionId });
      } else reject(-32603, "Internal error", "ACP session not found: " + sessionId);
      break;
    case "session/new":
      send({ sessionId: fresh });
      break;
    case "session/prompt":
      if (scenario === "after_prompt") {
        reject(-32002, "Session not found");
        break;
      }
      emit({ method: "session/update", params: {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "本轮已核对" } },
      } });
      send({ stopReason: "end_turn" });
      break;
    default:
      send({});
  }
}
