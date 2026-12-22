import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, before } from "node:test";
import { WebSocket } from "ws";
import {
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  type Agent,
  type AssistantItem,
  type ServerFrame,
} from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { HERDR_PLUGIN_TOOLS } from "../src/assistant/plugins.ts";
import { systemPrompt } from "../src/assistant/prompts.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const ADMIN = "admin-token-for-model-switch-tests-0123456789";

let relay: Relay;
let base: string;
let dir: string;
let script: (req: LlmRequest) => LlmResult | Promise<LlmResult> = () => text("好");
const seenRequests: LlmRequest[] = [];

const llm: Llm = async (req) => {
  seenRequests.push(req);
  return String(req.system).includes("# 现在：你被叫醒了") ? text("不用说") : script(req);
};

function text(t: string): LlmResult {
  return { content: [{ type: "text", text: t }], stopReason: "end_turn", model: "test" };
}
let callSeq = 0;
function call(name: string, input: unknown): LlmResult {
  return {
    content: [{ type: "tool_use", id: `tc_${++callSeq}`, name, input }],
    stopReason: "tool_use",
    model: "test",
  };
}
function toolResults(req: LlmRequest): string[] {
  const last = req.messages[req.messages.length - 1]!;
  return Array.isArray(last.content)
    ? last.content
        .filter((b) => b.type === "tool_result")
        .map((b) => (b as { content: string }).content)
    : [];
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "pocket-b6-model-relay-"));
  relay = new Relay({
    dbPath: join(dir, "t.db"),
    adminToken: ADMIN,
    rpcTimeoutMs: 2500,
    log: () => {},
    llm,
    assistantTiming: {
      blockedDelayMs: 30,
      doneDelayMs: 30,
      noticeGapMs: 0,
      reminderTickMs: 20,
      wakeTimeoutMs: 300,
      blockedWakeTimeoutMs: 300,
      promptEpoch: 0,
    },
  });
  base = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
});

