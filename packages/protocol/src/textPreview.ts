/** Take a code-point prefix (not UTF-16 units); an ellipsis means at least one was omitted. */
export function clipCodePoints(s: string, n: number): string {
  if (s.length <= n || Number.isNaN(n)) return s;
  // Preserve legacy slice semantics for callers specifying a negative end index.
  if (n < 0) return Array.from(s).slice(0, n).join("") + "…";
  let end = 0;
  for (let left = Math.floor(n); left > 0 && end < s.length; left--) {
    end += s.codePointAt(end)! > 0xffff ? 2 : 1;
  }
  return end < s.length ? s.slice(0, end) + "…" : s;
}
