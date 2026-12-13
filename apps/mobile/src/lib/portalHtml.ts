// Keep summaries short even when one element contains an entire embedded movie.
const SUMMARY_CHARS = 4_000;
export const HTML_SNIPPET_BYTES = 64 * 1024;

export function mobileHtmlSummary(html: string, direct: boolean): string {
  if (!html && !direct) return "HTML 文件为空";
  const text = html
    .slice(0, HTML_SNIPPET_BYTES)
    .replace(/<[^>]*(?:>|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, SUMMARY_CHARS) || (direct ? "点按原文查看网页" : "此网页没有可预览的文字");
}
