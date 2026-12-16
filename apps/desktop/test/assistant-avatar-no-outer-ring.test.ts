import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const callCssPath = join(import.meta.dirname, "../src/styles/assistant-call.css");
const appCssPath = join(import.meta.dirname, "../src/styles/app.css");

function extractRules(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "gm");
  return [...css.matchAll(re)].map((m) => m[1] ?? "");
}

test("assistant avatar never renders yellow alert ring, outline ring, border, or glow in any state", () => {
  const callCss = readFileSync(callCssPath, "utf8");
  const appCss = readFileSync(appCssPath, "utf8");

  // 1. Alert state must never paint a yellow/warn outer ring around .asst-bighead-frame
  const alertRules = extractRules(callCss, ".asst-avatar-stage.is-expr-alert .asst-bighead-frame");
  assert.ok(alertRules.length >= 1, "expected .asst-avatar-stage.is-expr-alert .asst-bighead-frame rule");
  for (const body of alertRules) {
    assert.doesNotMatch(body, /--warn-text/, "alert avatar frame must not paint yellow --warn-text ring");
    assert.match(body, /box-shadow:\s*none\s*;/, "alert avatar frame must keep box-shadow: none");
  }

  // 2. Base, stage, welcome, and right-rail card frames must all have zero border and zero box-shadow
  for (const sel of [
    ".asst-bighead-frame",
    ".asst-avatar-stage.is-stage .asst-bighead-frame",
    ".asst-avatar-stage.is-welcome .asst-bighead-frame",
  ]) {
    const rules = extractRules(callCss, sel);
    assert.ok(rules.length >= 1, `expected ${sel} rule`);
    for (const body of rules) {
      assert.match(body, /border:\s*0\s*;/, `${sel} must have border: 0`);
      assert.match(body, /box-shadow:\s*none\s*;/, `${sel} must have box-shadow: none`);
    }
  }

  const cardRules = extractRules(appCss, ".v3-dot-card-head .asst-bighead-frame");
  assert.ok(cardRules.length >= 1, "expected .v3-dot-card-head .asst-bighead-frame rule");
  for (const body of cardRules) {
    assert.match(body, /border:\s*0\s*;/);
    assert.match(body, /box-shadow:\s*none\s*;/);
  }

  // 3. No orbit ring, wake ripple, mascot halo, or welcome aura may remain visible
  for (const sel of [
    ".asst-bighead-orbit-ring",
    ".asst-dot-wake-ripple",
    ".asst-dot-mascot-halo",
    ".asst-dot-welcome-aura",
  ]) {
    const rules = extractRules(callCss, sel);
    assert.ok(
      rules.some((body) => /display:\s*none\s*;/.test(body)),
      `${sel} must be hidden with display: none`,
    );
  }
});
