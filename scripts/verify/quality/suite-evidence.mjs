import { stripVTControlCharacters } from "node:util";

const UNPARSED = Object.freeze({ totalCases: 0, passedCases: 0, failedCases: 0, parsed: false });
const INCOMPLETE_STATUSES = new Set(["skipped", "todo", "cancelled"]);
const validCount = (n) => Number.isSafeInteger(n) && n >= 0;

function readScript(text, check = {}) {
  const cases = [];
  const seen = new Set();
  const errors = [];
  let closed = false;
  for (const line of text.split(/\r?\n/)) {
    const ratio = /^(?:\[([\w-]+)\]\s+)?ALL PASS:\s*(\d+)\s*\/\s*(\d+)\b/.exec(line);
    if (ratio) {
      if (closed || Number(ratio[2]) !== cases.length || Number(ratio[3]) !== cases.length ||
          cases.some((c) => c.status !== "passed") || (check.scriptTag && ratio[1] !== check.scriptTag)) {
        errors.push("脚本汇总与实跑明细不符");
      }
      closed = true;
      continue;
    }
    const row = /^\[([\w-]+)\]\s+(PASS|FAIL|SKIP|TODO)\b\s*(\S+)?(?:\s+\((\d+(?:\.\d+)?)ms\))?/.exec(line);
    if (!row) continue;
    const [, tag, state, name, elapsed] = row;
    if (closed || !name || seen.has(name) || (check.scriptTag && tag !== check.scriptTag)) {
      errors.push(`脚本用例标识重复或无效: ${name ?? ""}`);
      continue;
    }
    seen.add(name);
    const status = { PASS: "passed", FAIL: "failed", SKIP: "skipped", TODO: "todo" }[state];
    cases.push({ name, status, ...(elapsed && { durationMs: Number(elapsed) }) });
  }
  if (check.mode === "script" && !closed && !cases.some((c) => c.status === "failed")) {
    errors.push("脚本没有输出完整结束汇总");
  }
  return { cases, errors };
}

