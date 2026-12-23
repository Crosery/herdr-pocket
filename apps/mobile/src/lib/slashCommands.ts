/**
 * Mobile slash command catalog & helpers backed by the protocol SSOT (`packages/protocol/src/slash.ts`).
 *
 * Uses a relative import into `packages/protocol/src/index.ts` so both Expo/Metro, TypeScript,
 * and plain `node --test` unit tests without module-resolve hooks share the exact same SSOT.
 */
import {
  ALL_BUILTIN_SLASH_COMMANDS,
  BUILTIN_SLASH_CATALOGS,
  classifySlashAction,
  getBuiltinSlashCommands,
  isDestructiveSlashCommand,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  normalizeLeadingBackslashCommand,
  normalizeSlashHarnessId,
  type ClassifySlashActionOptions,
  type ParsedSlashCommand,
  type SlashCommandActionKind,
  type SlashCommandCategory,
  type SlashCommandEffect,
  type SlashCommandItem,
} from "../../../../packages/protocol/src/index.ts";

export {
  ALL_BUILTIN_SLASH_COMMANDS,
  BUILTIN_SLASH_CATALOGS,
  classifySlashAction,
  getBuiltinSlashCommands,
  isDestructiveSlashCommand,
  isPathLikeSlashToken,
  isSlashCommandAutoSendSafe,
  matchesOptimisticCommand,
  matchesOptimisticCommandInNotes,
  normalizeLeadingBackslashCommand,
  normalizeSlashHarnessId,
  type ClassifySlashActionOptions,
  type ParsedSlashCommand,
  type SlashCommandActionKind,
  type SlashCommandCategory,
  type SlashCommandEffect,
  type SlashCommandItem,
};

import type { SlashIconKind } from "../../../../packages/protocol/src/index.ts";
export { SLASH_CATEGORIES, mergeSlashCommands, extractSlashQuery, matchSlashCommands, type SlashIconKind, type SlashCategory } from "../../../../packages/protocol/src/index.ts";

/**
 * Legacy alias canonicalizer preserved for backwards-compatible exports;
 * `builtinSlashCommands` delegates directly to protocol's `getBuiltinSlashCommands` SSOT.
 */
export function canonicalHarnessId(harness: string): string {
  const h = harness.trim().toLowerCase();
  if (!h) return "generic";
  if (h.includes("claude")) return "claude";
  if (h.includes("codex")) return "codex";
  if (h.includes("antigravity") || h === "agy") return "antigravity";
  if (h.includes("gemini")) return "gemini";
  if (h.includes("deepseek") || h === "dsh") return "dsh";
  if (h === "omp" || h.includes("oh-my-pi")) return "omp";
  if (h === "pi" || h.includes("pi-mono")) return "pi";
  if (h.includes("opencode") || h.includes("kilo") || h.includes("crush")) return "opencode";
  if (h.includes("hermes")) return "hermes";
  if (h.includes("grok")) return "grok";
  if (h.includes("codebuddy") || h.includes("workbuddy") || h === "cbc") return "codebuddy";
  if (h.includes("aider")) return "aider";
  if (h.includes("qoder") || h.includes("qwen") || h.includes("mimocode") || h === "mimo" || h.includes("minimax") || h === "mcode" || h === ".mcode-launcher" || h.includes("zcode")) return "claude";
  if (h.includes("crosery") || h.includes("prime") || h.includes("commandcode") || h.includes("reasonix")) return "claude";
  if (h.includes("cursor") || h.includes("kimi") || h.includes("kiro") || h.includes("copilot") || h.includes("factory") || h === "droid" || h.includes("cline") || h.includes("roo") || h.includes("kodu") || h.includes("devin") || h.includes("craft") || h.includes("openclaw")) return "claude";
  return h;
}

export function builtinSlashCommands(harness: string, isShell = false): SlashCommandItem[] {
  return getBuiltinSlashCommands(harness, isShell);
}

