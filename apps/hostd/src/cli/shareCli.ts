/**
 * `atma share <tree|grant|deny|list|explain|revoke|audit>` CLI command handler.
 *
 * Preserves the `hrp` deprecation alias via caller prefix and adheres to
 * `cliStyle.ts` unified JSON envelope (`printJsonEnvelope`) & exit codes.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  REDACTION_PROFILE_LABELS,
  SHARE_ROLE_ACTIONS,
  SHARE_ROLE_LABELS,
  normalizeRedactionProfile,
  parseAssetUri,
  parseSharePrincipal,
  parseShareTtlMs,
  type ShareAction,
  type ShareGrant,
  type ShareRole,
} from "@herdr-pocket/protocol";
import {
  EXIT_FAIL,
  EXIT_USAGE,
  extractOutputFlags,
  formatMarkdownTable,
  printJsonEnvelope,
  type OutputModeFlags,
} from "../cliStyle.ts";
import { HostShareStore } from "../shareAuthz/store.ts";

const DEFAULT_SHARE_OWNER = "srv_local:default";
const VALID_ROLES = new Set<ShareRole>(["observe", "collaborate", "operate"]);
const VALID_ACTIONS = new Set<ShareAction>(["asset.view", "agent.observe", "agent.chat", "agent.operate"]);

interface ParsedShareFlags {
  positionals: string[];
  to?: string;
  as?: string;
  owner: string;
  role?: string;
  redact?: string;
  ttl?: string;
  exclude: string[];
  reason?: string;
  rotateKeys: boolean;
  dryRun: boolean;
  peer?: string;
  server?: string;
  effective: boolean;
  direction: "in" | "out" | "all";
  activeOnly: boolean;
  action: ShareAction;
  since?: string;
  grant?: string;
  limit: number;
  dbPath: string;
}

function defaultShareDbPath(): string {
  return process.env.ATMAMIS_SHARE_DB?.trim() || join(homedir(), ".config", "herdr-pocket", "share-authz.sqlite");
}

function parseShareArgs(argv: string[]): ParsedShareFlags {
  const out: ParsedShareFlags = {
    positionals: [],
    owner: process.env.ATMAMIS_SHARE_OWNER?.trim() || DEFAULT_SHARE_OWNER,
    exclude: [],
    rotateKeys: false,
    dryRun: false,
    effective: false,
    direction: "all",
    activeOnly: false,
    action: "agent.observe",
    limit: 50,
    dbPath: defaultShareDbPath(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const takeValue = (): string => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      i += 1;
      return next;
    };

    if (arg === "--dry-run") { out.dryRun = true; continue; }
    if (arg === "--effective") { out.effective = true; continue; }
    if (arg === "--active-only") { out.activeOnly = true; continue; }
    if (arg === "--rotate-keys" || arg === "--rotate-keys=true") { out.rotateKeys = true; continue; }
    if (arg === "--rotate-keys=false") { out.rotateKeys = false; continue; }
    if (arg === "--to") { out.to = takeValue(); continue; }
    if (arg === "--as") { out.as = takeValue(); continue; }
    if (arg === "--owner") { out.owner = takeValue(); continue; }
    if (arg === "--role") { out.role = takeValue(); continue; }
    if (arg === "--redact") { out.redact = takeValue(); continue; }
    if (arg === "--ttl") { out.ttl = takeValue(); continue; }
    if (arg === "--exclude") { out.exclude.push(takeValue()); continue; }
    if (arg === "--reason") { out.reason = takeValue(); continue; }
    if (arg === "--peer") { out.peer = takeValue(); continue; }
    if (arg === "--server") { out.server = takeValue(); continue; }
    if (arg === "--since") { out.since = takeValue(); continue; }
    if (arg === "--grant") { out.grant = takeValue(); continue; }
    if (arg === "--db") { out.dbPath = takeValue(); continue; }
    if (arg === "--limit") { out.limit = Math.max(1, Number.parseInt(takeValue(), 10) || 50); continue; }
    if (arg === "--direction") {
      const d = takeValue();
      if (d !== "in" && d !== "out" && d !== "all") throw new Error(`无效 --direction: ${d}`);
      out.direction = d;
      continue;
    }
    if (arg === "--action") {
      const a = takeValue();
      if (!VALID_ACTIONS.has(a as ShareAction)) throw new Error(`无效 --action: ${a}`);
      out.action = a as ShareAction;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`未知参数: ${arg}`);
    out.positionals.push(arg);
  }
  return out;
}

function parseSinceMs(raw: string | undefined, nowMs: number): number | undefined {
  if (!raw) return undefined;
  const m = /^(\d+)(m|h|d)$/i.exec(raw.trim());
  if (m) {
    const n = Number(m[1]);
    const u = m[2]!.toLowerCase();
    return nowMs - n * (u === "m" ? 60_000 : u === "h" ? 3_600_000 : 86_400_000);
  }
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : undefined;
}

function formatRemainingTtl(expiresAtMs: number | null, nowMs: number): string {
  if (expiresAtMs === null) return "permanent";
  const diff = expiresAtMs - nowMs;
  if (diff <= 0) return "expired";
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

function renderShareHelp(prefix: string): void {
  process.stdout.write(
    [
      `用法: ${prefix} <tree|grant|deny|list|explain|revoke|audit> [参数]`,
      "",
      "子命令:",
      "  tree      [--peer <srv:acct>] [--server <id>] [--effective] [--json]",
      "  grant     <asset-uri> --to <srv:acct> --role <observe|collaborate|operate>",
      "            [--redact <metadata|summary|masked|full>] [--ttl <1h|24h|7d|ISO8601>]",
      "            [--exclude <child-uri>...] [--dry-run] [--json]",
      "  deny      <asset-uri> --to <srv:acct> [--reason <text>] [--rotate-keys] [--json]",
      "  list      [--direction in|out|all] [--peer <srv:acct>] [--active-only] [--json]",
      "  explain   <asset-uri> --as <srv:acct> [--action <asset.view|agent.observe|agent.chat|agent.operate>] [--json]",
      "  revoke    <grant-id> [--rotate-keys] [--json]",
      "  audit     [--since <24h|7d>] [--grant <id>] [--peer <srv:acct>] [--limit <n>] [--json]",
      "",
    ].join("\n"),
  );
}

function buildTreeSummary(grants: readonly ShareGrant[], opts: { peer?: string; server?: string; nowMs: number }) {
  const filtered = grants.filter((g) => {
    if (opts.peer && g.granteePrincipal !== opts.peer && g.ownerPrincipal !== opts.peer) return false;
    if (opts.server && !g.resourceUri.startsWith(`asset://${opts.server}`)) return false;
    return true;
  });
  const byUri = new Map<string, ShareGrant[]>();
  for (const g of filtered) {
    const arr = byUri.get(g.resourceUri) ?? [];
    arr.push(g);
    byUri.set(g.resourceUri, arr);
  }
  const sortedUris = [...byUri.keys()].sort();
  return sortedUris.map((uri) => {
    const rows = byUri.get(uri)!;
    const active = rows.filter((r) => r.revokedAtMs === null);
    const hasForbid = active.some((r) => r.effect === "forbid");
    const firstPermit = active.find((r) => r.effect === "permit");
    return {
      uri,
      effect: hasForbid ? "forbid" : firstPermit ? "permit" : "revoked",
      role: firstPermit?.role ?? null,
      redactionProfile: firstPermit?.redactionProfile ?? "metadata_only",
      ttl: formatRemainingTtl(firstPermit?.expiresAtMs ?? null, opts.nowMs),
      grantIds: active.map((r) => r.grantId),
    };
  });
}

export async function shareCli(
  argv: string[],
  opts?: { prefix?: string; leadingFlags?: OutputModeFlags },
): Promise<void> {
  const prefix = opts?.prefix ?? "atma share";
  const { flags: modeFlags, rest } = extractOutputFlags(argv, opts?.leadingFlags);
  const sub = rest[0];
  if (!sub || sub === "help" || sub === "-h" || sub === "--help") {
    renderShareHelp(prefix);
    return;
  }

  let args: ParsedShareFlags;
  try {
    args = parseShareArgs(rest.slice(1));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (modeFlags.json) {
      printJsonEnvelope(`share ${sub}`, null, { ok: false, error: { code: "usage_error", message: msg } });
    } else {
      process.stderr.write(`错误: ${msg}\n`);
    }
    process.exitCode = EXIT_USAGE;
    return;
  }

  const nowMs = Date.now();
  let store: HostShareStore | null = null;
  try {
    store = new HostShareStore(args.dbPath);

    switch (sub) {
      case "tree": {
        const grants = store.listGrants({ activeOnly: args.effective ? true : false });
        const nodes = buildTreeSummary(grants, { peer: args.peer, server: args.server, nowMs });
        if (modeFlags.json) {
          printJsonEnvelope("share tree", { nodes, effective: args.effective, revocationEpoch: store.getRevocationEpoch(args.owner) });
          return;
        }
        if (nodes.length === 0) {
          process.stdout.write("当前暂无资产分享策略记录。\n");
          return;
        }
        process.stdout.write(
          `${nodes.map((n) => `${n.effect === "forbid" ? "[DENY]" : n.effect === "permit" ? "[ALLOW]" : "[REVOKED]"} ${n.uri}  redact=${n.redactionProfile}  ttl=${n.ttl}  ids=${n.grantIds.join(",") || "-"}`).join("\n")}\n`,
        );
        return;
      }

      case "grant": {
        const rawUri = args.positionals[0];
        if (!rawUri || !args.to) throw new Error(`用法: ${prefix} grant <asset-uri> --to <srv:acct> --role <observe|collaborate|operate>`);
        const resourceUri = parseAssetUri(rawUri).uri;
        const to = parseSharePrincipal(args.to).uri;
        const roleRaw = (args.role ?? "observe") as ShareRole;
        if (!VALID_ROLES.has(roleRaw)) throw new Error(`无效角色: ${roleRaw}（可选 observe|collaborate|operate）`);
        const redactionProfile = normalizeRedactionProfile(args.redact, "masked_secrets");
        const expiresAtMs = parseShareTtlMs(args.ttl, nowMs);
        const excludes = args.exclude.map((e) => parseAssetUri(e).uri);

        if (args.dryRun) {
          const preview = {
            dryRun: true,
            resourceUri,
            ownerPrincipal: args.owner,
            granteePrincipal: to,
            role: roleRaw,
            actions: SHARE_ROLE_ACTIONS[roleRaw],
            redactionProfile,
            expiresAtMs,
            exclude: excludes,
            summary: `将授权 ${resourceUri} 给 ${to}（${SHARE_ROLE_LABELS[roleRaw]} · 脱敏: ${REDACTION_PROFILE_LABELS[redactionProfile]} · 排除 ${excludes.length} 项）`,
          };
          if (modeFlags.json) printJsonEnvelope("share grant", preview);
          else process.stdout.write(`[DRY-RUN] ${preview.summary}\n`);
          return;
        }

        const out = store.createGrant({
          ownerPrincipal: args.owner,
          granteePrincipal: to,
          resourceUri,
          role: roleRaw,
          redactionProfile,
          expiresAtMs,
          excludeUris: excludes,
          reason: args.reason,
          nowMs,
        });
        if (modeFlags.json) {
          printJsonEnvelope("share grant", out);
        } else {
          process.stdout.write(`已签发授权 ${out.grant.grantId}: ${resourceUri} -> ${to} (role=${roleRaw}, redact=${redactionProfile}, exclude=${out.exclusions.length}, epoch=${out.revocationEpoch})\n`);
        }
        return;
      }

      case "deny": {
        const rawUri = args.positionals[0];
        if (!rawUri || !args.to) throw new Error(`用法: ${prefix} deny <asset-uri> --to <srv:acct> [--reason <text>] [--rotate-keys]`);
        const resourceUri = parseAssetUri(rawUri).uri;
        const to = parseSharePrincipal(args.to).uri;
        if (args.dryRun) {
          const preview = { dryRun: true, resourceUri, to, reason: args.reason ?? "explicit_deny", rotateKeys: args.rotateKeys };
          if (modeFlags.json) printJsonEnvelope("share deny", preview);
          else process.stdout.write(`[DRY-RUN] 将显式排除 ${resourceUri} (peer=${to}, rotateKeys=${args.rotateKeys})\n`);
          return;
        }
        const out = store.createDeny({
          ownerPrincipal: args.owner,
          granteePrincipal: to,
          resourceUri,
          reason: args.reason,
          rotateKeys: args.rotateKeys,
          nowMs,
        });
        if (modeFlags.json) printJsonEnvelope("share deny", out);
        else process.stdout.write(`已添加显式排除 ${out.denyGrant.grantId}: ${resourceUri} (peer=${to}, epoch=${out.revocationEpoch})\n`);
        return;
      }

      case "list": {
        const grants = store.listGrants({
          principal: args.owner,
          direction: args.direction,
          peer: args.peer,
          activeOnly: args.activeOnly,
        });
        if (modeFlags.json) {
          printJsonEnvelope("share list", { grants, count: grants.length });
          return;
        }
        if (grants.length === 0) {
          process.stdout.write("暂无匹配的授权记录。\n");
          return;
        }
        const table = formatMarkdownTable(
          ["Grant ID", "Effect", "Resource", "Grantee", "Redact", "TTL", "Status"],
          grants.map((g) => [
            g.grantId,
            g.effect,
            g.resourceUri,
            g.granteePrincipal,
            g.redactionProfile,
            formatRemainingTtl(g.expiresAtMs, nowMs),
            g.revokedAtMs ? "revoked" : "active",
          ]),
        );
        process.stdout.write(`${table}\n`);
        return;
      }

      case "explain": {
        const rawUri = args.positionals[0];
        if (!rawUri || !args.as) throw new Error(`用法: ${prefix} explain <asset-uri> --as <srv:acct> [--action <action>]`);
        const result = store.explain({
          resourceUri: parseAssetUri(rawUri).uri,
          principal: parseSharePrincipal(args.as).uri,
          action: args.action,
          nowMs,
        });
        if (modeFlags.json) {
          printJsonEnvelope("share explain", result);
          return;
        }
        process.stdout.write(
          [
            `决策: ${result.decision}`,
            `资源: ${result.resourceUri}`,
            `主体: ${result.principal} (${result.action})`,
            `命中策略: ${result.matchedPolicyIds.join(", ") || "none"}`,
            `继承来源: ${result.inheritedFromUri ?? "-"}`,
            `排除阻断: ${result.blockedByUri ?? "-"}`,
            `脱敏档位: ${result.redactionProfile}`,
            `允许字段: ${result.allowedFields.join(", ") || "-"}`,
            `撤销代次: ${result.revocationEpoch}`,
            "",
          ].join("\n"),
        );
        return;
      }

      case "revoke": {
        const grantId = args.positionals[0];
        if (!grantId) throw new Error(`用法: ${prefix} revoke <grant-id> [--rotate-keys]`);
        if (args.dryRun) {
          const preview = { dryRun: true, grantId, rotateKeys: args.rotateKeys !== false };
          if (modeFlags.json) printJsonEnvelope("share revoke", preview);
          else process.stdout.write(`[DRY-RUN] 将撤销 ${grantId} 并轮转受影响节点 DEK\n`);
          return;
        }
        const out = store.revokeGrant({
          grantId,
          actorPrincipal: args.owner,
          rotateKeys: args.rotateKeys,
          nowMs,
        });
        if (modeFlags.json) printJsonEnvelope("share revoke", out);
        else process.stdout.write(`已即时撤销 ${grantId}，revocationEpoch=${out.revocationEpoch}，待轮转资源数=${out.rotatedResources.length}\n`);
        return;
      }

      case "audit": {
        const sinceMs = parseSinceMs(args.since, nowMs);
        const entries = store.queryAudit({ sinceMs, grantId: args.grant, peer: args.peer, limit: args.limit });
        if (modeFlags.json) {
          printJsonEnvelope("share audit", { entries, count: entries.length });
          return;
        }
        if (entries.length === 0) {
          process.stdout.write("暂无审计记录。\n");
          return;
        }
        const table = formatMarkdownTable(
          ["Seq", "Time", "Event", "Decision", "Grant", "Resource", "Policies"],
          entries.map((e) => [
            e.seq,
            new Date(e.tsMs).toISOString(),
            e.eventKind,
            e.decision,
            e.grantId ?? "-",
            e.resourceUri,
            e.cedarPolicyIds.join(",") || "-",
          ]),
        );
        process.stdout.write(`${table}\n`);
        return;
      }

      default:
        throw new Error(`未知 share 子命令: ${sub}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (modeFlags.json) {
      printJsonEnvelope(`share ${sub}`, null, { ok: false, error: { code: "share_error", message: msg } });
    } else {
      process.stderr.write(`错误: ${msg}\n`);
    }
    process.exitCode = EXIT_FAIL;
  } finally {
    store?.close();
  }
}