after(async () => {
  await relay.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: {
      "Content-Type": "application/json",
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const raw = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  return { status: res.status, json, raw };
}

async function pair(kind: "host" | "viewer", name: string) {
  const code = (await api("/v1/pair/codes", { token: ADMIN, body: { kind } })).json.code;
  return (await api("/v1/pair", { body: { code, name, kind } })).json as { token: string; device: { id: string } };
}

class Sock {
  frames: any[] = [];
  private waiters: Array<{ pred: (f: any) => boolean; resolve: (f: any) => void }> = [];
  ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (d, isBinary) => {
      if (isBinary) return;
      const f = JSON.parse(d.toString());
      this.frames.push(f);
      this.waiters = this.waiters.filter((w) => (w.pred(f) ? (w.resolve(f), false) : true));
    });
  }
  static open(path: string, token: string): Promise<Sock> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}${path}?token=${encodeURIComponent(token)}`);
      const s = new Sock(ws);
      ws.once("open", () => resolve(s));
      ws.once("error", reject);
    });
  }
  next(pred: (f: any) => boolean, ms = 3500): Promise<any> {
    const hit = this.frames.find(pred);
    if (hit) {
      this.frames.splice(this.frames.indexOf(hit), 1);
      return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout")), ms);
      this.waiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(t);
          this.frames.splice(this.frames.indexOf(f), 1);
          resolve(f);
        },
      });
    });
  }
  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }
  close() {
    this.ws.close();
  }
}

async function fakeHost(name: string, answer: (method: string, params: any) => unknown) {
  const host = await pair("host", name);
  const h = await Sock.open("/v1/ws", host.token);
  await h.next((f) => f.type === "welcome");
  const calls: Array<{ method: string; params: any }> = [];
  h.ws.on("message", (d) => {
    const f = JSON.parse(d.toString()) as ServerFrame;
    if (f.type !== "rpc") return;
    calls.push({ method: f.method, params: f.params });
    const own = answer(f.method, f.params) as { rpcError?: { code: string; message: string } } | undefined;
    if (own !== undefined) {
      h.send(
        own.rpcError
          ? { type: "rpc_result", id: f.id, error: own.rpcError }
          : { type: "rpc_result", id: f.id, result: own },
      );
      return;
    }
    h.send({ type: "rpc_result", id: f.id, result: { ok: true } });
  });
  const publish = async (agents: Array<Partial<Agent>>) => {
    h.send({ type: "agents", agents });
    await new Promise((r) => setTimeout(r, 35));
  };
  return { host, h, calls, publish };
}

async function turn(
  phone: { token: string },
  viewer: Sock,
  said: string,
  steps: Array<[string, unknown]>,
  finally_ = "办妥了。",
): Promise<string[]> {
  const got: string[] = [];
  let i = 0;
  script = (req) => {
    const results = toolResults(req);
    if (results.length) got.push(results[0]!);
    return i < steps.length ? call(steps[i]![0], steps[i++]![1]) : text(finally_);
  };
  await api("/v1/assistant/messages", { token: phone.token, body: { text: said } });
  await viewer.next((f) => f.type === "assistant_busy" && f.busy === false, 4500);
  return got;
}

const RAW_ENUM_LEAK_RE = /\b(?:modelApplied|argv|switched|unsupported|failed|bad_request)\b/;

test("Relay Assistant E2E: create_agent with model+effort, model-only launcher inference, list_launchers, list_agent_models, set_agent_model, and honest unsupported/failed", async () => {
  const spacesOffer = {
    spaces: [{ id: "sp1", name: "调研", tabs: 1, terminals: 1, folder: "/workspace/demo" }],
    launchers: [
      {
        id: "antigravity",
        label: "Antigravity",
        takesTask: false,
        supportsLaunchModel: true,
        supportsLaunchEffort: true,
        models: [
          { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
          { id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["low", "medium", "high", "xhigh"] },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
        ],
      },
      {
        id: "claude",
        label: "Claude Code",
        takesTask: true,
        supportsLaunchModel: true,
        supportsLaunchEffort: true,
        models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] }],
      },
      {
        id: "droid",
        label: "Droid",
        takesTask: false,
        supportsLaunchModel: false,
        supportsLaunchEffort: false,
      },
      { id: "shell", label: "终端", takesTask: false, supportsLaunchModel: false, supportsLaunchEffort: false },
    ],
    folders: ["/workspace/demo"],
    canCreate: true,
    typesTask: true,
  };

  let createMode: "argv" | "unsupported" | "failed" = "argv";
  const { host, h, calls, publish } = await fakeHost("Mac Studio", (method, params) => {
    if (method === "spaces.list") return spacesOffer;
    if (method === "harness.models") {
      return {
        launcher: params.launcher,
        supportsLaunchModel: true,
        supportsLaunchEffort: true,
        models: [
          { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
          { id: "gemini-4-carbon", label: "Gemini Carbon", thinkingLevels: ["low", "medium", "high"] },
        ],
      };
    }
    if (method === "agent.models") {
      return {
        harness: "antigravity",
        currentModel: "gemini-helium",
        currentThinking: "high",
        thinkingLevels: ["low", "medium", "high", "xhigh"],
        canSwitch: true,
        canSwitchThinking: true,
        models: [
          { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"], source: "current" },
          { id: "gemini-4-carbon", label: "Gemini Carbon", thinkingLevels: ["low", "medium", "high"], source: "catalog" },
        ],
      };
    }
    if (method === "agent.setModel") {
      return {
        ok: true,
        application: "observed",
        currentModel: params.modelId ?? "gemini-helium",
        currentThinking: params.thinkingLevel ?? "medium",
      };
    }
    if (method === "agent.create") {
      const baseRes = { agent: `${host.device.id}/hc:t88`, space: "sp1", terminal: "t88", ...(params.task ? { task: "typed" } : {}) };
      if (createMode === "unsupported") {
        return {
          ...baseRes,
          requestedModel: params.model,
          modelApplied: "unsupported",
          modelNote: "Droid 不支持启动指定模型",
        };
      }
      if (createMode === "failed") {
        return {
          ...baseRes,
          requestedModel: params.model,
          modelApplied: "failed",
          modelNote: "程序停在登录界面，未能完成切换",
        };
      }
      return {
        ...baseRes,
        requestedModel: params.model,
        resolvedModel: params.model === "Gemini Helium" ? "gemini-helium" : params.model,
        ...(params.effort ? { requestedEffort: params.effort, resolvedEffort: params.effort } : {}),
        ...(params.model || params.effort ? { modelApplied: "argv" } : {}),
      };
    }
    return undefined;
  });

  await publish([
    {
      localId: "t10",
      source: "hc",
      harness: "antigravity",
      status: "idle",
      title: "调研任务",
      where: "调研 / 1",
      model: "gemini-helium",
      thinkingLevel: "high",
      isShell: false,
      updatedAt: Date.now(),
    },
  ]);

  const phone = await pair("viewer", "Phone B6");
  const viewer = await Sock.open("/v1/ws", phone.token);
  await viewer.next((f) => f.type === "snapshot");

  try {
    // 1. list_launchers surfaces cached models and launch-model support.
    const [launchersOut] = await turn(phone, viewer, "Mac Studio 能开哪些", [["list_launchers", { device: "Mac Studio" }]]);
    assert.match(launchersOut!, /antigravity（Antigravity，开好后把任务打进去，支持启动指定模型\/强度，可选：gemini-helium、gemini-4-neon、claude-opus-5-5）/);

    // 2. list_agent_models works for both installed launcher (with "agy" alias!) and running agent.
    const [launcherModelsOut] = await turn(phone, viewer, "agy 有哪些模型", [
      ["list_agent_models", { device: "Mac Studio", launcher: "agy" }],
    ]);
    assert.match(launcherModelsOut!, /antigravity（启动指定模型：支持；启动指定思考等级：支持）/);
    assert.match(launcherModelsOut!, /gemini-helium（Gemini Helium）/);
    assert.equal(calls.findLast((c) => c.method === "harness.models")?.params.launcher, "antigravity");

    const [agentModelsOut] = await turn(phone, viewer, "调研任务能切哪些模型", [
      ["list_agent_models", { agent: "调研任务" }],
    ]);
    assert.match(agentModelsOut!, /当前模型：gemini-helium；当前思考等级：high/);
    assert.match(agentModelsOut!, /gemini-4-carbon（Gemini Carbon）/);

    // 3. create_agent forwards model & effort cleanly with zero raw enum tokens in card summary/result.
    const [createdOut] = await turn(phone, viewer, "用 agy 的 Gemini Helium 高强度做个调研", [
      [
        "create_agent",
        {
          device: "Mac Studio",
          launcher: "agy",
          model: "Gemini Helium",
          effort: "high",
          space: "调研",
          task: "整理一份简要调研报告",
        },
      ],
    ]);
    const createRpc = calls.filter((c) => c.method === "agent.create").at(-1)!;
    assert.equal(createRpc.params.launcher, "antigravity");
    assert.equal(createRpc.params.model, "Gemini Helium");
    assert.equal(createRpc.params.effort, "high");
    assert.match(createdOut!, /已按 gemini-helium（high）启动/);
    assert.doesNotMatch(createdOut!, RAW_ENUM_LEAK_RE);

    let items = (await api("/v1/assistant", { token: phone.token })).json.items as AssistantItem[];
    const createCard = items.filter((i) => i.action?.kind === "create").at(-1)!.action!;
    assert.equal(createCard.model, "Gemini Helium");
    assert.equal(createCard.effort, "high");
    assert.match(createCard.summary, /Antigravity（Gemini Helium · high）/);
    assert.doesNotMatch(createCard.result ?? "", RAW_ENUM_LEAK_RE);

    // 4. Model-only user intent (launcher omitted): unique match infers antigravity; multi-match asks concisely.
    const [inferredOut] = await turn(phone, viewer, "用 Gemini Helium 跑个检查", [
      ["create_agent", { device: "Mac Studio", model: "Gemini Helium", task: "跑个检查" }],
    ]);
    assert.equal(calls.filter((c) => c.method === "agent.create").at(-1)!.params.launcher, "antigravity");
    assert.match(inferredOut!, /已按 gemini-helium 启动/);

    const [ambiguousOut] = await turn(phone, viewer, "用 Opus 5.5 跑个脚本", [
      ["create_agent", { device: "Mac Studio", model: "Claude Opus 5.5", task: "跑个脚本" }],
    ]);
    assert.match(ambiguousOut!, /有多个已安装程序都提供「Claude Opus 5.5」/);
    assert.match(ambiguousOut!, /antigravity.*claude|claude.*antigravity/);

    // 4b. create_space with model-only infers launcher cleanly; multi-match asks; no launcher+no model still defaults to shell!
    const [spaceInferredOut] = await turn(phone, viewer, "新建一个调研2空间用 Gemini Helium", [
      ["create_space", { device: "Mac Studio", name: "调研2", model: "Gemini Helium", effort: "high" }],
    ]);
    const spaceCreateRpc = calls.filter((c) => c.method === "agent.create").at(-1)!;
    assert.equal(spaceCreateRpc.params.launcher, "antigravity");
    assert.equal(spaceCreateRpc.params.spaceName, "调研2");
    assert.equal(spaceCreateRpc.params.model, "Gemini Helium");
    assert.equal(spaceCreateRpc.params.effort, "high");
    assert.match(spaceInferredOut!, /已按 gemini-helium（high）启动/);

    const [spaceAmbiguousOut] = await turn(phone, viewer, "新建一个测试2空间用 Claude Opus 5.5", [
      ["create_space", { device: "Mac Studio", name: "测试2", model: "Claude Opus 5.5" }],
    ]);
    assert.match(spaceAmbiguousOut!, /有多个已安装程序都提供「Claude Opus 5.5」/);

    await turn(phone, viewer, "新建一个空白空间叫沙盒", [
      ["create_space", { device: "Mac Studio", name: "沙盒" }],
    ]);
    const blankSpaceRpc = calls.filter((c) => c.method === "agent.create").at(-1)!;
    assert.equal(blankSpaceRpc.params.launcher, "shell");
    assert.equal(blankSpaceRpc.params.spaceName, "沙盒");

    // 5. set_agent_model live switch via AssistantAction (kind: "set_model") in BOTH direct and ask-first modes.
    const [switchOut] = await turn(phone, viewer, "把调研任务切到 Gemini Carbon 中等强度", [
      ["set_agent_model", { agent: "调研任务", model: "gemini-4-carbon", effort: "medium" }],
    ]);
    const setRpc = calls.filter((c) => c.method === "agent.setModel").at(-1)!;
    assert.deepEqual(setRpc.params, {
      agent: `${host.device.id}/hc:t10`,
      modelId: "gemini-4-carbon",
      thinkingLevel: "medium",
    });
    assert.match(switchOut!, /已切换到 gemini-4-carbon（medium）/);
    assert.doesNotMatch(switchOut!, RAW_ENUM_LEAK_RE);

    items = (await api("/v1/assistant", { token: phone.token })).json.items as AssistantItem[];
    const switchCard = items.filter((i) => i.action?.kind === "set_model").at(-1)!.action!;
    assert.equal(switchCard.state, "done");
    assert.equal(switchCard.model, "gemini-4-carbon");
    assert.equal(switchCard.effort, "medium");
    assert.doesNotMatch(switchCard.result ?? "", RAW_ENUM_LEAK_RE);

    // Ask-first confirmation preserves model & effort across pending -> confirm (including effort-only summary wording!).
    await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "always" } });
    try {
      await viewer.next((f) => f.type === "assistant_reset");
      await turn(phone, viewer, "开一个高思考强度的 agy", [
        ["create_agent", { device: "Mac Studio", launcher: "agy", effort: "high" }],
      ]);
      items = (await api("/v1/assistant", { token: phone.token })).json.items as AssistantItem[];
      const effortOnlyPending = items.find((i) => i.action?.kind === "create" && i.action.state === "pending")!.action!;
      assert.equal(effortOnlyPending.model, undefined);
      assert.equal(effortOnlyPending.effort, "high");
      assert.match(effortOnlyPending.summary, /Antigravity（思考等级 high）/);
      await relay.assistant.decide(effortOnlyPending.id, "cancel");

      await turn(phone, viewer, "切到 gemini-helium xhigh", [
        ["set_agent_model", { agent: "调研任务", model: "gemini-helium", effort: "xhigh" }],
      ]);
      items = (await api("/v1/assistant", { token: phone.token })).json.items as AssistantItem[];
      const pending = items.find((i) => i.action?.kind === "set_model" && i.action.state === "pending")!.action!;
      assert.equal(pending.model, "gemini-helium");
      assert.equal(pending.effort, "xhigh");
      assert.match(pending.summary, /gemini-helium（xhigh）/);
      const decided = await relay.assistant.decide(pending.id, "confirm");
      assert.equal(decided.action?.state, "done");
      assert.match(decided.action?.result ?? "", /已切换到 gemini-helium（xhigh）/);
      assert.doesNotMatch(decided.action?.result ?? "", RAW_ENUM_LEAK_RE);
    } finally {
      await api("/v1/assistant/settings", { token: phone.token, body: { confirm: "never" } });
      await viewer.next((f) => f.type === "assistant_reset");
    }

    // 6. Honest unsupported & failed reporting (zero raw enum leakage on card/tool output!).
    createMode = "unsupported";
    const [unsupOut] = await turn(phone, viewer, "用 droid 跑 gemini-helium", [
      ["create_agent", { device: "Mac Studio", launcher: "droid", model: "gemini-helium" }],
    ]);
    assert.match(unsupOut!, /未能指定所请求的模型或思考等级/);
    assert.match(unsupOut!, /Droid 不支持启动指定模型/);
    assert.match(unsupOut!, /不要声称已按指定模型启动/);
    assert.doesNotMatch(unsupOut!, RAW_ENUM_LEAK_RE);

    createMode = "failed";
    const [failOut] = await turn(phone, viewer, "再开一个 droid", [
      ["create_agent", { device: "Mac Studio", launcher: "droid", model: "gemini-helium" }],
    ]);
    assert.match(failOut!, /指定的模型或思考等级未能生效/);
    assert.match(failOut!, /程序停在登录界面/);
    assert.doesNotMatch(failOut!, RAW_ENUM_LEAK_RE);

    // 7. System prompt includes model & effort launch/switch rules.
    const prompt = systemPrompt("小羊", "text", "");
    assert.match(prompt, /list_agent_models/);
    assert.match(prompt, /set_agent_model/);
    assert.match(prompt, /绝不要把 `model` 留空却在 `task` 里写/);

    // 8. 5-way Herdr plugin parity + herdr: false gating.
    const manifestJson = JSON.parse(
      readFileSync(join(repoRoot, "plugins/assistant/herdr/manifest.json"), "utf8"),
    ) as { tools: string[] };
    const herdrIndex = (await import(pathToFileURL(join(repoRoot, "plugins/assistant/herdr/index.ts")).href)) as {
      manifest: { tools: string[] };
    };
    const registry = (await import(pathToFileURL(join(repoRoot, "plugins/registry.ts")).href)) as {
      HERDR_PLUGIN_TOOLS: Set<string>;
    };
    const catalogHerdr = OFFICIAL_ASSISTANT_PLUGIN_CATALOG.find((p) => p.id === "herdr")!;

    assert.deepEqual([...HERDR_PLUGIN_TOOLS], manifestJson.tools);
    assert.deepEqual(herdrIndex.manifest.tools, manifestJson.tools);
    assert.deepEqual([...registry.HERDR_PLUGIN_TOOLS], manifestJson.tools);
    assert.deepEqual([...catalogHerdr.tools], manifestJson.tools);
    assert.equal(HERDR_PLUGIN_TOOLS.has("list_agent_models"), true);
    assert.equal(HERDR_PLUGIN_TOOLS.has("set_agent_model"), true);

    relay.assistant.updateSettings({ plugins: { herdr: false } }, "test");
    try {
      const [blockedList] = await turn(phone, viewer, "查模型", [
        ["list_agent_models", { agent: "调研任务" }],
      ]);
      assert.match(blockedList!, /Herdr 插件已关闭/);
      const lastTools = new Set(seenRequests.at(-2)!.tools.map((t) => t.name));
      assert.equal(lastTools.has("list_agent_models"), false);
      assert.equal(lastTools.has("set_agent_model"), false);
    } finally {
      relay.assistant.updateSettings({ plugins: { herdr: true } }, "test");
    }
  } finally {
    await publish([]);
    h.close();
    viewer.close();
  }
});
