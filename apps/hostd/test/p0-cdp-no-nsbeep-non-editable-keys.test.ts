import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  CdpBrowserPool,
  buildCdpKeyDownPayload,
  parseCdpKeyChord,
} from "../src/portal/cdpBrowser.ts";

function formatLocalLogTimestamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

describe("Track 10C: CDP non-editable key dispatch prevents macOS NSBeep while preserving canvas, button & editable input", () => {
  test("buildCdpKeyDownPayload uses rawKeyDown without text on non-editable targets and keyDown+text on editable targets", () => {
    const parsedD = parseCdpKeyChord("KeyD");
    const nonEdit = buildCdpKeyDownPayload({
      def: parsedD.def,
      modifiers: parsedD.modifiers,
      commands: parsedD.commands,
      isEditableFocus: false,
    });
    assert.equal(nonEdit.type, "rawKeyDown");
    assert.equal("text" in nonEdit, false);
    assert.equal("unmodifiedText" in nonEdit, false);
    assert.equal(nonEdit.code, "KeyD");
    assert.equal(nonEdit.key, "d");

    const nonEditRepeat = buildCdpKeyDownPayload({
      def: parsedD.def,
      modifiers: parsedD.modifiers,
      commands: parsedD.commands,
      isEditableFocus: false,
      isAutoRepeat: true,
    });
    assert.equal(nonEditRepeat.type, "rawKeyDown");
    assert.equal(nonEditRepeat.autoRepeat, true);
    assert.equal("text" in nonEditRepeat, false);
    assert.equal("unmodifiedText" in nonEditRepeat, false);

    const edit = buildCdpKeyDownPayload({
      def: parsedD.def,
      modifiers: parsedD.modifiers,
      commands: parsedD.commands,
      isEditableFocus: true,
    });
    assert.equal(edit.type, "keyDown");
    assert.equal(edit.text, "d");
    assert.equal(edit.unmodifiedText, "d");

    const parsedSpace = parseCdpKeyChord("Space");
    const nonEditSpace = buildCdpKeyDownPayload({
      def: parsedSpace.def,
      modifiers: parsedSpace.modifiers,
      isEditableFocus: false,
    });
    assert.equal(nonEditSpace.type, "rawKeyDown");
    assert.equal("text" in nonEditSpace, false);
  });

  test("real Chrome: canvas holdKeys/pressKey, button Enter/Space, light+Shadow input typing work cleanly with 0 macOS NSBeep", async (t) => {
    const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>CDP Key NSBeep Regression</title></head>
<body>
  <canvas id="game" width="320" height="180" tabindex="0" style="display:block;border:1px solid #333"></canvas>
  <button id="btn" type="button">Activate</button>
  <form id="frm"><input id="txt" type="text" value="" /></form>
  <div id="ce" contenteditable="true"></div>
  <div id="shadow-host"></div>
  <script>
    window.__events = { canvasDown: [], canvasRepeats: 0, canvasUp: [], btnClicks: 0, formSubmits: 0 };
    const canvas = document.getElementById('game');
    canvas.addEventListener('keydown', (e) => {
      window.__events.canvasDown.push(e.code);
      if (e.repeat) window.__events.canvasRepeats += 1;
    });
    canvas.addEventListener('keyup', (e) => {
      window.__events.canvasUp.push(e.code);
    });
    document.getElementById('btn').addEventListener('click', () => {
      window.__events.btnClicks += 1;
    });
    document.getElementById('frm').addEventListener('submit', (e) => {
      e.preventDefault();
      window.__events.formSubmits += 1;
    });
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    const sInput = document.createElement('input');
    sInput.id = 'shadow-input';
    sInput.type = 'text';
    sr.appendChild(sInput);
    window.__focusShadowInput = () => { sInput.focus(); return sr.activeElement === sInput; };
    window.__shadowInputVal = () => sInput.value;
  </script>
</body>
</html>`;

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const url = `http://127.0.0.1:${addr.port}/`;
    const tmpDir = mkdtempSync(join(tmpdir(), "hp-track10c-cdp-"));
    // Use full system Chrome on macOS (preferHeadlessShell: false) to exercise the real AppKit NSBeep path.
    const mgr = new CdpBrowserPool(tmpDir, { preferHeadlessShell: process.platform !== "darwin" });
    t.after(async () => {
      try {
        mgr.closeAll();
      } catch {
        // ignore best-effort browser shutdown
      }
      try {
        server.closeAllConnections?.();
        server.close();
      } catch {
        // ignore best-effort server shutdown
      }
      // Give Windows Chromium subprocesses a brief moment to release profile file handles before removing tmpDir.
      await new Promise((r) => setTimeout(r, 150));
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
      } catch {
        // ignore best-effort temp cleanup on Windows file locks
      }
    });

    try {
      await mgr.open("p-nsbeep-test", url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/未检测到|ENOENT/i.test(msg)) {
        t.skip(`Chromium unavailable in environment: ${msg}`);
        return;
      }
      throw err;
    }
    const session = mgr.get("p-nsbeep-test");
    assert.ok(session, "expected active CDP session");

    // 1. Non-editable <canvas>: burst of pressKey + holdKeys (which previously triggered 30+ macOS NSBeeps!)
    await session.evalJson(`document.getElementById('game').focus()`);
    const beepWindowStart = new Date();
    for (let i = 0; i < 6; i += 1) {
      await session.pressKey("KeyD");
      await session.pressKey("Space");
    }
    await session.holdKeys(["KeyD", "Space"], 260);
    await session.pressKey("KeyW");
    await session.pressKey("KeyJ");

    const canvasStats = await session.evalJson<{
      canvasDown: string[];
      canvasRepeats: number;
      canvasUp: string[];
    }>(`window.__events`);
    assert.ok(canvasStats.canvasDown.includes("KeyD"), "canvas must receive KeyD keydown");
    assert.ok(canvasStats.canvasDown.includes("Space"), "canvas must receive Space keydown");
    assert.ok(canvasStats.canvasDown.includes("KeyW"), "canvas must receive KeyW keydown");
    assert.ok(canvasStats.canvasDown.includes("KeyJ"), "canvas must receive KeyJ keydown");
    assert.ok(canvasStats.canvasRepeats >= 2, `canvas holdKeys must emit repeat keydowns, got ${canvasStats.canvasRepeats}`);
    assert.ok(canvasStats.canvasUp.includes("KeyD"), "canvas must release KeyD");
    assert.ok(canvasStats.canvasUp.includes("Space"), "canvas must release Space");

    // 2. Non-editable <button>: Enter & Space must still activate clicks cleanly
    await session.evalJson(`document.getElementById('btn').focus()`);
    await session.pressKey("Enter");
    await session.pressKey("Space");
    const btnClicks = await session.evalJson<number>(`window.__events.btnClicks`);
    assert.equal(btnClicks, 2, `focused <button> must activate on BOTH Enter and Space (got ${btnClicks})`);

    // 3. Editable <input>: typing via pressKey inserts text AND Enter submits form
    await session.evalJson(`document.getElementById('txt').focus()`);
    await session.pressKey("a");
    await session.pressKey("b");
    await session.pressKey("Enter");
    const inputRes = await session.evalJson<{ val: string; submits: number }>(
      `({ val: document.getElementById('txt').value, submits: window.__events.formSubmits })`,
    );
    assert.equal(inputRes.val, "ab", `editable <input> must insert characters, got ${JSON.stringify(inputRes.val)}`);
    assert.equal(inputRes.submits, 1, "Enter in form <input> must submit form");

    // 4. Shadow DOM <input>: shadow-piercing editable detection preserves text insertion
    const shadowFocused = await session.evalJson<boolean>(`window.__focusShadowInput()`);
    assert.equal(shadowFocused, true);
    await session.pressKey("x");
    await session.pressKey("y");
    const shadowVal = await session.evalJson<string>(`window.__shadowInputVal()`);
    assert.equal(shadowVal, "xy", `Shadow DOM <input> must receive typed characters, got ${JSON.stringify(shadowVal)}`);

    // 5. contenteditable div: typing preserves text insertion
    await session.evalJson(`document.getElementById('ce').focus()`);
    await session.pressKey("z");
    const ceText = await session.evalJson<string>(`document.getElementById('ce').textContent`);
    assert.equal(ceText, "z");

    // 6. On macOS, verify systemsoundserverd emitted 0 NSBeep (actionID 4096) during our canvas key burst
    if (process.platform === "darwin") {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const startStr = formatLocalLogTimestamp(beepWindowStart);
        const logOut = execFileSync(
          "/usr/bin/log",
          [
            "show",
            "--style",
            "compact",
            "--start",
            startStr,
            "--predicate",
            'process == "systemsoundserverd" AND eventMessage CONTAINS "4096"',
          ],
          { encoding: "utf8", timeout: 5_000 },
        );
        const beepLines = logOut
          .split("\n")
          .filter((l) => l.includes("systemsoundserverd") && l.includes("4096"));
        assert.equal(
          beepLines.length,
          0,
          `Expected 0 macOS NSBeep (actionID 4096) during non-editable CDP key burst, got ${beepLines.length}:\n${beepLines.slice(0, 5).join("\n")}`,
        );
      } catch (err) {
        // Only fail on our assertion error; ignore if macOS unified log tool is unavailable in restricted sandboxes.
        if (err instanceof assert.AssertionError) throw err;
      }
    }
  });
});
