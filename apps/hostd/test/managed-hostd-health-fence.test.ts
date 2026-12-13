import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setLink } from "@herdr-pocket/update";
import { armWatchdog, readWatchdog, runWatchdog } from "../src/hostdWatchdog.ts";

const original = {
  ok: true,
  deviceId: "host",
  release: "releases/1.0.0",
  version: "1.0.0",
  pid: 101,
  relayReady: true,
  busy: false,
};
const next = { ...original, release: "releases/1.1.0", version: "1.1.0", pid: 102 };
for (const recovery of [false, true]) {
  for (const event of ["relay", "rpc", "device", "pid", "version", "directory", "ok", "stable"]) {
    test(`a ${
      recovery ? "recovery" : "forward"
    } health confirmation re-reads the same instance after manager lookup (${event})`, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "health-proof-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      for (const s of [original, next]) {
        mkdirSync(join(root, s.release), { recursive: true });
        writeFileSync(join(root, s.release, "package.json"), JSON.stringify({ version: s.version }));
      }
      setLink(root, "current", original.release);
      const ticket = await armWatchdog(
        root,
        { current: original.release, next: next.release, from: original.version, to: next.version },
        original,
        { launch: async (_, ready) => ready() },
      );
      setLink(root, "previous", original.release);
      setLink(root, "current", next.release);
      let time = 0,
        live = { ...original },
        rpc = true,
        injected = false,
        starts = 0;
      const result = await runWatchdog(root, ticket, {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
        restart: async (startOnly) => {
          if (startOnly) return;
          live = ++starts === 1 ? { ...next, relayReady: !recovery } : { ...original, pid: 103 };
        },
        probe: async () => {
          if (!rpc) throw Error("rpc lost");
          return { ...live };
        },
        owned: async (pid) => {
          if (!injected && pid === (recovery ? 103 : 102)) {
            injected = true;
            await Promise.resolve();
            if (event === "relay") live.relayReady = false;
            if (event === "rpc") rpc = false;
            if (event === "device") live.deviceId = "different";
            if (event === "pid") live.pid = 105;
            if (event === "version") live.version = "9.0.0";
            if (event === "directory") live.release += "+copy";
            if (event === "ok") live.ok = false;
            return true;
          }
          return pid === live.pid && pid !== 105;
        },
      });
      assert.equal(injected, true);
      assert.equal(readWatchdog(root)?.status, result);
      const success = recovery ? "rolled_back" : "healthy";
      assert.equal(result === success, event === "stable");
    });
  }
}
