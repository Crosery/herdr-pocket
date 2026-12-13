/**
 * Single Source of Truth (SSOT) for all coding-agent harnesses supported by Uniflo and Herdr Pocket.
 *
 * Centralizes:
 * - The exact 33 Uniflo harness IDs + 5 extra standalone CLI launchers (38 total).
 * - Every CLI binary name, wrapper script (e.g. `mcode`, `.mcode-launcher`, `mimo`, `agy`, `droid`),
 *   display name, and alias -> canonical Uniflo harness ID.
 * - Safe runtime-wrapper `argv` inspection (`node .../node_modules/@minimax-ai/code/cli.js` -> `minimax`).
 */

export const UNIFLO_HARNESS_IDS = [
  "claude",
  "qoder",
  "qwen",
  "codex",
  "pi",
  "omp",
  "crosery",
  "commandcode",
  "prime",
  "cline",
  "roo",
  "kodu",
  "gemini",
  "antigravity",
  "opencode",
  "kilo",
  "zcode",
  "mimocode",
  "workbuddy",
  "minimax",
  "hermes",
  "factory",
  "reasonix",
  "cursor",
  "dsh",
  "grok",
  "kiro",
  "kimi",
  "codebuddy",
  "copilot",
  "devin",
  "craft",
  "openclaw",
] as const;

export type UnifloHarnessId = (typeof UNIFLO_HARNESS_IDS)[number];

export const EXTRA_LAUNCHER_HARNESS_IDS = ["amp", "crush", "goose", "aider", "iflow"] as const;

export const EXTENDED_LAUNCHER_HARNESS_IDS = ["deveco"] as const;

export const ALL_KNOWN_HARNESS_IDS = [...UNIFLO_HARNESS_IDS, ...EXTRA_LAUNCHER_HARNESS_IDS] as const;

export const ALL_SUPPORTED_HARNESS_IDS = [...ALL_KNOWN_HARNESS_IDS, ...EXTENDED_LAUNCHER_HARNESS_IDS] as const;

export type KnownHarnessId = (typeof ALL_SUPPORTED_HARNESS_IDS)[number];

export interface HarnessRegistryEntry {
  readonly id: KnownHarnessId;
  readonly label: string;
  readonly inUniflo: boolean;
  /** Primary CLI binary name when launched in a terminal. */
  readonly primaryBin: string;
  /** All known binary names, wrapper names, hc app tags, and display names (lowercase). */
  readonly aliases: readonly string[];
  /** Path/package markers matched inside interpreter `argv` (e.g. `node .../cli.js`). */
  readonly argvPathMarkers?: readonly string[];
}

