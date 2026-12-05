# v0.3.3 Permanent Regression Ledger — Orca-Grade Accurate Port Detection & Attribution

## Scope

Cross-package permanent regression tests protecting Workstream C (fixing false port attribution such as external `:4173 栖枝` leaking onto `/private/tmp/test_analy`):

- **B-330-C1 (4-Tier Ownership Attribution & Hard Vetoes in `apps/hostd/src/ports.ts`)**:
  - **Tier 1 (`pidToAgent`)**: direct PPID process-tree lineage preserves exact `AgentListeningPort` shape (omitting optional `source`).
  - **Tier 2 (Env Provenance + Hard Veto)**: matches `HC_TERMINAL_ID` / `HERDR_TERMINAL_ID` / `HERDR_TERMINAL` / `HC_TERMINAL` / `HERDR_PANE` 1:1 across reparented sub-PTYs; hard-vetoes closed/dead Herdr terminal IDs and foreign terminal/IDE env markers (`ITERM_SESSION_ID`, `TERM_SESSION_ID`, `VSCODE_PID`, `VSCODE_IPC_HOOK*`, `KITTY_WINDOW_ID`, `WEZTERM_PANE`, `ALACRITTY_SOCKET`, `GHOSTTY_RESOURCES_DIR`, `ORCA_*`, non-Herdr `__CFBundleIdentifier`); extracts allowlisted marker keys only without retaining secrets.
  - **Tier 3 (Controlling TTY / PGID + Foreign-TTY Hard Veto)**: matches unique live agent TTY/PGID; hard-vetoes any listener holding a foreign controlling TTY.
  - **Tier 4 (Strictly Fenced Orphan-Daemon CWD Fallback)**: requires true detached/orphan lineage (`ppid <= 1` or same-binary master/worker without live shell/terminal/IDE/cross-binary parents), canonical `realpath` (`/tmp` vs `/private/tmp`), verified `isProjectRoot` for **both** exact and subpath matches, exclusion of scratch/temp paths (`/private/tmp/test_analy`, `/tmp/*`, `/var/folders/*`, `*/tmp` without `.git`), zero multi-agent fanout (`owners.length === 1`), and 5s start-time guard against pre-existing daemons.
- **B-330-C2 (Full-Roster Disambiguation & Cache Hygiene in `apps/hostd/src/host.ts`)**:
  - `agent.ports` `list` and `stop` pass full `this.agents` (via `allAgents` on `stopAgentListeningPort`), update `agentPortsSig`, and publish changes.
  - Dead agent keys are pruned from `agentPortsByKey`, `terminalPidSig()` tracks `t.foreground?.cwd`, and `refreshListeningPorts()` uses `portsRefreshQueued` trailing refresh instead of dropping concurrent updates.
- **B-330-C3 (Desktop Popover Provenance Tag & Protocol Contract)**:
  - `AgentListeningPort` declares optional `source?: "cwd"` (omitted for direct matches).
  - `AgentPortsPopover.tsx` and `InstanceRuntimePopover.tsx` render a subtle muted `项目进程` badge exclusively when `p.source === "cwd"` using CSS design tokens with zero emojis and zero hardcoded `#fff`/`#000`.
- **B-330-C4 (Orca-Grade OS Scanners & Safe HTTP Probing)**:
  - macOS non-blocking `lsof -O -b -w -nP -iTCP -sTCP:LISTEN -F pcnd` & `-d cwd -Fn` with exit-1 partial-stdout validators, darwin `netstat` fallback, and exponential timeout cooldown (`30s -> 300s`).
  - Linux `/proc/net/tcp{,6}` + `/proc/<pid>/{fd,comm,cwd,environ}` zero-subprocess fast path.
  - Safe loopback-only HTTP probing skipping DB/RPC ports (`5432, 3306, 6379, 27017, 9092, 5672, 11211, 2379, 50051`), enforcing `Connection: close` and same-origin-only redirects (max 3 hops), and bounded 256-entry `probeCache` keyed by `pid:socketId:host:port` with vanished-PID pruning.
