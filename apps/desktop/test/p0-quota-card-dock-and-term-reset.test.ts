import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "hp-p0-stub:noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "hp-p0-stub:asset", shortCircuit: true };
    }
    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");
    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const baseFs = fileURLToPath(new URL(specifier, context.parentURL));
      for (const candidate of [`${baseFs}.ts`, `${baseFs}.tsx`, path.join(baseFs, "index.ts"), path.join(baseFs, "index.tsx")]) {
        if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("hp-p0-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "hp-p0-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "hp-p0-stub:noop") return { format: "module", shortCircuit: true, source: "export async function invoke(){return null;}" };
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.endsWith(".tsx")) {
      const raw = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { createElement } = desktopRequire("react") as typeof import("react");
const { renderToStaticMarkup } = desktopRequire("react-dom/server") as typeof import("react-dom/server");
const { isAgentTurnBusy } = await import("../src/lib/chatQueueLogic.ts");
const { ChatAgentErrorCard } = await import("../src/components/ChatAgentErrorCard.tsx");
const { shouldAutoDismissQuotaBanner, QUOTA_BANNER_AUTO_DISMISS_MS } = await import("../src/components/QuotaAlertDock.tsx");
const {
  applyTerminalModeResetToXterm,
  buildTerminalModeResetSequence,
  detectAgentTuiReturnToShell,
} = await import("../src/lib/terminalModeReset.ts");
const { KittyKeyboardState, encodeKittyKey } = await import("../src/lib/kittyProtocol.ts");

describe("P0 Bug A4 & A5.2: Desktop ChatUI error exit, dedicated quota error card & QuotaAlertDock focus/severity guards", () => {
  test("isAgentTurnBusy exits '思考中' immediately when errored is true, even if status is working or orphan tool rows remain", () => {
    const runningRow = { kind: "tool" as const, id: "t1", ts: 100_000, step: { id: "t1", name: "run", running: true } } as any;
    assert.equal(isAgentTurnBusy("working", [runningRow], { errored: true, now: 100_500 }), false);
    assert.equal(isAgentTurnBusy("idle", [runningRow], { errored: true, now: 100_500 }), false);
    assert.equal(isAgentTurnBusy("blocked", [runningRow], { errored: true, now: 100_500 }), false);
    // Non-errored working still remains busy
    assert.equal(isAgentTurnBusy("working", [runningRow], { errored: false, now: 100_500 }), true);
  });

  test("ChatAgentErrorCard renders quota/rate-limit/error card with 重试 / 切终端 / 看额度 and zero y/n buttons", () => {
    const noop = () => {};
    const quotaHtml = renderToStaticMarkup(
      createElement(ChatAgentErrorCard, {
        statusNote: "Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM",
        onRetry: noop,
        onOpenTerminal: noop,
        onOpenQuotas: noop,
      }),
    );
    assert.ok(quotaHtml.includes('data-testid="chat-agent-error-card"'));
    assert.ok(quotaHtml.includes('data-error-category="quota"'));
    assert.ok(quotaHtml.includes("额度已耗尽"));
    assert.ok(quotaHtml.includes("Dec 25 at 11:25 AM"));
    assert.ok(quotaHtml.includes("重试"));
    assert.ok(quotaHtml.includes("切终端"));
    assert.ok(quotaHtml.includes("看额度"));
    assert.equal(quotaHtml.includes("等待确认或输入"), false);
    assert.equal(quotaHtml.includes("允许 (y)"), false);
    assert.equal(quotaHtml.includes("拒绝 (n)"), false);

    const rateHtml = renderToStaticMarkup(
      createElement(ChatAgentErrorCard, {
        statusNote: "触发限流 (429) · 重置：2m",
        onRetry: noop,
        onOpenTerminal: noop,
        onOpenQuotas: noop,
      }),
    );
    assert.ok(rateHtml.includes('data-error-category="rate_limit"'));
    assert.ok(rateHtml.includes("触发限流"));
  });

  test("shouldAutoDismissQuotaBanner blocks auto-dismiss when hidden, unfocused, paused, or exhausted", () => {
    assert.equal(QUOTA_BANNER_AUTO_DISMISS_MS, 4_500);
    const base = {
      visible: true,
      alertBatchKey: "google|al***@example.com|5h|123|warn",
      paused: false,
      severity: "warn" as const,
      documentVisible: true,
      windowFocused: true,
    };
    assert.equal(shouldAutoDismissQuotaBanner(base), true);
    assert.equal(shouldAutoDismissQuotaBanner({ ...base, documentVisible: false }), false, "hidden window must NEVER auto-dismiss/auto-ack");
    assert.equal(shouldAutoDismissQuotaBanner({ ...base, windowFocused: false }), false, "unfocused window must NEVER auto-dismiss/auto-ack");
    assert.equal(shouldAutoDismissQuotaBanner({ ...base, paused: true }), false);
    assert.equal(shouldAutoDismissQuotaBanner({ ...base, severity: "exhausted" }), false, "severe exhausted quota alert must NEVER auto-dismiss after 4.5s");
    assert.equal(shouldAutoDismissQuotaBanner({ ...base, severity: "critical" }), true);
  });
});

describe("P0 Bug B3: Frontend terminal mode cleanup on TUI -> Shell return & context menu reset", () => {
  test("detectAgentTuiReturnToShell triggers strictly on active TUI -> shell transitions", () => {
    const activeTui = { agentKey: "d1/hc:t5bt", harness: "antigravity", isShell: false, exitedToShell: false, programPid: 999 };
    const returned = { agentKey: "d1/hc:t5bt", harness: "antigravity", isShell: false, exitedToShell: true, programPid: undefined };
    const bareShell = { agentKey: "d1/hc:t2", harness: "zsh", isShell: true, exitedToShell: false, programPid: undefined };

    assert.equal(detectAgentTuiReturnToShell(null, returned), false);
    assert.equal(detectAgentTuiReturnToShell(activeTui, activeTui), false);
    assert.equal(detectAgentTuiReturnToShell(activeTui, returned), true);
    assert.equal(detectAgentTuiReturnToShell(returned, returned), false);
    assert.equal(detectAgentTuiReturnToShell(bareShell, bareShell), false);
    assert.equal(detectAgentTuiReturnToShell(activeTui, bareShell), false, "different agentKey must not trigger");
  });

  test("applyTerminalModeResetToXterm resets kittyKeys (Ctrl+C -> \\x03), bracketedPaste, alt-screen, mouse tracking, DECSTBM, hidden cursor", () => {
    const kitty = new KittyKeyboardState();
    kitty.push(false, 1);
    kitty.push(true, 3);
    kitty.modifyOtherKeys = 2;
    kitty.win32InputMode = true;

    // Before reset, Ctrl+C encodes Kitty CSI u (`\x1b[99;5u`) instead of `\x03`!
    const ctrlCBefore = encodeKittyKey(
      { key: "c", code: "KeyC", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, repeat: false } as KeyboardEvent,
      kitty.current(false),
      kitty.modifyOtherKeys,
      false,
      kitty.win32InputMode,
    );
    assert.notEqual(ctrlCBefore, "\x03", "leaked Kitty mode must corrupt Ctrl+C before reset");

    let bp = true;
    const written: string[] = [];
    const altObj = { kind: "alt" };
    const fakeTerm = {
      buffer: { active: altObj, alternate: altObj },
      write(data: string) {
        written.push(data);
      },
    };

    const seq = applyTerminalModeResetToXterm(fakeTerm, kitty, (v) => {
      bp = v;
    });

    assert.equal(kitty.current(false), 0);
    assert.equal(kitty.current(true), 0);
    assert.equal(kitty.modifyOtherKeys, 0);
    assert.equal(kitty.win32InputMode, false);
    assert.equal(bp, false);

    // After reset, encodeKittyKey returns null so xterm falls back to standard `\x03`!
    const ctrlCAfter = encodeKittyKey(
      { key: "c", code: "KeyC", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, repeat: false } as KeyboardEvent,
      kitty.current(false),
      kitty.modifyOtherKeys,
      false,
      kitty.win32InputMode,
    );
    assert.equal(ctrlCAfter, null, "cleared Kitty mode must allow standard Ctrl+C (\\x03)");

    assert.equal(written.length, 1);
    assert.ok(seq.includes("\x1b[?1049l"), "must exit leaked alt-screen");
    assert.ok(seq.includes("\x1b[?1000l") && seq.includes("\x1b[?1006l"), "must disable leaked mouse tracking");
    assert.ok(seq.includes("\x1b[?2004l"), "must disable leaked bracketed paste");
    assert.ok(seq.includes("\x1b7\x1b[r\x1b8"), "must reset DECSTBM scroll region without clobbering cursor");
    assert.ok(seq.includes("\x1b[?25h"), "must restore hidden cursor");

    const softSeq = buildTerminalModeResetSequence({ inAltScreen: false, softReset: true });
    assert.equal(softSeq.includes("\x1b[?1049l"), false);
    assert.ok(softSeq.includes("\x1b[!p"), "explicit reset must emit DECSTR");
  });

  test("TerminalSurface.tsx never enables convertEol: true and exposes '重置终端' in right-click menu", () => {
    const src = readFileSync(path.resolve(DESKTOP_ROOT, "src/components/TerminalSurface.tsx"), "utf8");
    assert.equal(/convertEol\s*:\s*true/.test(src), false, "TerminalSurface MUST NEVER set convertEol: true");
    assert.ok(src.includes('data-testid="term-ctx-reset-btn"'), "context menu must include 重置终端 button");
    assert.ok(src.includes("重置终端"), "context menu must display 重置终端");
  });

  test("ChatAgentErrorCard primary retry button uses defined --primary/--on-primary tokens (never undefined --accent)", () => {
    const css = readFileSync(path.resolve(DESKTOP_ROOT, "src/styles/chat-tools.css"), "utf8");
    const tokens = readFileSync(path.resolve(DESKTOP_ROOT, "src/styles/tokens.css"), "utf8");
    const match = /\.t3-blocked-btn\.primary\s*\{([\s\S]*?)\}/.exec(css);
    assert.ok(match, ".t3-blocked-btn.primary rule must exist in chat-tools.css");
    assert.ok(match[1].includes("var(--primary)"), "primary retry button must use defined --primary fill");
    assert.ok(match[1].includes("var(--on-primary)"), "primary retry button must use defined --on-primary foreground");
    assert.equal(match[1].includes("var(--accent)"), false, "primary retry button must not rely on undefined --accent");
    assert.ok(tokens.includes("--primary:") && tokens.includes("--on-primary:"), "tokens.css must define --primary and --on-primary");
  });
});
