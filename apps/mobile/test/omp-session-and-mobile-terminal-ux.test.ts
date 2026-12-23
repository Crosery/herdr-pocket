import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  builtinSlashCommands,
  classifySlashAction,
  getBuiltinSlashCommands,
  slashCommandIconKind,
} from "../src/lib/slashCommands.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");

test("OMP builtin slash commands include /session with viewer classification and status icon", () => {
  const fromProtocol = getBuiltinSlashCommands("omp");
  const fromMobile = builtinSlashCommands("omp");

  const sessionCmd = fromProtocol.find((item) => item.name === "/session");
  assert.ok(sessionCmd, "expected /session in OMP builtin slash catalog");
  assert.equal(sessionCmd.category, "session");
  assert.equal(sessionCmd.argHint, "[info]");
  assert.equal(sessionCmd.description, "查看当前会话信息、路径与状态");

  assert.deepEqual(
    fromMobile.find((item) => item.name === "/session"),
    sessionCmd,
    "mobile slash SSOT wrapper must re-export OMP /session identically",
  );
  assert.equal(slashCommandIconKind(sessionCmd), "status");

  assert.equal(classifySlashAction("/session", "omp")?.actionKind, "viewer");
  assert.equal(classifySlashAction("/session info", "omp")?.actionKind, "viewer");
  assert.equal(classifySlashAction("/session explain this", "omp")?.actionKind, "prompt_turn");

  const desktopSlashSrc = readFileSync(
    resolve(REPO_ROOT, "apps/desktop/src/lib/slashCommands.ts"),
    "utf8",
  );
  assert.match(desktopSlashSrc, /^\s*session:\s*"status",$/m);
  const mobileSlashSrc = readFileSync(
    resolve(REPO_ROOT, "apps/mobile/src/lib/slashCommands.ts"),
    "utf8",
  );
  assert.match(mobileSlashSrc, /^\s*session:\s*"status",$/m);
});

test("TermKeyboard routes unmodified arrow keys and arrow repeat via optional onNamedKey", () => {
  const src = readFileSync(
    resolve(REPO_ROOT, "apps/mobile/src/components/TermKeyboard.tsx"),
    "utf8",
  );
  assert.match(src, /onNamedKey\?:\s*\(key:\s*string\)\s*=>\s*void/);
  assert.match(src, /const isArrowKey = \(key: string\) => key === "up" \|\| key === "down" \|\| key === "left" \|\| key === "right";/);
  assert.match(
    src,
    /if\s*\(onNamedKey\s*&&\s*k\.kind\s*===\s*"special"\s*&&\s*!mods\.ctrl\s*&&\s*!mods\.shift\s*&&\s*isArrowKey\(k\.key\)\)\s*\{\s*onNamedKey\(k\.key\);\s*\}\s*else\s*\{\s*onSend\(k\.kind === "char" \? padChar\(k\.ch, mods\) : padSpecial\(k\.key, mods\)\);\s*\}/,
  );
  assert.match(
    src,
    /if\s*\(onNamedKeyRef\.current\s*&&\s*isArrowKey\(held\)\)\s*\{\s*onNamedKeyRef\.current\(held\);\s*\}\s*else\s*\{\s*onSend\(padSpecial\(held, \{\}\)\);\s*\}/,
  );
});

test("Mobile detail.tsx enables model picker in terminal mode and wires TermKeyboard onNamedKey", () => {
  const src = readFileSync(
    resolve(REPO_ROOT, "apps/mobile/src/components/detail.tsx"),
    "utf8",
  );
  assert.match(
    src,
    /<TermKeyboard onSend=\{direct\.push\} onNamedKey=\{\(k\) => void press\(k\)\} onSystem=\{switchToSystem\} onClose=\{closePad\} \/>/,
  );
  assert.match(src, /\{!agent\.isShell && modelOpen \? \(\(\) => \{/);
  assert.doesNotMatch(src, /\{mode === "chat" && modelOpen \? \(\(\) => \{/);
  assert.match(
    src,
    /\{mode === "terminal" && !agent\.isShell \? \(\s*<Pressable[\s\S]*?disabled=\{!online\}[\s\S]*?openModelPicker\("model"\)[\s\S]*?accessibilityLabel="切换模型"/,
  );
});
