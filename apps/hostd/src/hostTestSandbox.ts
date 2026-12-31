import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface HostTestSandboxConfig {
  /** True when running inside `node --test` without an explicit opt-out. */
  active: boolean;
  /** Isolated temp `restoreStatePath` allocated when tests omit `opts.restoreStatePath`. */
  restoreStatePath?: string;
  /** Disables default production `127.0.0.1:7311` Uniflo network calls when tests omit `UNIFLO_URL`. */
  sandboxDefaultUniflo: boolean;
  /** Disables default production `hc` live socket discovery when tests omit `HERDR_SOCKET`. */
  sandboxDefaultHc: boolean;
  /** Cleans up any ephemeral temp directory allocated for this Host instance. */
  cleanup: () => void;
}

export interface HostTestSandboxInput {
  restoreStatePath?: string;
  unifloUrl?: string;
  hcSocket?: string;
  allowRealLocalServices?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Enforces deterministic local-service isolation whenever `new Host(...)` runs under `node --test`
 * (`NODE_TEST_CONTEXT`). Prevents unit tests from opening live TCP connections to production
 * `127.0.0.1:7311` Uniflo or mutating `~/.config/herdr-pocket/agent-restore.json`, while keeping
 * tests that explicitly inject `restoreStatePath`, `unifloUrl`, `hcSocket`, `UNIFLO_URL`, or
 * post-construction `host.uniflo` / `host.hc` stubs 100% compatible.
 */
export function createHostTestSandbox(input: HostTestSandboxInput): HostTestSandboxConfig {
  const env = input.env ?? process.env;
  const inNodeTest = Boolean(env.NODE_TEST_CONTEXT);
  if (!inNodeTest || input.allowRealLocalServices === true) {
    return {
      active: false,
      restoreStatePath: input.restoreStatePath,
      sandboxDefaultUniflo: false,
      sandboxDefaultHc: false,
      cleanup: () => {},
    };
  }

  let tempDir: string | null = null;
  let restoreStatePath = input.restoreStatePath;
  if (!restoreStatePath) {
    tempDir = mkdtempSync(join(tmpdir(), "hp-host-sandbox-"));
    restoreStatePath = join(tempDir, "agent-restore.json");
  }

  const hasExplicitUniflo = Boolean(input.unifloUrl || env.UNIFLO_URL?.trim());
  const hasExplicitHc = Boolean(input.hcSocket || env.HERDR_SOCKET?.trim());

  let cleaned = false;
  return {
    active: true,
    restoreStatePath,
    sandboxDefaultUniflo: !hasExplicitUniflo,
    sandboxDefaultHc: !hasExplicitHc,
    cleanup: () => {
      if (cleaned || !tempDir) return;
      cleaned = true;
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    },
  };
}

/** Computes whether default live probes for hc/herdr/uniflo should be skipped under the test sandbox. */
export function resolveSandboxProbeSkips<THc extends { available: unknown }, THerdr extends { available: unknown }, TUniflo extends { available: unknown }>(
  sandbox: HostTestSandboxConfig,
  cur: { hc: THc; herdr: THerdr; uniflo: TUniflo },
  defaults: { hc: THc; herdr: THerdr; uniflo: TUniflo },
  protoAvailable: { hc: unknown; herdr: unknown; uniflo: unknown },
): { skipHc: boolean; skipHerdr: boolean; skipUniflo: boolean } {
  return {
    skipHc: sandbox.sandboxDefaultHc && cur.hc === defaults.hc && cur.hc.available === protoAvailable.hc,
    skipHerdr: sandbox.sandboxDefaultHc && cur.herdr === defaults.herdr && cur.herdr.available === protoAvailable.herdr,
    skipUniflo: sandbox.sandboxDefaultUniflo && cur.uniflo === defaults.uniflo && cur.uniflo.available === protoAvailable.uniflo,
  };
}
