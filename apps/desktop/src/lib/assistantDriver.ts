import { useSyncExternalStore } from "react";
import type { Agent } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { rpcCall } from "./relay";
import { settingsStore } from "./store";

export type AssistantDriverMode = "model" | "agent";

export interface AgentDriverMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
  agentKey?: string;
  steps?: string[];
  error?: boolean;
}

export interface AssistantDriverState {
  mode: AssistantDriverMode;
  agentKey: string | null;
  preferredHarness: string | null;
  messages: AgentDriverMessage[];
  busy: boolean;
}

const STORAGE_KEY = "herdr-pocket-assistant-driver-v1";
const AGENT_DRIVER_RPC_TIMEOUT_MS = 12_000;

function loadPrefs(): Pick<AssistantDriverState, "mode" | "agentKey" | "preferredHarness"> {
  if (typeof localStorage === "undefined") return { mode: "model", agentKey: null, preferredHarness: null };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { mode: "model", agentKey: null, preferredHarness: null };
    const parsed = JSON.parse(raw) as Partial<AssistantDriverState>;
    return {
      mode: parsed.mode === "agent" ? "agent" : "model",
      agentKey: typeof parsed.agentKey === "string" && parsed.agentKey ? parsed.agentKey : null,
      preferredHarness:
        typeof parsed.preferredHarness === "string" && parsed.preferredHarness ? parsed.preferredHarness : null,
    };
  } catch {
    return { mode: "model", agentKey: null, preferredHarness: null };
  }
}

const initialPrefs = loadPrefs();
let state: AssistantDriverState = {
  mode: initialPrefs.mode,
  agentKey: initialPrefs.agentKey,
  preferredHarness: initialPrefs.preferredHarness,
  messages: [],
  busy: false,
};

const listeners = new Set<() => void>();

function emit(next: AssistantDriverState, savePrefs = false): void {
  state = next;
  if (savePrefs && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          mode: next.mode,
          agentKey: next.agentKey,
          preferredHarness: next.preferredHarness,
        }),
      );
    } catch {
      // ignore
    }
  }
  for (const fn of [...listeners]) fn();
}

export const assistantDriverStore = {
  get: (): AssistantDriverState => state,
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  use<U>(selector: (s: AssistantDriverState) => U): U {
    return useSyncExternalStore(
      assistantDriverStore.subscribe,
      () => selector(state),
      () => selector(state),
    );
  },
};

export function setAssistantDriverMode(mode: AssistantDriverMode, agentKey?: string | null): void {
  emit(
    {
      ...state,
      mode,
      ...(agentKey !== undefined ? { agentKey } : {}),
    },
    true,
  );
}

export function setAssistantDriverAgent(agentKey: string | null): void {
  emit({ ...state, agentKey }, true);
}

/**
 * Resolves the active Agent target for Agent-driven assistant mode.
 * Routing safety invariant: an explicit `driverAgentKey` binding MUST NEVER silently fall through
 * to `onlineAgents[0]` when that bound session exits or goes offline — keep it offline until
 * the session returns or the user explicitly picks another agent / switches back to cloud model.
 */
export function resolveEffectiveDriverAgent(
  driverAgentKey: string | null | undefined,
  onlineAgents: readonly Agent[],
): { agent: Agent | null; explicitBindingOffline: boolean } {
  const boundKey = typeof driverAgentKey === "string" ? driverAgentKey.trim() : "";
  if (boundKey) {
    const exact = onlineAgents.find((a) => a.key === boundKey) ?? null;
    return { agent: exact, explicitBindingOffline: exact === null };
  }
  return { agent: onlineAgents[0] ?? null, explicitBindingOffline: false };
}

export function setAssistantPreferredHarness(preferredHarness: string | null): void {
  emit({ ...state, preferredHarness }, true);
}

export function appendAgentDriverNotice(text: string, steps?: string[]): void {
  const msg: AgentDriverMessage = {
    id: `drv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    role: "assistant",
    text,
    ts: Date.now(),
    ...(steps?.length ? { steps } : {}),
  };
  emit({ ...state, messages: [...state.messages, msg] });
}

export function clearAgentDriverThread(): void {
  emit({ ...state, messages: [], busy: false });
}

/**
 * Orca-style Agent Driver dispatch: sends user instruction directly into the bound live Agent
 * session via HRP/operatorMessage (or mock reply in demo mode), recording a clean execution chain.
 */
export async function sendViaAgentDriver(
  text: string,
  agent: Pick<Agent, "key" | "deviceId" | "title" | "localId" | "harness" | "sessionKey" | "programPid" | "sessionClearedAt">,
): Promise<void> {
  const clean = text.trim();
  if (!clean) return;
  const label = agent.title?.trim() || agent.localId || agent.key;
  const userMsg: AgentDriverMessage = {
    id: `drv-u-${Date.now().toString(36)}`,
    role: "user",
    text: clean,
    ts: Date.now(),
    agentKey: agent.key,
  };
  emit({ ...state, messages: [...state.messages, userMsg], busy: true });

  if (isMockServer(settingsStore.get().server)) {
    const reply: AgentDriverMessage = {
      id: `drv-a-${Date.now().toString(36)}`,
      role: "assistant",
      text: `已直接转交给常驻驱动会话「${label}」处理，我这边同步替你盯着进度，有结果会立刻告诉你。`,
      ts: Date.now(),
      agentKey: agent.key,
      steps: [
        `连接 Agent 驱动 · ${label}`,
        `通过 HRP 投递指令到 ${agent.harness || "agent"} 会话`,
        "订阅实时状态与执行回执",
      ],
    };
    emit({ ...state, messages: [...state.messages, reply], busy: false });
    return;
  }

  try {
    await rpcCall(
      agent.deviceId,
      "agent.operatorMessage",
      {
        target: {
          agent: agent.key,
          ...(agent.sessionKey ? { sessionKey: agent.sessionKey } : {}),
          ...(agent.programPid ? { programPid: agent.programPid } : {}),
          ...(agent.sessionClearedAt ? { sessionClearedAt: agent.sessionClearedAt } : {}),
        },
        text: clean,
      },
      AGENT_DRIVER_RPC_TIMEOUT_MS,
    );
    const ack: AgentDriverMessage = {
      id: `drv-a-${Date.now().toString(36)}`,
      role: "assistant",
      text: `已经直接交给「${label}」开始跑了，你可以随时点下方卡片跳过去看它的实时终端或对话。`,
      ts: Date.now(),
      agentKey: agent.key,
      steps: [
        `绑定驱动会话 · ${label}`,
        `已投递至 ${agent.harness || "agent"} 实时运行通道`,
      ],
    };
    emit({ ...state, messages: [...state.messages, ack], busy: false });
  } catch (err) {
    const fail: AgentDriverMessage = {
      id: `drv-e-${Date.now().toString(36)}`,
      role: "assistant",
      text: `投递给「${label}」失败：${(err as Error)?.message || "连接异常"}`,
      ts: Date.now(),
      agentKey: agent.key,
      error: true,
    };
    emit({ ...state, messages: [...state.messages, fail], busy: false });
  }
}
