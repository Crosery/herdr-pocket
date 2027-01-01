import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { PortalInputAction, RemoteWindowInfo } from "@herdr-pocket/protocol";
import type { CaptureExecResult } from "./captureContract.ts";
import { watchChild, type X11Spawn } from "./x11Workers.ts";

const ACK_MS = 1_500; // Same deadline as a one-shot mouse operation.
const INPUT_IDLE_MS = 30_000; // Keep one input pipe across short reading pauses.
const MAX_REPLY = 64; // A single ASCII width/height pair fits in two decimal integers.
const MAX_QUEUED = 256; // Bound pending actions if X is unresponsive.
const DOUBLE_CLICK_DELAY = "60"; // Existing xdotool double-click spacing in milliseconds.

type Bounds = NonNullable<RemoteWindowInfo["bounds"]>;
type Geometry = Pick<Bounds, "width" | "height">;
type Job = { run: () => Promise<void>; move?: string; done: Promise<void> };
type Pipe = {
  child: ChildProcessWithoutNullStreams;
  key: string;
  reply?: (geometry?: Geometry) => void;
  idle: NodeJS.Timeout;
  geometry?: Geometry;
};

const keyNames = new Map(
  Object.entries({
    Enter: "Return",
    Backspace: "BackSpace",
    Escape: "Escape",
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
    PageUp: "Prior",
    PageDown: "Next",
    " ": "space",
    Control: "Control_L",
    Shift: "Shift_L",
    Alt: "Alt_L",
    Meta: "Super_L",
    CapsLock: "Caps_Lock",
    ".": "period",
    ",": "comma",
    "/": "slash",
    "\\": "backslash",
    "-": "minus",
    "=": "equal",
    "+": "plus",
    "[": "bracketleft",
    "]": "bracketright",
    "'": "apostrophe",
    "`": "grave",
    ";": "semicolon",
  }),
);
const modifiers = new Map([
  ["meta", "super"],
  ["ctrl", "ctrl"],
  ["alt", "alt"],
  ["shift", "shift"],
]);
const keySymbol =
  /^(?:[a-zA-Z0-9]|F(?:[1-9]|1\d|2[0-4])|Tab|Escape|Return|BackSpace|Delete|Insert|Home|End|Up|Down|Left|Right|Prior|Next|space|Print|Pause|Menu|(?:Shift|Alt|Control|Super)_[LR])$/;

export function validX11Target(id: string) {
  return id === "screen:0" || (/^0x[0-9a-f]{1,8}$/i.test(id) && Number(id) > 0);
}

// xdotool's script interpreter tokenizes whitespace, expands $variables and
// accepts chained commands. Only construct script tokens from known keysyms,
// finite pixel coordinates, validated XIDs and constants. Text stays in argv.
function command(windowId: string, input: PortalInputAction, bounds?: Bounds): string[] | undefined {
  const activate = windowId === "screen:0" ? [] : ["windowactivate", windowId];
  if (input.type === "key") {
    if (typeof input.key !== "string" || (input.modifiers && !Array.isArray(input.modifiers))) return;
    const key = keyNames.get(input.key) ?? (keySymbol.test(input.key) ? input.key : undefined);
    if (!key) return;
    const mods = [...new Set(input.modifiers)].map((m) => modifiers.get(m)).filter(Boolean);
    const action = input.action === "down" ? "keydown" : input.action === "up" ? "keyup" : "key";
    return [...activate, action, [...mods, key].join("+")];
  }
  if (!bounds || (input.type !== "pointer" && input.type !== "wheel")) return;
  const pixel = (n: number, size: number) => Math.min(size - 1, Math.round(Math.max(0, n) * size));
  if (!Number.isFinite(input.nx) || !Number.isFinite(input.ny) || bounds.width <= 0 || bounds.height <= 0) return;
  const x = bounds.x + pixel(input.nx, bounds.width),
    y = bounds.y + pixel(input.ny, bounds.height);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return;
  // --sync waits for an actual move and can hang when a click repeats the previous coordinates.
  const move = ["mousemove", String(x), String(y)];
  if (input.type === "wheel") {
    const dir = input.deltaY
      ? input.deltaY > 0
        ? "5"
        : "4"
      : input.deltaX
        ? input.deltaX > 0
          ? "7"
          : "6"
        : undefined;
    if (dir) return [...activate, ...move, "click", "--repeat", "3", "--delay", "0", dir];
    return;
  }
  const button = input.button === "right" ? "3" : input.button === "middle" ? "2" : "1";
  switch (input.action) {
    case "down":
      return [...move, "mousedown", button];
    case "up":
      return [...move, "mouseup", button];
    case "click":
      return [...move, "click", "--delay", "0", button];
    case "dblclick":
      return [...move, "click", "--repeat", "2", "--delay", DOUBLE_CLICK_DELAY, button];
    case "drag":
    case "move":
      return move;
  }
}

