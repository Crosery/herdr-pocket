# v0.3.14 Local Read Parity Regression Ledger

- **Bug**: Removing the local-device guard in `apps/hostd/src/cli.ts` `talk()` also bypassed the documented `hrp read <local>/<agent>` terminal-view redirect to `hc read`, failing `.github/windows-agents/e2e.ts:289`.
- **Fix**: Scoped the local terminal-view redirect strictly to `cmd === "read"`, preserving local `hrp agents send`, `keys`, `stop`, `tell`, and `--view thread` directly via `Host.callLocal`.
