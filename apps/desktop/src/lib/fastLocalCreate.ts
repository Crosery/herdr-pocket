/**
 * Maps recognized local launcher IDs to direct `hc` channel0 `argv` so creating a local
 * terminal/AI session on the same computer skips relay/hostd round-trips when no worktree
 * or initial auto-typed task is requested.
 */
const LOCAL_DIRECT_LAUNCHER_ARGV: Record<string, readonly string[]> = {
  shell: [],
  claude: ["claude"],
  antigravity: ["agy"],
  codex: ["codex"],
  omp: ["omp"],
  opencode: ["opencode"],
  gemini: ["gemini"],
  pi: ["pi"],
  kilo: ["kilo"],
  hermes: ["hermes"],
  kimi: ["kimi"],
  "cursor-agent": ["cursor-agent"],
  droid: ["droid"],
  codebuddy: ["codebuddy"],
  qoder: ["qoder"],
  qwen: ["qwen"],
  copilot: ["copilot"],
  amp: ["amp"],
  crush: ["crush"],
  goose: ["goose"],
  aider: ["aider"],
  iflow: ["iflow"],
  cline: ["cline"],
};

export function resolveLocalDirectLauncherArgv(opts: {
  launcher: string;
  isLocalDesktop: boolean;
  useWorktree: boolean;
  hasTask: boolean;
}): string[] | null {
  if (!opts.isLocalDesktop || opts.useWorktree || opts.hasTask) return null;
  const hit = LOCAL_DIRECT_LAUNCHER_ARGV[opts.launcher];
  return hit ? [...hit] : null;
}
