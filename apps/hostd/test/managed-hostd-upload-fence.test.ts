import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Host } from "../src/host.ts";

const agent = "fixture/hc:upload";
const bytes = Buffer.from("fixture upload");
const file = { name: "file.txt", mime: "text/plain", data: bytes.toString("base64") };

function makeHost(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "upload-fence-"));
  const host = new Host({
    config: { deviceId: "fixture", server: "https://pocket.example.com", token: "fixture", name: "fixture" },
    directBootstrapPath: null,
    autoStartUniflo: false,
    autoUpgrade: false,
    log() {},
  });
  host.filesDir = join(dir, "files");
  host.agents = [
    {
      key: agent,
      deviceId: "fixture",
      source: "hc",
      localId: "upload",
      name: "fixture",
      harness: "claude",
      isShell: false,
      cwd: dir,
      status: "idle",
      updatedAt: 1,
    },
  ];
  t.after(() => {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return host;
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

async function startChunk(host: Host) {
  const { uploadId } = await host.callLocal("terminal.putBegin", { agent, name: file.name, totalBytes: bytes.length });
  await host.callLocal("terminal.putChunk", { uploadId, index: 0, data: file.data });
  return uploadId;
}

for (const route of ["single", "chunked"] as const) {
  for (const outcome of ["success", "fallback", "error"] as const) {
    test(`upgrade waits for every ${route} upload through ${outcome} and cleanup`, async (t) => {
      const host = makeHost(t);
      const entered = latch(),
        release = latch(),
        last = latch();
      const count = 32;
      let waiting = 0;
      if (outcome === "error") writeFileSync(host.filesDir, "cannot be used as a directory");
      host.hc.put = async (_id, path) => {
        assert.deepEqual(readFileSync(path), bytes);
        if (++waiting === count) entered.open();
        await (path.endsWith("last.txt") ? last.wait : release.wait);
        if (outcome !== "success") throw new Error("at most 8 MB per put");
        return path;
      };
      const run = async (name: string) => {
        if (route === "single")
          return (await host.callLocal("terminal.put", { agent, files: [{ ...file, name }] })).paths[0]!;
        const { uploadId } = await host.callLocal("terminal.putBegin", { agent, name, totalBytes: bytes.length });
        await host.callLocal("terminal.putChunk", { uploadId, index: 0, data: file.data });
        return (await host.callLocal("terminal.putFinish", { uploadId })).path;
      };
      const batch = Promise.allSettled(Array.from({ length: count - 1 }, (_, i) => run(`upload-${i}.txt`)));
      const tail = Promise.allSettled([run("last.txt")]);
      try {
        await entered.wait;
        const reads = await Promise.all(Array.from({ length: 64 }, () => host.upgradeHealth()));
        assert.ok(reads.every((x) => x.busy));
        release.open();
        const done = await batch;
        assert.equal((await host.upgradeHealth()).busy, true, "a slower finalizer is still active");
        last.open();
        for (const result of [...done, ...(await tail)]) {
          assert.equal(result.status, outcome === "error" ? "rejected" : "fulfilled");
          if (outcome === "fallback" && result.status === "fulfilled")
            assert.deepEqual(readFileSync(result.value), bytes);
        }
        assert.equal((await host.upgradeHealth()).busy, false);
      } finally {
        release.open();
        last.open();
        await Promise.all([batch, tail]);
      }
    });
  }
}

test("opening, aborting and rejecting an upload leave no gap or leaked busy state", async (t) => {
  const host = makeHost(t);
  const opening = startChunk(host);
  const whileOpening = await host.upgradeHealth();
  const uploadId = await opening;
  assert.equal(whileOpening.busy, true);
  assert.equal((await host.upgradeHealth()).busy, true);
  await host.callLocal("terminal.putAbort", { uploadId });
  await assert.rejects(host.callLocal("terminal.putFinish", { uploadId }));
  await assert.rejects(host.callLocal("terminal.put", { agent, files: [] }));
  assert.equal((await host.upgradeHealth()).busy, false);
});
