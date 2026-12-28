/**
 * CLI invocation brand & alias resolution for Atmamis (`atma`) and Herdr Pocket (`hrp` / `herdr-pocket`).
 *
 * Phase 1 compatibility rule:
 * - `hrp`, `atma`, and `herdr-pocket` share the exact same runtime, config, daemon, and protocol.
 * - When invoked as `hrp` (or `node .../cli.ts`), all text/JSON outputs preserve existing `hrp` contracts verbatim.
 * - When invoked as `atma` (via `bin/atma`, symlink `atma`, `atma.cmd`, or `HRP_INVOKED_AS=atma`), help/usage/hint
 *   output echoes `atma` consistently while keeping all machine-readable contracts and exit codes identical.
 */

export type CliBinName = "hrp" | "atma";

export const CLI_BRAND_TRANSITION_NAME = "Atmamis";
export const CLI_LEGACY_BRAND_NAME = "Herdr Pocket";

export interface CliBrandInfo {
  bin: CliBinName;
  invokedAs: string;
  aliases: readonly string[];
  productTitle: string;
}

export interface CliGuideLike {
  code: string;
  message: string;
  hint?: string;
  example?: string;
  didYouMean?: string[];
  next: string[];
}

function normalizeBinToken(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.replace(/\.(?:cmd|exe|bat|ps1|sh|mjs|cjs|js|ts)$/i, "").toLowerCase();
}

/** Detects whether the CLI was invoked as `atma` (`atmamis`) or `hrp` (default, including `herdr-pocket`). */
export function detectCliBin(
  argv1: string | undefined = process.argv[1],
  env: Record<string, string | undefined> = process.env,
): CliBinName {
  const fromEnv = normalizeBinToken(env.HRP_INVOKED_AS);
  if (fromEnv === "atma" || fromEnv === "atmamis") return "atma";
  if (fromEnv === "hrp" || fromEnv === "herdr-pocket") return "hrp";
  const fromArgv = normalizeBinToken(argv1);
  if (fromArgv === "atma" || fromArgv === "atmamis") return "atma";
  return "hrp";
}

/** Resolves full invocation identity, compatibility aliases, and display title. */
export function resolveCliBrand(
  argv1: string | undefined = process.argv[1],
  env: Record<string, string | undefined> = process.env,
): CliBrandInfo {
  const bin = detectCliBin(argv1, env);
  const raw = normalizeBinToken(env.HRP_INVOKED_AS) || normalizeBinToken(argv1);
  const invokedAs = raw === "atma" || raw === "atmamis" ? "atma" : raw === "herdr-pocket" ? "herdr-pocket" : "hrp";
  return {
    bin,
    invokedAs,
    aliases: bin === "atma" ? ["hrp", "herdr-pocket"] : ["atma", "herdr-pocket"],
    productTitle: bin === "atma" ? `${CLI_BRAND_TRANSITION_NAME} (${CLI_LEGACY_BRAND_NAME})` : CLI_LEGACY_BRAND_NAME,
  };
}

/**
 * Rewrites standalone `hrp` CLI command prefixes to the active invoked bin (`atma`).
 * When `bin === "hrp"`, returns `text` verbatim to guarantee 100% backward compatibility.
 * Preserves enum values (`--source hrp|manual`), skill paths (`.agents/skills/hrp/SKILL.md`), and identifiers (`hrpSkill`).
 */
export function formatCliCommand(text: string, bin: CliBinName): string {
  if (bin === "hrp") return text;
  if (text === "hrp") return bin;
  return text
    .replace(/(^|[\s`"'(（:]|\x1b\[[0-9;]*m)hrp(?=\s)/gm, `$1${bin}`)
    .replace(/(`|\x1b\[[0-9;]*m)hrp(?=`|\x1b\[0m)/g, `$1${bin}`);
}

export function formatCliList(items: readonly string[] | undefined, bin: CliBinName): string[] | undefined {
  if (!items) return undefined;
  return bin === "hrp" ? [...items] : items.map((s) => formatCliCommand(s, bin));
}

export function formatCliGuide<T extends CliGuideLike>(guide: T, bin: CliBinName): T {
  if (bin === "hrp") return guide;
  return {
    ...guide,
    message: formatCliCommand(guide.message, bin),
    ...(guide.hint ? { hint: formatCliCommand(guide.hint, bin) } : {}),
    ...(guide.example ? { example: formatCliCommand(guide.example, bin) } : {}),
    next: guide.next.map((s) => formatCliCommand(s, bin)),
  };
}

const SKIP_BRAND_KEYS = new Set([
  "id",
  "command",
  "code",
  "kind",
  "group",
  "cliName",
  "configKey",
  "endpoint",
  "name",
  "version",
  "server",
  "deviceId",
  "token",
  "secret",
  "targetKind",
  "defaultScope",
  "upstream",
]);

/** Adapts static help/capability payloads to the invoked CLI name (`hrp` is an O(1) pass-through). */
export function brandHelpPayload<T>(value: T, bin: CliBinName): T {
  if (bin === "hrp" || value == null) return value;
  if (typeof value === "string") return formatCliCommand(value, bin) as T;
  if (Array.isArray(value)) return value.map((item) => brandHelpPayload(item, bin)) as T;
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SKIP_BRAND_KEYS.has(k) ? v : brandHelpPayload(v, bin);
    }
    return out as T;
  }
  return value;
}

export function writeBrandedLines(lines: readonly string[], bin: CliBinName, stream: NodeJS.WriteStream = process.stdout): void {
  const rendered = bin === "hrp" ? lines : lines.map((l) => formatCliCommand(l, bin));
  stream.write(`${rendered.join("\n")}\n`);
}

export function formatBrandedFailText(message: string, next: readonly string[] | undefined, bin: CliBinName): string {
  const brandedMsg = formatCliCommand(message, bin);
  const brandedNext = formatCliList(next, bin);
  const hint = brandedNext?.length ? `\nHint: ${brandedNext.join(" · ")}` : "";
  return `${brandedMsg}${hint}`;
}

export function formatBrandedGuideLines(guide: CliGuideLike, bin: CliBinName): string[] {
  const g = formatCliGuide(guide, bin);
  const lines = [g.message];
  if (g.hint) lines.push(`Hint: ${g.hint}`);
  if (g.example) lines.push(`Example: ${g.example}`);
  if (g.next.length) lines.push(`Next: ${g.next.join(" · ")}`);
  return lines;
}
