import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { OsCaptureDriver, type CaptureExecResult } from "../src/portal/osCapture.ts";

const result = (text: string, code = 0) => ({ code, stdout: Buffer.from(text), stderr: "" });
const geometry = (id: string) => `WINDOW=${id}\nX=-20\nY=15\nWIDTH=800\nHEIGHT=480\nSCREEN=0\n`;
const bounds = { x: -20, y: 15, width: 800, height: 480 };
const title = (id: string) => id === "2" ? "" : `窗口 ${id}\n123\nWINDOW=5\nX=-999\nWIDTH=10`;

function fixture(t: TestContext, ids: string[], batch: (id: string) => CaptureExecResult, pid = result("77\n")) {
  const calls: { args: string[]; timeout?: number }[] = [];
  const driver = new OsCaptureDriver({
    platform: "linux",
    env: { DISPLAY: ":1", XAUTHORITY: "/fixture/auth" },
    hasCmd: (cmd) => cmd === "xdotool",
    readDir: () => [],
    pathExists: () => false,
    execBin: async (cmd, args, timeout) => {
      assert.equal(cmd, "xdotool");
      calls.push({ args, timeout });
      if (args[0] === "search") return result(ids.join("\n"));
      const id = args.at(-1)!;
      if (args.length > 3) return batch(id);
      if (args[0] === "getwindowgeometry") return result(geometry(id));
      if (args[0] === "getwindowname") return result(`${title(id)}\n`);
      if (args[0] === "getwindowpid") return pid;
      throw new Error("unexpected command");
    },
  });
  t.after(() => driver.dispose());
  return { driver, calls };
}

test("X11 fallback coalesces 1024 requests and reads at most 30 windows in search order, one process per window", async (t) => {
  const ids = Array.from({ length: 40 }, (_, i) => String(i + 1));
  const { driver, calls } = fixture(t, ids, id => result(`77\n${geometry(id)}${title(id)}\n`));
  const reads = await Promise.all(Array.from({ length: 1024 }, () => driver.listWindows()));
  assert.ok(reads.every(list => list === reads[0]));
  const windows = reads[0]!.slice(1);
  assert.equal(windows.length, 30);
  for (const [i, item] of windows.entries()) {
    const id = ids[i]!;
    const hex = `0x${Number(id).toString(16)}`;
    assert.deepEqual(item, { id: hex, appName: "X11", title: title(id) || hex, pid: 77, bounds });
  }
  assert.equal(calls.length, 31);
  assert.equal(calls[0]!.timeout, 3000);
  for (const [i, call] of calls.slice(1).entries()) {
    const id = ids[i]!;
    assert.deepEqual(call.args, ["getwindowpid", id, "getwindowgeometry", "--shell", id, "getwindowname", id]);
    assert.equal(call.timeout, 1200);
  }
});

test("X11 malformed batches, missing PIDs and older helpers fall back to independent queries within the existing budget", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const invalid of [result("", 1), result(""), result(`${geometry("1")}55\n`), result(`88\n${geometry("3")}wrong\n`)]) {
    const { driver, calls } = fixture(t, ["1"], () => {
      now += 170;
      return invalid;
    }, result("", invalid.code));
    const list = await driver.listWindows();
    assert.deepEqual(list.slice(1), [{ id: "0x1", appName: "X11", title: title("1"), bounds }]);
    assert.deepEqual(calls.slice(2), [
      { args: ["getwindowgeometry", "--shell", "1"], timeout: 1030 },
      { args: ["getwindowname", "1"], timeout: 1030 },
      { args: ["getwindowpid", "1"], timeout: 1030 },
    ]);
  }
});

test("X11 exhausted per-window deadlines do not start a second timeout or suppress subsequent windows", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { driver, calls } = fixture(t, ["1", "2"], id => {
    if (id === "2") return result(`77\n${geometry(id)}\n`);
    now += 1200;
    return result(`77\n${geometry(id)}partial`, -1);
  });
  const list = await driver.listWindows();
  assert.deepEqual(list.slice(1), [{ id: "0x2", appName: "X11", title: "0x2", pid: 77, bounds }]);
  assert.equal(calls.filter(call => call.args.at(-1) === "1").length, 1);
});
