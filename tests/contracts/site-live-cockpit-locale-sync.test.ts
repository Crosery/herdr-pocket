import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const heroSrc = readFileSync(resolve(REPO_ROOT, "apps/site/src/hero.ts"), "utf8");
const indexHtml = readFileSync(resolve(REPO_ROOT, "apps/site/index.html"), "utf8");

test("BUG-SITE-COCKPIT-LOCALE-01: Xiaoyang live cockpit tracks activePromptKey & isThinking across initial load and onLang switches", () => {
  assert.match(indexHtml, /id="live-xy-user"/, "expected #live-xy-user element in apps/site/index.html");
  assert.match(indexHtml, /id="live-xy-reply"/, "expected #live-xy-reply element in apps/site/index.html");
  assert.match(indexHtml, /id="live-xy-thinking"/, "expected #live-xy-thinking element in apps/site/index.html");

  assert.match(heroSrc, /let\s+activePromptKey\s*=\s*"waiting"/, "hero.ts must persist activePromptKey across locale switches");
  assert.match(heroSrc, /let\s+isThinking\s*=\s*false/, "hero.ts must track in-progress reply state across locale switches");
  assert.match(heroSrc, /const\s+renderActivePrompt\s*=\s*\(\)\s*=>/, "hero.ts must centralize prompt rendering in renderActivePrompt");

  // Initial render AND onLang handler must both invoke renderActivePrompt()
  const initBlock = heroSrc.slice(heroSrc.indexOf("// Initial render + language sync"));
  const calls = initBlock.match(/renderActivePrompt\(\)/g) ?? [];
  assert.equal(calls.length, 2, "renderActivePrompt() must run on both initial load and every onLang() callback");

  // askPrompt updates activePromptKey & isThinking and re-renders via renderActivePrompt()
  const askBlock = heroSrc.slice(heroSrc.indexOf("const askPrompt"), heroSrc.indexOf("xyPromptBtns.forEach"));
  assert.match(askBlock, /activePromptKey\s*=\s*key/);
  assert.match(askBlock, /isThinking\s*=\s*true/);
  assert.match(askBlock, /isThinking\s*=\s*false/);
  assert.ok((askBlock.match(/renderActivePrompt\(\)/g) ?? []).length >= 2);
});