export const HARNESS_REGISTRY: readonly HarnessRegistryEntry[] = [
  {
    id: "claude",
    label: "Claude Code",
    inUniflo: true,
    primaryBin: "claude",
    aliases: ["claude-code", "claudecode", "claude code", "claude-cli"],
    argvPathMarkers: ["@anthropic-ai/claude-code", "/claude-code/", "/.claude/"],
  },
  {
    id: "qoder",
    label: "Qoder",
    inUniflo: true,
    primaryBin: "qoder",
    aliases: ["qodercli", "qoder-cli", "qoder cli", "qoder-cn"],
    argvPathMarkers: ["/.qoder/", "/.qoder-cn/", "/qodercli"],
  },
  {
    id: "qwen",
    label: "Qwen Work",
    inUniflo: true,
    primaryBin: "qwen",
    aliases: ["qwen-code", "qwencode", "qwen code", "qwen-work", "qwenwork", "qwen work", "qwen-cli"],
    argvPathMarkers: ["/.qwenworkcn/", "/qwen-code/"],
  },
  {
    id: "codex",
    label: "Codex",
    inUniflo: true,
    primaryBin: "codex",
    aliases: ["codex-cli", "codex cli", "openai-codex"],
    argvPathMarkers: ["@openai/codex", "/codex-cli/"],
  },
  {
    id: "pi",
    label: "Pi",
    inUniflo: true,
    primaryBin: "pi",
    aliases: ["pi-mono", "pi-coding-agent", "pi-cli"],
    argvPathMarkers: ["pi-coding-agent/dist/cli.js", "/.pi/agent/"],
  },
  {
    id: "omp",
    label: "oh-my-pi",
    inUniflo: true,
    primaryBin: "omp",
    aliases: ["oh-my-pi", "oh_my_pi", "ohmypi", "omp-cli"],
    argvPathMarkers: ["@oh-my-pi/", "/.omp/"],
  },
  {
    id: "crosery",
    label: "Crosery Agent",
    inUniflo: true,
    primaryBin: "crosery",
    aliases: ["crosery-agent", "crosery agent", "crosery-cli"],
    argvPathMarkers: ["/.crosery/", "/crosery-agent"],
  },
  {
    id: "commandcode",
    label: "Command Code",
    inUniflo: true,
    primaryBin: "commandcode",
    aliases: ["command-code", "command code", "commandcode-cli"],
    argvPathMarkers: ["/.commandcode/", "/commandcode"],
  },
  {
    id: "prime",
    label: "Prime Agent",
    inUniflo: true,
    primaryBin: "prime",
    aliases: ["prime-agent", "prime agent", "prime-cli"],
    argvPathMarkers: ["/.prime/", "/prime-agent"],
  },
  {
    id: "cline",
    label: "Cline",
    inUniflo: true,
    primaryBin: "cline",
    aliases: ["cline-cli", "cline cli"],
    argvPathMarkers: ["/cline-cli/", "/@cline/"],
  },
  {
    id: "roo",
    label: "Roo Code",
    inUniflo: true,
    primaryBin: "roo",
    aliases: ["roo-code", "roocode", "roo code", "roo-cli"],
    argvPathMarkers: ["/roo-code/", "/roocode/"],
  },
  {
    id: "kodu",
    label: "Kodu",
    inUniflo: true,
    primaryBin: "kodu",
    aliases: ["kodu-cli", "kodu-code"],
    argvPathMarkers: ["/kodu-code/", "/kodu-cli/"],
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    inUniflo: true,
    primaryBin: "gemini",
    aliases: ["gemini-cli", "gemini cli"],
    argvPathMarkers: ["@google/gemini-cli", "/gemini-cli/"],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    inUniflo: true,
    primaryBin: "agy",
    aliases: ["agy", "antigravity-cli", "antigravity cli"],
    argvPathMarkers: ["antigravity-cli", "/antigravity/"],
  },
  {
    id: "opencode",
    label: "OpenCode",
    inUniflo: true,
    primaryBin: "opencode",
    aliases: ["open-code", "open code", "opencode-cli"],
    argvPathMarkers: ["/opencode/", "@opencode-ai/"],
  },
  {
    id: "kilo",
    label: "Kilo Code",
    inUniflo: true,
    primaryBin: "kilo",
    aliases: ["kilocode", "kilo-code", "kilo code", "kilo-cli"],
    argvPathMarkers: ["/kilocode/", "@kilocode/"],
  },
  {
    id: "zcode",
    label: "ZCode",
    inUniflo: true,
    primaryBin: "zcode",
    aliases: ["zcode-cli", "z-code", "z code"],
    argvPathMarkers: ["/.zcode/", "/zcode/"],
  },
  {
    id: "mimocode",
    label: "MiMo Code",
    inUniflo: true,
    primaryBin: "mimo",
    aliases: ["mimo", "mimo-code", "mimo code", "mimo-cli", "mimocode-cli"],
    argvPathMarkers: ["/.mimocode/", "/mimocode/", "@mimocode/"],
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    inUniflo: true,
    primaryBin: "workbuddy",
    aliases: ["work-buddy", "work buddy", "workbuddy-cli"],
    argvPathMarkers: ["/.workbuddy/", "/workbuddy/"],
  },
  {
    id: "minimax",
    label: "MiniMax Code",
    inUniflo: true,
    primaryBin: "mcode",
    aliases: [
      "mcode",
      ".mcode-launcher",
      "mcode-launcher",
      "mcode-tools",
      ".mcode-tools-launcher",
      "mcode-tui",
      "minimax-code",
      "minimax_code",
      "minimax code",
      "minimax-cli",
    ],
    argvPathMarkers: [
      "@minimax-ai/code",
      "/.minimax-code/",
      ".mcode-launcher",
      "minimax code.app/",
    ],
  },
  {
    id: "hermes",
    label: "Hermes",
    inUniflo: true,
    primaryBin: "hermes",
    aliases: ["hermes-agent", "hermes agent", "hermes-cli"],
    argvPathMarkers: ["/.hermes/bin/hermes", "/hermes-agent/"],
  },
  {
    id: "factory",
    label: "Factory Droid",
    inUniflo: true,
    primaryBin: "droid",
    aliases: ["droid", "factory-droid", "factory droid", "factory-cli"],
    argvPathMarkers: ["/.factory/", "/factory-droid/"],
  },
  {
    id: "reasonix",
    label: "Reasonix",
    inUniflo: true,
    primaryBin: "reasonix",
    aliases: ["reasonix-cli", "reasonix-code"],
    argvPathMarkers: ["/.reasonix/", "/reasonix/"],
  },
  {
    id: "cursor",
    label: "Cursor Agent",
    inUniflo: true,
    primaryBin: "cursor-agent",
    aliases: ["cursor-agent", "cursor agent", "cursor-cli"],
    argvPathMarkers: ["/.cursor/", "/cursor-agent"],
  },
  {
    id: "dsh",
    label: "DeepSeek Harness",
    inUniflo: true,
    primaryBin: "dsh",
    aliases: ["deepseek", "deepseek-harness", "deepseek harness", "dsh-tui", "dsh-cli", "dst"],
    argvPathMarkers: ["@deepseek-ai/dsh", "@deepseek-harness-tui/dsh-tui", "/dsh-tui/", "deepseek harness.app/", "/.dsh/"],
  },
  {
    id: "grok",
    label: "Grok",
    inUniflo: true,
    primaryBin: "grok",
    aliases: ["grok-cli", "grok cli", "grok-code"],
    argvPathMarkers: ["/.grok/", "/grok-cli/"],
  },
  {
    id: "kiro",
    label: "Kiro",
    inUniflo: true,
    primaryBin: "kiro",
    aliases: ["kiro-cli", "kiro cli"],
    argvPathMarkers: ["/.kiro/", "/kiro-cli/"],
  },
  {
    id: "kimi",
    label: "Kimi Code",
    inUniflo: true,
    primaryBin: "kimi",
    aliases: ["kimi-code", "kimi code", "kimi-cli", "kimi cli"],
    argvPathMarkers: ["/.kimi-code/", "/kimi-cli/", "/kimi-code/"],
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    inUniflo: true,
    primaryBin: "codebuddy",
    aliases: ["code-buddy", "code buddy", "codebuddy-cli", "cbc"],
    argvPathMarkers: ["/.codebuddy/", "/codebuddy/"],
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    inUniflo: true,
    primaryBin: "copilot",
    aliases: ["github-copilot", "github copilot", "github copilot cli", "copilot-cli", "gh-copilot"],
    argvPathMarkers: ["/.copilot/", "@github/copilot"],
  },
  {
    id: "devin",
    label: "Devin",
    inUniflo: true,
    primaryBin: "devin",
    aliases: ["devin-cli", "devin cli"],
    argvPathMarkers: ["/.devin/", "/devin-cli/"],
  },
  {
    id: "craft",
    label: "Craft Agents",
    inUniflo: true,
    primaryBin: "craft",
    aliases: ["craft-agents", "craft agents", "craft-cli"],
    argvPathMarkers: ["/craft-agents/"],
  },
  {
    id: "openclaw",
    label: "OpenClaw",
    inUniflo: true,
    primaryBin: "openclaw",
    aliases: ["open-claw", "open claw", "openclaw-cli"],
    argvPathMarkers: ["/.openclaw/", "/openclaw/"],
  },
  {
    id: "amp",
    label: "Amp",
    inUniflo: false,
    primaryBin: "amp",
    aliases: ["ampcode", "amp-cli"],
    argvPathMarkers: ["@sourcegraph/amp", "/ampcode/"],
  },
  {
    id: "crush",
    label: "Crush",
    inUniflo: false,
    primaryBin: "crush",
    aliases: ["crush-cli"],
  },
  {
    id: "goose",
    label: "Goose",
    inUniflo: false,
    primaryBin: "goose",
    aliases: ["goose-cli"],
  },
  {
    id: "aider",
    label: "Aider",
    inUniflo: false,
    primaryBin: "aider",
    aliases: ["aider-chat", "aider-cli"],
    argvPathMarkers: ["/aider/"],
  },
  {
    id: "iflow",
    label: "iFlow",
    inUniflo: false,
    primaryBin: "iflow",
    aliases: ["iflow-cli", "i-flow"],
  },
  {
    id: "deveco",
    label: "DevEco Code",
    inUniflo: true,
    primaryBin: "deveco",
    aliases: ["deveco-code", "deveco code", "deveco-cli", "deveco studio code", "deveco studio"],
    argvPathMarkers: ["@deveco/deveco-code", "/deveco-code/", "/.deveco/"],
  },
];

