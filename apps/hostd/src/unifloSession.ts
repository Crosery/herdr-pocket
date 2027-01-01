/** Subset of Uniflo schema v1 `Session` (crates/uniflo-schema/src/lib.rs). */
export interface UnifloSession {
  key: string;
  harness: string;
  title?: string;
  cwd?: string;
  model?: string;
  source?: string;
  preview?: string;
  updated_at: number;
  status: "idle" | "work";
  status_reason?: string;
  pid?: number;
  parent?: string;
  parent_call?: string;
  role?: string;
  agent_role?: string;
  started_at?: number;
  status_since?: number;
  usage?: {
    input?: number;
    output?: number;
    cache_read?: number;
    cache_write?: number;
    reasoning?: number;
    unpriced_steps?: number;
    cost_usd?: number | null;
    last_context_tokens?: number;
    context_limit?: number | null;
    steps?: number;
  };
}
