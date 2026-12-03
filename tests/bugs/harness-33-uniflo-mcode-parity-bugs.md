# All-33 Uniflo Harness & `mcode` (MiniMax Code) Parity Ledger

## Scope
Tracks end-to-end regressions for full Uniflo harness parity across all 33 harnesses — with `mcode` (MiniMax Code) and `mimo` (MiMo Code) as primary motivating failures — spanning process/argv detection, Uniflo session matching, icons (Desktop `.webp` + Mobile `.webp`/`SVG`), live status & usage/context telemetry, terminal↔ChatUI switching, slash commands, launchers, session resume, and universal Ask/Permission flows.

## Recorded Cases
- `B-HAR-01`: `mcode`, `.mcode-launcher`, and interpreter-wrapped `node .../lib/node_modules/@minimax-ai/code/cli.js` (even when `node` resides inside `~/.hermes/node/bin/node`) must resolve to canonical `minimax` — never `hermes`, `node`, or `unknown`.
- `B-HAR-02`: All 33 Uniflo harness IDs and their CLI aliases (`mcode`, `mimo`, `agy`, `droid`, `cursor-agent`, `qodercli`, `kimi-code`, `kiro-cli`, `kilocode`, `roo-code`, `oh-my-pi`, `cbc`, etc.) must resolve to real non-`unknown` icons on both Desktop (`public/assets/vendors/*.webp`) and Mobile (`assets/vendors/*.webp` + `HARNESS_GLYPHS`), plus launchers, fallback resume, slash commands, thinking defaults, and voice lookup.
- `B-HAR-03`: Harnesses without a native `hc` status hook (`t.status == null`) must still publish `programPid` for recognized agent harnesses (never for shells or ordinary shell commands) and surface live Uniflo `work` status as `working`, while preserving native `hc` status precedence when `t.status` exists.
- `B-HAR-04`: Universal Ask/Question/Permission handling must cover all 33 harnesses (arrow-key TUI navigation, `AskUserQuestion`/`ask_user_question`/`ask`/`ask_followup_question`/`omp:ask` HTML form payloads, and structured result matching).
- `B-HAR-05`: Cross-harness rendering, synthetic noise filtering (`[desktop-send]`), tool categorization (`exec_command`/`ops_bash`/`mcp_browser`/`task_output`/`todowrite`/`readfile`/`writefile`), and fallback context limits (`MiniMax-M3` 1M, `deepseek-v4` 1M, `mimo`/`kimi`/`qwen3`/`grok`) must stay aligned across hostd, Desktop, and Mobile.
