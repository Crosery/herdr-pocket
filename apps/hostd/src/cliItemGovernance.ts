/**
 * Cross-Engine Governance CLI (`hrp item ...`):
 * - `hrp item audit <item-id> [--base <ref>] [--repo <dir>] [--json]`
 * - `hrp item verdict issue <item-id> --status PASS|FAIL|INCONCLUSIVE --evidence <ref>`
 *   (STRICTLY NO `--role` flag — role is resolved exclusively server-side!)
 * - `hrp item verdict verify <item-id> [--base <ref>] [--repo <dir>] [--json]`
 * - `hrp item merge <item-id> [--source <ref>] [--base <ref>] [--repo <dir>] [--json]`
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  GOVERNANCE_API_PREFIX,
  GOVERNANCE_LIMITS,
  isValidGovernanceIdentifier,
  isVerdictStatus,
  type GovernanceAuditReport,
  type GovernanceMergeGateResult,
  type GovernanceVerdictRecord,
} from "@herdr-pocket/protocol";
import { loadConfig } from "./config.ts";
import {
  EXIT_FAIL, EXIT_USAGE, extractLeadingOutputFlags, extractOutputFlags,
  printJsonEnvelope, resolveOutputContext, type OutputModeFlags,
} from "./cliStyle.ts";
import { auditGitWorkspace, computeGitDualFingerprint } from "./governanceAudit.ts";

export interface ItemGovernanceCliResult { exitCode: number; command: string; payload: unknown; text: string }
export interface ItemGovernanceRunOptions { cwd?: string; server?: string; token?: string; sessionId?: string; fetchImpl?: typeof fetch }
interface RelayConnection { server: string; token: string }

function resolveRelayConnection(flagServer?: string, flagToken?: string, opts?: ItemGovernanceRunOptions): RelayConnection | null {
  const cfg = loadConfig();
  const server = (flagServer ?? opts?.server ?? process.env.HRP_RELAY_URL ?? cfg?.server ?? "").trim().replace(/\/+$/, "");
  const token = (flagToken ?? opts?.token ?? process.env.HRP_GOVERNANCE_TOKEN ?? cfg?.token ?? "").trim();
  return server && token ? { server, token } : null;
}

async function governanceHttp<T>(
  conn: RelayConnection,
  path: string,
  init: { method?: string; body?: unknown; fetchImpl?: typeof fetch },
): Promise<{ ok: boolean; status: number; data: T & { error?: { code?: string; message?: string } } }> {
  const fetcher = init.fetchImpl ?? fetch;
  const res = await fetcher(`${conn.server}${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${conn.token}` },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(GOVERNANCE_LIMITS.CLI_RELAY_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  return { ok: res.ok, status: res.status, data };
}

function fail(command: string, exitCode: number, error: string, extra?: Record<string, unknown>): ItemGovernanceCliResult {
  return { exitCode, command, payload: { error, ...extra }, text: error };
}

function usageText(): string {
  return [
    "hrp item — Deterministic Governance Audit, Verdicts & Merge Lock",
    "Usage:",
    "  hrp item audit <item-id> [--base <ref>] [--repo <dir>] [--json]",
    "  hrp item verdict issue <item-id> --status PASS|FAIL|INCONCLUSIVE --evidence <ref> [--session <id>] [--summary <text>] [--json]",
    "  hrp item verdict verify <item-id> [--base <ref>] [--repo <dir>] [--json]",
    "  hrp item merge <item-id> [--source <ref>] [--base <ref>] [--repo <dir>] [--json]",
  ].join("\n");
}

function parseStrict<T extends Record<string, { type: "string" | "boolean" }>>(args: readonly string[], options: T) {
  return parseArgs({ args: [...args], allowPositionals: true, strict: true, options });
}

const COMMON_OPTS = {
  base: { type: "string" as const },
  repo: { type: "string" as const },
  server: { type: "string" as const },
  token: { type: "string" as const },
};

/** Programmatic entry point for `hrp item ...` (testable without `process.exit`). */
export async function runItemGovernanceCli(argv: readonly string[], opts?: ItemGovernanceRunOptions): Promise<ItemGovernanceCliResult> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "help" || sub === "-h" || sub === "--help") {
    return { exitCode: 0, command: "item help", payload: { help: usageText() }, text: usageText() };
  }
  const defaultRepo = resolve(opts?.cwd ?? process.cwd());

  if (sub === "audit") {
    let parsed;
    try { parsed = parseStrict(rest, COMMON_OPTS); } catch (e) { return fail("item audit", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`); }
    const itemId = parsed.positionals[0]?.trim() ?? "";
    if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item audit", EXIT_USAGE, "valid <item-id> is required");
    const localAudit: GovernanceAuditReport = auditGitWorkspace({ repoDir: resolve(parsed.values.repo ?? defaultRepo), itemId, baseRef: parsed.values.base });
    const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
    let relayAudit: unknown = null;
    if (conn) {
      const qs = new URLSearchParams({ baseRef: localAudit.baseRef, headSha: localAudit.headSha, committedPatchId: localAudit.committedPatchId, dirtyTreeHash: localAudit.dirtyTreeHash });
      try {
        const res = await governanceHttp<Record<string, unknown>>(conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/audit?${qs}`, { method: "GET", fetchImpl: opts?.fetchImpl });
        if (res.ok) relayAudit = res.data;
      } catch { /* local git audit still returns deterministically */ }
    }
    const label = localAudit.clean ? "CLEAN" : `VIOLATIONS(${localAudit.violations.length})`;
    return {
      exitCode: localAudit.clean ? 0 : EXIT_FAIL,
      command: "item audit",
      payload: { itemId, audit: localAudit, ...(relayAudit ? { relay: relayAudit } : {}) },
      text: `item ${itemId}: ${label} patch=${localAudit.committedPatchId.slice(0, 10)} dirty=${localAudit.dirtyTreeHash.slice(0, 10)}`,
    };
  }

  if (sub === "verdict") {
    const [action, ...vArgs] = rest;
    if (action === "issue") {
      if (vArgs.some((t) => t === "--role" || t.startsWith("--role="))) {
        return fail("item verdict issue", EXIT_USAGE, "--role is strictly forbidden: verdict issuer role is resolved exclusively server-side from the registered session.");
      }
      let parsed;
      try {
        parsed = parseStrict(vArgs, { ...COMMON_OPTS, status: { type: "string" }, evidence: { type: "string" }, session: { type: "string" }, summary: { type: "string" } });
      } catch (e) { return fail("item verdict issue", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`); }
      const itemId = parsed.positionals[0]?.trim() ?? "";
      const status = (parsed.values.status ?? "").trim().toUpperCase();
      const evidenceRef = (parsed.values.evidence ?? "").trim();
      const issuerSessionId = (parsed.values.session ?? opts?.sessionId ?? process.env.HRP_SESSION_ID ?? "").trim();
      if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item verdict issue", EXIT_USAGE, "valid <item-id> is required");
      if (!isVerdictStatus(status)) return fail("item verdict issue", EXIT_USAGE, "--status must be PASS, FAIL, or INCONCLUSIVE");
      if (!evidenceRef) return fail("item verdict issue", EXIT_USAGE, "--evidence <ref> is required");
      if (!issuerSessionId) return fail("item verdict issue", EXIT_USAGE, "issuer session ID is required (--session or HRP_SESSION_ID)");
      const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
      if (!conn) return fail("item verdict issue", EXIT_FAIL, "relay server and bearer token required");
      const fp = computeGitDualFingerprint(resolve(parsed.values.repo ?? defaultRepo), parsed.values.base);
      const res = await governanceHttp<{ verdict?: GovernanceVerdictRecord }>(
        conn,
        `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/verdicts`,
        { method: "POST", body: { issuerSessionId, status, evidenceRef, ...(parsed.values.summary ? { summary: parsed.values.summary } : {}), ...fp }, fetchImpl: opts?.fetchImpl },
      );
      if (!res.ok) return fail("item verdict issue", EXIT_FAIL, `Verdict rejected (${res.status}): ${res.data?.error?.message ?? `HTTP ${res.status}`}`, { status: res.status });
      const v = res.data.verdict;
      return { exitCode: 0, command: "item verdict issue", payload: res.data, text: `Verdict issued: item=${itemId} role=${v?.role ?? "unknown"} status=${v?.status ?? status} patch=${fp.committedPatchId.slice(0, 10)}` };
    }

    if (action === "verify") {
      let parsed;
      try { parsed = parseStrict(vArgs, COMMON_OPTS); } catch (e) { return fail("item verdict verify", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`); }
      const itemId = parsed.positionals[0]?.trim() ?? "";
      if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item verdict verify", EXIT_USAGE, "valid <item-id> is required");
      const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
      if (!conn) return fail("item verdict verify", EXIT_FAIL, "relay server and bearer token required");
      const fp = computeGitDualFingerprint(resolve(parsed.values.repo ?? defaultRepo), parsed.values.base);
      const qs = new URLSearchParams({ baseRef: fp.baseRef, headSha: fp.headSha, committedPatchId: fp.committedPatchId, dirtyTreeHash: fp.dirtyTreeHash });
      const res = await governanceHttp<GovernanceMergeGateResult>(conn, `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/verdicts/verify?${qs}`, { method: "GET", fetchImpl: opts?.fetchImpl });
      if (!res.ok) return fail("item verdict verify", EXIT_FAIL, `Verify failed (${res.status}): ${res.data?.error?.message ?? `HTTP ${res.status}`}`, { status: res.status });
      const qa = res.data.qaVerdict;
      const leader = res.data.strictLeaderVerdict;
      const ok = qa?.freshness === "FRESH" && qa?.status === "PASS" && leader?.freshness === "FRESH" && leader?.status === "PASS";
      return { exitCode: ok ? 0 : EXIT_FAIL, command: "item verdict verify", payload: res.data, text: `Verdicts(${itemId}): QA=${qa?.status ?? "NONE"}/${qa?.freshness ?? "MISSING"} Leader=${leader?.status ?? "NONE"}/${leader?.freshness ?? "MISSING"}` };
    }
    return fail("item verdict", EXIT_USAGE, `unknown verdict subcommand "${action ?? ""}"`);
  }

  if (sub === "merge") {
    let parsed;
    try { parsed = parseStrict(rest, { ...COMMON_OPTS, source: { type: "string" } }); } catch (e) { return fail("item merge", EXIT_USAGE, `Usage error: ${e instanceof Error ? e.message : String(e)}`); }
    const itemId = parsed.positionals[0]?.trim() ?? "";
    if (!isValidGovernanceIdentifier(itemId, GOVERNANCE_LIMITS.MAX_ITEM_ID_CHARS)) return fail("item merge", EXIT_USAGE, "valid <item-id> is required");
    const conn = resolveRelayConnection(parsed.values.server, parsed.values.token, opts);
    if (!conn) return fail("item merge", EXIT_FAIL, "relay server and bearer token required");
    const repoDir = resolve(parsed.values.repo ?? defaultRepo);
    const gitAudit = auditGitWorkspace({ repoDir, itemId, baseRef: parsed.values.base });
    const liveFingerprint = { baseRef: gitAudit.baseRef, headSha: gitAudit.headSha, committedPatchId: gitAudit.committedPatchId, dirtyTreeHash: gitAudit.dirtyTreeHash };
    const res = await governanceHttp<GovernanceMergeGateResult>(
      conn,
      `${GOVERNANCE_API_PREFIX}/items/${encodeURIComponent(itemId)}/merge-gate`,
      { method: "POST", body: { liveFingerprint, gitAudit }, fetchImpl: opts?.fetchImpl },
    );
    if (!res.ok || !res.data.allowed) {
      const reasons = res.data.blockingReasons?.length ? res.data.blockingReasons : [res.data?.error?.message ?? `HTTP ${res.status}`];
      return { exitCode: EXIT_FAIL, command: "item merge", payload: { allowed: false, gate: res.data, blockingReasons: reasons }, text: `Merge blocked for ${itemId}: ${reasons.join("; ")}` };
    }
    const sourceRef = parsed.values.source?.trim();
    if (!sourceRef) {
      return { exitCode: 0, command: "item merge", payload: { allowed: true, merged: false, gate: res.data }, text: `Merge gate unlocked for ${itemId} (pass --source <ref> to execute fast-forward merge).` };
    }
    const mergeRes = spawnSync("git", ["merge", "--ff-only", sourceRef], { cwd: repoDir, encoding: "utf8" });
    if (mergeRes.status !== 0) {
      const errMsg = (mergeRes.stderr || mergeRes.stdout || "git merge --ff-only failed").trim();
      return { exitCode: EXIT_FAIL, command: "item merge", payload: { allowed: true, merged: false, error: errMsg, gate: res.data }, text: `Fast-forward merge failed: ${errMsg}` };
    }
    return { exitCode: 0, command: "item merge", payload: { allowed: true, merged: true, sourceRef, gate: res.data }, text: `Fast-forward merged ${sourceRef} for item ${itemId}.` };
  }

  return fail(`item ${sub}`, EXIT_USAGE, `unknown item subcommand "${sub}"`);
}

/** CLI adapter mounted in `apps/hostd/src/cli.ts`. */
export async function itemGovernanceCommand(argv: string[], leadingFlags: OutputModeFlags): Promise<void> {
  const lead = extractLeadingOutputFlags(argv);
  const { flags, rest } = extractOutputFlags(lead.rest, { ...leadingFlags, ...lead.flags });
  const ctx = resolveOutputContext(flags);
  const result = await runItemGovernanceCli(rest);
  if (ctx.mode === "json") printJsonEnvelope(result.command, result.payload);
  else if (result.exitCode === 0) console.log(result.text);
  else console.error(result.text);
  if (result.exitCode !== 0) process.exit(result.exitCode);
}
