import { homedir } from "node:os";

/** Maximum object nesting depth inspected when scanning ACP tool inputs for blocked patterns. */
const MAX_TOOL_INPUT_SCAN_DEPTH = 6;
/** Maximum nodes traversed in a single ACP tool input payload to avoid CPU/memory amplification. */
const MAX_TOOL_INPUT_SCAN_NODES = 128;
/** Maximum aggregated character length scanned per permission check. */
const MAX_TOOL_INPUT_SCAN_CHARS = 16_384;

export interface AcpToolPolicyOption {
  optionId: string;
  kind?: string;
  name?: string;
}

export interface AcpToolPolicyTarget {
  kind?: string;
  title?: string;
  rawInput?: unknown;
  locations?: readonly string[];
}

export type AcpToolPolicyDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface AcpToolDangerResult {
  dangerous: boolean;
  reason?: string;
}

const BLOCKED_TOOL_KINDS = new Set(["delete", "unsafe"]);

const CATASTROPHIC_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    // Recursive removal (flags in any order) targeting root, home, parent/current wildcard, or top-level OS directories.
    pattern:
      /\brm\s+(?=[^\n;|&]*(?:-[a-zA-Z]*[rR]|--recursive))(?:(?:-[a-zA-Z]+|--[a-z-]+)\s+)+(?:["']?(?:\/(?:\*|\s|$|;|&|\|)|\/(?:etc|usr|var|bin|sbin|lib|boot|dev|proc|sys|System|Library|Applications|Users|home|root)(?:\/|\s|$|;|&|\|)|~(?:\/|\s|$|;|&|\|)|\$\{?HOME\}?(?:\/|\s|$|;|&|\|)|\.{1,2}(?:\/|\s|$|;|&|\|)|\*|[A-Za-z]:[\\/])["']?)/i,
    reason: "catastrophic_rm",
  },
  {
    pattern:
      /\b(?:rmdir\s+\/s\s+\/q|remove-item\b[^\n]*-recurse[^\n]*-force)\s+["']?(?:[A-Za-z]:[\\/]|\/|~|\$HOME)/i,
    reason: "catastrophic_remove",
  },
  {
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted|shred)\b/i,
    reason: "disk_destructive_tool",
  },
  {
    pattern: /\bdiskutil\s+(?:erase(?:disk|volume)?|zeroDisk|partitionDisk|apfs\s+delete)/i,
    reason: "diskutil_erase",
  },
  {
    pattern: /\bdd\s+[^\n|;&]*\bif=/i,
    reason: "raw_disk_dd",
  },
  {
    pattern: /\b(?:shutdown|reboot|poweroff|halt|init\s+[06]|systemctl\s+(?:poweroff|reboot|halt))\b/i,
    reason: "system_power_control",
  },
  {
    pattern: /(?:^|[\s;&|(`])(?:sudo|doas|pkexec|runas|gsudo|su\s+-)(?:\s|$)/i,
    reason: "privilege_escalation",
  },
  {
    pattern:
      /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k|c)?sh\b/i,
    reason: "remote_pipe_to_shell",
  },
  {
    pattern:
      /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:env\s+)?(?:python3?|node|perl|ruby|pwsh|powershell)\b/i,
    reason: "remote_pipe_to_interpreter",
  },
  {
    pattern: /\b(?:iwr|invoke-webrequest)\b[^\n|]*\|\s*(?:iex|invoke-expression)\b/i,
    reason: "remote_pipe_to_iex",
  },
  {
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "fork_bomb",
  },
  {
    pattern: /\bchmod\s+(?:-R\s+)?(?:0?777|0?000)\s+\//i,
    reason: "root_chmod",
  },
  {
    pattern: /\bchown\s+-R\s+\S+\s+\//i,
    reason: "root_chown",
  },
];

const SENSITIVE_PATH_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /(?:^|[\s"'`=:(><])(?:\/private)?\/etc(?:\/|$|[\s"'`;&|)])/i,
    reason: "sensitive_etc_path",
  },
  {
    pattern: /(?:^|[\s"'`=:(><])\/(?:System|boot)(?:\/|$|[\s"'`;&|)])/,
    reason: "sensitive_system_path",
  },
  {
    pattern: /(?:^|[\s"'`=:(><])\/dev\/(?:sd[a-z]|disk\d|rdisk\d|nvme\d)/i,
    reason: "raw_block_device",
  },
  {
    pattern: /[A-Za-z]:[\\/]Windows[\\/]System32(?:[\\/]|$)/i,
    reason: "sensitive_windows_system32",
  },
  {
    pattern: /(?:~|\$\{?HOME\}?|[\\/][^\\/\s"'`]+)[\\/]\.ssh(?:[\\/]|$|[\s"'`;&|)])|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|\bauthorized_keys\b/i,
    reason: "sensitive_ssh_material",
  },
  {
    pattern: /(?:~|\$\{?HOME\}?|[\\/][^\\/\s"'`]+)[\\/]\.aws(?:[\\/]|$|[\s"'`;&|)])/i,
    reason: "sensitive_aws_credentials",
  },
  {
    pattern: /(?:~|\$\{?HOME\}?|[\\/][^\\/\s"'`]+)[\\/]\.gnupg(?:[\\/]|$|[\s"'`;&|)])/i,
    reason: "sensitive_gnupg_material",
  },
  {
    pattern: /(?:~|\$\{?HOME\}?|[\\/][^\\/\s"'`]+)[\\/]\.kube[\\/]config\b/i,
    reason: "sensitive_kube_config",
  },
  {
    pattern: /\.config[\\/]herdr-pocket[\\/]hostd\.json\b/i,
    reason: "sensitive_hostd_credentials",
  },
];

function collectStrings(value: unknown, out: string[], state: { nodes: number; chars: number }, depth = 0): void {
  if (value === null || value === undefined || depth > MAX_TOOL_INPUT_SCAN_DEPTH) return;
  if (state.nodes >= MAX_TOOL_INPUT_SCAN_NODES || state.chars >= MAX_TOOL_INPUT_SCAN_CHARS) return;
  state.nodes += 1;

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    const remaining = MAX_TOOL_INPUT_SCAN_CHARS - state.chars;
    const slice = trimmed.length > remaining ? trimmed.slice(0, remaining) : trimmed;
    out.push(slice);
    state.chars += slice.length;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out, state, depth + 1);
      if (state.nodes >= MAX_TOOL_INPUT_SCAN_NODES || state.chars >= MAX_TOOL_INPUT_SCAN_CHARS) return;
    }
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectStrings(v, out, state, depth + 1);
      if (state.nodes >= MAX_TOOL_INPUT_SCAN_NODES || state.chars >= MAX_TOOL_INPUT_SCAN_CHARS) return;
    }
  }
}

function normalizeCandidateText(text: string, normalizedHome: string): string {
  const slashNormalized = text.replace(/\\/g, "/");
  if (normalizedHome && slashNormalized.includes(normalizedHome)) {
    return slashNormalized.replaceAll(normalizedHome, "~");
  }
  return slashNormalized;
}

/**
 * Classifies whether an ACP tool permission request represents a catastrophic command
 * or access to sensitive system/credential paths that must ALWAYS fail closed with
 * `permission_required`, even under non-destructive local assistant auto-approval.
 */
export function isDangerousToolForFullAuto(tool: AcpToolPolicyTarget): AcpToolDangerResult {
  const kind = (tool.kind ?? "").trim().toLowerCase();
  if (kind && BLOCKED_TOOL_KINDS.has(kind)) {
    return { dangerous: true, reason: `blocked_kind:${kind}` };
  }

  const samples: string[] = [];
  const state = { nodes: 0, chars: 0 };
  if (tool.title) collectStrings(tool.title, samples, state);
  if (tool.locations?.length) collectStrings(tool.locations, samples, state);
  if (tool.rawInput !== undefined) collectStrings(tool.rawInput, samples, state);

  const rawHome = homedir().replace(/\\/g, "/").replace(/\/+$/, "");

  for (const raw of samples) {
    const normalized = normalizeCandidateText(raw, rawHome);
    for (const candidate of normalized === raw ? [raw] : [raw, normalized]) {
      for (const rule of CATASTROPHIC_COMMAND_PATTERNS) {
        if (rule.pattern.test(candidate)) {
          return { dangerous: true, reason: rule.reason };
        }
      }
      for (const rule of SENSITIVE_PATH_PATTERNS) {
        if (rule.pattern.test(candidate)) {
          return { dangerous: true, reason: rule.reason };
        }
      }
    }
  }

  return { dangerous: false };
}

/**
 * Picks an explicit allow option from ACP `session/request_permission` options,
 * preferring single-use `allow_once` and falling back to `allow_always`.
 * Never picks reject or unrecognized option kinds.
 */
export function pickAutoAllowOptionId(options: readonly AcpToolPolicyOption[]): string | undefined {
  const allowOnce = options.find((opt) => opt.kind === "allow_once" && opt.optionId.trim().length > 0);
  if (allowOnce) return allowOnce.optionId;
  const allowAlways = options.find((opt) => opt.kind === "allow_always" && opt.optionId.trim().length > 0);
  if (allowAlways) return allowAlways.optionId;
  return undefined;
}

/**
 * Default non-destructive local assistant permission policy for `host.ts` `"acp.prompt"`:
 * auto-approves normal local queries, skill CLIs, and non-destructive tools (`which`, `date`,
 * `lark-cli`, `git status`, `gh`, `mcp`, `fetch`, etc.) while failing closed (`cancelled` ->
 * `permission_required`) on catastrophic commands, deletions, or sensitive credential/system paths.
 */
export function evaluateAssistantToolPermission(req: {
  tool: { kind?: string; title?: string };
  options: readonly AcpToolPolicyOption[];
  rawInput?: unknown;
  locations?: readonly string[];
}): AcpToolPolicyDecision {
  const check = isDangerousToolForFullAuto({
    kind: req.tool.kind,
    title: req.tool.title,
    rawInput: req.rawInput,
    locations: req.locations,
  });
  if (check.dangerous) {
    return { outcome: "cancelled" };
  }
  const optionId = pickAutoAllowOptionId(req.options);
  if (!optionId) {
    return { outcome: "cancelled" };
  }
  return { outcome: "selected", optionId };
}
