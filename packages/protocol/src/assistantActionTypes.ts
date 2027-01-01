/**
 * Assistant action lifecycle & incremental streaming delta types.
 * Split from `packages/protocol/src/index.ts` to preserve protocol module size limits.
 */
import type { HerdrCommand } from "./sessionContracts.ts";

export type AssistantActionState =
  | "pending"
  | "running"
  | "done"
  | "cancelled"
  | "failed"
  | "expired"
  | "outcome_unknown";

/**
 * Something the assistant does to a real agent. With confirmation on it waits
 * as `pending` until the person confirms it (a button in the app, or saying so
 * in a later turn); otherwise it runs at once and the card shows the outcome.
 */
export interface AssistantAction {
  id: string;
  /**
   * send / keys: input to an agent. create: a new agent. interrupt: the stop key.
   * close: end the terminal. herdr: a desktop herdr command. resume: reopen a session.
   * set_model: switch a running agent's model or reasoning effort.
   */
  kind: "send" | "keys" | "create" | "interrupt" | "close" | "herdr" | "resume" | "set_model" | "safety_boundary";
  /** Target agent key (send / keys / interrupt / close). */
  agent?: string;
  agentTitle?: string;
  /** send: the short name the assistant calls the agent by, the one its answer uses. Older relays leave it out. */
  agentName?: string;
  /** Target computer. */
  device?: string;
  deviceName?: string;
  /** send: exactly what is typed into the agent. create: its first task. */
  text?: string;
  /**
   * send: the person's own words the assistant made `text` from (typed, or heard
   * in a call), kept so both are on record. Absent when `text` is those words as they are.
   */
  said?: string;
  keys?: string[];
  launcher?: string;
  folder?: string;
  /** create / set_agent_model: optional requested model id or alias. */
  model?: string;
  /** create / set_agent_model: optional requested reasoning/thinking effort level. */
  effort?: string;
  /** create / resume: the space to add a tab to (id); absent = a new space. */
  space?: string;
  /** create: name for the new space / the new tab. */
  spaceName?: string;
  tabName?: string;
  /** herdr: the command and its arguments. */
  command?: HerdrCommand;
  args?: Record<string, unknown>;
  /** resume: the session key. */
  session?: string;
  /** safety_boundary: server-issued Layer-5 safety approval ID (`sact_...`). */
  safetyActionId?: string;
  /** safety_boundary: intercepted high-risk tool name. */
  toolName?: string;
  /** safety_boundary: canonical SHA-256 digest of the intercepted tool invocation. */
  safetyPayloadHash?: string;
  /** One line for people, e.g. 给「迁移脚本」发送：继续. */
  summary: string;
  state: AssistantActionState;
  /** What happened, once it is no longer pending. */
  result?: string;
  /** Canonical SHA-256 digest of the sanitized action payload for anti-tamper / confirm verification. */
  payloadHash?: string;
  /** Epoch ms after which an unconfirmed pending action expires automatically. */
  expiresAt?: number;
  createdAt: number;
}

/** Incremental streaming delta frame for an active assistant item. */
export type AssistantDeltaServerFrame = {
  type: "assistant_delta";
  itemId: string;
  textDelta?: string;
  thinkingDelta?: string;
  seq: number;
};
