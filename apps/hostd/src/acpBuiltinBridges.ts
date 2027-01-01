/**
 * Zero-dependency stdio ACP v1 (JSON-RPC 2.0) bridge for local coding-agent CLIs
 * (`claude`, `codex`, `pi`) when standalone `*-acp` adapter packages are not installed.
 *
 * Spawned via `[process.execPath, materializedBridgeCjsPath, "--", bridgeKind, cliBinPath]`
 * (materialized to a content-addressed `.cjs` file to stay well under Windows's 32,767-char
 * `CreateProcessW` command-line limit) with `shell: false`, speaking strict newline-delimited
 * JSON-RPC 2.0 on stdin/stdout.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { CLAUDE_BRIDGE_CHILD_ENV_FN_JS, CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS, buildBuiltinBridgeChildEnv } from "./acpSilentEnv.ts";
import { BUILTIN_BRIDGE_IMAGE_HELPER_JS, BUILTIN_IMAGE_CAPABLE_BRIDGES, builtinBridgeSupportsImages } from "./acpImageDelivery.ts";
export { CLAUDE_BRIDGE_SILENT_ENV_DEFAULTS, buildBuiltinBridgeChildEnv, BUILTIN_IMAGE_CAPABLE_BRIDGES, builtinBridgeSupportsImages };
export type BuiltinAcpBridgeKind = "claude-cli" | "codex-cli" | "pi-cli";

/** Per-CLI timeout for live model enumeration inside built-in bridges. */
export const BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS = 8_000;
/** Shared by standalone discovery and the embedded control-only bridge. */
export const CLAUDE_CONTROL_PROBE_ARGS = [
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "",
  "--settings", JSON.stringify({ disableAllHooks: true }),
] as const;
/** Page size for paginated `codex app-server` `model/list` queries. */
export const CODEX_MODEL_LIST_PAGE_SIZE = 100;
/** Hard page cap preventing infinite cursor loops on malformed upstream responses. */
export const CODEX_MODEL_LIST_MAX_PAGES = 20;
/** Upper bound on models emitted by a single built-in bridge process. */
export const BRIDGE_MAX_DISCOVERED_MODELS = 2048;

export interface BridgeDiscoveredModel { value: string; name: string; description?: string; isDefault?: boolean; thinkingLevels?: string[]; }

const PI_ORDERED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function cleanEffortList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    const val =
      typeof item === "string"
        ? item.trim().toLowerCase()
        : item && typeof item === "object"
          ? String(
              (item as Record<string, unknown>).reasoningEffort ??
                (item as Record<string, unknown>).effort ??
                (item as Record<string, unknown>).value ??
                (item as Record<string, unknown>).id ??
                "",
            )
              .trim()
              .toLowerCase()
          : "";
    if (val && !out.includes(val)) out.push(val);
  }
  return out.length > 0 ? out : undefined;
}

function disambiguateAliasLabel(alias: string, baseLabel: string, usedLabels: Set<string>): string {
  if (!usedLabels.has(baseLabel)) return baseLabel;
  const tagged = `${baseLabel} (${alias})`;
  if (!usedLabels.has(tagged)) return tagged;
  return alias;
}

/**
 * Parses NDJSON output from `claude -p --input-format stream-json --output-format stream-json --verbose`
 * answering a `control_request` with `subtype: "list_models"`.
 */
export function parseClaudeControlListModelsOutput(raw: string): BridgeDiscoveredModel[] {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes("control_response")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.type !== "control_response") continue;
    const outerResp =
      parsed.response && typeof parsed.response === "object" && !Array.isArray(parsed.response)
        ? (parsed.response as Record<string, unknown>)
        : null;
    if (!outerResp || outerResp.subtype !== "success") continue;
    const innerResp =
      outerResp.response && typeof outerResp.response === "object" && !Array.isArray(outerResp.response)
        ? (outerResp.response as Record<string, unknown>)
        : null;
    const models = Array.isArray(innerResp?.models) ? innerResp.models : null;
    if (!models) continue;

    const entries = models.filter(
      (m): m is Record<string, unknown> =>
        Boolean(m && typeof m === "object" && !Array.isArray(m) && (m as Record<string, unknown>).disabled !== true),
    );
    const defaultEntry = entries.find((m) => typeof m.value === "string" && m.value.trim() === "default");
    const defaultResolved =
      typeof defaultEntry?.resolvedModel === "string" && defaultEntry.resolvedModel.trim()
        ? defaultEntry.resolvedModel.trim()
        : null;

    const out: BridgeDiscoveredModel[] = [];
    const seenIds = new Set<string>();
    const usedLabels = new Set<string>();

    const nonDefault = entries.filter((m) => String(m.value ?? "").trim() !== "default");
    // Pass 1: emit unique concrete resolved models (falling back to entry.value when no resolvedModel).
    for (const entry of [...nonDefault, ...(defaultEntry ? [defaultEntry] : [])]) {
      if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      const val = typeof entry.value === "string" ? entry.value.trim() : "";
      const resolved =
        typeof entry.resolvedModel === "string" && entry.resolvedModel.trim() ? entry.resolvedModel.trim() : null;
      const id = resolved ?? val;
      if (!id || id === "default" || seenIds.has(id)) continue;
      seenIds.add(id);
      const displayName =
        typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : id;
      const label = resolved && resolved !== val && val === "default" ? resolved : displayName;
      usedLabels.add(label);
      const description =
        typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined;
      const thinkingLevels =
        entry.supportsEffort === false
          ? []
          : entry.supportsEffort === true
            ? cleanEffortList(entry.supportedEffortLevels)
            : undefined;
      out.push({
        value: id,
        name: label,
        ...(description ? { description } : {}),
        ...(defaultResolved && id === defaultResolved ? { isDefault: true } : {}),
        ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      });
    }

    // Pass 2: emit distinct family/tier aliases (opus, sonnet, haiku, fable, etc.) so explicit aliases remain selectable.
    for (const entry of nonDefault) {
      if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      const val = typeof entry.value === "string" ? entry.value.trim() : "";
      if (!val || val === "default" || seenIds.has(val)) continue;
      seenIds.add(val);
      const rawLabel =
        typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : val;
      const label = disambiguateAliasLabel(val, rawLabel, usedLabels);
      usedLabels.add(label);
      const description =
        typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined;
      const thinkingLevels =
        entry.supportsEffort === false
          ? []
          : entry.supportsEffort === true
            ? cleanEffortList(entry.supportedEffortLevels)
            : undefined;
      out.push({
        value: val,
        name: label,
        ...(description ? { description } : {}),
        ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      });
    }

    if (out.length > 0) return out;
  }
  return [];
}

/**
 * Parses paginated `codex app-server` `model/list` result pages into bridge model entries.
 */
