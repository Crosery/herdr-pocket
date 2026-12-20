import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LINUX_HEADLESS_INPUT_UNAVAILABLE_REASON,
  LINUX_WAYLAND_INPUT_UNAVAILABLE_REASON,
  LINUX_WAYLAND_INSTALL_INPUT_CMD,
  LINUX_X11_INPUT_UNAVAILABLE_REASON,
  LINUX_X11_INSTALL_INPUT_CMD,
  OsCaptureDriver,
  computeCapabilities,
  detectPortalCapabilities,
  diagnosePortalDependencies,
  type CaptureExecResult,
} from "../src/portal/osCapture.ts";
import { PortalManager } from "../src/portal/index.ts";
import { formatPortalDoctorReport, runPortalDoctor } from "../src/cli.ts";

const OK_EXEC: CaptureExecResult = { code: 0, stdout: Buffer.alloc(0), stderr: "" };

test("Linux X11 with only xte (no xdotool) reports canInjectInput=false with actionable install hint", () => {
  const deps = {
    platform: "linux" as const,
    env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "XFCE" },
    hasCmd: (cmd: string) => ["wmctrl", "maim", "xte"].includes(cmd),
  };
  const viaCompute = computeCapabilities({ deps, hasCdpBrowser: false });
  const viaDetect = detectPortalCapabilities(deps);

  for (const caps of [viaCompute, viaDetect]) {
    assert.equal(caps.sessionType, "x11");
    assert.equal(caps.canListWindows, true);
    assert.equal(caps.canCaptureWindow, true);
    assert.equal(caps.canCaptureScreen, true);
    assert.equal(caps.canInjectInput, false, "unimplemented xte must NEVER make canInjectInput=true");
    assert.equal(caps.inputInstallCommand, LINUX_X11_INSTALL_INPUT_CMD);
    assert.match(caps.inputUnavailableReason ?? "", /xdotool/);
    assert.match(caps.inputUnavailableReason ?? "", /sudo apt install -y xdotool/);
    assert.ok(caps.notes?.some((n) => n.includes("xdotool")), "notes must mention installing xdotool");
    assert.equal(caps.inputPermissionNote, undefined, "Linux capabilities must never set macOS inputPermissionNote");
  }
});

test("Linux X11 missing xdotool rejects injectInput() with clear install error instead of silently returning", async () => {
  const execCalls: Array<{ cmd: string; args: string[] }> = [];
  const driver = new OsCaptureDriver({
    platform: "linux",
    env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
    hasCmd: (cmd) => ["wmctrl", "maim", "xte"].includes(cmd),
    execBin: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return OK_EXEC;
    },
  });

  try {
    await assert.rejects(
      () => driver.injectInput("screen:0", { type: "pointer", action: "click", nx: 0.5, ny: 0.5, button: "left" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, LINUX_X11_INPUT_UNAVAILABLE_REASON);
        assert.match(err.message, /xdotool/);
        assert.match(err.message, /sudo apt install -y xdotool/);
        return true;
      },
    );

    await assert.rejects(
      () => driver.injectInput("screen:0", { type: "key", key: "Enter" }),
      /xdotool/,
    );

    await assert.rejects(
      () => driver.injectInput("screen:0", { type: "text", text: "hello" }),
      /xdotool/,
    );

    assert.equal(execCalls.filter((c) => c.cmd === "xdotool").length, 0);
  } finally {
    driver.dispose();
  }
});

