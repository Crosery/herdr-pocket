# Herdr Pocket Functional Plugin CLI Specification

This specification defines the unified CLI, output, discovery, and Agent Skill contract for every functional plugin in Herdr Pocket (`hrp`, compatibility alias `herdr-pocket`).

---

## 1. Command Namespace

All functional plugins live under the unified `hrp plugin` namespace:

```sh
hrp plugin list [--json | --ai | --human]
hrp plugin <cli-name> <verb> [args...] [flags...]
```

- **Plugin ID vs CLI name**: Each plugin has a stable kebab-case `id` (e.g. `ai-browser`) and a concise `cliName` (e.g. `browser`), invoked as `hrp plugin browser <verb>`.
- **Required standard verbs**:
  - `status` — fast, read-only health and active state summary (must work even when disabled).
  - `doctor` — environment/runtime diagnostics with actionable next steps.
  - `skill` — on-demand concise operating guide for AI agents (never loaded into global prompts by default).
  - `--help` / `-h` — concise command and subcommand usage.
- **Top-level aliases**: Reserved strictly for first-party core plugins (e.g. `hrp browser` / `herdr-pocket browser` aliases `hrp plugin browser`). Third-party plugins MUST stay scoped under `hrp plugin <cli-name>`.
- **Unknown plugin error**: `hrp plugin <unknown>` exits with code `2` and lists registered `hrp plugin <cli-name>` prefixes plus `hrp plugin list`.

---

## 2. Tri-Mode Output Contract

Every plugin command MUST support three output modes via flags (`--json`, `--ai`, `--human`) or `HRP_OUTPUT`:

| Mode | Trigger | Format |
|------|---------|--------|
| `json` | `--json` or `HRP_OUTPUT=json` | Strict JSON envelope (see below); zero non-JSON lines on stdout. |
| `ai` | `--ai`, `HRP_OUTPUT=ai`, or automatic when `!stdout.isTTY`, pipe, `NO_COLOR`, or `TERM=dumb` | Concise, low-token Markdown tables or aligned `key value` lines; zero ANSI escapes; zero filler prose. |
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
- `hrp capabilities [--json]` returns the complete self-describing command tree (core, management, plugins, skill metadata, output modes, exit codes) so AI agents can discover capabilities in one call.

---

## 5. Zero-Dependency Default & Optional Install

- Functional plugins MUST default to disabled (`enabled: false`) in shared `config.json` and impose zero startup cost or external process spawns when disabled.
- Enabling a plugin is an explicit user action via desktop Settings › Extensions or `hrp config set <configKey> true`.
- CLI and Skill integration is **strictly optional**:
  - Desktop/mobile UI MUST NOT push or mandate CLI/Skill setup in top-level Settings.
  - Only after a user installs a CLI-capable plugin (such as `ai-browser`) may its installed card offer a subtle, dismissible opt-in helper showing copyable `hrp plugin <name>` and `hrp skill install` commands.

---

## 6. Minimal Agent Skill Boundary

`hrp` ships an opt-in, ultra-minimal `SKILL.md` managed via `hrp skill show|status|install|uninstall`:

1. **Hard size budget**: `SKILL.md` MUST stay **<= 40 lines**. Detailed plugin recipes live on demand behind `hrp plugin <cli-name> skill`, never in the global skill file.
2. **Strict negative triggers**: Frontmatter `description` and body MUST explicitly forbid activation on general coding, shell commands, file editing, or generic web search; activate ONLY on explicit Herdr Pocket (`hrp`) or `hrp plugin <cli-name>` requests.
3. **Never auto-installed**: Installers (`install-host.sh`, `install-host.ps1`), daemon startup, and desktop plugin installs MUST NEVER write into `~/.claude`, `~/.codex`, `~/.agents`, or `~/.gemini` automatically. Only an explicit `hrp skill install [--harness claude|codex|agents|gemini|all]` writes `SKILL.md`, and `hrp skill uninstall` removes it cleanly.

---

## 7. Security & Human-in-the-Loop Rules

- Never print or export plaintext secrets, tokens, or browser cookie values through CLI stdout/JSON.
- Actions gated by login, 2FA, CAPTCHA, or human approval MUST pause via explicit handoff (`hrp plugin browser handoff --reason "..."`) rather than guessing credentials or bypassing anti-bot checks.
- Stateful resources created by an agent (spaces, tabs, temp files) MUST provide a deterministic cleanup verb (`finish` / `delete`) and never close user-owned tabs.
