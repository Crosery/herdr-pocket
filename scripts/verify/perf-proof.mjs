// Known scenarios and their original budgets are independently pinned. A
// malformed diagnostic, an omitted suite or a truthy string is not evidence.
import { readFileSync } from "node:fs";

export const limits = JSON.parse(readFileSync(new URL("./perf-budgets.json", import.meta.url), "utf8"));

export function parseBudget(value) {
  const match = typeof value === "string" && /^(<=|>=|==) (\d+(?:\.\d+)?) ?(ms|rpcs|fps|frames|seq)$/.exec(value);
  if (!match || !Number.isFinite(Number(match[2]))) throw new Error("Invalid performance budget");
  return { op: match[1], limit: Number(match[2]), unit: match[3] };
}

function meets(measured, { op, limit }) {
  if (!Number.isFinite(measured) || measured < 0) return false;
  return op === "<=" ? measured <= limit : op === ">=" ? measured >= limit : measured === limit;
}

export function verifyBudgetChange(before, after = limits) {
  for (const [suite, cases] of Object.entries(before)) {
    for (const [id, columns] of Object.entries(cases)) {
      for (const [key, budget] of Object.entries(columns)) {
        const previous = parseBudget(budget);
        const current = after[suite]?.[id];
        if (!current || !Object.hasOwn(current, key)) throw new Error("Removed metric: " + id + "/" + key);
        const next = parseBudget(current[key]);
        if (next.unit !== previous.unit || next.op !== previous.op || !meets(next.limit, previous)) {
          throw new Error("Weaker budget: " + id + "/" + key);
        }
      }
    }
  }
}

export function evaluateEvidence({ scenarios, suite, filtered, summary, markers }) {
  const declared = suite === "all" ? Object.values(limits) : [limits[suite]];
  const pending = new Map(declared.flatMap(cases => Object.entries(cases)));
  const metrics = [];
  const gaps = [];
  if (!summary || summary.tests !== scenarios.length || summary.skipped || summary.tests !== summary.pass + summary.fail)
    gaps.push("Each executed test must supply one report, without skips or cancellation");
  if (markers !== scenarios.length || !scenarios.length)
    gaps.push("Incomplete or malformed performance diagnostics");
  for (const { id, title, metrics: readings } of scenarios) {
    const columns = pending.get(id);
    if (!columns) {
      gaps.push("Duplicate or unknown scenario: " + id);
      continue;
    }
    pending.delete(id);
    const keys = new Set(Object.keys(columns));
    for (const reading of readings) {
      const key = reading?.metric;
      if (!keys.delete(key)) {
        gaps.push("Duplicate or unknown metric in " + id);
        continue;
      }
      const budget = columns[key];
      const goal = parseBudget(budget);
      const { measured, unit } = reading;
      const valid = unit === goal.unit && budget === reading.budget && typeof reading.pass === "boolean" &&
        Number.isFinite(measured) && measured >= 0 && (["ms","fps"].includes(unit) || Number.isSafeInteger(measured));
      if (!valid) gaps.push("Invalid evidence: " + id + "/" + key);
      metrics.push({ scenario: id, title, metric: key, measured, unit, budget, pass: valid && reading.pass && meets(measured, goal) });
    }
    for (const key of keys) gaps.push("Missing metric: " + id + "/" + key);
  }
  if (!filtered) for (const id of pending.keys()) gaps.push("Missing scenario: " + id);
  return { metrics, gaps };
}
