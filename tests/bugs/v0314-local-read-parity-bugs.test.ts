/**
 * Permanent regression test for v0.3.14 Windows E2E parity:
 * - `hrp agents read <local-device>/<agent>` (terminal view) still points to `hc read` ("that is this computer")
 *   while `hrp agents send <local-device>/<agent> <text>` works seamlessly on the local computer with auto-steer.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent } from "@herdr-pocket/protocol";
import { Host } from "../../apps/hostd/src/host.ts";
import { controlAddress } from "../../apps/hostd/src/platform.ts";
import { lineSplitter } from "../../apps/hostd/src/util.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = join(REPO_ROOT, "apps/hostd/src/cli.ts");

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "HERDR_POCKET_HOME",
    "HERDR_POCKET_AGENT_KEY",
    "HERDR_AGENT_KEY",
    "HERDR_POCKET_TERMINAL",
    "HC_TERMINAL_ID",
    "HC_TERMINAL",
    "HERDR_TERMINAL_ID",
    "HERDR_TERMINAL",
    "HERDR_PANE",
  ]) {
    delete cleanEnv[key];
  }
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [CLI_PATH, ...args], { cwd: REPO_ROOT, env: { ...cleanEnv, ...env }, timeout: 15_000 }, (err, stdout, stderr) => {
      const code =
        err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
          ? ((err as NodeJS.ErrnoException & { code?: number }).code as number)
          : err
            ? 1
            : 0;
      resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

test("hrp agents read points to hc for local computer while hrp agents send succeeds locally", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "hrp-v0314-local-read-"));
  const sockPath = controlAddress(tmpDir);
  writeFileSync(
    join(tmpDir, "hostd.json"),
    JSON.stringify({ deviceId: "win-ci", name: "win-ci", token: "fixture", server: "http://localhost:9" }),
  );
  const host = new Host({
    config: { deviceId: "win-ci", name: "win-ci", token: "fixture", server: "http://localhost:9" },
    readOnly: false,
    autoStartUniflo: false,
    peerSteerSettleMs: 0,
    log: () => {},
  });

  const agent: Agent = {
    deviceId: "win-ci",
    key: "win-ci/hc:t1",
    localId: "t1",
    source: "hc",
    harness: "antigravity",
    status: "idle",
    isShell: false,
    updatedAt: 0,
    programPid: 3001,
  };
  host.agents = [agent];
  host.devices.set("win-ci", { id: "win-ci", name: "win-ci", kind: "host", online: true });
  host.hc.terminals.set("t1", { address: "t1", foreground: { pid: 3001, name: "agy" }, status: { state: "idle", app: "antigravity" } } as never);
  const sent: string[] = [];
  host.hc.send = async (_id, text) => {
    sent.push(text);
  };
  host.collect = () => host.agents;

  const server = createServer((sock) => {
    sock.on(
      "data",
      lineSplitter(async (line) => {
        const req = JSON.parse(line);
        try {
          if (req.op === "state") {
            sock.end(
              `${JSON.stringify({
                ok: true,
                deviceId: host.deviceId,
                connected: true,
                sources: ["hc"],
                local: host.agents.length,
                devices: [...host.devices.values()],
                agents: host.stateAgents(),
              })}\n`,
            );
          } else if (req.op === "call") {
            const result = await host.call(req.to, req.method, req.params);
            sock.end(`${JSON.stringify({ ok: true, result })}\n`);
          }
        } catch (e) {
          sock.end(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
        }
      }),
    );
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(sockPath, r));

  try {
    const readRes = await runCli(["read", "win-ci/t1"], { HERDR_POCKET_HOME: tmpDir });
    assert.notEqual(readRes.code, 0, "local terminal read must point to hc read");
    assert.match(readRes.stdout + readRes.stderr, /that is this computer/);

    const sendRes = await runCli(["agents", "send", "--json", "win-ci/t1", "hello", "local"], { HERDR_POCKET_HOME: tmpDir });
    assert.equal(sendRes.code, 0, `local agents send must succeed: ${sendRes.stderr}`);
    for (let i = 0; i < 20 && sent.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(sent, ["hello local"]);
  } finally {
    server.close();
    host.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
