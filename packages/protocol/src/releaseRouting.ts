// ---------------------------------------------------------------------------
// Regions and download sources. Pure functions: the CLI, the host daemon, the install
// scripts and the desktop app make the same decision from the same inputs.
// ---------------------------------------------------------------------------

/** `cn`: mainland China, where GitHub is slow or cut, so mirrors go first. `global`: everywhere else. */
export type Region = "cn" | "global";

/** One source's answer in a race. `ms` is the time to a usable answer (or to the failure). */
export interface SourceProbe {
  source: string;
  ok: boolean;
  ms: number;
  error?: string;
}
