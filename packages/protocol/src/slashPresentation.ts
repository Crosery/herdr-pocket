import { isPathLikeSlashToken, type SlashCommandItem } from "./slash.ts";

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
 * or when the token looks like a filesystem path (e.g. `/src/app.ts`, `/folder/file`).
 */
export function extractSlashQuery(text: string): string | null {
  const trimmedLeft = text.replace(/^[ \t]+/, "");
  if (!trimmedLeft.startsWith("/") && !trimmedLeft.startsWith("\\")) return null;
  if (/\s/.test(trimmedLeft)) return null;
  if (isPathLikeSlashToken(trimmedLeft)) return null;
  return trimmedLeft.slice(1).toLowerCase();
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
