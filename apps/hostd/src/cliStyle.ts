/**
 * Shared terminal styling, output-mode negotiation, and JSON envelope helpers for `hrp`.
 *
 * Output modes:
 * - `json`  (`--json`)  : strict `{ ok, command, data, error?, next? }` envelope
 * - `ai`    (`--ai` or non-TTY / piped / NO_COLOR): concise low-token Markdown / key-value
 * - `human` (`--human` or interactive color TTY): xcu-inspired multi-color visual layout
 */

export type OutputMode = "json" | "ai" | "human";

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH = 4;

export const EXIT_CODES_SUMMARY = "0 ok · 1 fail · 2 usage · 4 auth";

export interface OutputModeFlags {
  json?: boolean;
  ai?: boolean;
  human?: boolean;
}

export interface OutputContext {
  mode: OutputMode;
  explicit: boolean;
  color: boolean;
  width: number;
}

export interface CliJsonError {
  code: string;
  message: string;
  /** One actionable sentence for an AI caller (what to do instead). */
  hint?: string;
  /** One exact, copy-pasteable command that does what the caller most likely wanted. */
  example?: string;
  /** Closest valid commands/flags for a near-miss. */
  didYouMean?: string[];
}

export interface CliJsonEnvelope<T = unknown> {
  ok: boolean;
  command: string;
  data: T;
  error?: CliJsonError;
  next?: string[];
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Terminal cell width ignoring ANSI SGR sequences (CJK = 2 cols, ASCII = 1 col). */
export function displayWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

export function padEndDisplay(text: string, targetWidth: number): string {
  const pad = targetWidth - displayWidth(text);
  return pad > 0 ? `${text}${" ".repeat(pad)}` : text;
}

export function resolveOutputContext(
  flags: OutputModeFlags = {},
  opts?: { isTTY?: boolean; columns?: number; env?: NodeJS.ProcessEnv },
): OutputContext {
  const env = opts?.env ?? process.env;
  const isTTY = opts?.isTTY ?? Boolean(process.stdout.isTTY);
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== "";
  const isDumbTerm = env.TERM === "dumb";
  const forceColor = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0";
  const envMode = env.HRP_OUTPUT?.trim().toLowerCase();

  let mode: OutputMode;
  let explicit = false;

  if (flags.json) {
    mode = "json";
    explicit = true;
  } else if (flags.ai) {
    mode = "ai";
    explicit = true;
  } else if (flags.human) {
    mode = "human";
    explicit = true;
  } else if (envMode === "json" || envMode === "ai" || envMode === "human") {
    mode = envMode;
    explicit = true;
  } else if (!isTTY || noColor || isDumbTerm) {
    mode = "ai";
  } else {
    mode = "human";
  }

  const color =
    mode === "human" &&
    !noColor &&
    env.FORCE_COLOR !== "0" &&
    (Boolean(flags.human) || forceColor || (isTTY && !isDumbTerm));

  const rawCols = opts?.columns ?? process.stdout.columns ?? 88;
  const width = Math.max(60, Math.min(108, Number.isFinite(rawCols) ? rawCols : 88));

  return { mode, explicit, color, width };
}

/** Pulls leading global output flags (`--json`, `--ai`, `--human`) before a subcommand. */
export function extractLeadingOutputFlags(argv: string[]): {
  flags: OutputModeFlags;
  rest: string[];
} {
  const flags: OutputModeFlags = {};
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--json") {
      flags.json = true;
      i += 1;
    } else if (a === "--ai") {
      flags.ai = true;
      i += 1;
    } else if (a === "--human") {
      flags.human = true;
      i += 1;
    } else {
      break;
    }
  }
  return { flags, rest: argv.slice(i) };
}

/** Pulls `--json`/`--ai`/`--human` anywhere before `--` for commands that support tri-mode output. */
export function extractOutputFlags(
  argv: string[],
  base: OutputModeFlags = {},
): { flags: OutputModeFlags; rest: string[] } {
  const flags: OutputModeFlags = { ...base };
  const rest: string[] = [];
  let afterDoubleDash = false;
  for (const arg of argv) {
    if (afterDoubleDash) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDoubleDash = true;
      rest.push(arg);
      continue;
    }
    if (arg === "--json") flags.json = true;
    else if (arg === "--ai") flags.ai = true;
    else if (arg === "--human") flags.human = true;
    else rest.push(arg);
  }
  return { flags, rest };
}

export function buildJsonEnvelope<T>(
  command: string,
  data: T,
  opts?: { ok?: boolean; error?: CliJsonError; next?: string[] },
): CliJsonEnvelope<T> {
  const ok = opts?.ok ?? !opts?.error;
  const envelope: CliJsonEnvelope<T> = { ok, command, data };
  if (opts?.error) envelope.error = opts.error;
  if (opts?.next && opts.next.length > 0) envelope.next = opts.next;
  return envelope;
}

