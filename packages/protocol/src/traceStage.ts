/** The gap between steps is still part of the same live turn, not a success. */
export function planningAfterActions(hasShell: boolean, hasOtherTool: boolean): string {
  if (hasShell) return hasOtherTool
    ? "执行了命令并已调用工具，正在思考下一步"
    : "执行了命令，正在思考下一步";
  return hasOtherTool ? "已调用工具，正在思考下一步" : "思考中…";
}

/** A reply can arrive between React's commit and the typewriter's first RAF.
 * Show one complete code point immediately, not a waiting placeholder or a flash
 * of the entire answer followed by it shrinking back to its first character. */
export function firstReplyFrame(displayed: string, target: string): string {
  if (displayed.trim()) return displayed;
  const index = target.search(/\S/);
  if (index < 0) return "";
  const point = target.codePointAt(index)!;
  if (point >= 0xd800 && point <= 0xdfff) return "";
  return target.slice(0, index + (point > 0xffff ? 2 : 1));
}

/** An outstanding receipt must never hide a question or suggest it will answer itself. */
export function canShowPendingResponse(status: string | undefined, pending: boolean): boolean {
  return status !== "blocked" && pending;
}