const KNOWN_HARNESS_SET = new Set<string>(ALL_SUPPORTED_HARNESS_IDS);
const UNIFLO_HARNESS_SET = new Set<string>([
  ...UNIFLO_HARNESS_IDS,
  ...HARNESS_REGISTRY.filter((e) => e.inUniflo).map((e) => e.id),
]);

export const HARNESS_ALIAS_MAP: Readonly<Record<string, KnownHarnessId>> = (() => {
  const map: Record<string, KnownHarnessId> = {};
  for (const entry of HARNESS_REGISTRY) {
    map[entry.id] = entry.id;
    map[entry.primaryBin.toLowerCase()] = entry.id;
    map[entry.label.toLowerCase()] = entry.id;
    for (const a of entry.aliases) {
      map[a.toLowerCase()] = entry.id;
    }
  }
  return map;
})();

const RUNTIME_WRAPPERS = new Set([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "npx",
  "bunx",
  "uvx",
  "env",
  "sh",
  "bash",
  "zsh",
  "fish",
  "cmd",
  "pwsh",
  "powershell",
]);

function stripExeAndPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js)$/i, "");
}

/**
 * Resolves any program name, CLI alias, launcher wrapper (e.g. `mcode`, `.mcode-launcher`, `mimo`,
 * `agy`, `droid`, `claude-code`, `cursor-agent`, `qodercli`, `oh-my-pi`), full binary path, or
 * display name to its canonical Uniflo harness ID. Unknown non-empty strings pass through lowercased.
 */
