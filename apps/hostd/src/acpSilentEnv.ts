/**
 * Shared Claude ACP silent-mode environment defaults for both native ACP runner
 * launches (`acpAssistantRunner.ts`) and built-in CLI bridges (`acpBuiltinBridges.ts`).
 * Always respects explicit user environment overrides (including `""`, `"1"`, `"on"`).
 */

export type BuiltinSilentEnvBridgeKind = "claude-cli" | "codex-cli" | "pi-cli";

/** Default Claude ACP environment knobs suppressing spurious silent-turn & todo reminder nags. */
export const CLAUDE_ACP_SILENT_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
  CLAUDE_CODE_TODO_REMINDER_MODE: "off",
};

/** Alias used by built-in CLI bridge exports. */
export const CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS: Readonly<Record<string, string>> =
  CLAUDE_ACP_SILENT_ENV_DEFAULTS;

/** Applies Claude silent-mode defaults without overriding any explicitly set user env key. */
export function applyClaudeAcpSilentEnvDefaults(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of Object.entries(CLAUDE_ACP_SILENT_ENV_DEFAULTS)) {
    if (env[key] === undefined) {
      env[key] = value;
    }
  }
  return env;
}

/** Builds child process env for a built-in CLI bridge, applying Claude defaults only for `claude-cli`. */
export function buildBuiltinBridgeChildEnv(
  kind: BuiltinSilentEnvBridgeKind,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return kind === "claude-cli" ? applyClaudeAcpSilentEnvDefaults(baseEnv) : { ...baseEnv };
}

/** Compact JS helper interpolated into the materialized built-in bridge `.cjs` script. */
export const CLAUDE_BRIDGE_CHILD_ENV_FN_JS =
  'function buildChildEnvForKind(){const e={...process.env};if(kind==="claude-cli"){if(e.CLAUDE_CODE_SILENT_TURN_REMINDER===undefined)e.CLAUDE_CODE_SILENT_TURN_REMINDER="0";if(e.CLAUDE_CODE_TODO_REMINDER_MODE===undefined)e.CLAUDE_CODE_TODO_REMINDER_MODE="off";}return e;}';