export class X11Input {
  private spawn?: X11Spawn;
  private pipe?: Pipe;
  private retryAt = 0;
  private disposed = false;
  private pending: Job[] = [];
  private chain = Promise.resolve();

  constructor(start?: X11Spawn) {
    this.spawn = start;
  }

  // Queue before asynchronous display/window discovery so a quick release cannot overtake a press.
  enqueue(windowId: string, input: PortalInputAction, run: () => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const move =
      input.type === "pointer" && (input.action === "move" || input.action === "drag")
        ? `${windowId}:${input.action}:${input.button ?? "left"}`
        : undefined;
    const tail = this.pending.at(-1);
    if (move && tail?.move === move) {
      tail.run = run;
      return tail.done;
    }
    if (this.pending.length >= MAX_QUEUED) return Promise.reject(new Error("X11 input queue full"));
    const done = this.chain.then(async () => {
      this.pending.shift();
      if (!this.disposed) await job.run();
    });
    const job: Job = { move, run, done };
    this.pending.push(job);
    this.chain = done.catch(() => {});
    return done;
  }

  dispose() {
    this.disposed = true;
    if (this.pipe) this.stop(this.pipe);
  }

  private stop(pipe: Pipe) {
    if (pipe !== this.pipe) return;
    this.pipe = undefined;
    clearTimeout(pipe.idle);
    if (!pipe.geometry) this.retryAt = performance.now() + ACK_MS;
    pipe.reply?.();
    pipe.child.kill("SIGKILL");
  }

  private async open(env: NodeJS.ProcessEnv): Promise<Pipe | undefined> {
    const key = JSON.stringify([env.DISPLAY, env.XAUTHORITY]);
    if (this.pipe?.key === key) return this.pipe;
    if (this.pipe) this.stop(this.pipe);
    if (!this.spawn || performance.now() < this.retryAt) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawn("xdotool", ["-"], env);
    } catch {
      this.retryAt = performance.now() + ACK_MS;
      return;
    }
    const pipe: Pipe = { child, key, idle: setTimeout(() => this.stop(pipe), INPUT_IDLE_MS).unref() };
    this.pipe = pipe;
    watchChild(child, () => this.stop(pipe));
    let line = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (pipe !== this.pipe) return;
      if (!pipe.reply || line.length + chunk.length > MAX_REPLY) return this.stop(pipe);
      line += chunk.toString("ascii");
      if (!line.includes("\n")) return;
      const match = /^([1-9]\d{0,5}) ([1-9]\d{0,5})\r?\n$/.exec(line);
      line = "";
      if (!match) return this.stop(pipe);
      pipe.reply({ width: Number(match[1]), height: Number(match[2]) });
    });
    // Test script support before sending a side effect. Only this probe is safe to retry.
    await this.exchange(pipe, []);
    return this.pipe === pipe ? pipe : undefined;
  }

  private exchange(pipe: Pipe, args: string[]) {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.stop(pipe), ACK_MS).unref();
      pipe.idle.refresh();
      pipe.reply = (geometry) => {
        clearTimeout(timer);
        pipe.reply = undefined;
        if (geometry) pipe.geometry = geometry;
        resolve(Boolean(geometry));
      };
      try {
        pipe.child.stdin.write([...args, "getdisplaygeometry"].join(" ") + "\n");
      } catch {
        this.stop(pipe);
      }
    });
  }

  async send(
    env: NodeJS.ProcessEnv,
    id: string,
    input: PortalInputAction,
    bounds: Bounds | undefined,
    fallback: (args: string[]) => Promise<CaptureExecResult>,
    current: () => boolean,
  ) {
    if (this.disposed || !validX11Target(id)) return;
    if (input.type === "text") {
      const activate = id === "screen:0" ? [] : ["windowactivate", id];
      if (current()) await fallback([...activate, "type", "--delay", "0", "--", input.text]);
      return;
    }
    const pipe = await this.open(env);
    if (this.disposed) return;
    let area = bounds;
    if (id === "screen:0" && (input.type === "pointer" || input.type === "wheel")) {
      if (pipe?.geometry) area = { x: 0, y: 0, ...pipe.geometry };
      else {
        const result = await fallback(["getdisplaygeometry"]);
        const size = result.code === 0 && /^([1-9]\d{0,5}) ([1-9]\d{0,5})$/.exec(result.stdout.toString().trim());
        if (size) area = { x: 0, y: 0, width: Number(size[1]), height: Number(size[2]) };
      }
    }
    const args = command(id, input, area);
    if (!args || !current()) return;
    if (!pipe) {
      await fallback(args);
      return;
    }
    // The click may already have reached X if the reply was lost. Never replay it.
    if (this.pipe !== pipe || !(await this.exchange(pipe, args))) throw new Error("X11 input acknowledgement lost");
  }
}