/** Legacy human-summary reader. Never used as proof by the test runner. */
export function parseBenchmarkOutputSummary(output, _exitCode, mode = "test") {
  const text = stripVTControlCharacters(String(output ?? ""));
  if (mode === "script") {
    const { cases, errors } = readScript(text);
    if (errors.length || !cases.length) return UNPARSED;
    const passedCases = cases.filter((c) => c.status === "passed").length;
    return { totalCases: cases.length, passedCases, failedCases: cases.length - passedCases, parsed: true };
  }
  const counters = {};
  for (const [, key, raw] of text.matchAll(/^[ \t]*(?:ℹ|#)\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)[ \t]*\r?$/gm)) {
    if (Object.hasOwn(counters, key) || !validCount(Number(raw))) return UNPARSED;
    counters[key] = Number(raw);
  }
  const { tests, pass, fail, cancelled = 0, skipped = 0, todo = 0 } = counters;
  const failedCases = fail + cancelled + skipped + todo;
  if (!tests || tests !== pass + failedCases) return UNPARSED;
  return { totalCases: tests, passedCases: pass, failedCases, parsed: true };
}

function readNode(text, file) {
  let report;
  try { report = JSON.parse(text); } catch { /* process crashed or produced no evidence */ }
  const { worker, runner, errors = [] } = report ?? {};
  const cases = Array.isArray(report?.cases) ? report.cases : [];
  const passed = cases.filter((c) => c.status === "passed").length;
  const complete = [worker, runner].every((c) => c?.tests === cases.length && c.passed === passed &&
    c.failed + c.cancelled + c.skipped + c.todo === cases.length - passed);
  const invalidSource = cases.some((c) => c.file !== file || !Number.isSafeInteger(c.line) || c.line <= 0 ||
    !Number.isFinite(c.durationMs) || c.durationMs < 0);
  return {
    cases: cases.map(({ file: _file, ...c }) => c),
    errors,
    invalid: !complete || invalidSource || worker?.cancelled > 0 || worker?.skipped > 0 || worker?.todo > 0 ||
      // describe.skip and describe.todo may not contribute to the leaf test counts.
      (errors.length > 0 && passed === cases.length),
  };
}

/** Check registered coverage, row uniqueness and consistency, also on replay. */
export function suiteEvidenceError(check, result) {
  if (!result || result.pendingOptional) return "缺少必测套件";
  const { cases, totalCases, passedCases, failedCases } = result;
  if (result.file !== check.file || result.id !== check.id) return "套件标识或文件不符";
  if (!Array.isArray(cases) || !cases.length) return "无实跑用例明细";
  if (cases.length < (check.minimumCases ?? 1)) return `必测用例不足 (${cases.length}/${check.minimumCases})`;
  const pattern = check.testNamePattern && new RegExp(check.testNamePattern);
  const names = new Set();
  for (const c of cases) {
    const name = typeof c?.name === "string" && c.name.trim();
    if (!name || names.has(name)) return `用例名为空或重复: ${name || ""}`;
    if (pattern && !pattern.test(name)) return `用例名称与登记筛选条件不符: ${name}`;
    names.add(name);
    if (INCOMPLETE_STATUSES.has(c.status)) return `${name}: ${c.status}`;
    if (c.status !== "passed" && c.status !== "failed") return `${name}: 无效状态`;
  }
  if (check.requiredCaseIds && (check.requiredCaseIds.length !== names.size ||
      check.requiredCaseIds.some((id) => !names.has(id)))) return "脚本的必测用例标识缺失或被替换";
  if (totalCases !== cases.length || passedCases !== cases.filter((c) => c.status === "passed").length ||
      failedCases !== totalCases - passedCases || (result.ok && (result.exitCode !== 0 || failedCases))) {
    return "套件状态、汇总与用例明细不符";
  }
  if (result.incomplete) return result.errorSummary || "套件证据不完整";
  return "";
}

export function collectSuiteEvidence(check, proc, file) {
  const script = check.mode === "script";
  const data = script
    ? readScript(stripVTControlCharacters(`${proc.stdout ?? ""}\n${proc.stderr ?? ""}`), check)
    : readNode(proc.stdout, file);
  const { cases, errors } = data;
  const passedCases = cases.filter((c) => c.status === "passed").length;
  const result = {
    id: check.id, file: check.file, cases, totalCases: cases.length, passedCases,
    failedCases: cases.length - passedCases,
  };
  const invalid = suiteEvidenceError(check, result);
  const incomplete = Boolean(invalid || data.invalid || (script && errors.length) ||
    proc.error || proc.signal || (proc.status !== 0 && !result.failedCases));
  const ok = !incomplete && !result.failedCases && proc.status === 0;
  return {
    ...result, ok, incomplete,
    errorSummary: ok ? "" : (proc.error?.message || invalid || errors[0] ||
      (incomplete ? "测试进程无完整有效证据" : "用例失败")).split("\n")[0].slice(0, 180),
  };
}

/** Align checks with the immutable registry. Do not count duplicated rows or
 * trust arbitrary pass totals when the worker evidence contradicts them. */
export function registeredResults(spec, results) {
  const byId = new Map(spec.checks.map((c) => [c.id, []]));
  const unexpected = [];
  for (const result of results) {
    if (byId.has(result?.id)) byId.get(result.id).push(result);
    else unexpected.push(result?.id);
  }
  const checks = spec.checks.map((check) => {
    const matches = byId.get(check.id);
    const result = matches.length === 1 ? matches[0] : null;
    const reason = matches.length > 1 ? "套件重复" : suiteEvidenceError(check, result) ||
      (result.ok !== (result.exitCode === 0 && !result.failedCases) ? "进程退出状态与结果不符" : "");
    if (!reason) return result;
    const cases = Array.isArray(result?.cases) && result.file === check.file ? result.cases : [];
    const unique = [...new Map(cases.filter((c) => c?.name).map((c) => [c.name, c])).values()];
    const passedCases = unique.filter((c) => c.status === "passed").length;
    return {
      id: check.id, file: check.file, title: check.title,
      ok: false, incomplete: true, pendingOptional: false,
      cases: unique, totalCases: unique.length, passedCases, failedCases: unique.length - passedCases,
      durationMs: result?.durationMs ?? 0, exitCode: result?.exitCode ?? -1,
      errorSummary: result?.errorSummary || reason, rawOutput: result?.rawOutput || reason,
    };
  });
  return { checks, unexpected };
}
