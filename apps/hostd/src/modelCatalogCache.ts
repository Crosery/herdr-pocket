import { parseAgyModelsText, parsePiModelsText, parseOmpModelsJson } from "./modelCatalogParsers.ts";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { normalizeSwitchHarness, type AgentModelOption } from "@herdr-pocket/protocol";
import { BRIDGE_MAX_DISCOVERED_MODELS, BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS, CLAUDE_CONTROL_PROBE_ARGS, parseClaudeControlListModelsOutput, resolveBridgeCliSpawnSpec } from "./acpBuiltinBridges.ts";
import { resolveAcpCatalogCachePath } from "./acpCatalogCache.ts";
import { sharedHeavyProbeGate, type ProbePriority } from "./rpcProbeIsolation.ts";

// Same deadline as bridge enumeration; half-hour positive TTL, one-minute
// negative TTL so opening a picker never launches a burst during an outage.
const FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024; // includes verbose model metadata
export const MAX_CATALOG_SCOPES = 256; // bounded per-daemon working set; evictions reload from disk
const COMMAND = new Map(Object.entries({
  claude: "claude", codex: "codex", antigravity: "agy", omp: "omp",
  opencode: "opencode", gemini: "gemini", pi: "pi",
}));
export function supportsCatalogProbe(harness: string): boolean {
  return COMMAND.has(normalizeSwitchHarness(harness));
}

export interface ModelProbe {
  harness: string;
  executable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  priority?: ProbePriority;
}
type Query = ModelProbe & { refresh?: boolean; waitForFresh?: boolean };
interface Catalog {
  models: AgentModelOption[];
  inputStamp: string;
  pending?: boolean;
  stale?: boolean;
  error?: string;
}
interface Entry extends Catalog { expires: number }
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** Keep the legacy synchronous launcher summaries bounded too. A named pipe,
 * device or oversized transcript must never block discovery on the daemon. */
