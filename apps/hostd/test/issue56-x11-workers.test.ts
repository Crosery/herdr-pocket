import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { OsCaptureDriver } from "../src/portal/osCapture.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const screen = "screen:0";
const video = { fps: 30, quality: 72, showCursor: false, maxWidth: 600, skipBase64: true };
const move = { type: "pointer", action: "move", nx: 0.25, ny: 0.5 } as const;
const click = { ...move, action: "click" } as const;

// One SOF0 plus a marker-like comment and payload to exercise length-based framing.
function jpeg(id: number) {
  return Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xfe,
    0,
    6,
    0xff,
    0xd9,
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    11,
    8,
    1,
    144,
    2,
    88,
    1,
    1,
    17,
    0,
    0xff,
    0xda,
    0,
    8,
    1,
    1,
    0,
    0,
    63,
    0,
    id,
    0xff,
    0xd9,
  ]);
}
function packet(id: number) {
  const bytes = jpeg(id);
  return Buffer.concat([
    Buffer.from(`--ffmpeg\r\nContent-type: image/jpeg\r\nContent-length: ${bytes.length}\r\n\r\n`),
    bytes,
    Buffer.from("\r\n"),
  ]);
}
class Process extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  writes: string[] = [];
  killed = false;
  hold = false;
  constructor() {
    super();
    this.stdin.on("data", (data) => {
      this.writes.push(data.toString());
      if (!this.hold) queueMicrotask(() => this.stdout.write("720 480\n"));
    });
  }
  kill() {
    this.killed = true;
    return true;
  }
}
function harness(t: TestContext, hold = false) {
  const env: NodeJS.ProcessEnv = { DISPLAY: ":7", XAUTHORITY: "/fixture/auth" };
  const children: Array<{ child: Process; cmd: string; args: string[]; display?: string }> = [];
  const execs: Array<{ cmd: string; args: string[] }> = [];
  const driver = new OsCaptureDriver({
    platform: "linux",
    env,
    hasCmd: (cmd) => ["xdotool", "ffmpeg", "maim", "wmctrl"].includes(cmd),
    readDir: () => [],
    pathExists: () => false,
    execBin: async (cmd, args) => {
      if (cmd === "wmctrl")
        return { code: 0, stdout: Buffer.from("0x12 0 99 10 20 200 100 app.name fixture App\n"), stderr: "" };
      if (cmd === "xdotool" && args[0] === "getdisplaygeometry")
        return { code: 0, stdout: Buffer.from("720 480\n"), stderr: "" };
      execs.push({ cmd, args });
      return { code: 0, stdout: jpeg(9), stderr: "" };
    },
    spawnX11(cmd, args, session) {
      const child = new Process();
      child.hold = hold;
      children.push({ child, cmd, args, display: session.DISPLAY });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  t.after(() => driver.dispose());
  return { driver, children, execs, env };
}

test("X11 coalesces a cold burst and keeps only the latest complete JPEG, including split and joined packets", async (t) => {
  const { driver, children, execs } = harness(t);
  const reads = Promise.all(Array.from({ length: 1024 }, () => driver.captureWindow(screen, video)));
  await turn();
  assert.equal(children.length, 1);
  const { cmd, args, child } = children[0]!;
  assert.equal(cmd, "ffmpeg");
  assert.ok(args.includes("x11grab") && args.includes("mpjpeg") && !args.includes("-frames:v"));
  assert.equal(args[args.indexOf("-draw_mouse") + 1], "0");
  assert.ok(args.some((v) => v.includes("600")));
  for (const byte of packet(1)) child.stdout.write(Buffer.of(byte));
  const frames = await reads;
  assert.ok(frames.every((f) => f?.rawBytes?.equals(jpeg(1)) && !f.data && f.width === 600 && f.height === 400));
  const seq = frames[0]!.nativeSeq;
  assert.ok(seq);
  const repeated = await driver.captureWindow(screen, { ...video, sinceNativeSeq: seq });
  assert.ok(repeated?.unchanged && !repeated.rawBytes);
  child.stdout.write(Buffer.concat([packet(2), packet(3), packet(4).subarray(0, 12)]));
  const next = await driver.captureWindow(screen, { ...video, skipBase64: false, sinceNativeSeq: seq });
  assert.equal(next?.data, jpeg(3).toString("base64"));
  assert.notEqual(next?.nativeSeq, seq);
  child.stdout.write(packet(4).subarray(12));
  const last = await driver.captureWindow(screen, { ...video, sinceNativeSeq: next!.nativeSeq });
  assert.deepEqual(last?.rawBytes, jpeg(4));
  assert.equal(children.length, 1);
  assert.deepEqual(execs, []);
  driver.dispose();
  assert.ok(child.killed);
});

test("X11 validates and confines window capture and restarts a crashed producer without reusing its sequence", async (t) => {
  const { driver, children, execs } = harness(t);
  const first = driver.captureWindow("0x12", video);
  await turn();
  const worker = children[0]!;
  assert.ok(worker);
  assert.equal(worker.args[worker.args.indexOf("-window_id") + 1], "0x12");
  worker.child.stdout.write(packet(1));
  const frame = await first;
  assert.equal(frame?.pid, 99);
  worker.child.emit("exit", 1);
  const retry = driver.captureWindow("0x12", { ...video, sinceNativeSeq: frame?.nativeSeq });
  await turn();
  assert.equal(children.length, 2);
  worker.child.stdout.write(packet(7));
  worker.child.emit("close", 1);
  children[1]!.child.stdout.write(packet(2));
  const current = await retry;
  assert.deepEqual(current?.rawBytes, jpeg(2));
  assert.notEqual(current?.nativeSeq, frame?.nativeSeq);
  assert.equal(await driver.captureWindow("0x12\n-unexpected", video), null);
  assert.equal(children.length, 2);
  assert.deepEqual(execs, []);
});

test("X11 rejects oversized or corrupt multipart output and uses the prior capture chain on startup failure", async (t) => {
  for (const invalid of [
    Buffer.from("--ffmpeg\r\nContent-length: 4000000000\r\n\r\n"),
    Buffer.alloc(8192),
    Buffer.from("--ffmpeg\r\nContent-length: 6\r\n\r\nbroken"),
  ]) {
    const { driver, children, execs } = harness(t);
    const pending = driver.captureWindow(screen, { ...video, skipBase64: false });
    await turn();
    assert.ok(children[0]);
    children[0].child.stdout.write(invalid);
    const frame = await pending;
    assert.ok(children[0].child.killed);
    assert.equal(frame?.data, jpeg(9).toString("base64"));
    assert.deepEqual(
      execs.map((e) => e.cmd),
      ["maim"],
    );
    await driver.captureWindow(screen, { ...video, sinceNativeSeq: "prior" });
    assert.equal(children.length, 1, "no respawn storm after a failed first frame");
  }
});

test("X11 cancels a pending old desktop without one-shot fallback or stale bytes after switch or dispose", async (t) => {
  const { driver, children, env, execs } = harness(t);
  const old = driver.captureWindow(screen, video);
  await turn();
  assert.ok(children[0]);
  env.DISPLAY = ":8";
  const fresh = driver.captureWindow(screen, video);
  await turn();
  assert.ok(children[0].child.killed);
  assert.equal(await old, null);
  assert.equal(children[1]?.display, ":8");
  children[0].child.stdout.write(packet(1));
  children[1]!.child.stdout.write(packet(2));
  assert.deepEqual((await fresh)?.rawBytes, jpeg(2));
  const final = driver.captureWindow(screen, { ...video, showCursor: true });
  await turn();
  driver.dispose();
  assert.equal(await final, null);
  assert.ok(children.every(({ child }) => child.killed));
  assert.deepEqual(execs, []);
});

test("X11 stdin keeps input ordered, uses actual screen geometry and targets window-relative gestures", async (t) => {
  const { driver, children, execs } = harness(t);
  await Promise.all([
    driver.injectInput(screen, { ...move, action: "down" }),
    driver.injectInput(screen, { ...move, action: "drag", nx: 1 }),
    driver.injectInput(screen, { ...move, action: "up", nx: 1 }),
    driver.injectInput("0x12", { ...click, button: "right" }),
    driver.injectInput("0x12", { type: "key", key: "Enter", modifiers: ["ctrl"] }),
    driver.injectInput(screen, { type: "wheel", deltaX: 0, deltaY: 10, nx: 0.5, ny: 0.5 }),
  ]);
  assert.equal(children.length, 1);
  assert.equal(children[0]!.cmd, "xdotool");
  assert.deepEqual(children[0]!.args, ["-"]);
  const writes = children[0]!.child.writes.join("");
  assert.doesNotMatch(writes, /--sync/);
  assert.match(writes, /mousemove 180 240 mousedown 1[\s\S]*mousemove 719 240[\s\S]*mousemove 719 240 mouseup 1/);
  assert.match(writes, /mousemove 60 70 click .*3 getdisplaygeometry/);
  assert.match(writes, /windowactivate 0x12 key ctrl\+Return getdisplaygeometry/);
  assert.match(writes, /mousemove 360 240 click .*5 getdisplaygeometry/);
  assert.deepEqual(execs, []);
});

test("X11 never interprets free-form text, invalid key names or modifiers as stdin commands", async (t) => {
  const { driver, children, execs } = harness(t);
  const text = "literal ' \" $HOME\nclick 3\n";
  await driver.injectInput(screen, move);
  await driver.injectInput(screen, { type: "text", text });
  for (const key of ["\nclick 3", "exec", "$HOME", "--window", "getdisplaygeometry", "a sleep 9"]) {
    await driver.injectInput(screen, { type: "key", key });
  }
  await driver.injectInput(screen, { type: "key", key: "a", modifiers: ["ctrl", "sleep 5"] });
  assert.equal(children.length, 1);
  assert.doesNotMatch(children[0]!.child.writes.join(""), /click 3|exec|\$HOME|--window|sleep|key getdisplaygeometry/);
  assert.equal(execs.length, 1);
  assert.deepEqual(execs[0]!.args, ["type", "--delay", "0", "--", text]);
});

test("X11 acknowledges each operation, never repeats an ambiguous click and replaces a dead pipe", async (t) => {
  const { driver, children, execs } = harness(t);
  await driver.injectInput(screen, move);
  assert.ok(children[0]);
  const a = children[0].child;
  a.hold = true;
  const late = driver.injectInput(screen, click);
  await turn();
  assert.equal(a.writes.filter((v) => v.includes("click")).length, 1);
  a.emit("exit", 1);
  await late.catch(() => {});
  await driver.injectInput(screen, move);
  assert.equal(children.length, 2);
  assert.deepEqual(execs, []);
  assert.equal(children[1]!.child.writes.filter((v) => v.includes("click")).length, 0);
});

test("X11 a drag storm preserves the press, latest position and release across a slow consumer", async (t) => {
  const { driver, children } = harness(t);
  await driver.injectInput(screen, move);
  const pipe = children[0]!.child;
  pipe.hold = true;
  const down = driver.injectInput(screen, { ...move, action: "down" });
  await turn();
  const drag = Array.from({ length: 4096 }, (_, i) =>
    driver.injectInput(screen, { ...move, action: "drag", nx: (i + 1) / 4096 }),
  );
  const up = driver.injectInput(screen, { ...move, action: "up", nx: 1 });
  const drained = Promise.allSettled([down, ...drag, up]);
  await turn();
  assert.equal(pipe.writes.length, 3, "only the press is outstanding");
  pipe.hold = false;
  pipe.stdout.write("720 480\n");
  assert.equal((await drained).filter((r) => r.status === "rejected").length, 0);
  assert.equal(pipe.writes.length, 5);
  assert.match(pipe.writes[3]!, /mousemove 719 240 getdisplaygeometry/);
  assert.match(pipe.writes[4]!, /mousemove 719 240 mouseup 1/);
});

test("X11 a display change during the readiness probe cannot admit queued input into the retired pipe", async (t) => {
  const { driver, env, children, execs } = harness(t, true);
  const click1 = driver.injectInput(screen, click);
  const click2 = driver.injectInput(screen, click);
  await turn();
  const a = children[0]!.child;
  env.DISPLAY = ":8";
  a.hold = false;
  a.stdout.write("720 480\n");
  await Promise.all([click1, click2]);
  assert.ok(a.killed);
  assert.deepEqual(a.writes, ["getdisplaygeometry\n"]);
  assert.equal(children.length, 1);
  assert.deepEqual(execs, []);
});

test("X11 a hung readiness probe falls back once before any side effect, then retries with a fresh pipe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const { driver, children, execs } = harness(t, true);
  const work = driver.injectInput(screen, click);
  await turn();
  t.mock.timers.tick(5000);
  await work;
  assert.ok(children[0]!.child.killed);
  assert.deepEqual(children[0]!.child.writes, ["getdisplaygeometry\n"]);
  assert.equal(execs.filter((e) => e.args.includes("click")).length, 1);
  assert.deepEqual(execs.find((e) => e.args.includes("click"))?.args.slice(0, 3), ["mousemove", "180", "240"]);
  clock += 86_400_000;
  const next = driver.injectInput(screen, move);
  await turn();
  assert.equal(children.length, 2);
  const b = children[1]!.child;
  b.hold = false;
  b.stdout.write("720 480\n");
  await next;
  assert.match(b.writes[1]!, /mousemove 180 240/);
});

test("X11 dead, stalled and idle producers settle waiters and release bounded resources", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { driver, children, execs } = harness(t);
  const reads = Promise.all(
    Array.from({ length: 256 }, (_, i) => driver.captureWindow(screen, { ...video, maxWidth: 500 + i })),
  );
  await turn();
  assert.equal(children.length, 4);
  const [a, b, c, d] = children;
  a!.child.emit("error", new Error("missing binary"));
  b!.child.stdout.write(packet(1).subarray(0, 70));
  c!.child.stdout.write(packet(2));
  d!.child.stdout.write(packet(3));
  await turn();
  await driver.injectInput(screen, move);
  t.mock.timers.tick(60_000);
  const frames = await reads;
  assert.equal(frames.filter(Boolean).length, 4);
  assert.equal(execs.filter((e) => e.cmd === "maim").length, 2);
  assert.ok(children.every(({ child }) => child.killed));
});

test("X11 idle cleanup is driven by demand even if FFmpeg never stops producing frames", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { driver, children, execs } = harness(t);
  const initial = driver.captureWindow(screen, video);
  await turn();
  const child = children[0]!.child;
  child.stdout.write(packet(1));
  assert.deepEqual((await initial)?.rawBytes, jpeg(1));
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(500);
    child.stdout.write(packet(2));
  }
  assert.ok(child.killed);
  assert.deepEqual(execs, []);
});

