/**
 * Zero-dependency stdio ACP v1 (JSON-RPC 2.0) bridge for local coding-agent CLIs
 * (`claude`, `codex`, `pi`) when standalone `*-acp` adapter packages are not installed.
 *
 * Spawned via `[process.execPath, "-e", BUILTIN_CLI_ACP_BRIDGE_JS, "--", bridgeKind, cliBinPath]`
 * with `shell: false`, speaking strict newline-delimited JSON-RPC 2.0 on stdin/stdout.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";

export type BuiltinAcpBridgeKind = "claude-cli" | "codex-cli" | "pi-cli";

export interface CliSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

function escapeWinCmdArgTs(arg: string): string {
  let s = String(arg).replace(/\r?\n/g, " ");
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  s = `"${s}"`;
  return s.replace(/[()%!^"<>&|]/g, "^$&");
}

export function resolveBridgeCliSpawnSpec(
  bin: string,
  cliArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec || "cmd.exe",
): CliSpawnSpec {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    try {
      const shimText = existsSync(bin) ? readFileSync(bin, "utf8") : "";
      const shimDir = dirname(bin);
      const directMatch = /"([^"]*node(?:\.exe)?)"\s+"([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (directMatch?.[2]) {
        const scriptCandidate = directMatch[2].replace(/%~?dp0\\?/gi, `${shimDir}/`);
        const resolvedScript = resolvePath(shimDir, scriptCandidate);
        if (existsSync(resolvedScript)) {
          const nodeExec = directMatch[1] && existsSync(directMatch[1]) ? directMatch[1] : process.execPath;
          return { command: nodeExec, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
      const npmShimMatch = /"%~?dp0\\?([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (npmShimMatch?.[1]) {
        const rel = npmShimMatch[1].replace(/\\/g, "/");
        const resolvedScript = resolvePath(shimDir, rel);
        if (existsSync(resolvedScript)) {
          return { command: process.execPath, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
    } catch {
      // Fall back to ComSpec wrapper below
    }
    const cmdLine = `"${[escapeWinCmdArgTs(bin), ...cliArgs.map(escapeWinCmdArgTs)].join(" ")}"`;
    return { command: comspec, args: ["/d", "/s", "/c", cmdLine], windowsVerbatimArguments: true };
  }
  return { command: bin, args: [...cliArgs], windowsVerbatimArguments: false };
}

export const BUILTIN_CLI_ACP_BRIDGE_JS = String.raw`
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { dirname, join, resolve: resolvePath } = require("node:path");
const { createInterface } = require("node:readline");

const args = process.argv.slice(1);
const sepIdx = args.indexOf("--");
const payload = sepIdx >= 0 ? args.slice(sepIdx + 1) : args;
const [kind, targetBin] = payload;
if (!kind || !targetBin) process.exit(2);

function escapeWinCmdArg(arg) {
  let s = String(arg).replace(/\r?\n/g, " ");
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  s = '"' + s + '"';
  return s.replace(/[()%!^"<>&|]/g, "^$&");
}

function resolveCliSpawnSpec(bin, cliArgs) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    try {
      const shimText = existsSync(bin) ? readFileSync(bin, "utf8") : "";
      const shimDir = dirname(bin);
      const directMatch = /"([^"]*node(?:\.exe)?)"\s+"([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (directMatch && directMatch[2]) {
        const scriptCandidate = directMatch[2].replace(/%~?dp0\\?/gi, shimDir + "\\");
        const resolvedScript = resolvePath(shimDir, scriptCandidate);
        if (existsSync(resolvedScript)) {
          const nodeExec = directMatch[1] && existsSync(directMatch[1]) ? directMatch[1] : process.execPath;
          return { command: nodeExec, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
      const npmShimMatch = /"%~?dp0\\?([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (npmShimMatch && npmShimMatch[1]) {
        const resolvedScript = resolvePath(shimDir, npmShimMatch[1]);
        if (existsSync(resolvedScript)) {
          return { command: process.execPath, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
    } catch {}
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = '"' + [escapeWinCmdArg(bin), ...cliArgs.map(escapeWinCmdArg)].join(" ") + '"';
    return { command: comspec, args: ["/d", "/s", "/c", cmdLine], windowsVerbatimArguments: true };
  }
  return { command: bin, args: cliArgs, windowsVerbatimArguments: false };
}

const TURN_META = "herdr-pocket/turn";
const MAX_BRIDGE_IMAGES = 4;
const MAX_BRIDGE_IMAGE_BASE64_CHARS = 1500000;
const sessions = new Map();
let activeTurn = null;

function writeFrame(packet) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
}
function ok(id, result = {}) {
  writeFrame({ id, result });
}
function fail(id, code, message) {
  writeFrame({ id, error: { code, message } });
}
function emitUpdate(sessionId, update, turnId) {
  const params = { sessionId, update };
  if (turnId) params._meta = { [TURN_META]: turnId };
  writeFrame({ method: "session/update", params });
}

function detectVersion() {
  try {
    const flag = kind === "codex-cli" ? "--version" : "--version";
    const spec = resolveCliSpawnSpec(targetBin, [flag]);
    const res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const first = String(res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
    const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(first);
    return m ? m[1] : (first.slice(0, 32) || "1.0.0");
  } catch {
    return "1.0.0";
  }
}

function readCodexConfiguredModel() {
  try {
    const home = process.env.CODEX_HOME || join(process.env.HOME || homedir(), ".codex");
    const cfgPath = join(home, "config.toml");
    if (!existsSync(cfgPath)) return null;
    const raw = readFileSync(cfgPath, "utf8");
    const m = /^\s*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(raw);
    return m && m[1].trim() ? m[1].trim() : null;
  } catch {
    return null;
  }
}

function defaultModelCatalog() {
  if (kind === "claude-cli") {
    return {
      defaultModel: "claude-sonnet-4-6",
      options: [
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
        { value: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
      ],
    };
  }
  if (kind === "codex-cli") {
    const configured = readCodexConfiguredModel();
    const list = [];
    if (configured) list.push({ value: configured, name: configured });
    for (const preset of [
      { value: "gpt-5.4", name: "GPT-5.4" },
      { value: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
      { value: "o3", name: "o3" },
    ]) {
      if (!list.some((x) => x.value === preset.value)) list.push(preset);
    }
    return {
      defaultModel: configured || list[0].value,
      options: list,
    };
  }
  return {
    defaultModel: "default",
    options: [{ value: "default", name: "Default Model" }],
  };
}

function buildConfigOptions(session) {
  return [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: session.model,
      options: session.catalogOptions,
    },
    {
      id: "reasoning_effort",
      category: "thought_level",
      name: "Reasoning Effort",
      type: "select",
      currentValue: session.effort || "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function killActiveChild() {
  if (!activeTurn || !activeTurn.child) return;
  const child = activeTurn.child;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {}
  try {
    child.kill("SIGKILL");
  } catch {}
}

function extractPromptText(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return String(promptBlocks || "");
  return promptBlocks
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

function extractSystemText(systemPrompt) {
  if (!systemPrompt || typeof systemPrompt !== "object") return "";
  if (Array.isArray(systemPrompt.content)) {
    return systemPrompt.content
      .map((b) => (b && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }
  return "";
}

function extractPromptImages(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return [];
  const out = [];
  for (const b of promptBlocks) {
    if (out.length >= MAX_BRIDGE_IMAGES) break;
    if (!b || b.type !== "image" || typeof b.mimeType !== "string" || typeof b.data !== "string") continue;
    const mime = b.mimeType.trim().toLowerCase();
    if (!/^image\/[a-z0-9.+-]+$/.test(mime)) continue;
    const data = b.data.trim();
    if (!data || data.length > MAX_BRIDGE_IMAGE_BASE64_CHARS) continue;
    out.push({ mimeType: mime, data });
  }
  return out;
}

function imageExt(mimeType) {
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") return ".jpg";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "image/gif") return ".gif";
  return ".png";
}

function writeTempImages(images) {
  if (!images.length) return { dir: null, files: [] };
  const dir = mkdtempSync(join(tmpdir(), "hp-acp-img-"));
  const files = [];
  try {
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const file = join(dir, "img-" + (i + 1) + imageExt(img.mimeType));
      writeFileSync(file, Buffer.from(img.data, "base64"), { mode: 0o600 });
      files.push(file);
    }
    return { dir, files };
  } catch (err) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function cleanupTempDir(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

function runPromptTurn(reqId, params) {
  const sessionId = params && typeof params.sessionId === "string" ? params.sessionId : "";
  const session = sessions.get(sessionId);
  if (!session) return fail(reqId, -32002, "Session not found");
  if (activeTurn) return fail(reqId, 429, "Turn already in progress");

  const turnMeta = params && params._meta && typeof params._meta === "object" ? params._meta[TURN_META] : undefined;
  const userText = extractPromptText(params.prompt);
  const promptImages = extractPromptImages(params.prompt);
  if (!userText.trim() && promptImages.length === 0) {
    return ok(reqId, { stopReason: "end_turn" });
  }

  let tempImages = { dir: null, files: [] };
  let cliArgs = [];
  if (kind === "claude-cli") {
    cliArgs = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (session.model && session.model !== "default") cliArgs.push("--model", session.model);
    if (session.effort) cliArgs.push("--effort", session.effort);
    if (session.systemPrompt && !session.hasTurn) cliArgs.push("--append-system-prompt", session.systemPrompt);
    if (session.upstreamId) cliArgs.push("--resume", session.upstreamId);
    else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
      cliArgs.push("--session-id", sessionId);
    }
    cliArgs.push(userText);
  } else if (kind === "codex-cli") {
    const fullPrompt = session.systemPrompt && !session.hasTurn
      ? session.systemPrompt + "\n\n" + userText
      : userText;
    if (session.upstreamId) {
      cliArgs = ["exec", "resume", session.upstreamId, "--json", "--skip-git-repo-check"];
    } else {
      cliArgs = ["exec", "--json", "--skip-git-repo-check", "-C", session.cwd];
    }
    if (session.model && session.model !== "default") cliArgs.push("-m", session.model);
    if (session.effort) cliArgs.push("-c", "model_reasoning_effort=" + JSON.stringify(session.effort));
    if (promptImages.length > 0) {
      try {
        tempImages = writeTempImages(promptImages);
      } catch (err) {
        return fail(reqId, -32000, String(err && err.message ? err.message : err));
      }
      for (const file of tempImages.files) {
        cliArgs.push("-i", file);
      }
    }
    cliArgs.push(fullPrompt);
  } else {
    const fullPrompt = session.systemPrompt && !session.hasTurn
      ? session.systemPrompt + "\n\n" + userText
      : userText;
    const piSessionDir = process.env.HERDR_POCKET_PI_SESSION_DIR || join(session.cwd, ".pi-sessions");
    try {
      mkdirSync(piSessionDir, { recursive: true, mode: 0o700 });
    } catch {}
    const piSessionId = session.upstreamId || session.sessionId;
    session.upstreamId = piSessionId;
    cliArgs = ["-p", "--mode", "json"];
    if (session.model && session.model !== "default") cliArgs.push("--model", session.model);
    cliArgs.push("--session-dir", piSessionDir, "--session-id", piSessionId);
    cliArgs.push(fullPrompt);
  }

  let child;
  try {
    const spec = resolveCliSpawnSpec(targetBin, cliArgs);
    child = spawn(spec.command, spec.args, {
      cwd: session.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    cleanupTempDir(tempImages.dir);
    return fail(reqId, -32000, String(err && err.message ? err.message : err));
  }

  const state = {
    reqId,
    sessionId,
    turnMeta,
    child,
    cancelled: false,
    emittedText: false,
    emittedThought: false,
    msgStreamedText: false,
    msgStreamedThought: false,
    activeStreamMsgId: null,
    stderrTail: "",
    stdoutBuf: "",
  };
  activeTurn = state;

  function emitText(chunk) {
    if (!chunk) return;
    state.emittedText = true;
    emitUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }, turnMeta);
  }
  function emitThought(chunk) {
    if (!chunk) return;
    state.emittedThought = true;
    emitUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: chunk } }, turnMeta);
  }
  function emitTool(id, title, status = "completed", toolKind = "read") {
    emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: id || randomUUID(), kind: toolKind, title, status }, turnMeta);
  }

  function handleJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;

    if (kind === "claude-cli") {
      if (typeof ev.session_id === "string" && ev.session_id) session.upstreamId = ev.session_id;
      if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
        if (ev.event.type === "message_start") {
          state.msgStreamedText = false;
          state.msgStreamedThought = false;
          state.activeStreamMsgId =
            ev.event.message && typeof ev.event.message.id === "string" && ev.event.message.id
              ? ev.event.message.id
              : null;
        } else if (ev.event.type === "content_block_delta") {
          const delta = ev.event.delta || {};
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            state.msgStreamedText = true;
            emitText(delta.text);
          } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
            state.msgStreamedThought = true;
            emitThought(delta.thinking);
          }
        }
      } else if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
        const msgId = typeof ev.message.id === "string" && ev.message.id ? ev.message.id : null;
        const sameStreamMsg = !msgId || !state.activeStreamMsgId || msgId === state.activeStreamMsgId;
        const skipThought = sameStreamMsg && state.msgStreamedThought;
        const skipText = sameStreamMsg && state.msgStreamedText;
        for (const block of ev.message.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking" && typeof block.thinking === "string" && !skipThought) emitThought(block.thinking);
          else if (block.type === "tool_use" && typeof block.name === "string") emitTool(block.id, block.name, "pending");
          else if (block.type === "text" && typeof block.text === "string" && !skipText) emitText(block.text);
        }
      } else if (ev.type === "result" && typeof ev.result === "string" && !state.emittedText) {
        emitText(ev.result);
      }
      return;
    }

    if (kind === "codex-cli") {
      if (ev.type === "thread.started" && typeof ev.thread_id === "string" && ev.thread_id) {
        session.upstreamId = ev.thread_id;
      } else if ((ev.type === "item.completed" || ev.type === "item.updated") && ev.item && typeof ev.item === "object") {
        const item = ev.item;
        if (item.type === "reasoning" && typeof item.text === "string" && ev.type === "item.completed") {
          emitThought(item.text);
        } else if (item.type === "command_execution" && typeof item.command === "string") {
          emitTool(item.id, item.command, ev.type === "item.completed" ? "completed" : "pending", "execute");
        } else if ((item.type === "agent_message" || item.type === "message") && ev.type === "item.completed") {
          if (typeof item.text === "string") emitText(item.text);
          else if (Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c && typeof c.text === "string") emitText(c.text);
            }
          }
        }
      }
      return;
    }

    // pi-cli (pi -p --mode json)
    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const ae = ev.assistantMessageEvent;
      if (ae.type === "text_delta" && typeof ae.delta === "string") emitText(ae.delta);
      else if (ae.type === "thinking_delta" && typeof ae.delta === "string") emitThought(ae.delta);
    } else if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
      emitTool(ev.toolCallId, ev.toolName, "pending");
    } else if (ev.type === "message_end" && ev.message && ev.message.role === "assistant" && !state.emittedText) {
      const content = ev.message.content;
      if (typeof content === "string") emitText(content);
      else if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === "text" && typeof b.text === "string") emitText(b.text);
        }
      }
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.stdoutBuf += chunk;
    let nl;
    while ((nl = state.stdoutBuf.indexOf("\n")) >= 0) {
      const line = state.stdoutBuf.slice(0, nl);
      state.stdoutBuf = state.stdoutBuf.slice(nl + 1);
      handleJsonLine(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    state.stderrTail = (state.stderrTail + chunk).slice(-1200);
  });

  child.once("error", (err) => {
    cleanupTempDir(tempImages.dir);
    if (activeTurn !== state) return;
    activeTurn = null;
    fail(reqId, -32000, String(err && err.message ? err.message : err));
  });

  child.once("close", (code) => {
    cleanupTempDir(tempImages.dir);
    if (state.stdoutBuf.trim()) handleJsonLine(state.stdoutBuf);
    if (activeTurn !== state) return;
    activeTurn = null;
    if (state.cancelled) {
      return ok(reqId, { stopReason: "cancelled" });
    }
    if (code === 0 || state.emittedText) {
      session.hasTurn = true;
      return ok(reqId, { stopReason: "end_turn" });
    }
    fail(reqId, -32000, state.stderrTail.trim() || ("CLI exited with code " + String(code)));
  });
}

let cachedVersion = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params = {} } = frame;
  if (!method) return;

  if (method === "initialize") {
    if (!cachedVersion) cachedVersion = detectVersion();
    return ok(id, {
      protocolVersion: 1,
      agentInfo: { name: kind, version: cachedVersion },
      agentCapabilities: {
        loadSession: true,
        modelSelection: true,
        promptCapabilities: {
          image: kind === "codex-cli",
        },
        sessionCapabilities: {
          resume: {},
          close: {},
          delete: {},
          systemPrompt: {},
        },
      },
    });
  }

  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    const cat = defaultModelCatalog();
    const requestedId = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : "";
    const sessionId = method === "session/new" ? randomUUID() : (requestedId || randomUUID());
    const existing = sessions.get(sessionId);
    const session = existing || {
      sessionId,
      upstreamId: method !== "session/new" && requestedId ? requestedId : null,
      cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd(),
      model: cat.defaultModel,
      catalogOptions: cat.options,
      effort: "medium",
      mode: "default",
      systemPrompt: extractSystemText(params.systemPrompt),
      hasTurn: method !== "session/new",
    };
    if (params.systemPrompt) session.systemPrompt = extractSystemText(params.systemPrompt);
    sessions.set(sessionId, session);
    return ok(id, {
      sessionId,
      configOptions: buildConfigOptions(session),
    });
  }

  if (method === "session/set_model") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    if (typeof params.modelId === "string" && params.modelId.trim()) s.model = params.modelId.trim();
    return ok(id, { configOptions: buildConfigOptions(s) });
  }

  if (method === "session/set_config_option") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    if (params.configId === "model" && typeof params.value === "string" && params.value.trim()) {
      s.model = params.value.trim();
    } else if (
      (params.configId === "reasoning_effort" || params.configId === "thought_level" || params.configId === "effort") &&
      typeof params.value === "string"
    ) {
      s.effort = params.value.trim();
    }
    return ok(id, { configOptions: buildConfigOptions(s) });
  }

  if (method === "session/set_mode") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    s.mode = typeof params.modeId === "string" ? params.modeId : "default";
    return ok(id);
  }

  if (method === "session/delete" || method === "session/close") {
    if (activeTurn && activeTurn.sessionId === params.sessionId) {
      activeTurn.cancelled = true;
      killActiveChild();
    }
    sessions.delete(params.sessionId);
    return ok(id);
  }

  if (method === "session/cancel") {
    if (activeTurn && (!params.sessionId || activeTurn.sessionId === params.sessionId)) {
      activeTurn.cancelled = true;
      killActiveChild();
    }
    return;
  }

  if (method === "session/prompt") {
    return runPromptTurn(id, params);
  }

  if (id !== undefined) fail(id, -32601, "Method not found");
});

process.stdin.on("close", () => {
  killActiveChild();
  process.exit(0);
});
`;
