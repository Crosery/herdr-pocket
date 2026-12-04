import {
  ALL_BUILTIN_SLASH_COMMANDS,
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
} from "@herdr-pocket/protocol";

export {
  ALL_BUILTIN_SLASH_COMMANDS,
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

export type SlashCategory = NonNullable<SlashCommandItem["category"]>;

export type SlashIconKind =
  | "usage"
  | "context"
  | "help"
  | "keyboard"
  | "status"
  | "clear"
  | "compact"
  | "new"
  | "history"
  | "branch"
  | "share"
  | "exit"
  | "model"
  | "speed"
  | "shield"
  | "memory"
  | "auth"
  | "settings"
  | "plan"
  | "review"
  | "git"
  | "mcp"
  | "browser"
  | "schedule"
  | "workspace"
  | "goal"
  | "agents"
  | "skill"
  | "custom";

export const SLASH_CATEGORIES: Array<{ id: "all" | SlashCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "session", label: "会话" },
  { id: "model", label: "模型与设置" },
  { id: "code", label: "代码与工具" },
  { id: "skill", label: "技能" },
  { id: "custom", label: "自定义" },
];

/** Canonicalize any harness identifier (e.g. `claude-code`, `mcode`, `mimo`, `oh-my-pi`, `agy`) across Uniflo + Herdr. */
export function canonicalHarnessId(harness: string): string {
  return normalizeSlashHarnessId(harness);
}

/** Built-in slash command catalog backed by `@herdr-pocket/protocol` SSOT. */
export function builtinSlashCommands(harness: string, isShell = false): SlashCommandItem[] {
  return getBuiltinSlashCommands(harness, isShell);
}

const ICON_BY_NAME: Record<string, SlashIconKind> = {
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
  "release-notes": "help",
  hotkeys: "keyboard",
  keybindings: "keyboard",
  vim: "keyboard",
  "vim-mode": "keyboard",
  multiline: "keyboard",
  status: "status",
  "session-info": "status",
  info: "status",
  doctor: "status",
  diagnose: "status",
  debug: "status",
  trace: "status",
  activity: "status",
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
  "compact-mode": "compact",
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
  pin: "history",
  unpin: "history",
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
  snapshot: "branch",
  export: "share",
  save: "share",
  share: "share",
  copy: "share",
  dump: "share",
  collab: "share",
  rename: "share",
  title: "share",
  quit: "exit",
  exit: "exit",
  logout: "exit",
  leave: "exit",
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
  providers: "model",
  fast: "speed",
  slow: "speed",
  effort: "speed",
  reasoning: "speed",
  "reasoning-effort": "speed",
  "think-tokens": "speed",
  thinking: "speed",
  prewalk: "speed",
  advisor: "speed",
  vibe: "speed",
  moa: "speed",
  permissions: "shield",
  approvals: "shield",
  approve: "shield",
  sandbox: "shield",
  yolo: "shield",
  auto: "shield",
  "always-approve": "shield",
  privacy: "shield",
  memory: "memory",
  remember: "memory",
  dream: "memory",
  flush: "memory",
  rules: "memory",
  newrule: "memory",
  init: "memory",
  omfg: "memory",
  login: "auth",
  auth: "auth",
  user: "auth",
  whoami: "auth",
  setup: "auth",
  config: "settings",
  settings: "settings",
  theme: "settings",
  themes: "settings",
  skin: "settings",
  color: "settings",
  lang: "settings",
  hooks: "settings",
  plugins: "settings",
  plugin: "settings",
  extensions: "settings",
  marketplace: "settings",
  reload: "settings",
  commands: "settings",
  plan: "plan",
  "plan-review": "plan",
  "view-plan": "plan",
  architect: "plan",
  ultraplan: "plan",
  ask: "plan",
  code: "plan",
  review: "review",
  ultrareview: "review",
  "security-review": "review",
  "review-changes": "review",
  "code-review": "review",
  "pr-comments": "review",
  "autofix-pr": "review",
  cleanse: "review",
  diff: "git",
  git: "git",
  commit: "git",
  mcp: "mcp",
  mcps: "mcp",
  "reload-mcp": "mcp",
  tools: "mcp",
  toolsets: "mcp",
  ide: "mcp",
  gateway: "mcp",
  "remote-control": "mcp",
  ssh: "mcp",
  connect: "mcp",
  browser: "browser",
  chrome: "browser",
  web: "browser",
  open: "browser",
  computer: "browser",
  live: "browser",
  voice: "browser",
  schedule: "schedule",
  loop: "schedule",
  cron: "schedule",
  heartbeat: "schedule",
  queue: "schedule",
  steer: "schedule",
  retry: "schedule",
  add: "workspace",
  "read-only": "workspace",
  drop: "workspace",
  ls: "workspace",
  "add-dir": "workspace",
  "remove-dir": "workspace",
  cwd: "workspace",
  move: "workspace",
  workspace: "workspace",
  bashes: "workspace",
  ps: "workspace",
  test: "workspace",
  lint: "workspace",
  editor: "workspace",
  goal: "goal",
  "guided-goal": "goal",
  subgoal: "goal",
  ratchet: "goal",
  agents: "agents",
  subagent: "agents",
  subagents: "agents",
  hub: "agents",
  team: "agents",
  teamwork: "agents",
  swarm: "agents",
  delegate: "agents",
  background: "agents",
  bg: "agents",
  btw: "agents",
  tan: "agents",
  tasks: "agents",
  todos: "agents",
  kanban: "agents",
  "config-agents": "agents",
  personas: "agents",
  skills: "skill",
  skill: "skill",
  "reload-skills": "skill",
  bundles: "skill",
  boost: "skill",
  "grill-me": "skill",
  learn: "skill",
  refine: "skill",
  workflow: "skill",
  workflows: "skill",
  "deep-research": "skill",
  prompts: "skill",
  t: "skill",
};

