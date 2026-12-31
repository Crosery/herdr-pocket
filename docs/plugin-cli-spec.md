# Atmamis Functional Plugin CLI Specification

This specification defines the unified CLI, tri-mode output, help/overview, capability discovery, dual-side diagnostics, and dynamic Agent Index Skill contract for every functional plugin in Atmamis (`atma` / `hrp`, compatibility alias `herdr-pocket`).

---

## 1. Command Namespace & Plugin Home

All functional plugins live under the unified `hrp plugin` namespace:

```sh
hrp plugin list [--json | --ai | --human]
hrp plugin <cli-name> [--json | --ai | --human]
hrp plugin <cli-name> <verb> [args...] [flags...]
```

- **Plugin ID vs CLI name**: Each plugin has a stable kebab-case `id` (e.g. `ai-browser`) and a concise `cliName` (e.g. `browser`), invoked as `hrp plugin browser <verb>`.
- **Bare plugin invocation & `--help` (Plugin Home & Command Guide)**:
  - Running bare `hrp plugin <cli-name>` (with no verb) MUST NOT print a flat single-line status string. Both bare `hrp plugin <cli-name>` AND `hrp plugin <cli-name> --help` (and core aliases such as `hrp browser --help`) MUST render a rich, tri-mode **plugin home & command guide**:
    - `--human`: colored section pills, live status dot (`●` enabled/ready, `○` disabled), recommended operating loop, safety reminder, grouped aligned commands, and actionable `next` commands.
    - `--ai` (default when non-TTY / piped): compact low-token header with live state, operating loop, grouped Markdown command table, and `next:` follow-ups (zero ANSI escapes).
    - `--json`: strict `{ ok, command, data, next }` envelope containing plugin metadata, live status, operating loop, and grouped command definitions.
  - Per-verb help (`hrp plugin <cli-name> <verb> --help` or `hrp plugin <cli-name> help <verb>`) MUST also support `--human`, `--ai`, and `--json`.
- **Required standard verbs** (all tri-mode aware):
  - `status` — fast, read-only health and active state summary (must work even when disabled).
  - `doctor` — environment/runtime diagnostics with actionable next steps.
  - `skill` — on-demand concise operating guide for AI agents (never loaded into global prompts by default).
  - `--help` / `-h` — grouped plugin home & command guide (or single-verb details).
- **Top-level aliases**: Reserved strictly for first-party core plugins (e.g. `atma browser` / `hrp browser`, with legacy alias `herdr-pocket browser`, aliases `hrp plugin browser`). Third-party plugins MUST stay scoped under `hrp plugin <cli-name>`.
- **Unknown plugin error**: `hrp plugin <unknown>` exits with code `2` and lists registered `hrp plugin <cli-name>` prefixes plus `hrp plugin list`.

---

## 2. Tri-Mode Output Contract

Every plugin command MUST support three output modes via flags (`--json`, `--ai`, `--human`) or `HRP_OUTPUT`:

| Mode | Trigger | Format |
|------|---------|--------|
| `json` | `--json` or `HRP_OUTPUT=json` | Strict JSON envelope (see below); zero non-JSON lines on stdout. |
| `ai` | `--ai`, `HRP_OUTPUT=ai`, or automatic when `!stdout.isTTY`, pipe, `NO_COLOR`, or `TERM=dumb` | Concise, low-token Markdown tables or aligned `key value` lines + `next:` line; zero ANSI escapes; zero filler prose. |
| `human` | `--human`, `HRP_OUTPUT=human`, or automatic on interactive color TTY | Multi-color layout with section pills, status dots (`●` green/amber/red, `○` inactive), and aligned columns. |

### JSON Envelope Schema (`--json`)

```json
{
  "ok": true,
  "command": "plugin browser status",
  "data": {},
  "error": {
    "code": "usage",
    "message": "optional on failure"
  },
  "next": [
    "hrp plugin browser open https://example.com"
  ]
}
```

- `ok` (`boolean`): command outcome.
- `command` (`string`): normalized command path without binary prefix.
- `data` (`unknown`): structured command payload (`null` on error).
- `error` (optional): `{ code, message }` present only when `ok === false`.
- `next` (optional): 1–4 short, copyable follow-up commands.

---

## 3. Standardized Exit Codes

| Code | Constant | Meaning |
|------|----------|---------|
| `0` | `EXIT_OK` | Success |
| `1` | `EXIT_FAIL` | Runtime, network, or operation failure |
| `2` | `EXIT_USAGE` | Unknown command/plugin/flag or invalid arguments |
| `4` | `EXIT_AUTH` | Device not registered (`hostd.json` missing) or authentication required |

Short reference string: `0 ok · 1 fail · 2 usage · 4 auth`.

---

## 4. Capability Discovery

Plugins register static metadata alongside live status inspection:

```ts
interface PluginCapability {
  id: string;          // e.g. "ai-browser"
  cliName: string;     // e.g. "browser"
  prefix: string;      // e.g. "hrp plugin browser"
  aliases: string[];   // e.g. ["hrp browser"]
  configKey: string;   // e.g. "plugins.aiBrowser"
  enabled: boolean;    // from shared config.json
  ready: boolean;      // runtime/binary detected and usable
  summary: string;     // single-line description
  verbs: string[];     // supported subcommands
}
```