test("PortalManager.sendInput propagates applyInput errors as explicit errors and emits structured warning logs", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "hp-issue97-portal-"));

  const warnings: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  const pm = new PortalManager({
    hostId: () => "host-linux-x11",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({ extraRoots: [stateDir] }),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => true,
    onPortalEvent: () => {},
    stateDir,
    captureDeps: {
      platform: "linux",
      env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
      hasCmd: (cmd) => ["wmctrl", "maim"].includes(cmd),
      execBin: async () => OK_EXEC,
    },
    log: (level, msg, data) => {
      warnings.push({ level, msg, data });
    },
  });
  t.after(() => {
    try {
      pm.stop();
    } finally {
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  const caps = await pm.capabilities(true);
  assert.equal(caps.canInjectInput, false);
  assert.equal(caps.inputInstallCommand, LINUX_X11_INSTALL_INPUT_CMD);
  assert.equal(caps.inputPermissionNote, undefined);

  const opened = await pm.openPortal({ kind: "window", windowId: "screen:0", title: "Linux Desktop" });

  // Click must throw (never return fabricated { title }) and record structured warn log
  await assert.rejects(
    () => pm.sendInput(opened.item.id, { type: "pointer", action: "click", nx: 0.4, ny: 0.6, button: "left" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /xdotool/);
      assert.match(err.message, /sudo apt install -y xdotool/);
      return true;
    },
  );
  assert.ok(
    warnings.some(
      (w) =>
        w.level === "warn" &&
        w.msg.includes("portal.input") &&
        w.data?.portalId === opened.item.id &&
        typeof w.data?.error === "string" &&
        w.data.error.includes("xdotool"),
    ),
    `expected structured warning log for portal.input failure, got: ${JSON.stringify(warnings)}`,
  );

  // Move must also reject cleanly rather than pretending success
  await assert.rejects(
    () => pm.sendInput(opened.item.id, { type: "pointer", action: "move", nx: 0.2, ny: 0.3 }),
    /xdotool/,
  );
});

test("Linux Wayland: missing ydotool rejects clearly, ydotool supports wheel/dblclick/down/up/drag/key, and unsupported actions throw", async () => {
  // 1) Missing ydotool (and no XWayland xdotool)
  const missingDriver = new OsCaptureDriver({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "sway", SWAYSOCK: "/tmp/sway.sock" },
    hasCmd: (cmd) => ["grim", "swaymsg", "wlrctl"].includes(cmd),
    execBin: async () => OK_EXEC,
  });
  try {
    const caps = detectPortalCapabilities({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "sway", SWAYSOCK: "/tmp/sway.sock" },
      hasCmd: (cmd) => ["grim", "swaymsg", "wlrctl"].includes(cmd),
    });
    assert.equal(caps.canInjectInput, false, "unimplemented wlrctl must not claim canInjectInput=true");
    assert.equal(caps.inputInstallCommand, LINUX_WAYLAND_INSTALL_INPUT_CMD);

    await assert.rejects(
      () => missingDriver.injectInput("screen:0", { type: "pointer", action: "click", nx: 0.5, ny: 0.5 }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, LINUX_WAYLAND_INPUT_UNAVAILABLE_REASON);
        assert.match(err.message, /ydotool/);
        return true;
      },
    );
  } finally {
    missingDriver.dispose();
  }

  // 2) Wayland with ydotool installed: verifies pointer/wheel/dblclick/down/up/drag/key/text & error propagation
  const calls: Array<{ cmd: string; args: string[] }> = [];
  let failNext = false;
  const ydotoolDriver = new OsCaptureDriver({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME" },
    hasCmd: (cmd) => ["ydotool", "gnome-screenshot"].includes(cmd),
    execBin: async (cmd, args) => {
      calls.push({ cmd, args });
      if (failNext) {
        failNext = false;
        return { code: 1, stdout: Buffer.alloc(0), stderr: "failed to connect to ydotoold" };
      }
      return OK_EXEC;
    },
  });

  try {
    await ydotoolDriver.injectInput("screen:0", { type: "pointer", action: "down", nx: 0.5, ny: 0.5, button: "left" });
    await ydotoolDriver.injectInput("screen:0", { type: "pointer", action: "drag", nx: 0.75, ny: 0.5, button: "left" });
    await ydotoolDriver.injectInput("screen:0", { type: "pointer", action: "up", nx: 0.75, ny: 0.5, button: "left" });
    await ydotoolDriver.injectInput("screen:0", { type: "pointer", action: "dblclick", nx: 0.25, ny: 0.25, button: "right" });
    await ydotoolDriver.injectInput("screen:0", { type: "wheel", nx: 0.5, ny: 0.5, deltaX: 0, deltaY: 120 });
    await ydotoolDriver.injectInput("screen:0", { type: "key", key: "c", modifiers: ["ctrl"] });
    await ydotoolDriver.injectInput("screen:0", { type: "text", text: "abc" });

    assert.ok(calls.some((c) => c.cmd === "ydotool" && c.args[0] === "click" && c.args[1] === "0x40"), "expected mouse down 0x40");
    assert.ok(calls.some((c) => c.cmd === "ydotool" && c.args[0] === "click" && c.args[1] === "0x80"), "expected mouse up 0x80");
    assert.ok(
      calls.some((c) => c.cmd === "ydotool" && c.args[0] === "click" && c.args.includes("--repeat") && c.args.includes("0xC1")),
      "expected right dblclick 0xC1",
    );
    assert.ok(
      calls.some((c) => c.cmd === "ydotool" && c.args[0] === "mousemove" && c.args.includes("--wheel")),
      "expected wheel scroll via ydotool mousemove --wheel",
    );
    assert.ok(
      calls.some((c) => c.cmd === "ydotool" && c.args[0] === "key" && c.args.includes("29:1") && c.args.includes("46:1") && c.args.includes("46:0") && c.args.includes("29:0")),
      "expected Ctrl+C evdev keycode sequence",
    );
    assert.ok(
      calls.some((c) => c.cmd === "ydotool" && c.args[0] === "type" && c.args[1] === "--" && c.args[2] === "abc"),
      "expected ydotool type with -- option guard",
    );

    // Unsupported key must throw explicitly
    await assert.rejects(
      () => ydotoolDriver.injectInput("screen:0", { type: "key", key: "UnmappedExoticKey" }),
      /暂不支持按键/,
    );

    // Unsupported input type must throw explicitly
    await assert.rejects(
      () => ydotoolDriver.injectInput("screen:0", { type: "viewport", width: 800, height: 600 }),
      /暂不支持输入类型/,
    );

    // Non-zero ydotool exit must NOT be silently swallowed
    failNext = true;
    await assert.rejects(
      () => ydotoolDriver.injectInput("screen:0", { type: "text", text: "fail-test" }),
      /ydotoold/,
    );
  } finally {
    ydotoolDriver.dispose();
  }

  // 3) Headless Linux must reject injectInput cleanly (even when ydotool binary is installed!)
  const headlessExecs: Array<{ cmd: string; args: string[] }> = [];
  const headlessDeps = {
    platform: "linux" as const,
    env: {},
    pathExists: () => false,
    readDir: () => [],
    hasCmd: (cmd: string) => cmd === "ydotool",
    execBin: async (cmd: string, args: string[]) => {
      headlessExecs.push({ cmd, args });
      return OK_EXEC;
    },
  };
  const headlessCaps = computeCapabilities({ deps: headlessDeps, hasCdpBrowser: false });
  assert.equal(headlessCaps.sessionType, "headless");
  assert.equal(headlessCaps.canInjectInput, false);
  assert.equal(headlessCaps.inputUnavailableReason, LINUX_HEADLESS_INPUT_UNAVAILABLE_REASON);

  const headlessDriver = new OsCaptureDriver(headlessDeps);
  try {
    await assert.rejects(
      () => headlessDriver.injectInput("screen:0", { type: "pointer", action: "click", nx: 0.5, ny: 0.5 }),
      (err: unknown) => err instanceof Error && err.message === LINUX_HEADLESS_INPUT_UNAVAILABLE_REASON,
    );
    await assert.rejects(
      () => headlessDriver.injectInput("screen:0", { type: "text", text: "must-not-run-ydotool" }),
      (err: unknown) => err instanceof Error && err.message === LINUX_HEADLESS_INPUT_UNAVAILABLE_REASON,
    );
    assert.equal(
      headlessExecs.length,
      0,
      `headless Linux must NEVER invoke ydotool even when installed; observed: ${JSON.stringify(headlessExecs)}`,
    );
  } finally {
    headlessDriver.dispose();
  }
});