export function readModelDocumentSync(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw new Error("catalog_input_invalid");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

export function configuredCodexCatalog(raw: string, home: string, profile: string): string | undefined {
  const file = /^\s*model_catalog_json\s*=\s*["']([^"'\n]+)["']/m.exec(raw)?.[1]?.trim();
  if (!file) return;
  return file.startsWith("~/") ? join(home, file.slice(2)) : resolve(profile, file);
}

async function document(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw new Error("catalog_input_invalid");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

async function executablePath(cmd: string, env: NodeJS.ProcessEnv) {
  if (isAbsolute(cmd)) return cmd;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue; // never search the project itself
    for (const suffix of process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const path = join(dir, cmd + suffix);
      if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
    }
  }
}

function inputs(harness: string, env: NodeJS.ProcessEnv) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const codex = env.CODEX_HOME || join(home, ".codex");
  switch (harness) {
    case "claude": return [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json")];
    case "codex": return [join(codex, "models_cache.json"), join(codex, "config.toml")];
    case "omp": return ["config.yml", "models.yml", "models.json"].map(name => join(home, ".omp", "agent", name));
    case "pi": return [join(home, ".pi", "agent", "models.json")];
    case "opencode": return [env.OPENCODE_CONFIG || join(config, "opencode", "opencode.json"), join(config, "opencode", "opencode.jsonc")];
    case "gemini": return [join(home, ".gemini", "settings.json")];
    case "antigravity": return [join(home, ".gemini", "antigravity-cli", "settings.json")];
    default: return [];
  }
}

async function stamp(query: ModelProbe, scope: string) {
  const paths = inputs(query.harness, query.env!);
  let identity = "";
  if (query.executable) {
    const path = await realpath(query.executable).catch(() => query.executable!);
    const info = await stat(path, { bigint: true }).catch(() => undefined);
    identity = [path, info?.dev, info?.ino, info?.mtimeNs, info?.size].join(":");
    // Hash small launch wrappers as well as native binary metadata. npm launchers
    // usually point one directory below their package manifest.
    if (info && info.size <= MAX_DOCUMENT_BYTES) paths.push(path);
    paths.push(join(dirname(path), "package.json"), join(dirname(dirname(path)), "package.json"));
  }
  const checksums = await Promise.all(paths.map(async path => {
    const data = await document(path).catch(() => undefined);
    if (data === undefined) return "absent";
    if (query.harness === "codex" && path === paths[1]) {
      const env = query.env!;
      const linked = configuredCodexCatalog(data, env.HOME || env.USERPROFILE || homedir(), dirname(path));
      if (linked) return [hash(data), await document(linked).then(hash, () => "absent")];
    }
    return hash(data);
  }));
  return hash(JSON.stringify([scope, identity, checksums]));
}

export function parseCodexOfflineCatalog(raw: string): AgentModelOption[] {
  const { models } = JSON.parse(raw);
  if (!Array.isArray(models)) throw new Error("invalid_codex_catalog");
  return models.flatMap((entry): AgentModelOption[] => {
    if (entry?.visibility !== "list" || typeof entry.slug !== "string" || !entry.slug.trim()) return [];
    const id = entry.slug.trim();
    const levels = Array.isArray(entry.supported_reasoning_levels)
      ? entry.supported_reasoning_levels.map((l: string | { effort?: unknown }) => typeof l === "string" ? l : l?.effort)
        .filter((l: unknown): l is string => typeof l === "string" && !!l.trim()) : undefined;
    return [{
      id, label: typeof entry.display_name === "string" && entry.display_name.trim() || id,
      source: "catalog", provider: "codex", verified: false, // offline hints, never live confirmation
      ...(levels ? { thinkingLevels: levels, supportedEfforts: levels, reasoning: !!levels.length } : {}),
      ...(levels?.includes(entry.default_reasoning_level) ? { defaultEffort: entry.default_reasoning_level } : {}),
    }];
  });
}

function probeEnv(env: NodeJS.ProcessEnv, home: string, harness: string): NodeJS.ProcessEnv {
  // Never inherit startup files, plugin paths, hook/helper commands, NODE_OPTIONS,
  // MCP settings, or a real profile. Only copy provider values and runtime basics.
  const safe: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home, TMPDIR: home,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", NO_COLOR: "1",
  };
  const providers = harness === "claude" ? ["ANTHROPIC", "CLAUDE_CODE"]
    : harness === "gemini" || harness === "antigravity" ? ["GOOGLE", "GEMINI"] : [];
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:PATH|SystemRoot|SYSTEMROOT|LANG|LC_ALL|HTTPS?_PROXY|NO_PROXY)$/.test(key)) safe[key] = value;
    for (const prefix of providers) {
      if (key.startsWith(prefix + "_") && /^(BASE_URL|API_KEY|AUTH_TOKEN|MODEL|MODEL_ID|MODEL_CAPABILITIES)$/.test(key.slice(prefix.length + 1))) safe[key] = value;
    }
  }
  return safe;
}

function runList(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string, priority: ProbePriority = "background") {
  return sharedHeavyProbeGate.run(
    () =>
      new Promise<string>((resolve, reject) => {
        const spec = resolveBridgeCliSpawnSpec(executable, args);
        const child = execFile(spec.command, spec.args, {
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          env, cwd, timeout: BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS, killSignal: "SIGKILL",
          maxBuffer: MAX_DOCUMENT_BYTES, encoding: "utf8", windowsHide: true,
        }, (err, stdout, stderr) => {
          if (err?.killed) reject(new Error("catalog_probe_timeout"));
          else if (/please (?:sign|log) in|authentication required|not (?:signed|logged) in|login required/i.test(stderr + "\n" + stdout)) reject(new Error("needs_sign_in"));
          else if (err) reject(new Error("catalog_probe_failed"));
          else resolve(stdout);
        });
        child.stdin?.on("error", () => {}); // EPIPE: process exit is handled above
        child.stdin?.end(input);
      }),
    priority,
  );
}

/** No chat turns: only local cache reads, documented list commands, or an
 * initialize control frame. Always use a disposable profile and working tree. */