- `hrp plugin list [--json]` returns live status for every registered plugin.
- `hrp capabilities [--json]` returns the complete self-describing command tree (core, management, plugins, dynamic skill metadata, output modes, exit codes) so AI agents can discover capabilities in one call.

---

## 5. Zero-Dependency Default & Optional Install

- Functional plugins MUST default to disabled (`enabled: false`) in shared `config.json` and impose zero startup cost or external process spawns when disabled.
- Enabling a plugin is an explicit user action via desktop Settings › Extensions or `hrp config set <configKey> true`.
- CLI and Skill integration is **strictly optional**:
  - Desktop/mobile UI MUST NOT force CLI/Skill setup during onboarding or nag users.
  - Desktop Settings provides a calm, optional `命令行与索引 Skill（可选）` section under `电脑与中继` alongside subtle contextual links inside `浏览器与文件` and an installed `ai-browser` extension card.

---

## 6. Dynamic Index Skill & Sub-Skill File Contract (`hrp skill`)

`hrp` ships ONE ultra-minimal **dynamic routing index Skill** plus modular on-demand sub-skills managed via `hrp skill show|status|install|sync|uninstall`:

### Directory Layout (Per Opted-In Harness)

Inside `<home>/<harness-root>/skills/hrp/` (`.agents`, `.claude`, `.codex`, `.gemini`):

```text
skills/hrp/
├── SKILL.md                      # Ultra-minimal dynamic routing index (<= 40 lines)
└── reference/
    ├── platform.md               # Platform management (status, devices, spaces, agents, logs)
    ├── plugin-<cli-name>.md      # Per-plugin sub-skill (e.g. plugin-browser.md)
    └── catalog.md                # Auto-generated live plugin & command inventory
```

### Mandatory Rules

1. **Hard index budget**: `SKILL.md` MUST stay **<= 40 lines**. It contains ONLY trigger boundaries, a live intent-to-reference routing table (marking each registered plugin's live `enabled` / `disabled` status), sync hint, and exit codes. Detailed recipes live in `reference/*.md` and behind `hrp plugin <cli-name> skill`.
2. **Strict negative triggers**: Frontmatter `description` and body MUST explicitly forbid activation on general coding, shell commands, file editing, or generic web search; activate ONLY on explicit Atmamis (`atma` / `hrp`) or enabled `hrp plugin` requests.
3. **Never auto-installed**: Installers (`install-host.sh`, `install-host.ps1`), daemon startup, and desktop plugin installs MUST NEVER write into `~/.claude`, `~/.codex`, `~/.agents`, or `~/.gemini` automatically.
4. **Opt-in sync (`hrp skill sync`)**:
   - `hrp skill sync` refreshes `SKILL.md` + `reference/*.md` **ONLY** in harness directories where `hrp/SKILL.md` is ALREADY installed; uninstalled harnesses are strictly skipped.
   - Updating `plugins.*` via `hrp config set|unset|edit` automatically invokes `syncHrpSkill()` (best-effort) so installed index skills reflect live plugin enabled/disabled state without ever auto-installing.
5. **Clean removal (`hrp skill uninstall`)**: Removes `SKILL.md`, all managed `reference/*.md` files, and empty `reference/` + `hrp/` directories cleanly without touching unrelated user files.

---

## 7. Dual-Side Log Correlation (`hrp logs`)

```sh
hrp logs [--side local|relay|both] [--limit 50] [--since 15m] [--kind <prefix>] [--level info|warn|error] [--json|--ai|--human]
```

- Default `--side both`, `--limit 50`, `--since 1h`.
- Correlates and chronologically merges three tagged sources:
  - `desktop`: local Desktop NDJSON log (`~/Library/Logs/dev.crosery.herdrpocket.desktop/herdr-pocket-desktop.log` on macOS; XDG/AppData equivalents on Linux/Windows).
  - `hostd`: local host daemon log (`~/.local/state/atmamis/hostd.log` — or legacy `~/.local/state/herdr-pocket/hostd.log` when already present — plus macOS launchd log when present).
  - `relay`: Relay `/v1/logs` queried via Bearer token from `hostd.json` when configured (degrades cleanly with a non-fatal warning when `--side both` runs offline or unconfigured).
- All entries are redacted before emission so Bearer tokens, `hp_*` / `sk-*` keys, and secret query parameters are never printed.

---

## 8. Security & Human-in-the-Loop Rules

- Never print or export plaintext secrets, tokens, or browser cookie values through CLI stdout/JSON.
- Actions gated by login, 2FA, CAPTCHA, or human approval MUST pause via explicit handoff (`hrp plugin browser handoff --reason "..."`) rather than guessing credentials or bypassing anti-bot checks.
- Stateful resources created by an agent (spaces, tabs, temp files) MUST provide a deterministic cleanup verb (`finish` / `delete`) and never close user-owned tabs.
