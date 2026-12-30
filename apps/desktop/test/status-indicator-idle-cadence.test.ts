import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/status-indicator.css", import.meta.url), "utf8");

test("visible idle equalizers keep moving with synchronized steps; active cadence stays smooth", () => {
  const blocks = Array.from(css.matchAll(/([^{}]+)\{([^{}]+)\}/g));
  const block = blocks.find(([, selector]) => selector.includes("data-user-idle") &&
    selector.includes("data-blurred") && selector.trim().endsWith(".si-eq-bar"));
  assert.ok(block, "visible inactive equalizer should use the low-cost cadence");
  const body = block[2];
  const steps = Number(/steps\((\d+)/.exec(body)?.[1]);
  const seconds = Number(/animation-duration:\s*([\d.]+)s/.exec(body)?.[1]);
  const phase = Number(/--si-beat:\s*([\d.]+)s/.exec(body)?.[1]);
  // Bounce travels up then down, so each bar has two sets of steps per cycle.
  assert.ok(steps >= 3 && seconds > 0 && 2 * steps / seconds <= 10);
  assert.ok(Math.abs(seconds / (steps * 2) - phase) < 0.0001, "align all three animation phases");
  assert.doesNotMatch(body, /paused|animation:\s*none/);
  assert.match(css, /\.si-eq-bar\s*\{[^}]*animation:\s*si-eq-bounce [\d.]+s ease-in-out infinite/);
});
