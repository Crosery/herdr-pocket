#!/usr/bin/env node
/**
 * CI Prompt Budget & Quality Gate (`v0.3.46-beta.11` Track 2).
 *
 * Imports the real `systemPrompt()` from `apps/relay/src/assistant/prompts.ts`
 * and enforces hard UTF-8 byte ceilings on shipped prompts (`base.md`, `text.md`,
 * `woken.md`, rendered `woken`, rendered `text` confirm=false, and rendered `text`
 * confirm=true) plus positive-only framing rules.
 *
 * Usage:
 *   node scripts/verify/prompt-budget-gate.mjs [--json] [-h|--help]
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { systemPrompt } from "../../apps/relay/src/assistant/prompts.ts";
import { REPO_ROOT, formatTable, isDirectRun, normalizeCliArgs } from "./lib.mjs";

const USAGE = `Usage: node scripts/verify/prompt-budget-gate.mjs [options]

Enforces UTF-8 byte budgets and positive-framing rules on shipped assistant prompts
via the live systemPrompt() compiler:
  - base.md <= 4,800 B
  - text.md <= 1,100 B (and no negative anti-example wall)
  - woken.md <= 2,600 B (and rendered systemPrompt(name, 'woken', '') <= 2,600 B)
  - Rendered systemPrompt(name, 'text', '', { confirm: false }) <= 6,500 B
  - Rendered systemPrompt(name, 'text', '', { confirm: true }) <= 6,500 B

Options:
  --json      Emit machine-readable JSON report to stdout
  -h, --help  Show this help message
`;

/** Hard UTF-8 byte budgets defined by the v0.3.46-beta.11 Chat Brain specification. */
export const PROMPT_BYTE_BUDGETS = Object.freeze({
  baseMdMaxBytes: 4_800,
  textMdMaxBytes: 1_100,
  wokenMdMaxBytes: 2_600,
  renderedWokenMaxBytes: 2_600,
  renderedTextStaticMaxBytes: 6_500,
});

/** Disallowed negative anti-example wall markers in text.md (causes LLM pink-elephant imitation). */
const FORBIDDEN_TEXT_PROMPT_PATTERNS = [
  { id: "negative-anti-example-wall", re: /不要这样说[：:]/, reason: "Negative anti-example wall in text.md must be replaced with positive-only style examples" },
  { id: "negative-counterexample-block", re: /反面(?:例子|示范|示例)[：:]/, reason: "Negative counterexample lists in text.md degrade style fidelity" },
];

const DEFAULT_SAMPLE_ASSISTANT_NAME = "小羊";

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function readPromptFile(promptsDir, id) {
  const filePath = join(promptsDir, `${id}.md`);
  if (!existsSync(filePath)) {
    throw new Error(`Missing required prompt file: ${filePath}`);
  }
  return readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
}

/**
 * Evaluates all prompt byte budgets and framing invariants under `rootDir`,
 * calling the real `systemPrompt()` renderer for live rendered targets.
 */
export function checkPromptBudgets(rootDir = REPO_ROOT) {
  const promptsDir = join(rootDir, "apps", "relay", "src", "assistant", "prompts");
  const baseRaw = readPromptFile(promptsDir, "base");
  const textRaw = readPromptFile(promptsDir, "text");
  const wokenRaw = readPromptFile(promptsDir, "woken");

  const renderedWoken = systemPrompt(DEFAULT_SAMPLE_ASSISTANT_NAME, "woken", "");
  const renderedTextDirect = systemPrompt(DEFAULT_SAMPLE_ASSISTANT_NAME, "text", "", { confirm: false });
  const renderedTextAsk = systemPrompt(DEFAULT_SAMPLE_ASSISTANT_NAME, "text", "", { confirm: true });

  const checks = [
    {
      id: "base.md",
      path: "apps/relay/src/assistant/prompts/base.md",
      bytes: utf8Bytes(baseRaw),
      maxBytes: PROMPT_BYTE_BUDGETS.baseMdMaxBytes,
    },
    {
      id: "text.md",
      path: "apps/relay/src/assistant/prompts/text.md",
      bytes: utf8Bytes(textRaw),
      maxBytes: PROMPT_BYTE_BUDGETS.textMdMaxBytes,
    },
    {
      id: "woken.md",
      path: "apps/relay/src/assistant/prompts/woken.md",
      bytes: utf8Bytes(wokenRaw),
      maxBytes: PROMPT_BYTE_BUDGETS.wokenMdMaxBytes,
    },
    {
      id: "rendered:woken",
      path: "systemPrompt(name, 'woken', '')",
      bytes: utf8Bytes(renderedWoken),
      maxBytes: PROMPT_BYTE_BUDGETS.renderedWokenMaxBytes,
    },
    {
      id: "rendered:text(confirm=false)",
      path: "systemPrompt(name, 'text', '', { confirm: false })",
      bytes: utf8Bytes(renderedTextDirect),
      maxBytes: PROMPT_BYTE_BUDGETS.renderedTextStaticMaxBytes,
    },
    {
      id: "rendered:text(confirm=true)",
      path: "systemPrompt(name, 'text', '', { confirm: true })",
      bytes: utf8Bytes(renderedTextAsk),
      maxBytes: PROMPT_BYTE_BUDGETS.renderedTextStaticMaxBytes,
    },
  ].map((entry) => ({
    ...entry,
    ok: entry.bytes <= entry.maxBytes,
    headroomBytes: entry.maxBytes - entry.bytes,
  }));

  const violations = [];
  for (const c of checks) {
    if (!c.ok) {
      violations.push({
        rule: "prompt-byte-budget",
        target: c.id,
        file: c.path,
        message: `${c.id} is ${c.bytes} B, exceeding hard budget of ${c.maxBytes} B (+${c.bytes - c.maxBytes} B)`,
      });
    }
  }

  for (const rule of FORBIDDEN_TEXT_PROMPT_PATTERNS) {
    if (rule.re.test(textRaw)) {
      violations.push({
        rule: rule.id,
        target: "text.md",
        file: "apps/relay/src/assistant/prompts/text.md",
        message: rule.reason,
      });
    }
  }

  return {
    ok: violations.length === 0,
    exitCode: violations.length === 0 ? 0 : 1,
    budgets: PROMPT_BYTE_BUDGETS,
    checks,
    violations,
  };
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  if (parsed.values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const report = checkPromptBudgets(REPO_ROOT);
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify({ suite: "verify:prompt-budget", ...report }, null, 2)}\n`);
    process.exit(report.exitCode);
  }

  process.stdout.write("=== Prompt Byte Budget Gate ===\n");
  const rows = report.checks.map((c) => [
    c.id,
    `${c.bytes} B`,
    `${c.maxBytes} B`,
    `${c.headroomBytes >= 0 ? "+" : ""}${c.headroomBytes} B`,
    c.ok ? "PASS" : "FAIL",
  ]);
  process.stdout.write(
    `${formatTable(
      ["Target", "Actual", "Budget", "Headroom", "Status"],
      rows,
      ["left", "right", "right", "right", "left"],
    )}\n`,
  );

  if (report.violations.length > 0) {
    process.stderr.write(`\nFAIL: ${report.violations.length} prompt budget/framing violation(s):\n`);
    for (const v of report.violations) {
      process.stderr.write(`  x [${v.rule}] ${v.file} -- ${v.message}\n`);
    }
  } else {
    process.stdout.write("\nPASS: All assistant prompt byte budgets and framing checks satisfied.\n");
  }
  process.exit(report.exitCode);
}

if (isDirectRun(import.meta.url)) {
  main();
}
