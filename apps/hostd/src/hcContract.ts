/** Subset of a herdr-core (`hc`) terminal object we rely on. */
export interface HcTerminal {
  address: string;
  argv?: string[];
  cwd?: string | null;
  state?: string; // live | finished
  keep?: boolean;
  die_with_parent?: boolean;
  rm?: boolean;
  exit_code?: number | null;
  finished_ms?: number | null;
  reason?: string | null;
  status?: { app?: string; state?: string; kind?: string | null; msg?: string } | null;
  status_ms?: number | null;
  title?: string | null;
  turn?: number;
  name?: string | null;
  labels?: Record<string, string>;
  parent?: string | null;
  pid?: number;
  foreground?: { argv?: string[]; name?: string | null; cwd?: string; pid?: number } | null;
  created_ms?: number;
  cols?: number;
  rows?: number;
}

/** Structured inline quota / rate-limit / credit exhaustion error detected on a live terminal screen. */
export interface ScreenInlineQuotaError {
  kind: "quota" | "rate_limit" | "credits";
  /** Concise sanitized status note (including extracted reset window when present, zero emails/tokens). */
  statusNote: string;
  /** Extracted reset window text, e.g. `"Dec 25 at 11:25 AM"` or `"3pm (Asia/Shanghai)"`. */
  resetText?: string;
  /** Normalized provider or subscription tier hint if present on screen. */
  providerHint?: string;
  /** Redacted single-line error headline. */
  headline: string;
}

/** Per-terminal metadata reported by `herdr-app ls` / persisted `docs.json`. */
export interface AppTerminalMeta {
  spaceId: string;
  spaceName: string;
  tabId?: string;
  tabName?: string;
  app?: string | null;
  status?: string | null;
  name?: string | null;
}

/** Space and tab names by id, as the desktop app (`herdr-app ls`) shows them. */
export interface AppNames {
  spaces: Map<string, string>;
  tabs: Map<string, string>;
  terminals?: Map<string, AppTerminalMeta>;
}
