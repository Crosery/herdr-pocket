/** One contract from event producers through the log to the SQL writer. */
import type { LogLevel } from "@herdr-pocket/protocol";

export interface EventInput {
  kind: string;
  msg: string;
  level?: LogLevel;
  data?: Record<string, unknown>;
  /** Device the event is from or about. */
  device?: string;
  platform?: string;
  appVersion?: string;
}

export interface EventRow {
  ts: number;
  source: string;
  device?: string;
  kind: string;
  level: string;
  msg: string;
  /** JSON object, already clipped. */
  data?: string;
  /** Optional idempotency key (`_run:_seq`) persisted atomically with the event row. */
  dedupKey?: string;
  platform?: string;
  appVersion?: string;
}

export interface EventQuery {
  since?: number;
  until?: number;
  after?: number;
  device?: string;
  source?: string;
  kind?: string;
  levels?: string[];
  text?: string;
  platform?: string;
  appVersion?: string;
  limit?: number;
}
