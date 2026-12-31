/**
 * Normalizes absolute or `~/` paths that fall strictly inside an agent's working directory
 * into clean workspace-relative paths for `files.list` / `files.read` RPCs.
 *
 * Security invariant:
 * - Paths outside `agentCwd` (including sibling prefixes like `/workspace/demo-evil` vs `/workspace/demo`
 *   or traversal segments `..`) are NEVER rewritten and are returned verbatim so `hostd`'s `resolveInside`
 *   boundary enforces strict refusal.
 */

function splitDriveOrRoot(p: string): { root: string; rest: string; windows: boolean } | null {
  const norm = p.replace(/\\/g, "/");
  if (/^[A-Za-z]:(?:\/|$)/.test(norm)) {
    const drive = norm.slice(0, 2).toLowerCase();
    const rest = norm.slice(2).replace(/^\/+/, "");
    return { root: `${drive}/`, rest, windows: true };
  }
  if (norm === "~" || norm.startsWith("~/")) {
    return { root: "~/", rest: norm === "~" ? "" : norm.slice(2), windows: false };
  }
  if (norm.startsWith("/")) {
    return { root: "/", rest: norm.slice(1), windows: false };
  }
  return null;
}

function splitCleanSegments(rest: string): string[] | null {
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    out.push(part);
  }
  return out;
}

export function normalizeAgentRelativeFilePath(
  rawPath: string | undefined,
  agentCwd: string | undefined,
  opts?: { omitRoot?: boolean },
): string | undefined {
  const trimmed = rawPath?.trim();
  if (!trimmed) return undefined;
  const cwdTrimmed = agentCwd?.trim();
  if (!cwdTrimmed) return trimmed;

  const target = splitDriveOrRoot(trimmed);
  if (!target) return trimmed; // Already relative.
  const base = splitDriveOrRoot(cwdTrimmed);
  if (!base || base.root !== target.root) return trimmed;

  const baseSegs = splitCleanSegments(base.rest);
  const targetSegs = splitCleanSegments(target.rest);
  if (!baseSegs || !targetSegs) return trimmed;
  if (targetSegs.length < baseSegs.length) return trimmed;

  const cmp = (a: string, b: string) => (base.windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (let i = 0; i < baseSegs.length; i += 1) {
    if (!cmp(baseSegs[i]!, targetSegs[i]!)) return trimmed;
  }

  const relSegs = targetSegs.slice(baseSegs.length);
  if (relSegs.length === 0) {
    return opts?.omitRoot ? undefined : ".";
  }
  return relSegs.join("/");
}