export function parseCodexAppServerModelPages(
  pages: readonly unknown[],
  configuredModel?: string | null,
): BridgeDiscoveredModel[] {
  const out: BridgeDiscoveredModel[] = [];
  const seen = new Set<string>();
  const cleanConfigured = (configuredModel ?? "").trim() || null;

  for (const page of pages) {
    const rec = page && typeof page === "object" && !Array.isArray(page) ? (page as Record<string, unknown>) : null;
    const data = Array.isArray(rec?.data) ? rec.data : [];
    for (const raw of data) {
      if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (item.hidden === true) continue;
      const id = String(item.model ?? item.id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = String(item.displayName ?? item.name ?? "").trim() || id;
      const description = typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
      const thinkingLevels =
        Array.isArray(item.supportedReasoningEfforts) && item.supportedReasoningEfforts.length === 0
          ? []
          : cleanEffortList(item.supportedReasoningEfforts);
      const isDefault = cleanConfigured ? id === cleanConfigured : item.isDefault === true;
      out.push({
        value: id,
        name,
        ...(description ? { description } : {}),
        ...(isDefault ? { isDefault: true } : {}),
        ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      });
    }
  }

  if (cleanConfigured) {
    const existingIdx = out.findIndex((m) => m.value === cleanConfigured);
    if (existingIdx > 0) {
      const [hit] = out.splice(existingIdx, 1);
      if (hit) out.unshift({ ...hit, isDefault: true });
    } else if (existingIdx === -1 && out.length < BRIDGE_MAX_DISCOVERED_MODELS) {
      out.unshift({ value: cleanConfigured, name: cleanConfigured, isDefault: true });
    }
  }

  return out;
}

/**
 * Parses `pi --mode rpc` `get_available_models` response frames into bridge model entries.
 */
export function parsePiRpcAvailableModels(frame: unknown): BridgeDiscoveredModel[] {
  const rec = frame && typeof frame === "object" && !Array.isArray(frame) ? (frame as Record<string, unknown>) : null;
  if (!rec) return [];
  const dataRec = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : null;
  const models = Array.isArray(dataRec?.models) ? dataRec.models : Array.isArray(rec.models) ? rec.models : [];
  const out: BridgeDiscoveredModel[] = [];
  const seen = new Set<string>();

  for (const raw of models) {
    if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const provider = typeof item.provider === "string" ? item.provider.trim() : "";
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    if (!rawId) continue;
    const id = provider ? `${provider}/${rawId}` : rawId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
    let thinkingLevels: string[] | undefined;
    if (item.reasoning === false) {
      thinkingLevels = [];
    } else if (item.reasoning === true) {
      const tMap =
        item.thinkingLevelMap && typeof item.thinkingLevelMap === "object" && !Array.isArray(item.thinkingLevelMap)
          ? (item.thinkingLevelMap as Record<string, unknown>)
          : null;
      if (tMap) {
        thinkingLevels = PI_ORDERED_THINKING_LEVELS.filter((lvl) => {
          const mapped = tMap[lvl];
          return mapped !== null && (lvl !== "xhigh" && lvl !== "max" ? true : mapped !== undefined);
        });
      } else {
        thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh"];
      }
    }
    out.push({
      value: id,
      name,
      ...(provider ? { description: provider } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }

  return out;
}

/**
 * Parses `pi --list-models` tabular CLI output (`provider  model  context  max-out  thinking  images`).
 */
export function parsePiListModelsTable(raw: string): BridgeDiscoveredModel[] {
  const out: BridgeDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
    const trimmed = line.trim();
    if (!trimmed || /^provider\s+model\b/i.test(trimmed) || /^[-─]+$/.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 2) continue;
    const [provider, model, _ctx, _maxOut, thinking] = cols;
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const thinkingLow = thinking?.toLowerCase();
    const thinkingLevels =
      thinkingLow === "yes"
        ? ["off", "minimal", "low", "medium", "high", "xhigh"]
        : thinkingLow === "no"
          ? []
          : undefined;
    out.push({
      value: id,
      name: model,
      description: provider,
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }
  return out;
}

export interface CliSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

function escapeWinCmdArgTs(arg: string): string {
  let s = String(arg).replace(/\r?\n/g, " ");
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  s = `"${s}"`;
  return s.replace(/[()%!^"<>&|]/g, "^$&");
}

export function resolveBridgeCliSpawnSpec(
  bin: string,
  cliArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec || "cmd.exe",
): CliSpawnSpec {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    try {
      const shimText = existsSync(bin) ? readFileSync(bin, "utf8") : "";
      const shimDir = dirname(bin);
      const directMatch = /"([^"]*node(?:\.exe)?)"\s+"([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (directMatch?.[2]) {
        const scriptCandidate = directMatch[2].replace(/%~?dp0\\?/gi, `${shimDir}/`);
        const resolvedScript = resolvePath(shimDir, scriptCandidate);
        if (existsSync(resolvedScript)) {
          const nodeExec = directMatch[1] && existsSync(directMatch[1]) ? directMatch[1] : process.execPath;
          return { command: nodeExec, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
      const npmShimMatch = /"%~?dp0\\?([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (npmShimMatch?.[1]) {
        const rel = npmShimMatch[1].replace(/\\/g, "/");
        const resolvedScript = resolvePath(shimDir, rel);
        if (existsSync(resolvedScript)) {
          return { command: process.execPath, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
    } catch {
      // Fall back to ComSpec wrapper below
    }
    const cmdLine = `"${[escapeWinCmdArgTs(bin), ...cliArgs.map(escapeWinCmdArgTs)].join(" ")}"`;
    return { command: comspec, args: ["/d", "/s", "/c", cmdLine], windowsVerbatimArguments: true };
  }
  return { command: bin, args: [...cliArgs], windowsVerbatimArguments: false };
}

export const BUILTIN_CLI_ACP_BRIDGE_JS = String.raw`
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { homedir, tmpdir } = require("node:os");
const { dirname, join, resolve: resolvePath } = require("node:path");
const { createInterface } = require("node:readline");

const args = process.argv.slice(1);
const sepIdx = args.indexOf("--");
const payload = sepIdx >= 0 ? args.slice(sepIdx + 1) : args;
const [kind, targetBin] = payload;
if (!kind || !targetBin) process.exit(2);

function escapeWinCmdArg(arg) {
  let s = String(arg).replace(/\r?\n/g, " ");
  s = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  s = '"' + s + '"';
  return s.replace(/[()%!^"<>&|]/g, "^$&");
}

function resolveCliSpawnSpec(bin, cliArgs) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    try {
      const shimText = existsSync(bin) ? readFileSync(bin, "utf8") : "";
      const shimDir = dirname(bin);
      const directMatch = /"([^"]*node(?:\.exe)?)"\s+"([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (directMatch && directMatch[2]) {
        const scriptCandidate = directMatch[2].replace(/%~?dp0\\?/gi, shimDir + "\\");
        const resolvedScript = resolvePath(shimDir, scriptCandidate);
        if (existsSync(resolvedScript)) {
          const nodeExec = directMatch[1] && existsSync(directMatch[1]) ? directMatch[1] : process.execPath;
          return { command: nodeExec, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
      const npmShimMatch = /"%~?dp0\\?([^"]+\.(?:m?js|cjs))"\s+%\*/i.exec(shimText);
      if (npmShimMatch && npmShimMatch[1]) {
        const resolvedScript = resolvePath(shimDir, npmShimMatch[1]);
        if (existsSync(resolvedScript)) {
          return { command: process.execPath, args: [resolvedScript, ...cliArgs], windowsVerbatimArguments: false };
        }
      }
    } catch {}
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = '"' + [escapeWinCmdArg(bin), ...cliArgs.map(escapeWinCmdArg)].join(" ") + '"';
    return { command: comspec, args: ["/d", "/s", "/c", cmdLine], windowsVerbatimArguments: true };
  }
  return { command: bin, args: cliArgs, windowsVerbatimArguments: false };
}

const TURN_META = "herdr-pocket/turn";
// Aligned with protocol ACP_MAX_PROMPT_IMAGES / ACP_MAX_IMAGE_BASE64_CHARS (6 images, 5 MiB raw ~6.99M base64 chars).
const MAX_BRIDGE_IMAGES = 6;
const MAX_BRIDGE_IMAGE_BASE64_CHARS = 7000000;
const BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS = 8000;
const CODEX_MODEL_LIST_PAGE_SIZE = 100;
const CODEX_MODEL_LIST_MAX_PAGES = 20;
const BRIDGE_MAX_DISCOVERED_MODELS = 2048;
const PI_ORDERED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const sessions = new Map();
let activeTurn = null;

function killChildTree(child) {
  if (!child) return;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {}
  try {
    child.kill("SIGKILL");
  } catch {}
}

function cleanEffortList(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    const val = typeof item === "string"
      ? item.trim().toLowerCase()
      : item && typeof item === "object"
        ? String(item.reasoningEffort || item.effort || item.value || item.id || "").trim().toLowerCase()
        : "";
    if (val && !out.includes(val)) out.push(val);
  }
  return out.length > 0 ? out : undefined;
}

function disambiguateAliasLabel(alias, baseLabel, usedLabels) {
  if (!usedLabels.has(baseLabel)) return baseLabel;
  const tagged = baseLabel + " (" + alias + ")";
  if (!usedLabels.has(tagged)) return tagged;
  return alias;
}

function writeFrame(packet) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");
}
function ok(id, result = {}) {
  writeFrame({ id, result });
}
function fail(id, code, message) {
  writeFrame({ id, error: { code, message } });
}
function emitUpdate(sessionId, update, turnId) {
  const params = { sessionId, update };
  if (turnId) params._meta = { [TURN_META]: turnId };
  writeFrame({ method: "session/update", params });
}

function detectVersion() {
  try {
    const flag = "--version";
    const spec = resolveCliSpawnSpec(targetBin, [flag]);
    const res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const first = String(res.stdout || res.stderr || "").trim().split(/\r?\n/)[0] || "";
    const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(first);
    return m ? m[1] : (first.slice(0, 32) || "1.0.0");
  } catch {
    return "1.0.0";
  }
}

function readCodexConfigInfo() {
  try {
    const home = process.env.CODEX_HOME || join(process.env.HOME || homedir(), ".codex");
    const cfgPath = join(home, "config.toml");
    if (!existsSync(cfgPath)) return { home, model: null, catalogPath: null };
    const raw = readFileSync(cfgPath, "utf8");
    const m = /^\s*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(raw);
    const cat = /^\s*model_catalog_json\s*=\s*["']([^"'\r\n]+)["']/m.exec(raw);
    const userHome = process.env.HOME || homedir();
    const rawCat = cat && cat[1].trim() ? cat[1].trim() : null;
    const catalogPath = rawCat ? (rawCat.startsWith("~/") ? join(userHome, rawCat.slice(2)) : rawCat) : null;
    return {
      home,
      model: m && m[1].trim() ? m[1].trim() : null,
      catalogPath,
    };
  } catch {
    return { home: null, model: null, catalogPath: null };
  }
}

function readCodexLocalCatalogFiles(cfgInfo) {
  const files = [];
  if (cfgInfo.catalogPath) files.push(cfgInfo.catalogPath);
  if (cfgInfo.home) files.push(join(cfgInfo.home, "models_cache.json"));
  const out = [];
  const seen = new Set();
  for (const file of files) {
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const models = Array.isArray(parsed && parsed.models) ? parsed.models : [];
      for (const entry of models) {
        if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
        if (!entry || typeof entry !== "object") continue;
        // During discovery only list visible cache rows. A non-probing bridge
        // also consumes legacy rows locally to *restrict* actual CLI flags.
        if ((process.env.ATMAMIS_BRIDGE_PROBE_MODELS || process.env.HERDR_POCKET_BRIDGE_PROBE_MODELS) === "1" && file !== cfgInfo.catalogPath && entry.visibility !== "list") continue;
        const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        const name = typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : slug;
        const thinkingLevels =
          Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.length === 0
            ? []
            : cleanEffortList(entry.supported_reasoning_levels);
        out.push({
          value: slug,
          name,
          ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
        });
      }
    } catch {}
  }
  return out;
}

function readPiLocalModelsJson() {
  const out = [];
  const seen = new Set();
  try {
    const cfgPath = join(process.env.HOME || homedir(), ".pi", "agent", "models.json");
    if (!existsSync(cfgPath)) return out;
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
    const providers = parsed && typeof parsed === "object" && parsed.providers && typeof parsed.providers === "object"
      ? parsed.providers
      : {};
    for (const [provName, provVal] of Object.entries(providers)) {
      const models = provVal && typeof provVal === "object" && Array.isArray(provVal.models) ? provVal.models : [];
      for (const item of models) {
        if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
        if (!item || typeof item !== "object") continue;
        const rawId = typeof item.id === "string" ? item.id.trim() : "";
        if (!rawId) continue;
        const id = provName ? provName + "/" + rawId : rawId;
        if (seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
        let thinkingLevels;
        if (item.reasoning === false) {
          thinkingLevels = [];
        } else if (item.reasoning === true) {
          const tMap = item.thinkingLevelMap && typeof item.thinkingLevelMap === "object" ? item.thinkingLevelMap : null;
          thinkingLevels = tMap
            ? PI_ORDERED_THINKING_LEVELS.filter((lvl) => {
                const mapped = tMap[lvl];
                return mapped !== null && (lvl !== "xhigh" && lvl !== "max" ? true : mapped !== undefined);
              })
            : ["off", "minimal", "low", "medium", "high", "xhigh"];
        }
        out.push({
          value: id,
          name,
          ...(provName ? { description: provName } : {}),
          ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
        });
      }
    }
  } catch {}
  return out;
}

const BRIDGE_NON_REASONING_RE =
  /(?:^|[/:])(?:gemini-(?:1\.[05]|2\.0-(?!flash-thinking)|pro$|pro-orchestrator(?:$|[-_@])|[^/:]*-tts(?:$|[-_@]))|gemma-[23](?:-|$)|gpt-(?:3\.5|4o|4\.1|4\.5|4(?:-|$))|claude-3(?:[.-]5-|-(?:opus|sonnet|haiku)(?:-|$))|(?:mimo-v2\.5-asr|codex-auto-review|gpt-reserve|kimi-for-coding-highspeed|nova-(?:micro|lite)(?:-|$)|llama-3\.[0-3](?:-|$)|mistral-(?:small|medium|large)(?:-|$))|(?:[^/:]*(?:embedding|embed|translate|whisper|stt|tts)(?:$|[-_@.:])))/i;

function readBridgeCatalogCache() {
  try {
    const cachePath = process.env.ATMAMIS_BRIDGE_CATALOG_CACHE || process.env.HERDR_POCKET_BRIDGE_CATALOG_CACHE;
    if (!cachePath || !existsSync(cachePath)) return [];
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return Array.isArray(parsed && parsed.options) ? parsed.options : [];
  } catch {
    return [];
  }
}

function writeBridgeCatalogCache(options) {
  try {
    const cachePath = process.env.ATMAMIS_BRIDGE_CATALOG_CACHE || process.env.HERDR_POCKET_BRIDGE_CATALOG_CACHE;
    if (!cachePath || !Array.isArray(options) || options.length === 0) return;
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    const tmpFile = cachePath + "." + String(process.pid) + ".tmp";
    writeFileSync(tmpFile, JSON.stringify({ options: options.slice(0, BRIDGE_MAX_DISCOVERED_MODELS) }), { mode: 0o600 });
    try {
      require("node:fs").renameSync(tmpFile, cachePath);
    } catch {
      writeFileSync(cachePath, JSON.stringify({ options: options.slice(0, BRIDGE_MAX_DISCOVERED_MODELS) }), { mode: 0o600 });
      try { rmSync(tmpFile, { force: true }); } catch {}
    }
  } catch {}
}

function stripModelPrefixLeaf(raw) {
  const s = String(raw || "").trim().toLowerCase().replace(/^custom-local:/, "");
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function readClaudeSettingsModels() {
  const out = [];
  const seen = new Set();
  try {
    const cfgPath = join(process.env.HOME || homedir(), ".claude", "settings.json");
    if (!existsSync(cfgPath)) return out;
    const json = JSON.parse(readFileSync(cfgPath, "utf8"));
    const envObj = json && typeof json.env === "object" && json.env ? json.env : {};
    const push = (rawId, rawLabel) => {
      if (typeof rawId !== "string") return;
      const id = rawId.trim();
      if (!id || id === "default" || /^sk-|^https?:\/\//i.test(id) || seen.has(id)) return;
      seen.add(id);
      const name = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : id;
      out.push({ value: id, name });
    };
    push(json.model);
    push(envObj.ANTHROPIC_MODEL);
    const picker = json.modelPicker && typeof json.modelPicker === "object" ? json.modelPicker : null;
    if (picker && Array.isArray(picker.options)) {
      for (const item of picker.options) {
        if (typeof item === "string") push(item);
        else if (item && typeof item === "object") push(item.model || item.id, item.label);
      }
    }
  } catch {}
  return out;
}

function parseClaudeControlModels(models) {
  const entries = models.filter((m) => m && typeof m === "object" && !Array.isArray(m) && m.disabled !== true);
  const defaultEntry = entries.find((m) => typeof m.value === "string" && m.value.trim() === "default");
  const defaultResolved = defaultEntry && typeof defaultEntry.resolvedModel === "string" && defaultEntry.resolvedModel.trim()
    ? defaultEntry.resolvedModel.trim()
    : null;
  const out = [];
  const seenIds = new Set();
  const usedLabels = new Set();
  const nonDefault = entries.filter((m) => String(m.value || "").trim() !== "default");

  for (const entry of [...nonDefault, ...(defaultEntry ? [defaultEntry] : [])]) {
    if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
    const val = typeof entry.value === "string" ? entry.value.trim() : "";
    const resolved = typeof entry.resolvedModel === "string" && entry.resolvedModel.trim() ? entry.resolvedModel.trim() : null;
    const id = resolved || val;
    if (!id || id === "default" || seenIds.has(id)) continue;
    seenIds.add(id);
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : id;
    const label = resolved && resolved !== val && val === "default" ? resolved : displayName;
    usedLabels.add(label);
    const description = typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined;
    const thinkingLevels =
      entry.supportsEffort === false
        ? []
        : entry.supportsEffort === true
          ? cleanEffortList(entry.supportedEffortLevels)
          : undefined;
    out.push({
      value: id,
      name: label,
      ...(description ? { description } : {}),
      ...(defaultResolved && id === defaultResolved ? { isDefault: true } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }

  for (const entry of nonDefault) {
    if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
    const val = typeof entry.value === "string" ? entry.value.trim() : "";
    if (!val || val === "default" || seenIds.has(val)) continue;
    seenIds.add(val);
    const rawLabel = typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim() : val;
    const label = disambiguateAliasLabel(val, rawLabel, usedLabels);
    usedLabels.add(label);
    const description = typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined;
    const thinkingLevels =
      entry.supportsEffort === false
        ? []
        : entry.supportsEffort === true
          ? cleanEffortList(entry.supportedEffortLevels)
          : undefined;
    out.push({
      value: val,
      name: label,
      ...(description ? { description } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }
  return out;
}

${CLAUDE_BRIDGE_CHILD_ENV_FN_JS}

function probeClaudeLiveModels() {
  return new Promise((resolve) => {
    let child, work;
    try {
      work = mkdtempSync(join(tmpdir(), "pocket-acp-control-"));
      const spec = resolveCliSpawnSpec(targetBin, ${JSON.stringify(CLAUDE_CONTROL_PROBE_ARGS)});
      const env = { HOME: work, USERPROFILE: work, CLAUDE_CONFIG_DIR: work, XDG_CONFIG_HOME: work,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
      for (const [key, value] of Object.entries(buildChildEnvForKind())) {
        if (/^(?:PATH|SystemRoot|LANG|LC_ALL|HTTPS?_PROXY|NO_PROXY|(?:ANTHROPIC|CLAUDE_CODE)_(?:BASE_URL|API_KEY|AUTH_TOKEN|MODEL|MODEL_CAPABILITIES|SILENT_TURN_REMINDER|TODO_REMINDER_MODE))$/.test(key)) env[key] = value;
      }
      child = spawn(spec.command, spec.args, {
        env, cwd: work,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      });
    } catch {
      cleanupTempDir(work);
      return resolve([]);
    }
    let resolved = false, locked = false, result = [], buf = "", closeGrace = null;
    const cleanupProbeDir = () => { if (work) try { rmSync(work, { recursive: true, force: true, maxRetries: 15, retryDelay: 25 }); } catch {} };
    const finalize = () => {
      if (resolved) return;
      resolved = true; clearTimeout(timer); if (closeGrace) clearTimeout(closeGrace);
      cleanupProbeDir(); resolve(result);
    };
    const finish = (models) => {
      if (locked || resolved) return;
      locked = true; result = models; clearTimeout(timer);
      if (!child.pid) return finalize();
      closeGrace = setTimeout(finalize, 1500); killChildTree(child);
    };
    child.once("close", () => { if (!resolved) finalize(); else cleanupProbeDir(); });
    child.on("error", () => finish([]));
    const timer = setTimeout(() => finish([]), BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{") || !line.includes("control_response")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === "control_response" && msg.response?.subtype === "success" && Array.isArray(msg.response.response?.models)) {
            return finish(parseClaudeControlModels(msg.response.response.models));
          }
        } catch {}
      }
    });
    child.stdin.on("error", () => {});
    try {
      // Newer adapters reply to initialize; older ones only handle list_models.
      child.stdin.end(["initialize", "list_models"].map(subtype => JSON.stringify({
        type: "control_request", request_id: randomUUID(), request: { subtype },
      }) + "\n").join(""));
    } catch {
      finish([]);
    }
  });
}

function probeCodexAppServerModels() {
  return new Promise((resolve) => {
    let child;
    try {
      const spec = resolveCliSpawnSpec(targetBin, ["app-server"]);
      child = spawn(spec.command, spec.args, {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      });
    } catch {
      return resolve([]);
    }
    let settled = false;
    let buf = "";
    let nextId = 1;
    const waiters = new Map();
    const finish = (pages) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const w of waiters.values()) w.rej(new Error("closed"));
      waiters.clear();
      killChildTree(child);
      resolve(pages);
    };
    const timer = setTimeout(() => finish([]), BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS);
    const callRpc = (method, params) =>
      new Promise((res, rej) => {
        if (settled) return rej(new Error("closed"));
        const id = nextId++;
        waiters.set(id, { res, rej });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        } catch (err) {
          waiters.delete(id);
          rej(err);
        }
      });
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && waiters.has(msg.id)) {
            const w = waiters.get(msg.id);
            waiters.delete(msg.id);
            if (msg.error) w.rej(msg.error);
            else w.res(msg.result);
          }
        } catch {}
      }
    });
    child.once("error", () => finish([]));
    child.once("close", () => finish([]));

    (async () => {
      try {
        await callRpc("initialize", { clientInfo: { name: "herdr-pocket", version: "1.0.0" } });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) + "\n");
        const pages = [];
        const seenCursors = new Set();
        let cursor = null;
        for (let page = 0; page < CODEX_MODEL_LIST_MAX_PAGES; page++) {
          const res = await callRpc("model/list", {
            limit: CODEX_MODEL_LIST_PAGE_SIZE,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          });
          pages.push(res);
          const next = res && typeof res.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : null;
          if (!next || seenCursors.has(next)) break;
          seenCursors.add(next);
          cursor = next;
        }
        finish(pages);
      } catch {
        finish([]);
      }
    })();
  });
}

function probePiRpcModels() {
  return new Promise((resolve) => {
    let child;
    try {
      const spec = resolveCliSpawnSpec(targetBin, ["--mode", "rpc", "--no-session"]);
      child = spawn(spec.command, spec.args, {
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        detached: process.platform !== "win32",
      });
    } catch {
      return resolve([]);
    }
    let settled = false;
    let buf = "";
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChildTree(child);
      resolve(models);
    };
    const timer = setTimeout(() => finish([]), BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === "response" && msg.command === "get_available_models") {
            const rawModels = (msg.data && Array.isArray(msg.data.models) ? msg.data.models : Array.isArray(msg.models) ? msg.models : []);
            const out = [];
            const seen = new Set();
            for (const item of rawModels) {
              if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
              if (!item || typeof item !== "object") continue;
              const provider = typeof item.provider === "string" ? item.provider.trim() : "";
              const rawId = typeof item.id === "string" ? item.id.trim() : "";
              if (!rawId) continue;
              const id = provider ? provider + "/" + rawId : rawId;
              if (!id || seen.has(id)) continue;
              seen.add(id);
              const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
              let thinkingLevels;
              if (item.reasoning === false) {
                thinkingLevels = [];
              } else if (item.reasoning === true) {
                const tMap = item.thinkingLevelMap && typeof item.thinkingLevelMap === "object" ? item.thinkingLevelMap : null;
                thinkingLevels = tMap
                  ? PI_ORDERED_THINKING_LEVELS.filter((lvl) => {
                      const mapped = tMap[lvl];
                      return mapped !== null && (lvl !== "xhigh" && lvl !== "max" ? true : mapped !== undefined);
                    })
                  : ["off", "minimal", "low", "medium", "high", "xhigh"];
              }
              out.push({
                value: id,
                name,
                ...(provider ? { description: provider } : {}),
                ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
              });
            }
            return finish(out);
          }
        } catch {}
      }
    });
    child.once("error", () => finish([]));
    child.once("close", () => finish([]));
    try {
      child.stdin.write(JSON.stringify({ id: "hp-models", type: "get_available_models" }) + "\n");
    } catch {
      finish([]);
    }
  });
}

function probePiListModelsFallback() {
  try {
    const spec = resolveCliSpawnSpec(targetBin, ["--list-models"]);
    const res = spawnSync(spec.command, spec.args, {
      encoding: "utf8",
      timeout: BRIDGE_MODEL_DISCOVERY_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const raw = String(res.stdout || "");
    const out = [];
    const seen = new Set();
    for (const line of raw.split(/\r?\n/)) {
      if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      const trimmed = line.trim();
      if (!trimmed || /^provider\s+model\b/i.test(trimmed) || /^[-─]+$/.test(trimmed)) continue;
      const cols = trimmed.split(/\s+/);
      if (cols.length < 2) continue;
      const [provider, model, _ctx, _maxOut, thinking] = cols;
      if (!provider || !model) continue;
      const id = provider + "/" + model;
      if (seen.has(id)) continue;
      seen.add(id);
      const thinkingLow = thinking ? thinking.toLowerCase() : "";
      const thinkingLevels =
        thinkingLow === "yes"
          ? ["off", "minimal", "low", "medium", "high", "xhigh"]
          : thinkingLow === "no"
            ? []
            : undefined;
      out.push({
        value: id,
        name: model,
        description: provider,
        ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function discoverModelCatalog() {
  const probeLive = (process.env.ATMAMIS_BRIDGE_PROBE_MODELS || process.env.HERDR_POCKET_BRIDGE_PROBE_MODELS) === "1";

  if (kind === "claude-cli") {
    const live = probeLive ? await probeClaudeLiveModels() : [];
    const extra = readClaudeSettingsModels();
    const merged = [...live];
    const seen = new Set(merged.map((m) => m.value));
    for (const item of extra) {
      if (merged.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      if (!seen.has(item.value)) {
        seen.add(item.value);
        merged.push(item);
      }
    }
    if (merged.length > 0) {
      const def = merged.find((m) => m.isDefault) || merged[0];
      return { defaultModel: def.value, options: merged };
    }
    return { defaultModel: "default", options: [] };
  }

  if (kind === "codex-cli") {
    const cfgInfo = readCodexConfigInfo();
    const pages = probeLive ? await probeCodexAppServerModels() : [];
    const out = [];
    const seen = new Set();
    for (const page of pages) {
      const data = page && Array.isArray(page.data) ? page.data : [];
      for (const item of data) {
        if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
        if (!item || typeof item !== "object" || item.hidden === true) continue;
        const id = String(item.model || item.id || "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const name = String(item.displayName || item.name || "").trim() || id;
        const description = typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
        const thinkingLevels =
          Array.isArray(item.supportedReasoningEfforts) && item.supportedReasoningEfforts.length === 0
            ? []
            : cleanEffortList(item.supportedReasoningEfforts);
        out.push({
          value: id,
          name,
          ...(description ? { description } : {}),
          ...(item.isDefault === true ? { isDefault: true } : {}),
          ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
        });
      }
    }
    if (out.length === 0) {
      for (const localItem of readCodexLocalCatalogFiles(cfgInfo)) {
        if (out.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
        if (!seen.has(localItem.value)) {
          seen.add(localItem.value);
          out.push(localItem);
        }
      }
    }
    if (cfgInfo.model) {
      const idx = out.findIndex((m) => m.value === cfgInfo.model);
      if (idx > 0) {
        const hit = out.splice(idx, 1)[0];
        out.unshift({ ...hit, isDefault: true });
      } else if (idx === -1) {
        out.unshift({ value: cfgInfo.model, name: cfgInfo.model, isDefault: true });
      } else if (idx === 0) {
        out[0] = { ...out[0], isDefault: true };
      }
    }
    const def = cfgInfo.model || (out.find((m) => m.isDefault) || out[0] || {}).value || "default";
    return { defaultModel: def, options: out };
  }

  // pi-cli
  let piModels = probeLive ? await probePiRpcModels() : [];
  if (probeLive && piModels.length === 0) piModels = probePiListModelsFallback();
  if (probeLive && piModels.length > 0) {
    writeBridgeCatalogCache(piModels);
  }
  if (piModels.length === 0) {
    const localModels = readPiLocalModelsJson();
    const cachedModels = readBridgeCatalogCache();
    const merged = [...localModels];
    const seen = new Set(merged.map((m) => m.value));
    for (const item of cachedModels) {
      if (merged.length >= BRIDGE_MAX_DISCOVERED_MODELS) break;
      if (item && typeof item.value === "string" && !seen.has(item.value)) {
        seen.add(item.value);
        merged.push(item);
      }
    }
    piModels = merged;
  }
  if (piModels.length > 0) {
    return { defaultModel: piModels[0].value, options: piModels };
  }
  return {
    defaultModel: "default",
    options: [{ value: "default", name: "Default Model" }],
  };
}

let cachedCatalogPromise = null;
function getDiscoveredCatalog() {
  if (!cachedCatalogPromise) {
    cachedCatalogPromise = discoverModelCatalog();
  }
  return cachedCatalogPromise;
}

const DEFAULT_BRIDGE_EFFORT_LEVELS =
  kind === "claude-cli"
    ? ["low", "medium", "high", "xhigh", "max"]
    : kind === "codex-cli"
      ? ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
      : ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function getActiveModelThinkingLevels(session) {
  const modelKey = String(session.model || "").trim();
  const modelKeyLow = modelKey.toLowerCase();
  const modelLeaf = stripModelPrefixLeaf(modelKey);
  const opts = Array.isArray(session.catalogOptions) ? session.catalogOptions : [];
  const activeOpt =
    opts.find((o) => o && (o.value === modelKey || (modelKeyLow && o.value.toLowerCase() === modelKeyLow))) ||
    (modelLeaf
      ? opts.find((o) => o && (!modelKey.includes("/") || !o.value.includes("/")) && stripModelPrefixLeaf(o.value) === modelLeaf)
      : null);
  if (activeOpt && Array.isArray(activeOpt.thinkingLevels)) {
    return activeOpt.thinkingLevels;
  }
  if (modelKey && modelKey !== "default" && (BRIDGE_NON_REASONING_RE.test(modelKey) || BRIDGE_NON_REASONING_RE.test(modelLeaf))) {
    return [];
  }
  return DEFAULT_BRIDGE_EFFORT_LEVELS;
}

function buildConfigOptions(session) {
  const activeLevels = getActiveModelThinkingLevels(session);
  const opts = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: session.model,
      options: session.catalogOptions.map((o) => ({
        value: o.value,
        name: o.name,
        ...(o.description ? { description: o.description } : {}),
        ...(o.thinkingLevels !== undefined
          ? { _meta: { thinkingLevels: o.thinkingLevels, ...(o.thinkingLevels.length === 0 ? { reasoning: false } : {}) } }
          : {}),
      })),
    },
  ];
  if (activeLevels.length > 0) {
    opts.push({
      id: "reasoning_effort",
      category: "thought_level",
      name: "Reasoning Effort",
      type: "select",
      currentValue: session.effort || "",
      options: activeLevels.map((lvl) => ({ value: lvl, name: lvl })),
    });
  }
  return opts;
}

function buildModelsPayload(session) {
  return {
    currentModelId: session.model,
    availableModels: session.catalogOptions.map((o) => ({
      modelId: o.value,
      name: o.name,
      ...(o.description ? { description: o.description } : {}),
      ...(o.thinkingLevels !== undefined
        ? { _meta: { thinkingLevels: o.thinkingLevels, ...(o.thinkingLevels.length === 0 ? { reasoning: false } : {}) } }
        : {}),
    })),
  };
}

function killActiveChild() {
  if (!activeTurn || !activeTurn.child) return;
  const child = activeTurn.child;
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {}
  try {
    child.kill("SIGKILL");
  } catch {}
}

function extractPromptText(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return String(promptBlocks || "");
  return promptBlocks
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

function extractSystemText(systemPrompt) {
  if (!systemPrompt || typeof systemPrompt !== "object") return "";
  if (Array.isArray(systemPrompt.content)) {
    return systemPrompt.content
      .map((b) => (b && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n\n");
  }
  return "";
}

${BUILTIN_BRIDGE_IMAGE_HELPER_JS}

function runPromptTurn(reqId, params) {
  const sessionId = params && typeof params.sessionId === "string" ? params.sessionId : "";
  const session = sessions.get(sessionId);
  if (!session) return fail(reqId, -32002, "Session not found");
  if (activeTurn) return fail(reqId, 429, "Turn already in progress");

  const turnMeta = params && params._meta && typeof params._meta === "object" ? params._meta[TURN_META] : undefined;
  const userText = extractPromptText(params.prompt);
  const rawImageCount = countRawPromptImages(params.prompt);
  const promptImages = extractPromptImages(params.prompt);
  if (!userText.trim() && promptImages.length === 0) {
    if (rawImageCount > 0) emitBridgeImageTelemetry(kind, sessionId, rawImageCount, 0, "invalid_image");
    return ok(reqId, { stopReason: "end_turn" });
  }

  let tempImages = { dir: null, files: [] };
  const releaseTempImages = () => {
    const dir = tempImages.dir;
    tempImages.dir = null;
    cleanupTempDir(dir);
  };
  const activeLevels = getActiveModelThinkingLevels(session);
  const effectiveEffort =
    session.effort && activeLevels.length > 0 && activeLevels.includes(session.effort.toLowerCase())
      ? session.effort.toLowerCase()
      : "";
  let cliArgs = [];
  if (kind === "claude-cli") {
    cliArgs = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (session.model && session.model !== "default") cliArgs.push("--model", session.model);
    if (effectiveEffort) cliArgs.push("--effort", effectiveEffort);
    if (session.systemPrompt && !session.hasTurn) cliArgs.push("--append-system-prompt", session.systemPrompt);
    if (session.upstreamId) cliArgs.push("--resume", session.upstreamId);
    else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
      cliArgs.push("--session-id", sessionId);
    }
    if (rawImageCount > 0) emitBridgeImageTelemetry(kind, sessionId, rawImageCount, 0, "unsupported_capability");
    cliArgs.push(userText);
  } else if (kind === "codex-cli") {
    const fullPrompt = session.systemPrompt && !session.hasTurn
      ? session.systemPrompt + "\n\n" + userText
      : userText;
    if (session.upstreamId) {
      cliArgs = ["exec", "resume", session.upstreamId, "--json", "--skip-git-repo-check"];
    } else {
      cliArgs = ["exec", "--json", "--skip-git-repo-check", "-C", session.cwd];
    }
    if (session.model && session.model !== "default") cliArgs.push("-m", session.model);
    if (effectiveEffort) cliArgs.push("-c", "model_reasoning_effort=" + JSON.stringify(effectiveEffort));
    if (promptImages.length > 0) {
      try {
        tempImages = writeTempImages(promptImages);
      } catch (err) {
        emitBridgeImageTelemetry(kind, sessionId, rawImageCount, 0, "temp_write_failed");
        return fail(reqId, -32000, String(err && err.message ? err.message : err));
      }
      for (const file of tempImages.files) {
        cliArgs.push("-i", file);
      }
    }
    if (rawImageCount > 0) {
      emitBridgeImageTelemetry(kind, sessionId, rawImageCount, tempImages.files.length, rawImageCount > tempImages.files.length ? "invalid_image" : undefined);
    }
    cliArgs.push(fullPrompt);
  } else {
    const fullPrompt = session.systemPrompt && !session.hasTurn
      ? session.systemPrompt + "\n\n" + userText
      : userText;
    const piSessionDir = process.env.ATMAMIS_PI_SESSION_DIR || process.env.HERDR_POCKET_PI_SESSION_DIR || join(session.cwd, ".pi-sessions");
    try {
      mkdirSync(piSessionDir, { recursive: true, mode: 0o700 });
    } catch {}
    const piSessionId = session.upstreamId || session.sessionId;
    session.upstreamId = piSessionId;
    cliArgs = ["-p", "--mode", "json"];
    if (session.model && session.model !== "default") cliArgs.push("--model", session.model);
    if (effectiveEffort) cliArgs.push("--thinking", effectiveEffort);
    cliArgs.push("--session-dir", piSessionDir, "--session-id", piSessionId);
    if (promptImages.length > 0) {
      try {
        tempImages = writeTempImages(promptImages);
      } catch (err) {
        emitBridgeImageTelemetry(kind, sessionId, rawImageCount, 0, "temp_write_failed");
        return fail(reqId, -32000, String(err && err.message ? err.message : err));
      }
    }
    if (rawImageCount > 0) {
      emitBridgeImageTelemetry(kind, sessionId, rawImageCount, tempImages.files.length, rawImageCount > tempImages.files.length ? "invalid_image" : undefined);
    }
    cliArgs.push(...buildPiImagePromptArgs(tempImages.files, fullPrompt));
  }

  let child;
  try {
    const spec = resolveCliSpawnSpec(targetBin, cliArgs);
    child = spawn(spec.command, spec.args, {
      cwd: session.cwd,
      env: buildChildEnvForKind(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: process.platform !== "win32",
    });
  } catch (err) {
    releaseTempImages();
    return fail(reqId, -32000, String(err && err.message ? err.message : err));
  }

  const state = {
    reqId,
    sessionId,
    turnMeta,
    child,
    releaseTempImages,
    cancelled: false,
    emittedText: false,
    emittedThought: false,
    msgStreamedText: false,
    msgStreamedThought: false,
    activeStreamMsgId: null,
    pendingTools: new Map(),
    codexReasoningLen: new Map(),
    stderrTail: "",
    stdoutBuf: "",
  };
  activeTurn = state;

  function inferBridgeToolKind(toolName) {
    const low = String(toolName || "").trim().toLowerCase();
    if (!low) return "read";
    if (/(?:^|[_.:/-])(bash|shell|sh|zsh|cmd|powershell|exec|execute|run_command|command|terminal)(?:$|[_.:/-])/.test(low)) {
      return "execute";
    }
    if (/(?:^|[_.:/-])(edit|write|patch|replace|str_replace|notebook_edit|create_file|delete_file|remove_file|mkdir|mv|cp|apply_patch)(?:$|[_.:/-])/.test(low)) {
      return "edit";
    }
    if (/(?:^|[_.:/-])(grep|glob|search|find|rg|web_search|websearch|webfetch|web_fetch|fetch|browse|browser)(?:$|[_.:/-])/.test(low)) {
      return "search";
    }
    if (/(?:^|[_.:/-])(think|reason|plan|todo|task)(?:$|[_.:/-])/.test(low)) {
      return "think";
    }
    return "read";
  }

  function emitText(chunk) {
    if (!chunk) return;
    state.emittedText = true;
    emitUpdate(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }, turnMeta);
  }
  function emitThought(chunk) {
    if (!chunk) return;
    state.emittedThought = true;
    emitUpdate(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: chunk } }, turnMeta);
  }
  function emitCodexIncrementalThought(itemId, fullText) {
    if (typeof fullText !== "string" || !fullText) return;
    const key = itemId || "__default__";
    const prevLen = state.codexReasoningLen.get(key) || 0;
    if (fullText.length > prevLen) {
      const slice = fullText.slice(prevLen);
      state.codexReasoningLen.set(key, fullText.length);
      emitThought(slice);
    }
  }
  function emitToolStart(id, title, toolKind, rawInput) {
    const toolCallId = id || randomUUID();
    const safeTitle = title || "tool";
    const resolvedKind = toolKind || inferBridgeToolKind(safeTitle);
    const alreadyPending = state.pendingTools.has(toolCallId);
    state.pendingTools.set(toolCallId, { title: safeTitle, kind: resolvedKind });
    emitUpdate(
      sessionId,
      {
        sessionUpdate: alreadyPending ? "tool_call_update" : "tool_call",
        toolCallId,
        kind: resolvedKind,
        title: safeTitle,
        status: "pending",
        ...(rawInput !== undefined ? { rawInput } : {}),
      },
      turnMeta,
    );
  }
  function emitToolEnd(id, status = "completed", fallbackTitle, toolKind) {
    const toolCallId = id || randomUUID();
    const prev = state.pendingTools.get(toolCallId);
    if (prev) state.pendingTools.delete(toolCallId);
    const resolvedTitle = (prev && prev.title) || fallbackTitle || "tool";
    const resolvedKind = (prev && prev.kind) || toolKind || inferBridgeToolKind(resolvedTitle);
    emitUpdate(
      sessionId,
      {
        sessionUpdate: prev ? "tool_call_update" : "tool_call",
        toolCallId,
        kind: resolvedKind,
        title: resolvedTitle,
        status,
      },
      turnMeta,
    );
  }
  function flushPendingTools(status = "completed") {
    if (state.pendingTools.size === 0) return;
    for (const [toolCallId, meta] of [...state.pendingTools.entries()]) {
      state.pendingTools.delete(toolCallId);
      emitUpdate(
        sessionId,
        {
          sessionUpdate: "tool_call_update",
          toolCallId,
          kind: meta.kind || "read",
          title: meta.title || "tool",
          status,
        },
        turnMeta,
      );
    }
  }

  function handleJsonLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!ev || typeof ev !== "object") return;

    if (kind === "claude-cli") {
      if (typeof ev.session_id === "string" && ev.session_id) session.upstreamId = ev.session_id;
      if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
        if (ev.event.type === "message_start") {
          state.msgStreamedText = false;
          state.msgStreamedThought = false;
          state.activeStreamMsgId =
            ev.event.message && typeof ev.event.message.id === "string" && ev.event.message.id
              ? ev.event.message.id
              : null;
        } else if (ev.event.type === "content_block_delta") {
          const delta = ev.event.delta || {};
          if (delta.type === "text_delta" && typeof delta.text === "string") {
            state.msgStreamedText = true;
            emitText(delta.text);
          } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
            state.msgStreamedThought = true;
            emitThought(delta.thinking);
          }
        }
      } else if (ev.type === "assistant" && ev.message && Array.isArray(ev.message.content)) {
        const msgId = typeof ev.message.id === "string" && ev.message.id ? ev.message.id : null;
        const sameStreamMsg = !msgId || !state.activeStreamMsgId || msgId === state.activeStreamMsgId;
        const skipThought = sameStreamMsg && state.msgStreamedThought;
        const skipText = sameStreamMsg && state.msgStreamedText;
        for (const block of ev.message.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking" && typeof block.thinking === "string" && !skipThought) emitThought(block.thinking);
          else if (block.type === "tool_use" && typeof block.name === "string") {
            emitToolStart(block.id, block.name, inferBridgeToolKind(block.name), block.input);
          } else if (block.type === "text" && typeof block.text === "string" && !skipText) emitText(block.text);
        }
      } else if (ev.type === "user" && ev.message && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_result" && typeof block.tool_use_id === "string" && block.tool_use_id) {
            emitToolEnd(block.tool_use_id, block.is_error === true ? "failed" : "completed");
          }
        }
      } else if (ev.type === "result") {
        flushPendingTools(ev.is_error === true ? "failed" : "completed");
        if (typeof ev.result === "string" && !state.emittedText) emitText(ev.result);
      }
      return;
    }

    if (kind === "codex-cli") {
      if (ev.type === "thread.started" && typeof ev.thread_id === "string" && ev.thread_id) {
        session.upstreamId = ev.thread_id;
      } else if (
        (ev.type === "item.reasoning.delta" || ev.type === "reasoning.delta" || ev.type === "agent_reasoning_delta") &&
        typeof ev.delta === "string"
      ) {
        emitThought(ev.delta);
        if (typeof ev.item_id === "string" && ev.item_id) {
          state.codexReasoningLen.set(ev.item_id, (state.codexReasoningLen.get(ev.item_id) || 0) + ev.delta.length);
        }
      } else if (
        (ev.type === "item.started" || ev.type === "item.completed" || ev.type === "item.updated") &&
        ev.item &&
        typeof ev.item === "object"
      ) {
        const item = ev.item;
        if (item.type === "reasoning") {
          const text =
            typeof item.text === "string"
              ? item.text
              : Array.isArray(item.summary)
                ? item.summary.map((s) => (typeof s === "string" ? s : s && typeof s.text === "string" ? s.text : "")).filter(Boolean).join("\n")
                : "";
          if (text) emitCodexIncrementalThought(item.id, text);
        } else if (item.type === "command_execution" && typeof item.command === "string") {
          if (ev.type === "item.completed") {
            const failed = typeof item.exit_code === "number" && item.exit_code !== 0;
            emitToolEnd(item.id, failed ? "failed" : "completed", item.command, "execute");
          } else {
            emitToolStart(item.id, item.command, "execute");
          }
        } else if (item.type === "file_change") {
          const paths = Array.isArray(item.changes)
            ? item.changes.map((c) => (c && typeof c.path === "string" ? c.path : "")).filter(Boolean)
            : [];
          const title = paths.length > 0 ? paths.join(", ") : "Edit file";
          if (ev.type === "item.completed") {
            emitToolEnd(item.id, item.status === "failed" ? "failed" : "completed", title, "edit");
          } else {
            emitToolStart(item.id, title, "edit");
          }
        } else if (item.type === "mcp_tool_call") {
          const name = String(item.tool || item.name || "mcp_tool");
          const tk = inferBridgeToolKind(name);
          if (ev.type === "item.completed") {
            emitToolEnd(item.id, item.status === "failed" || item.error ? "failed" : "completed", name, tk);
          } else {
            emitToolStart(item.id, name, tk, item.arguments);
          }
        } else if (item.type === "web_search") {
          const query = typeof item.query === "string" && item.query.trim() ? item.query.trim() : "Web search";
          if (ev.type === "item.completed") {
            emitToolEnd(item.id, "completed", query, "search");
          } else {
            emitToolStart(item.id, query, "search");
          }
        } else if ((item.type === "agent_message" || item.type === "message") && ev.type === "item.completed") {
          if (typeof item.text === "string") emitText(item.text);
          else if (Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c && typeof c.text === "string") emitText(c.text);
            }
          }
        }
      } else if (ev.type === "turn.completed" || ev.type === "turn.failed") {
        flushPendingTools(ev.type === "turn.failed" ? "failed" : "completed");
      }
      return;
    }

    // pi-cli (pi -p --mode json)
    if (ev.type === "message_update" && ev.assistantMessageEvent) {
      const ae = ev.assistantMessageEvent;
      if (ae.type === "text_delta" && typeof ae.delta === "string") emitText(ae.delta);
      else if (ae.type === "thinking_delta" && typeof ae.delta === "string") emitThought(ae.delta);
    } else if (ev.type === "tool_execution_start" && typeof ev.toolName === "string") {
      emitToolStart(ev.toolCallId, ev.toolName, inferBridgeToolKind(ev.toolName), ev.args);
    } else if (ev.type === "tool_execution_end") {
      const toolId = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
      const toolName = typeof ev.toolName === "string" ? ev.toolName : undefined;
      if (toolId || toolName) {
        emitToolEnd(toolId, ev.isError === true ? "failed" : "completed", toolName, inferBridgeToolKind(toolName));
      }
    } else if (ev.type === "agent_end" || ev.type === "turn_end") {
      flushPendingTools("completed");
    } else if (ev.type === "message_end" && ev.message && ev.message.role === "assistant" && !state.emittedText) {
      const content = ev.message.content;
      if (typeof content === "string") emitText(content);
      else if (Array.isArray(content)) {
        for (const b of content) {
          if (b && b.type === "text" && typeof b.text === "string") emitText(b.text);
        }
      }
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    state.stdoutBuf += chunk;
    let nl;
    while ((nl = state.stdoutBuf.indexOf("\n")) >= 0) {
      const line = state.stdoutBuf.slice(0, nl);
      state.stdoutBuf = state.stdoutBuf.slice(nl + 1);
      handleJsonLine(line);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    state.stderrTail = (state.stderrTail + chunk).slice(-1200);
  });

  child.once("error", (err) => {
    releaseTempImages();
    if (activeTurn !== state) return;
    flushPendingTools("failed");
    activeTurn = null;
    fail(reqId, -32000, String(err && err.message ? err.message : err));
  });

  child.once("close", (code) => {
    releaseTempImages();
    if (state.stdoutBuf.trim()) handleJsonLine(state.stdoutBuf);
    if (activeTurn !== state) return;
    activeTurn = null;
    if (state.cancelled) {
      flushPendingTools("cancelled");
      return ok(reqId, { stopReason: "cancelled" });
    }
    if (code === 0 || state.emittedText) {
      flushPendingTools("completed");
      session.hasTurn = true;
      return ok(reqId, { stopReason: "end_turn" });
    }
    flushPendingTools("failed");
    fail(reqId, -32000, state.stderrTail.trim() || ("CLI exited with code " + String(code)));
  });
}

let cachedVersion = null;
let frameQueue = Promise.resolve();

async function handleFrame(frame) {
  const { id, method, params = {} } = frame;
  if (!method) return;

  if (method === "initialize") {
    if (!cachedVersion) cachedVersion = detectVersion();
    return ok(id, {
      protocolVersion: 1,
      agentInfo: { name: kind, version: cachedVersion },
      agentCapabilities: {
        loadSession: true,
        modelSelection: true,
        promptCapabilities: {
          image: builtinBridgeSupportsImages(kind),
        },
        sessionCapabilities: {
          resume: {},
          close: {},
          delete: {},
          systemPrompt: {},
        },
      },
    });
  }

  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    const cat = await getDiscoveredCatalog();
    const requestedId = typeof params.sessionId === "string" && params.sessionId.trim() ? params.sessionId.trim() : "";
    const sessionId = method === "session/new" ? randomUUID() : (requestedId || randomUUID());
    const existing = sessions.get(sessionId);
    const session = existing || {
      sessionId,
      upstreamId: method !== "session/new" && requestedId ? requestedId : null,
      cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd(),
      model: cat.defaultModel,
      catalogOptions: cat.options,
      effort: "",
      mode: "default",
      systemPrompt: extractSystemText(params.systemPrompt),
      hasTurn: method !== "session/new",
    };
    if (params.systemPrompt) session.systemPrompt = extractSystemText(params.systemPrompt);
    sessions.set(sessionId, session);
    return ok(id, {
      sessionId,
      configOptions: buildConfigOptions(session),
      models: buildModelsPayload(session),
    });
  }

  if (method === "session/set_model") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    if (typeof params.modelId === "string" && params.modelId.trim()) s.model = params.modelId.trim();
    return ok(id, { configOptions: buildConfigOptions(s) });
  }

  if (method === "session/set_config_option") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    if (params.configId === "model" && typeof params.value === "string" && params.value.trim()) {
      s.model = params.value.trim();
    } else if (
      (params.configId === "reasoning_effort" || params.configId === "thought_level" || params.configId === "effort") &&
      typeof params.value === "string"
    ) {
      s.effort = params.value.trim();
    }
    return ok(id, { configOptions: buildConfigOptions(s) });
  }

  if (method === "session/set_mode") {
    const s = sessions.get(params.sessionId);
    if (!s) return fail(id, -32002, "Session not found");
    s.mode = typeof params.modeId === "string" ? params.modeId : "default";
    return ok(id);
  }

  if (method === "session/delete" || method === "session/close") {
    if (activeTurn && activeTurn.sessionId === params.sessionId) {
      activeTurn.cancelled = true;
      killActiveChild();
    }
    sessions.delete(params.sessionId);
    return ok(id);
  }

  if (method === "session/prompt") {
    return runPromptTurn(id, params);
  }

  if (id !== undefined) fail(id, -32601, "Method not found");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  // Never queue cancellation behind an in-flight async frame.
  if (frame && frame.method === "session/cancel") {
    const params = frame.params || {};
    if (activeTurn && (!params.sessionId || activeTurn.sessionId === params.sessionId)) {
      activeTurn.cancelled = true;
      killActiveChild();
    }
    return;
  }
  frameQueue = frameQueue.then(() => handleFrame(frame)).catch(() => {});
});

process.stdin.on("close", () => {
  const release = activeTurn && activeTurn.releaseTempImages;
  killActiveChild();
  if (release) release();
  process.exit(0);
});
`;
