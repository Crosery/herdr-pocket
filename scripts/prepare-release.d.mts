export interface ParsedReleaseSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string;
  raw: string;
}

export function parseSemver(raw: string): ParsedReleaseSemver | null;
export function compareSemver(a: ParsedReleaseSemver, b: ParsedReleaseSemver): number;
export function computeNextVersion(baseVersion: string, bump: string, customVersion?: string): string;
