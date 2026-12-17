/**
 * Canonical catalog of coding-agent harnesses supported by Assistant ACP mode
 * across hostd, relay, desktop, and mobile.
 */

export interface CommonAcpHarnessEntry {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  /** Primary CLI binary name displayed as a concise subtitle in onboarding & switchers. */
  readonly cmdHint: string;
  readonly tagline: string;
  /** Shown in the primary grid before expanding "more harnesses" when nothing is auto-detected yet. */
  readonly featured: boolean;
}

export const COMMON_ACP_HARNESS_CATALOG: readonly CommonAcpHarnessEntry[] = [
  { id: "claude", label: "Claude Code", shortLabel: "Claude", cmdHint: "claude", tagline: "本机 Claude Code 命令行", featured: true },
  { id: "codex", label: "Codex", shortLabel: "Codex", cmdHint: "codex", tagline: "本机 Codex 命令行", featured: true },
  { id: "omp", label: "OMP", shortLabel: "OMP", cmdHint: "omp", tagline: "原生 ACP 高速编程助手", featured: true },
  { id: "opencode", label: "OpenCode", shortLabel: "OpenCode", cmdHint: "opencode", tagline: "原生 OpenCode 命令行", featured: true },
  { id: "gemini", label: "Gemini CLI", shortLabel: "Gemini", cmdHint: "gemini", tagline: "本机 Gemini 命令行", featured: true },
  { id: "cursor", label: "Cursor", shortLabel: "Cursor", cmdHint: "cursor-agent", tagline: "本机 Cursor 终端助手", featured: true },
  { id: "prime", label: "Prime", shortLabel: "Prime", cmdHint: "prime", tagline: "原生 ACP 终端编程助手", featured: true },
  { id: "kimi", label: "Kimi CLI", shortLabel: "Kimi", cmdHint: "kimi", tagline: "本机 Kimi 编程命令行", featured: true },
  { id: "mimocode", label: "MiMo Code", shortLabel: "MiMo", cmdHint: "mimo", tagline: "本机 MiMo 编程命令行", featured: false },
  { id: "pi", label: "Pi", shortLabel: "Pi", cmdHint: "pi", tagline: "轻量本机编程命令行", featured: false },
  { id: "dsh", label: "DSH", shortLabel: "DSH", cmdHint: "dsh", tagline: "本机 DSH 智能终端", featured: false },
  { id: "qwen", label: "Qwen Code", shortLabel: "Qwen", cmdHint: "qwen", tagline: "本机 Qwen 编程命令行", featured: false },
  { id: "goose", label: "Goose", shortLabel: "Goose", cmdHint: "goose", tagline: "本机 Goose 自动化助手", featured: false },
  { id: "antigravity", label: "Antigravity", shortLabel: "Antigravity", cmdHint: "agy", tagline: "本机 Antigravity 助手", featured: false },
];

const ACP_LABEL_BY_ID = new Map<string, string>(
  COMMON_ACP_HARNESS_CATALOG.map((item) => [item.id, item.label]),
);

export function formatAcpHarnessLabel(harnessId?: string | null): string {
  const clean = (harnessId ?? "").trim();
  if (!clean) return "本地助手";
  return ACP_LABEL_BY_ID.get(clean.toLowerCase()) ?? clean;
}
