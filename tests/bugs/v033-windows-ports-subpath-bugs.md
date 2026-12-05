# Bug Ledger: v0.3.3 Windows CWD Subpath & Realpath Root Attribution

- **Bug ID**: `B-330-WIN-PORTS-01`
- **Discovered**: Windows CI (`Windows computer`) on `v0.3.3` release verification
- **Root Cause**:
  1. `defaultRealpath` in `apps/hostd/src/ports.ts` walked all the way up to filesystem root `/` and called `realpathSync("/")`, which on Windows resolves `/` to `D:\` and rewrites non-existent POSIX paths (and synthetic test fixtures) into `D:\...`.
  2. Tier 4 CWD subpath matching checked `lcwd.startsWith(`${item.cwd}/`)` only, missing Windows `\` path separators (`C:\work\demo-repo\apps\console` vs `C:\work\demo-repo`) and causing `hasGitBoundaryBetween` to rely on OS-specific `path.dirname`.
  3. `listLinuxProcCwds` read Windows NTFS symlink targets (`D:\work\linux-repo`) verbatim during cross-platform `/proc` tests without normalizing back to Linux POSIX `/proc/<pid>/cwd` semantics on `win32`.
- **Fix**:
  - Stop `defaultRealpath` ancestor walk before filesystem root (`/` or `X:\`).
  - Match both `/` and `\` separators for Tier 4 subpath checks and use separator-agnostic `parentDirPath` in `hasGitBoundaryBetween`.
  - Normalize `win32` readlink drive/backslash targets in `listLinuxProcCwds` back to POSIX paths.
- **Verification**: `tests/bugs/v033-windows-ports-subpath-bugs.test.ts` + `apps/hostd/test/ports.test.ts` + `apps/hostd/test/ports-orca-attribution.test.ts` across Linux, macOS, and Windows CI.