export async function probeModelCatalog(query: ModelProbe): Promise<AgentModelOption[]> {
  const harness = normalizeSwitchHarness(query.harness);
  const env = query.env ?? process.env;
  const command = COMMAND.get(harness);
  if (!command) throw new Error("catalog_unsupported");
  if (harness === "codex") return parseCodexOfflineCatalog(await document(inputs(harness, env)[0]!));
  const executable = await executablePath(query.executable || command, env);
  if (!executable) throw new Error("catalog_binary_missing");
  const priority: ProbePriority = query.priority ?? "background";
  const work = await mkdtemp(join(tmpdir(), "pocket-catalog-"));
  try {
    const run = (args: string[], input?: string) => runList(executable, args, work, probeEnv(env, work, harness), input, priority);
    if (harness === "claude") {
      const request = { type: "control_request", request_id: randomUUID(), request: { subtype: "initialize" } };
      const raw = await run([...CLAUDE_CONTROL_PROBE_ARGS], JSON.stringify(request) + "\n");
      if (!raw.split("\n").some(line => {
        try {
          const msg = JSON.parse(line);
          return msg.type === "control_response" && msg.response?.subtype === "success" &&
            Array.isArray(msg.response.response?.models);
        } catch { return false; }
      })) throw new Error("catalog_initialize_failed");
      return parseClaudeControlListModelsOutput(raw).map(m => ({
        id: m.value, label: m.name, source: "catalog", verified: true,
        ...(m.thinkingLevels ? { thinkingLevels: m.thinkingLevels, supportedEfforts: m.thinkingLevels } : {}),
      }));
    }
    const listJson = async (args: string[]) => {
      const raw = await run(args);
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) || Array.isArray(parsed?.models)) return raw;
      } catch { /* Do not expose the CLI payload in a parser error. */ }
      throw new Error("invalid_catalog");
    };
    const verified = (options: AgentModelOption[]) => options.map(m => ({
      ...m, verified: true, ...(m.thinkingLevels ? { supportedEfforts: m.thinkingLevels } : {}),
    }));
    if (harness === "pi") return verified(parsePiModelsText(await run(["--list-models"])));
    if (harness === "omp") return verified(parseOmpModelsJson(await listJson(["models", "--json", "--no-extensions"])));
    if (harness === "antigravity") return verified(parseAgyModelsText(await run(["models"])));
    const acp = await import("./acpAssistantRunner.ts");
    const models = harness === "gemini"
      ? acp.parseGeminiModelsJsonOutput(await listJson(["models", "list", "-o", "json"]))
      : acp.parseOpencodeVerboseModelsOutput(await run(["models", "--verbose"]));
    return verified(models.map(({ id, label, reasoning, thinkingLevels }) => ({
      id, label: label || id, reasoning, thinkingLevels, source: "catalog",
    })));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function validEntry(entry: Entry, inputStamp: string): boolean {
  return entry?.inputStamp === inputStamp && Number.isFinite(entry.expires) &&
    entry.expires <= Date.now() + FRESH_MS && Array.isArray(entry.models) &&
    entry.models.length <= BRIDGE_MAX_DISCOVERED_MODELS && entry.models.every(m =>
      typeof m?.id === "string" && !/[\r\n\0]/.test(m.id) && typeof m.label === "string" &&
      m.source === "catalog" && (!m.thinkingLevels || Array.isArray(m.thinkingLevels) && m.thinkingLevels.every(l => typeof l === "string")));
}

async function persist(path: string, value: Entry) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** SWR is valid only within one input stamp. Replacing a binary/config while
 * a probe is running cannot publish that probe into the new provider scope. */
export class ModelCatalogCache {
  private readonly entries = new Map<string, Entry>();
  private readonly flights = new Map<string, Promise<Entry>>();
  private readonly inspect = new Map<string, Promise<Catalog>>();
  private readonly probe: typeof probeModelCatalog;
  constructor(probe: typeof probeModelCatalog = probeModelCatalog) { this.probe = probe; }