export function canonicalUnifloHarnessId(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const low = trimmed.toLowerCase();
  if (Object.hasOwn(HARNESS_ALIAS_MAP, low)) return HARNESS_ALIAS_MAP[low];

  const collapsed = low.replace(/[\s_]+/g, "-");
  if (Object.hasOwn(HARNESS_ALIAS_MAP, collapsed)) return HARNESS_ALIAS_MAP[collapsed];

  const stripped = stripExeAndPath(trimmed);
  if (stripped && Object.hasOwn(HARNESS_ALIAS_MAP, stripped)) return HARNESS_ALIAS_MAP[stripped];

  // Never misclassify a generic interpreter/shell (e.g. `~/.hermes/node/bin/node`) as a harness from its parent folder.
  if (stripped && RUNTIME_WRAPPERS.has(stripped)) return stripped;

  // Check explicit path markers when a full path was supplied (e.g. `/Users/.../.minimax-code/releases/.../.mcode-launcher`)
  if (low.includes("/") || low.includes("\\")) {
    const slashNorm = low.replace(/\\/g, "/");
    for (const entry of HARNESS_REGISTRY) {
      if (entry.argvPathMarkers?.some((m) => slashNorm.includes(m))) {
        return entry.id;
      }
    }
  }

  return stripped || low;
}