const ICON_BY_NAME_TABLE: Record<string, SlashIconKind> = {
  usage: "usage",
  "usage-limits": "usage",
  cost: "usage",
  tokens: "usage",
  stats: "usage",
  balance: "usage",
  topup: "usage",
  subscription: "usage",
  insights: "usage",
  context: "context",
  "context-window": "context",
  "extended-context": "context",
  density: "context",
  help: "help",
  docs: "help",
  tutorial: "help",
  tips: "help",
  about: "help",
  version: "help",
  changelog: "help",
  hotkeys: "keyboard",
  keybindings: "keyboard",
  vim: "keyboard",
  "vim-mode": "keyboard",
  status: "status",
  session: "status",
  "session-info": "status",
  info: "status",
  doctor: "status",
  debug: "status",
  trace: "status",
  clear: "clear",
  reset: "clear",
  fresh: "clear",
  delete: "clear",
  compact: "compact",
  compress: "compact",
  smol: "compact",
  shake: "compact",
  handoff: "compact",
  autocompact: "compact",
  new: "new",
  newtask: "new",
  home: "new",
  resume: "history",
  sessions: "history",
  threads: "history",
  history: "history",
  chat: "history",
  recap: "history",
  dashboard: "history",
  tree: "branch",
  branch: "branch",
  fork: "branch",
  "fork-bg": "branch",
  worktree: "branch",
  wt: "branch",
  rewind: "branch",
  undo: "branch",
  redo: "branch",
  restore: "branch",
  rollback: "branch",
  export: "share",
  save: "share",
  share: "share",
  copy: "share",
  rename: "share",
  title: "share",
  quit: "exit",
  exit: "exit",
  logout: "exit",
  stop: "exit",
  model: "model",
  models: "model",
  switch: "model",
  modelpreset: "model",
  agent: "model",
  mode: "model",
  preset: "model",
  personality: "model",
  provider: "model",
  fast: "speed",
  slow: "speed",
  effort: "speed",
  reasoning: "speed",
  "reasoning-effort": "speed",
  thinking: "speed",
  "think-tokens": "speed",
  prewalk: "speed",
  advisor: "speed",
  permissions: "shield",
  approvals: "shield",
  approve: "shield",
  sandbox: "shield",
  yolo: "shield",
  "always-approve": "shield",
  privacy: "shield",
  memory: "memory",
  remember: "memory",
  init: "memory",
  login: "auth",
  auth: "auth",
  setup: "auth",
  config: "settings",
  settings: "settings",
  theme: "settings",
  themes: "settings",
  skin: "settings",
  hooks: "settings",
  plugin: "settings",
  plugins: "settings",
  extensions: "settings",
  rules: "settings",
  plan: "plan",
  architect: "plan",
  ask: "plan",
  review: "review",
  "review-changes": "review",
  "security-review": "review",
  "pr-comments": "review",
  diff: "git",
  git: "git",
  commit: "git",
  mcp: "mcp",
  mcps: "mcp",
  tools: "mcp",
  browser: "browser",
  web: "browser",
  schedule: "schedule",
  loop: "schedule",
  cron: "schedule",
  queue: "schedule",
  steer: "schedule",
  add: "workspace",
  "read-only": "workspace",
  drop: "workspace",
  ls: "workspace",
  "add-dir": "workspace",
  "remove-dir": "workspace",
  cwd: "workspace",
  bashes: "workspace",
  ps: "workspace",
  test: "workspace",
  goal: "goal",
  subgoal: "goal",
  agents: "agents",
  subagent: "agents",
  subagents: "agents",
  hub: "agents",
  team: "agents",
  teamwork: "agents",
  swarm: "agents",
  background: "agents",
  btw: "agents",
  tan: "agents",
  tasks: "agents",
  todos: "agents",
  delegate: "agents",
  skills: "skill",
  skill: "skill",
  prompts: "skill",
  learn: "skill",
  workflow: "skill",
  "deep-research": "skill",
  boost: "skill",
  "grill-me": "skill",
};

const ICON_BY_NAME = new Map<string, SlashIconKind>(Object.entries(ICON_BY_NAME_TABLE));

export const BUILTIN_SLASH: readonly SlashCommandItem[] = ALL_BUILTIN_SLASH_COMMANDS;

export function slashCommandIconKind(cmd: SlashCommandItem): SlashIconKind {
  const bare = cmd.name.trim().toLowerCase().replace(/^[/\\]/, "");
  const direct = ICON_BY_NAME.get(bare);
  if (direct) return direct;
  if (cmd.category === "skill") return "skill";
  if (cmd.category === "custom") return "custom";
  if (cmd.category === "model") return "settings";
  if (cmd.category === "code") return "mcp";
  return "status";
}
