/**
 * Narrow filter shared by desktop error telemetry entry points (`actionTelemetry.ts` and `bridge.ts`)
 * to suppress benign Monaco Editor internal cancellation rejections (`Canceled`) without ever
 * swallowing arbitrary application or network errors named "Canceled".
 */
const MONACO_CANCEL_STACK_RE =
  /(?:vendor-monaco|monaco-editor|vs\/base\/common\/async|vs\/editor\/|\/monaco\/|Delayer\.cancel|Object\.cancel)/i;

export function isBenignMonacoCanceledRejection(reason: unknown): boolean {
  if (!reason || typeof reason !== "object") return false;
  const r = reason as { name?: unknown; message?: unknown; stack?: unknown };
  const name = typeof r.name === "string" ? r.name : "";
  const message = typeof r.message === "string" ? r.message : "";
  const isCancelMsg =
    name === "Canceled" ||
    name === "Cancelled" ||
    message === "Canceled" ||
    message === "Cancelled";
  if (!isCancelMsg) return false;
  const stack = typeof r.stack === "string" ? r.stack : "";
  if (!stack) return false;
  return MONACO_CANCEL_STACK_RE.test(stack);
}
