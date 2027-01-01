/** Ports consumed by relay adapters. None depends on the stateful turn coordinator. */
import type {
  AcpHarnessInfoView, Agent, AssistantSettings, AssistantSourceDevice, Device, LogEntry, Notice,
  RpcMethod, RpcParams, RpcResult, ServerFrame,
} from "@herdr-pocket/protocol";
import type { EventInput, EventQuery } from "../eventTypes.ts";

export interface AssistantHost {
  devices(): Device[];
  agents(): Agent[];
  call<M extends RpcMethod>(deviceId: string, method: M, params: RpcParams<M>, timeoutMs?: number): Promise<RpcResult<M>>;
  toViewers(frame: ServerFrame): void;
  log(msg: string): void;
  /** Structured event log (journal + table); falls back to `log`. */
  event?(e: EventInput): void;
  /** Reads the event log, for the `read_logs` tool. */
  logs?(q: EventQuery): LogEntry[];
  /** Optional cached probed local engines for automatic backup failover selection. */
  acpHarnesses?(deviceId: string): readonly AcpHarnessInfoView[] | undefined;
  /** Optional lazy single-flight host probe when Auto failover is ON and cache is cold. */
  resolveAcpHarnesses?(deviceId: string, recheck?: boolean): Promise<readonly AcpHarnessInfoView[]>;
}

/** One live call's hooks into the assistant. */
export interface VoiceSink {
  notice(notice: Notice): void;
  /** Agent statuses changed: the snapshot the voice answers from is stale. */
  board?(): void;
}

/** What the voice gets back from a task: the line to say and silent notes for follow-ups. */
export interface Script {
  say: string;
  keep: string;
}

/** A voice provider may delegate and stream captions, not operate the entire assistant. */
export interface VoiceAssistant {
  readonly name: string;
  attachVoice(sink: VoiceSink): () => void;
  voiceBoard(): string;
  recentForVoice(limit?: number): string;
  voiceLine(role: "user" | "assistant", text: string, key?: string, ts?: number, sourceDevice?: AssistantSourceDevice): void;
  delegate(
    objective: string,
    context: Array<{ role: string; content: string }>,
    signal: AbortSignal,
    sourceDevice?: AssistantSourceDevice,
  ): Promise<Script>;
}

export type AssistantSettingsPatch = Partial<Pick<AssistantSettings,
  "confirm" | "busyMessageMode" | "plugins" | "avatarId" | "customName" |
  "statusIndicatorSkin" | "agentIconTheme" | "liveAvatarDiyEnabled" | "liveAvatarRig" |
  "teaHouseEnabled" | "actionChainEnabled" | "actionChainBackend"
>> & { webhooks?: unknown; actionChainApiKey?: string | null };

export interface AssistantSettingsAccess {
  settings(): AssistantSettings;
  updateSettings(patch: AssistantSettingsPatch, by: string, afterCommit?: (publish: () => void) => void): AssistantSettings;
}