/** True when `raw` resolves to any known coding-agent harness (never shells or generic commands). */
export function isKnownAgentHarness(raw?: string | null): boolean {
  const id = canonicalUnifloHarnessId(raw);
  return Boolean(id && KNOWN_HARNESS_SET.has(id));
}

/** True when `raw` resolves to one of the 33 harnesses tracked by Uniflo. */
export function isUnifloHarness(raw?: string | null): boolean {
  const id = canonicalUnifloHarnessId(raw);
  return Boolean(id && UNIFLO_HARNESS_SET.has(id));
}

/**
 * Infers a canonical harness ID from a foreground or launched process `argv`, including
 * interpreter-wrapped Node/Bun/Python CLIs such as `node .../node_modules/@minimax-ai/code/cli.js`
 * (`minimax`), `bun .../bin/omp` (`omp`), or `node .../@deepseek-ai/dsh` (`dsh`).
 *
 * Returns `undefined` for plain shells, generic scripts (`node server.js`), or internal workers.
 */
export function inferHarnessFromArgv(argv?: readonly string[] | null): KnownHarnessId | undefined {
  if (!Array.isArray(argv) || argv.length === 0) return undefined;
  const joined = argv.join(" ").toLowerCase().replace(/\\/g, "/");
  if (!joined.trim()) return undefined;
  // Never misclassify internal sub-worker processes as standalone top-level agent harnesses.
  if (joined.includes("__omp_worker")) return undefined;

  const first = argv[0];
  if (typeof first === "string" && first.trim()) {
    const firstId = canonicalUnifloHarnessId(first);
    if (firstId && KNOWN_HARNESS_SET.has(firstId)) {
      return firstId as KnownHarnessId;
    }
  }

  // Only inspect script/package arguments when argv[0] is a known runtime or shell wrapper,
  // or when argv[0] itself carries a vendor app bundle path.
  const firstBin = typeof first === "string" ? stripExeAndPath(first) : "";
  if (firstBin && !RUNTIME_WRAPPERS.has(firstBin)) {
    const firstPath = String(first ?? "").toLowerCase().replace(/\\/g, "/");
    for (const entry of HARNESS_REGISTRY) {
      if (entry.argvPathMarkers?.some((m) => firstPath.includes(m))) {
        return entry.id;
      }
    }
    return undefined;
  }

  let inspected = 0;
  for (let i = 1; i < argv.length && inspected < 4; i += 1) {
    const rawArg = argv[i];
    if (typeof rawArg !== "string") continue;
    const arg = rawArg.trim();
    if (!arg || arg.startsWith("-")) continue;
    inspected += 1;
    const normArg = arg.toLowerCase().replace(/\\/g, "/");
    // Explicit package/path markers first (order matters: `@oh-my-pi/` before `pi-coding-agent`).
    if (normArg.includes("@oh-my-pi/")) return "omp";
    for (const entry of HARNESS_REGISTRY) {
      if (entry.argvPathMarkers?.some((m) => normArg.includes(m))) {
        return entry.id;
      }
    }
    const argBin = stripExeAndPath(arg);
    if (argBin && Object.hasOwn(HARNESS_ALIAS_MAP, argBin)) {
      return HARNESS_ALIAS_MAP[argBin];
    }
  }

  return undefined;
}
