import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const swarmCss = readFileSync(new URL("../src/styles/subagent-composer.css", import.meta.url), "utf8");
const subagentNav = readFileSync(new URL("../src/components/SubagentNav.tsx", import.meta.url), "utf8");
const runtimePopover = readFileSync(new URL("../src/components/InstanceRuntimePopover.tsx", import.meta.url), "utf8");
const inlineWorkspace = readFileSync(new URL("../src/components/AssistantInlineWorkspace.tsx", import.meta.url), "utf8");

test("swarm hive popover provides a unified vertical scroll container without nested scroll traps", () => {
  const scrollBodyRule = swarmCss.match(/\.sub-pop-scroll-body\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(scrollBodyRule, /flex:\s*1 1 auto;/);
  assert.match(scrollBodyRule, /min-height:\s*0;/);
  assert.match(scrollBodyRule, /overflow-y:\s*auto;/);
  assert.match(scrollBodyRule, /overscroll-behavior:\s*contain;/);

  const nestedListRule = swarmCss.match(
    /\.sub-pop\.is-swarm-hive \.sub-pop-scroll-body \.swarm-roster-list[^{]*\{([^}]*)\}/,
  )?.[1] ?? "";
  assert.match(nestedListRule, /max-height:\s*none;/);
  assert.match(nestedListRule, /overflow-y:\s*visible;/);

  const nestedBodyRule = swarmCss.match(
    /\.sub-pop\.is-swarm-hive \.sub-pop-scroll-body \.sub-pop-body\s*\{([^}]*)\}/,
  )?.[1] ?? "";
  assert.match(nestedBodyRule, /overflow-y:\s*visible;/);
});

test("SubagentNav wraps swarm hive content in .sub-pop-scroll-body, ignores internal scroll events, and logs swarm telemetry", () => {
  assert.match(subagentNav, /className=\{isSwarmHive \? "sub-pop-scroll-body" : undefined\}/);
  assert.match(subagentNav, /if \(e\?\.type === "scroll"\)[\s\S]*menuRef\.current\?\.contains\(target\)/);
  assert.match(subagentNav, /logAction\("ui",\s*"ui\.swarm\.open"/);
  assert.match(subagentNav, /logAction\("ui",\s*"ui\.swarm\.scroll"/);
});

test("InstanceRuntimePopover ignores internal popover scroll events in capture-phase window listener", () => {
  assert.match(runtimePopover, /if \(e\?\.type === "scroll"\)[\s\S]*popRef\.current\?\.contains\(target\)/);
});

test("AssistantSocialAccountsSpace guards concurrent QR starts, polls saving state, and renders structured diagnostics", () => {
  assert.match(inlineWorkspace, /startSeqRef\.current/);
  assert.match(inlineWorkspace, /status !== "saving"/);
  assert.match(inlineWorkspace, /data-testid="social-qr-hint"/);
  assert.match(inlineWorkspace, /data-testid="social-qr-diagnostics"/);
  assert.match(inlineWorkspace, /qrAttempt\.referenceId/);
});

test("assistant avatar omits outer orbit ring, wake ripple, and card border ring", () => {
  const callCss = readFileSync(new URL("../src/styles/assistant-call.css", import.meta.url), "utf8");
  const appCss = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  const orbitRule = callCss.match(/\.asst-bighead-orbit-ring\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(orbitRule, /display:\s*none;/);
  assert.match(callCss, /\.asst-dot-wake-ripple\s*\{\s*display:\s*none;\s*\}/);
  assert.match(appCss, /\.v3-dot-card-head \.asst-bighead-frame\s*\{[^}]*border:\s*0;[^}]*box-shadow:\s*none;/);
});
