# Layer 4 — End-to-End Suites (`tests/e2e/`)

`tests/e2e/` hosts cross-process, packaging, and user-journey end-to-end verification suites that exercise multiple components together (for example: relay + hostd loopback pairing, RPC/stream round-trips, or bundle install/upgrade/rollback flows).

## Existing CI E2E Harnesses (Kept in Place)

The repository already ships Windows CI E2E harnesses under `.github/`. They remain at their existing paths so CI workflows stay unbroken:

- `.github/windows-agents/e2e.ts` (with `.github/windows-agents/fake-agent.mjs`): exercises a local relay, `scripts/install-host.ps1`, pairing, RPC calls (`host.info`, `agents.list`, `terminal.read/send/keys/put/interrupt/kill`, `spaces.list`, `agent.create`, `session.events`), `hc`, and Uniflo against a fake agent.
- `.github/windows-install-test.ps1`: exercises Windows PowerShell 5.1 install from release bundle, logon supervisor startup, in-place junction update, rollback, and service removal.

New cross-platform E2E tests should live here under `tests/e2e/<journey>.test.ts` rather than growing `.github/`.

## Conventions & Safety Rules

1. **Loopback & isolated state only**: bind `127.0.0.1` on ephemeral ports (`0`), create per-test temp directories via `mkdtempSync`, and set `HERDR_POCKET_UPDATE_CHECK=0`.
2. **Never touch real agents or user state**: never read `~/.config/herdr-pocket/hostd.json`, never attach to a user's running daemon, and never send keys or text to real agents. Always use fake/stub agent processes.
3. **Deterministic teardown**: register cleanup hooks (`t.after(...)` / `try ... finally`) to kill child processes, close sockets, and delete temp directories even on failure.
4. **Poll with explicit timeouts, never blind sleeps**: wait on readiness signals (stdout marker, HTTP health probe, WS snapshot) with bounded deadlines and diagnostic output on timeout.
5. **Sanitized fixtures only**: use example hosts (`pocket.example.com`), loopback URLs (`http://127.0.0.1:<port>`), and synthetic tokens generated per test run.

## Onboarding Template

```ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("e2e: <journey description>", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "hp-e2e-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Start loopback services with isolated storage in workDir and HERDR_POCKET_UPDATE_CHECK=0.
  // 2. Drive the public wire/HTTP/CLI contract against a fake agent or stub transport.
  // 3. Assert observable state transitions with exact values.
  assert.ok(workDir.length > 0);
});
```

Run E2E suites directly with:

```sh
node --test tests/e2e/*.test.ts
```