export function printJsonEnvelope<T>(
  command: string,
  data: T,
  opts?: { ok?: boolean; error?: CliJsonError; next?: string[] },
): void {
  process.stdout.write(`${JSON.stringify(buildJsonEnvelope(command, data, opts), null, 2)}\n`);
}

function escapeMdCell(value: unknown): string {
  const raw = value === undefined || value === null ? "-" : String(value);
  return raw.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim() || "-";
}

/** Compact Markdown table for `--ai` mode (minimal tokens, zero padding fluff). */
export function formatMarkdownTable(headers: string[], rows: Array<Array<unknown>>): string {
  const head = `| ${headers.map(escapeMdCell).join(" | ")} |`;
  const sep = `|${headers.map(() => "---").join("|")}|`;
  const body = rows.map((row) => `| ${row.map(escapeMdCell).join(" | ")} |`);
  return [head, sep, ...body].join("\n");
}

export type PillTone = "cyan" | "violet" | "emerald" | "pink" | "amber";
export type DotTone = "ok" | "warn" | "err" | "off";

export interface CliStyle {
  color: boolean;
  width: number;
  bold(s: string): string;
  dim(s: string): string;
  pink(s: string): string;
  violet(s: string): string;
  cyan(s: string): string;
  green(s: string): string;
  amber(s: string): string;
  red(s: string): string;
  pill(label: string, tone: PillTone): string;
  dot(tone: DotTone): string;
  banner(): string;
  section(label: string, tone: PillTone, meta?: string): string;
  cmdRow(command: string, summary: string, extra?: string, cmdColWidth?: number): string;
  kvRow(label: string, value: string, keyWidth?: number): string;
}

export function createStyle(ctx: Pick<OutputContext, "color" | "width">): CliStyle {
  const wrap = (code: string) => (s: string) => (ctx.color ? `\x1b[${code}m${s}\x1b[0m` : s);

  const bold = wrap("1");
  const dim = wrap("2");
  const pink = wrap("38;5;212");
  const violet = wrap("38;5;141");
  const cyan = wrap("38;5;45");
  const green = wrap("32");
  const amber = wrap("33");
  const red = wrap("31");

  const pillCodes: Record<PillTone, string> = {
    cyan: "1;30;46",
    violet: "1;37;45",
    emerald: "1;30;42",
    pink: "1;30;48;5;212",
    amber: "1;30;43",
  };

  const pill = (label: string, tone: PillTone) =>
    ctx.color ? `\x1b[${pillCodes[tone]}m ${label} \x1b[0m` : `[${label}]`;

  const dot = (tone: DotTone) => {
    if (tone === "ok") return green("●");
    if (tone === "warn") return amber("●");
    if (tone === "err") return red("●");
    return dim("○");
  };

  const banner = () => {
    const rows: Array<[string, string, string]> = [
      ["██╗  ██╗", "██████╗ ", "██████╗ "],
      ["██║  ██║", "██╔══██╗", "██╔══██╗"],
      ["███████║", "██████╔╝", "██████╔╝"],
      ["██╔══██║", "██╔══██╗", "██╔═══╝ "],
      ["██║  ██║", "██║  ██║", "██║     "],
      ["╚═╝  ╚═╝", "╚═╝  ╚═╝", "╚═╝     "],
    ];
    return rows.map(([h, r, p]) => `${pink(h)}${violet(r)}${cyan(p)}`).join("\n");
  };

  const section = (label: string, tone: PillTone, meta?: string) => {
    const left = meta ? `${pill(label, tone)} ${dim(meta)}` : pill(label, tone);
    const ruleLen = Math.max(6, ctx.width - displayWidth(left) - 1);
    return `${left} ${dim("━".repeat(ruleLen))}`;
  };

  const cmdRow = (command: string, summary: string, extra?: string, cmdColWidth = 30) => {
    const coloredCmd = cyan(command);
    const padded = padEndDisplay(coloredCmd, cmdColWidth);
    const tail = extra ? `  ${dim(extra)}` : "";
    return `  ${padded} ${summary}${tail}`;
  };

  const kvRow = (label: string, value: string, keyWidth = 10) =>
    `  ${padEndDisplay(dim(label), keyWidth)} ${value}`;

  return {
    color: ctx.color,
    width: ctx.width,
    bold,
    dim,
    pink,
    violet,
    cyan,
    green,
    amber,
    red,
    pill,
    dot,
    banner,
    section,
    cmdRow,
    kvRow,
  };
}
