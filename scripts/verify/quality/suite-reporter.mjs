/**
 * Only node:test lifecycle events are evidence. In particular, user stdout is
 * not a test result, and the runner's fallback "file passed" after a zero-match
 * filter is not a test. The worker summary precedes that synthetic file event.
 */
import { relative, sep } from "node:path";

// Never put assertion values, stderr, stack traces or an arbitrary exception
// message in shared artifacts. Only serialize categories we can recognize.
function failureKind(error) {
  if (error?.failureType === "testTimeoutFailure") return "timeout";
  const cause = error?.cause ?? error;
  if (cause?.code === "ERR_ASSERTION" || cause?.name === "AssertionError") return "assertion";
  if (["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(cause?.code)) return "module";
  if (cause?.name === "SyntaxError") return "syntax";
  if (cause?.name === "ReferenceError") return "reference";
  if (cause?.name === "TypeError") return "type";
  return "unclassified";
}

export default async function* suiteReporter(events) {
  const cases = [];
  const errors = [];
  let worker;
  let runner;
  for await (const { type, data } of events) {
    if (type === "test:summary") {
      if (data.file) {
        if (worker) errors.push("重复测试文件汇总");
        worker = data.counts;
      } else {
        runner = data.counts;
      }
      continue;
    }
    if (type !== "test:pass" && type !== "test:fail") continue;
    const { name, line, file, details, skip, todo } = data;
    const status = skip !== undefined ? "skipped" : todo !== undefined ? "todo"
      : type === "test:pass" ? "passed" : details.error?.failureType === "cancelledByParent" ? "cancelled" : "failed";
    if (status !== "passed") {
      errors.push(`${name} (${status === "failed" ? failureKind(details.error) : status})`);
    }
    // Suites wrap their children; counting them would double count. A worker
    // with no registered test also emits one file-level pass after its summary.
    if (details.type !== "test" || worker) continue;
    cases.push({
      name, status, line, durationMs: details.duration_ms,
      ...(status === "failed" ? { failure: failureKind(details.error) } : {}),
      file: file && relative(process.cwd(), file).split(sep).join("/"),
    });
  }
  yield JSON.stringify({ cases, worker, runner, errors });
}