  async read(query: Query): Promise<Catalog> {
    const harness = normalizeSwitchHarness(query.harness);
    if (!COMMAND.has(harness)) return { models: [], inputStamp: "" };
    const env = { ...(query.env ?? process.env) };
    // Only the digest leaves this call. Never persist provider URLs or credentials.
    const envKey = hash(JSON.stringify(Object.entries(env)
      .filter(([key]) => /^(?:ANTHROPIC|CLAUDE|CODEX|GOOGLE|GEMINI|OPENAI|OPENCODE|AGY|OMP|PI|XDG|ATMAMIS|ATMA|HERDR_POCKET)_|^(?:PATH|HOME|USERPROFILE|SystemRoot|SYSTEMROOT|LANG|LC_ALL|HTTPS?_PROXY|NO_PROXY)$/.test(key))
      .sort(([a], [b]) => a.localeCompare(b))));
    const scope = hash(JSON.stringify([harness, resolve(query.cwd || env.HOME || env.USERPROFILE || homedir()), query.executable, envKey]));
    const key = scope + ":" + !!query.refresh + ":" + !!query.waitForFresh;
    let active = this.inspect.get(key);
    if (!active) {
      active = this.lookup({ ...query, harness, env }, scope).finally(() => this.inspect.delete(key));
      this.inspect.set(key, active);
    }
    return structuredClone(await active);
  }

  private async lookup(query: Query & { env: NodeJS.ProcessEnv }, scope: string, retry = true): Promise<Catalog> {
    const executable = await executablePath(query.executable || COMMAND.get(query.harness)!, query.env);
    const probe: ModelProbe = { ...query, executable, priority: query.waitForFresh || query.refresh ? "high" : "background" };
    const inputStamp = await stamp(probe, scope);
    const path = join(dirname(resolveAcpCatalogCachePath(query.harness, query.env)), "discovery", scope + ".json");
    let prior = this.entries.get(scope);
    if (!prior) {
      prior = await document(path).then(raw => JSON.parse(raw) as Entry).catch(() => undefined);
      if (prior && validEntry(prior, inputStamp)) this.remember(scope, prior);
    }
    if (prior && !validEntry(prior, inputStamp)) prior = undefined;
    if (prior && prior.expires > Date.now() && !query.refresh) return prior;
    let active = this.flights.get(scope);
    if (!active) {
      active = (async (): Promise<Entry> => {
        let value: Entry;
        try {
          const models = await this.probe(probe);
          value = { inputStamp, expires: Date.now() + FRESH_MS, models: models.slice(0, BRIDGE_MAX_DISCOVERED_MODELS) };
          if (!validEntry(value, inputStamp)) throw new Error("invalid_catalog");
        } catch (err) {
          const code = err instanceof Error ? err.message : "";
          const error = ["needs_sign_in", "catalog_probe_timeout", "catalog_binary_missing", "catalog_initialize_failed"].includes(code) ? code : "catalog_probe_failed";
          value = { inputStamp, expires: Date.now() + RETRY_MS, error, models: prior?.models ?? [], stale: !!prior };
        }
        if (await stamp(probe, scope) !== inputStamp) return { models: [], inputStamp, expires: 0, pending: true };
        if (!value.error) await persist(path, value).catch(() => {});
        this.remember(scope, value);
        return value;
      })().finally(() => this.flights.delete(scope));
      this.flights.set(scope, active);
    }
    if (query.waitForFresh || query.refresh) {
      const result = await active;
      if (result.inputStamp === inputStamp && !result.pending) return result;
      // One clean retry if inputs changed while the child was running; rapidly
      // flapping files must not keep a refresh request alive indefinitely.
      return retry ? this.lookup(query, scope, false) : { inputStamp, models: [], pending: true };
    }
    void active.catch(() => {});
    return { models: prior?.models ?? [], inputStamp, pending: true, stale: !!prior };
  }

  private remember(scope: string, entry: Entry) {
    this.entries.set(scope, entry);
    if (this.entries.size > MAX_CATALOG_SCOPES) this.entries.delete(this.entries.keys().next().value!);
  }
}

export const modelCatalogCache = new ModelCatalogCache();
