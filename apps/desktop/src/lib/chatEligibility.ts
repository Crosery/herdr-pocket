import type { Agent } from "@herdr-pocket/protocol";

const PLAIN_SHELL_HARNESSES = new Set([
  "",
  "shell",
  "zsh",
  "bash",
  "fish",
  "sh",
  "pwsh",
  "powershell",
  "cmd",
  "terminal",
]);

/**
 * ChatUI is strictly available only when the instance is running inside an Agent Harness
 * (never in plain terminal/shell mode or after exiting back to a bare shell).
 */
export function canUseChatUi(
  agent: (Pick<Agent, "isShell" | "harness"> & { exitedToShell?: boolean; dormant?: boolean }) | null | undefined,
): boolean {
  if (!agent) return false;
  if (agent.isShell || (!agent.dormant && agent.exitedToShell)) return false;
  const h = typeof agent.harness === "string" ? agent.harness.trim().toLowerCase() : "";
  return !PLAIN_SHELL_HARNESSES.has(h);
}

/**
 * Returns true ONLY on a strict `false -> true` transition of ChatUI eligibility
 * when the opt-in `terminal.autoSwitchToChat` setting is enabled and the pane is
 * currently in `"term"` mode. Never fires on initial mount (`prevEligible === null`)
 * and never fights a manual `Mod+E` switch back to `"term"`.
 */
export function shouldAutoSwitchShellToChat(
  prevEligible: boolean | null,
  nextEligible: boolean,
  enabled: boolean,
  currentMode: "chat" | "term",
): boolean {
  return prevEligible === false && nextEligible === true && enabled && currentMode === "term";
}

/**
 * Minimum quiet startup window before auto-switching a cold-spawned CLI without a bound
 * Uniflo `sessionKey` or completed `turn` from Terminal view into ChatUI. Prevents hiding
 * interactive startup dialogs (`Do you trust the files in this folder?`, first-run login)
 * behind ChatUI during the 50-1500ms CLI boot phase.
 */
export const STARTUP_AUTO_CHAT_SETTLE_MS = 1_800;

export function isAgentReadyForAutoChatSwitch(
  agent:
    | (Pick<Agent, "isShell" | "harness" | "status"> & {
        exitedToShell?: boolean;
        dormant?: boolean;
        sessionKey?: string;
        turn?: number;
        interaction?: Agent["interaction"];
        subscreen?: Agent["subscreen"];
      })
    | null
    | undefined,
  opts?: { nowMs?: number; nonShellSinceMs?: number },
): boolean {
  if (!canUseChatUi(agent)) return false;
  if (!agent) return false;
  if (agent.status === "blocked" || Boolean(agent.interaction) || Boolean(agent.subscreen)) {
    return false;
  }
  if (Boolean(agent.sessionKey?.trim()) || (typeof agent.turn === "number" && agent.turn > 0)) {
    return true;
  }
  const nowMs = opts?.nowMs ?? Date.now();
  const sinceMs = opts?.nonShellSinceMs ?? nowMs;
  return nowMs - sinceMs >= STARTUP_AUTO_CHAT_SETTLE_MS;
}

/**
 * When a pane was *automatically* switched from Terminal into ChatUI (never manually toggled by
 * the user) and an unbound cold-start session (`!sessionKey && turn === 0`) surfaces a blocking
 * startup folder-trust or auth prompt, defer back to Terminal view so the user sees the prompt.
 */
export function shouldDeferChatToTermForStartupGate(
  agent:
    | (Pick<Agent, "status"> & {
        sessionKey?: string;
        turn?: number;
        interaction?: Agent["interaction"];
      })
    | null
    | undefined,
  wasAutoSwitched: boolean,
  currentMode: "chat" | "term",
): boolean {
  if (!agent || !wasAutoSwitched || currentMode !== "chat") return false;
  if (Boolean(agent.sessionKey?.trim()) || (typeof agent.turn === "number" && agent.turn > 0)) {
    return false;
  }
  return (
    agent.status === "blocked" ||
    agent.interaction?.kind === "permission" ||
    agent.interaction?.kind === "auth"
  );
}
