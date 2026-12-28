import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { Agent } from "@herdr-pocket/protocol";

// This is a single, local operation. Bound the entire exchange, including paged catalogs.
const SETTINGS_DEADLINE_MS = 4000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
interface ThreadState {
  id: string;
  model: string;
  modelProvider: string;
  cwd: string;
  reasoningEffort?: string;
  status: { type: string };
}
interface ModelEntry {
  model: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string }>;
}

type Recipient = Pick<Agent, "sessionKey" | "model" | "cwd" | "programPid">;

export function switchLoadedCodexEffort(agent: Recipient, effort: string, checkTarget: () => void, home?: string) {
  return switchLoadedCodexSelection(agent, { thinkingLevel: effort }, checkTarget, home);
}

/** Undefined means no connected owner. Once connected to a loaded thread every
 * refusal or ambiguous write is terminal: never restart or paste on uncertainty. */
export async function switchLoadedCodexSelection(
  agent: Recipient,
  request: { modelId?: string; thinkingLevel?: string },
  checkTarget: () => void,
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
) {
  const threadId = /^codex:([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.exec(agent.sessionKey ?? "")?.[1];
  if (!threadId || !agent.programPid || !agent.model || process.platform === "win32") return;
  const path = join(home, "app-server-control", "app-server-control.sock");
  const file = await stat(path).catch(() => undefined);
  if (!file?.isSocket() || file.uid !== process.getuid?.()) return;
  const ws = new WebSocket(`ws+unix://${path}:/`, { handshakeTimeout: SETTINGS_DEADLINE_MS, perMessageDeflate: false });
  const timeout = setTimeout(() => ws.terminate(), SETTINGS_DEADLINE_MS);
  let next = 0;
  let pending: { id: number; resolve: (r: unknown) => void; reject: (err: Error) => void } | undefined;
  const disconnected = () => pending?.reject(new Error("Codex 连接已断开，请刷新"));
  ws.on("close", disconnected).on("error", disconnected);
  ws.on("message", (data) => {
    let reply;
    try {
      reply = JSON.parse(data.toString());
    } catch {
      return;
    }
    // Notifications can arrive before the response, or only on the original TUI connection.
    if (!pending || reply?.method || reply?.id !== pending.id) return;
    if (reply.error) pending.reject(new Error("Codex 拒绝了本次设置，请检查当前模型"));
    else pending.resolve(reply.result);
  });
  function call<T>(method: string, params: object): Promise<T> {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Codex 已断开"));
      const id = ++next;
      pending = { id, resolve: (value) => resolve(value as T), reject };
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function find<T>(method: string, params: object, matches: (row: T) => boolean) {
    let cursor: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await call<{ data: T[]; nextCursor?: string }>(method, { ...params, limit: PAGE_SIZE, cursor });
      const match = page.data.find(matches);
      if (match || !page.nextCursor) return match;
      cursor = page.nextCursor;
    }
    throw new Error("未能核实完整的 Codex 列表");
  }
  const read = async (expectedModel: string) => {
    const { thread } = await call<{ thread: ThreadState }>("thread/read", { threadId, includeTurns: false });
    if (thread.id !== threadId || thread.model !== expectedModel || (agent.cwd && thread.cwd !== agent.cwd)) {
      throw new Error("Codex 会话或模型已更换，请刷新");
    }
    if (thread.status?.type !== "idle") throw new Error("当前会话未空闲，请稍后重试");
    return thread;
  };
  try {
    const opened = await new Promise<boolean>((resolve) => {
      ws.once("open", () => resolve(true))
        .once("error", () => resolve(false))
        .once("close", () => resolve(false));
    });
    if (!opened) return;
    const init = await call<{ codexHome: string }>("initialize", {
      clientInfo: { name: "herdr_pocket", version: "1" },
      capabilities: { experimentalApi: true },
    });
    if ((await realpath(init.codexHome)) !== (await realpath(home))) throw new Error("Codex 服务与当前会话不匹配");
    ws.send(JSON.stringify({ method: "initialized" }));
    if (!(await find<string>("thread/loaded/list", {}, (id) => id === threadId))) return;
    const before = await read(agent.model);
    if (!before.modelProvider || !before.cwd) throw new Error("无法核实会话所属目录或提供方");
    const model = request.modelId ?? before.model;
    const effort = request.thinkingLevel;
    const entry = await find<ModelEntry>(
      "model/list",
      { includeHidden: true, modelProvider: before.modelProvider },
      row => row.model === model,
    );
    if (!entry) throw new Error("当前运行的 Codex 未提供此模型，请刷新模型目录");
    if (effort && !entry.supportedReasoningEfforts?.some(v => v.reasoningEffort === effort)) {
      throw new Error("当前运行的 Codex 未提供此档位，请检查模型目录");
    }

    const selected = await read(before.model);
    if (selected.modelProvider !== before.modelProvider || selected.cwd !== before.cwd ||
        selected.reasoningEffort !== before.reasoningEffort) throw new Error("原会话设置已更换，请刷新");
    checkTarget();
    const changeModel = selected.model !== model;
    if (changeModel || (effort && selected.reasoningEffort !== effort)) {
      await call("thread/settings/update", {
        threadId, ...(changeModel ? { model } : {}), ...(effort ? { effort } : {}),
      });
    }
    const after = await read(model);
    if (after.modelProvider !== before.modelProvider || after.cwd !== before.cwd ||
        (effort && after.reasoningEffort !== effort)) throw new Error("尚未确认切换，请刷新");
    checkTarget();
    return { currentModel: after.model, currentThinking: after.reasoningEffort ?? undefined };
  } finally {
    clearTimeout(timeout);
    pending = undefined;
    ws.terminate();
  }
}