test("X11 fallback preserves the binary payload, actual dimensions and legacy Base64 without spawning a worker", async (t) => {
  for (const available of ["maim", "import", "ffmpeg", "grim"]) {
    const driver = new OsCaptureDriver({
      platform: "linux",
      env: available === "grim" ? { WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "sway" } : { DISPLAY: ":7" },
      hasCmd: (cmd) => cmd === available,
      readDir: () => [],
      pathExists: () => false,
      execBin: async (cmd) => {
        assert.equal(cmd, available);
        return { code: 0, stdout: jpeg(8), stderr: "" };
      },
    });
    t.after(() => driver.dispose());
    const raw = await driver.captureWindow(screen, video);
    assert.deepEqual(raw?.rawBytes, jpeg(8), available);
    assert.equal(raw?.data, "", available);
    assert.deepEqual([raw?.width, raw?.height], [600, 400], available);
    const legacy = await driver.captureWindow(screen, { ...video, skipBase64: false });
    assert.equal(legacy?.data, jpeg(8).toString("base64"), available);
  }
});

test("X11 unavailable window capture never retries scrot against the entire desktop", async (t) => {
  const attempts: string[][] = [];
  const driver = new OsCaptureDriver({
    platform: "linux",
    env: { DISPLAY: ":8" },
    readDir: () => [],
    pathExists: () => false,
    hasCmd: (cmd) => cmd === "wmctrl" || cmd === "scrot",
    execBin: async (cmd, args) => {
      if (cmd === "wmctrl")
        return { code: 0, stdout: Buffer.from("0x12 0 99 10 20 200 100 app.name fixture App\n"), stderr: "" };
      attempts.push(args);
      return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });
  t.after(() => driver.dispose());
  assert.equal(await driver.captureWindow("0x12", video), null);
  assert.equal(await driver.captureWindow("0x13", video), null);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0]?.slice(0, 2), ["-a", "10,20,200,100"]);
});
