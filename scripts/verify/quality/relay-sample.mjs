// The stopwatch is in a separate process from the server. Measure the
// authenticated SQLite-backed inventory read through the final response byte.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { REPO_ROOT, isDirectRun } from "../lib.mjs";
import { LOOPBACK } from "../scorecard/chromeHarness.mjs";
import { BENCHMARK_SUITE_TIMEOUT_MS } from "../benchmarkProbes.mjs";

export const READS = 100; // nearest-rank P99 with a distinct maximum
if (isDirectRun(import.meta.url)) {
  const { Relay } = await import("../../../apps/relay/src/server.ts");
  const relay = new Relay({
    dbPath: ":memory:", adminToken: randomUUID(), log() {},
    releasePollIntervalMs: 0, autoSyncUiBundles: false, pluginModelSyncIntervalMs: 0,
  });
  const viewer = relay.store.createDevice({ name: randomUUID(), kind: "viewer" });
  const port = await relay.listen(0, LOOPBACK);
  process.on("disconnect", async () => { await relay.close(); });
  process.send({ port, id: viewer.device.id, token: viewer.token });
}

export async function measureRelay() {
  const child = fork(new URL(import.meta.url), [], {
    cwd: REPO_ROOT, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const signal = AbortSignal.timeout(BENCHMARK_SUITE_TIMEOUT_MS);
  const done = once(child, "exit");
  const samples = [];
  const started = performance.now();
  try {
    const [{ port, id, token }] = await Promise.race([
      once(child, "message", { signal }), done.then(() => { throw new Error("Relay exited before startup"); }),
    ]);
    const endpoint = "http://" + LOOPBACK + ":" + port + "/v1/devices";
    const read = async () => {
      const start = performance.now();
      const res = await fetch(endpoint, { headers: { authorization: "Bearer " + token }, signal, redirect: "error" });
      const { devices } = await res.json();
      if (res.status !== 200 || !devices.some(d => d.id === id)) throw new Error("Wrong inventory");
      return performance.now() - start;
    };
    const coldMs = await read();
    for (let i = 0; i < READS; i++) samples.push(await read());
    return { ok: true, coldMs, samples, durationMs: performance.now() - started };
  } catch {
    return { ok: false, samples, durationMs: performance.now() - started };
  } finally {
    if (child.connected) child.disconnect();
    if (child.exitCode === null) child.kill();
    await done;
  }
}