/** Maps a slash command to a functional semantic icon kind (never one generic placeholder). */
export function slashCommandIconKind(cmd: SlashCommandItem): SlashIconKind {
  const bare = cmd.name.trim().toLowerCase().replace(/^[/\\]/, "");
  const direct = Object.hasOwn(ICON_BY_NAME, bare) ? ICON_BY_NAME[bare] : undefined;
  if (direct) return direct;
  if (cmd.category === "skill") return "skill";
  if (cmd.category === "custom") return "custom";
  if (cmd.category === "model") return "settings";
  if (cmd.category === "code") return "mcp";
  return "status";
}

export function mergeSlashCommands(builtins: SlashCommandItem[], discovered: SlashCommandItem[]): SlashCommandItem[] {
  const byName = new Map<string, SlashCommandItem>();
  for (const b of builtins) byName.set(b.name.toLowerCase(), b);
  for (const d of discovered) {
    const k = d.name.toLowerCase();
    const prev = byName.get(k);
    byName.set(k, prev ? { ...prev, ...d } : d);
  }
  return [...byName.values()];
}

/**
 * Extracts the active slash command query when typing at the beginning of the composer.
 * Stops matching once whitespace separates the command from arguments (e.g. `/model gpt-5`)
 * or when the token looks like a filesystem path (e.g. `/src/app.ts`, `/Users/me/file`).
 */
export function extractSlashQuery(text: string): string | null {
  const trimmedLeft = text.replace(/^[ \t]+/, "");
  if (!trimmedLeft.startsWith("/") && !trimmedLeft.startsWith("\\")) return null;
  if (/\s/.test(trimmedLeft)) return null;
  if (isPathLikeSlashToken(trimmedLeft)) return null;
  return trimmedLeft.slice(1).toLowerCase();
}

export const BUILTIN_SLASH: readonly SlashCommandItem[] = ALL_BUILTIN_SLASH_COMMANDS;

export interface LeadingSlashToken {
  command: SlashCommandItem;
  rawToken: string;
  rest: string;
}

const LEADING_SLASH_RE = /^[ \t]*([/\\][A-Za-z0-9][A-Za-z0-9_.:-]*)(?:\r?\n|[ \t])([\s\S]*)$/;

/**
 * Recognizes when composer text starts with `<slashCmd> ` or `<slashCmd>\n`
 * (e.g. `/btw `, `\btw `, `/dev `, `/commit `, `/review `) matching `knownCommands`
 * or `BUILTIN_SLASH` / `/skills...` fallback, returning the matched item and trailing `rest`.
 */
export function parseLeadingSlashToken(
  text: string,
  knownCommands: readonly SlashCommandItem[] = [],
): LeadingSlashToken | null {
  if (isPathLikeSlashToken(text)) return null;
  const m = LEADING_SLASH_RE.exec(text);
  if (!m) return null;
  const matchedToken = m[1]!;
  const canonicalToken = matchedToken.startsWith("\\") ? `/${matchedToken.slice(1)}` : matchedToken;
  const rest = m[2] ?? "";
  const lower = canonicalToken.toLowerCase();

  const fromKnown = knownCommands.find((item) => item.name.toLowerCase() === lower);
  if (fromKnown) return { command: fromKnown, rawToken: canonicalToken, rest };

  const fromBuiltin = BUILTIN_SLASH.find((item) => item.name.toLowerCase() === lower);
  if (fromBuiltin) return { command: fromBuiltin, rawToken: canonicalToken, rest };

  if (/^[/\\]skills?(?::[a-z0-9_.:-]+)?$/i.test(matchedToken)) {
    return {
      command: {
        name: canonicalToken,
        description: "调用或管理 Agent 技能",
        category: "skill",
        source: "user",
      },
      rawToken: canonicalToken,
      rest,
    };
  }

  return null;
}

export function matchSlashCommands(
  commands: SlashCommandItem[],
  query: string,
  category: "all" | SlashCategory = "all",
): SlashCommandItem[] {
  const q = query.trim().toLowerCase().replace(/^[/\\]/, "");
  const pool = category === "all" ? commands : commands.filter((item) => item.category === category);
  if (!q) return pool;

  const scored: Array<{ item: SlashCommandItem; rank: number }> = [];
  for (const item of pool) {
    const rawName = item.name.trim();
    const bare = (rawName.startsWith("/") || rawName.startsWith("\\") ? rawName.slice(1) : rawName).toLowerCase();
    const desc = item.description.toLowerCase();
    if (bare === q) scored.push({ item, rank: 0 });
    else if (bare.startsWith(q)) scored.push({ item, rank: 1 });
    else if (bare.includes(q)) scored.push({ item, rank: 2 });
    else if (desc.includes(q)) scored.push({ item, rank: 3 });
  }
  scored.sort((a, b) => a.rank - b.rank || a.item.name.localeCompare(b.item.name));
  return scored.map((s) => s.item);
}
