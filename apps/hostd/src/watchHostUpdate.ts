// Loaded by the platform supervisor only for a single managed hostd upgrade.
import { watchHostUpdate } from "./hostdWatchdog.ts";

await watchHostUpdate(process.argv[2] ?? "").catch(() => {
  process.exitCode = 1;
});