test("portal doctor checks Linux X11/Wayland capture & input dependencies accurately for missing and full environments", async () => {
  // Missing tools on Linux X11
  const missingReport = diagnosePortalDependencies({
    platform: "linux",
    env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "XFCE" },
    hasCmd: (cmd) => cmd === "wmctrl",
  });
  assert.equal(missingReport.sessionType, "x11");
  assert.equal(missingReport.ok, false);
  assert.deepEqual(missingReport.missingInputTools, ["xdotool"]);
  assert.ok(missingReport.missingCaptureTools.includes("maim"));
  assert.ok(missingReport.recommendations.some((r) => r.includes("sudo apt install -y xdotool")));

  const expectedTools = ["xdotool", "wmctrl", "maim", "import", "ffmpeg", "ydotool", "wlrctl"];
  for (const name of expectedTools) {
    assert.ok(missingReport.tools.some((t) => t.name === name), `doctor must inspect ${name}`);
  }
  assert.equal(missingReport.tools.find((t) => t.name === "wmctrl")?.installed, true);
  assert.equal(missingReport.tools.find((t) => t.name === "xdotool")?.installed, false);

  const formattedMissing = formatPortalDoctorReport(missingReport);
  assert.match(formattedMissing, /missing dependencies/);
  assert.match(formattedMissing, /xdotool/);
  assert.match(formattedMissing, /sudo apt install -y xdotool/);

  // Full X11 environment via runPortalDoctor
  const readyReport = await runPortalDoctor({
    platform: "linux",
    env: { DISPLAY: ":0", XAUTHORITY: "/tmp/fake-xauth", XDG_SESSION_TYPE: "x11", XDG_CURRENT_DESKTOP: "XFCE" },
    hasCmd: (cmd) => ["xdotool", "wmctrl", "maim", "import", "ffmpeg"].includes(cmd),
  });
  assert.equal(readyReport.ok, true);
  assert.equal(readyReport.missingInputTools.length, 0);
  assert.equal(readyReport.missingCaptureTools.length, 0);
  assert.equal(readyReport.recommendations.length, 0);
  assert.match(formatPortalDoctorReport(readyReport), /ready/);

  // Wayland wlroots missing ydotool
  const waylandMissing = diagnosePortalDependencies({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-1", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "Hyprland", HYPRLAND_INSTANCE_SIGNATURE: "sig" },
    hasCmd: (cmd) => ["grim", "hyprctl", "wlrctl"].includes(cmd),
  });
  assert.equal(waylandMissing.ok, false);
  assert.deepEqual(waylandMissing.missingInputTools, ["ydotool"]);
  assert.ok(waylandMissing.recommendations.some((r) => r.includes("sudo apt install -y ydotool")));
});
