import { brandEnv, isKnownAgentHarness, type Agent, type PeerAgentRef } from "@herdr-pocket/protocol";
import { ptyLaunchGeneration } from "./agentPty.ts";
import type { HcTerminal } from "./hc.ts";
import { HRP_INSTANCE_ENV, HRP_OWNER_ENV, inPlaceLaunch, isLaunchGeneration, newLaunchGeneration } from "./hrpLaunch.ts";
import { identifySelf, peerRef, sameRef, type SelfHint } from "./peers.ts";
import type { ProcessInfo } from "./ports.ts";
import { SPATIAL_ERROR_CODES, SpatialControlError } from "./spatialLayout.ts";
import type { PersistedLaunchEntry } from "./sessionBindingPersistence.ts";

/** True when `agent` is a live, active, non-shell agent currently awaiting its Uniflo session binding. */
export function isUnboundLiveAgent(agent: Agent): boolean {
  return !agent.dormant && !agent.isShell && !agent.exitedToShell && !agent.sessionKey;
}

export function selfHintFromEnv(env = process.env): SelfHint {
  const generation = env[HRP_INSTANCE_ENV] || undefined;
  const ptyOwner = env[HRP_OWNER_ENV] || undefined;
  // Discard the transport details (which can contain private network addresses).
  const remote = !!(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.MOSH_CONNECTION) || undefined;
  const explicitTerminal = brandEnv("AGENT_KEY", env) || brandEnv("TERMINAL", env);
  const terminal = explicitTerminal || env.HERDR_AGENT_KEY || env.HC_TERMINAL_ID || env.HC_TERMINAL || env.HERDR_TERMINAL_ID || env.HERDR_TERMINAL;
  const session = brandEnv("SESSION_KEY", env) || env.UNIFLO_SESSION_KEY;
  // Never promote a native thread to the legacy "session" field: older hosts
  // treat it as a full instance identity even for writes. A managed child
  // always checks its own thread, even if it inherited an explicit marker.
  const thread = env.CODEX_THREAD_ID?.trim();
  const nativeSession = thread && (generation || !(explicitTerminal || brandEnv("SESSION_KEY", env)))
    ? "codex:" + thread : undefined;
  return { terminal, pane: env.HERDR_PANE, remote, session, nativeSession, generation, ptyOwner, pid: process.ppid, cwd: process.cwd() };
}

export function unbound(reason: string): never {
  throw new SpatialControlError(
    SPATIAL_ERROR_CODES.UNBOUND_INSTANCE,
    "UNBOUND_INSTANCE: " + reason + ". No unique live local instance; nothing changed.",
    { changed: false, next: ["hrp where --json", "hrp agents list --json"] },
  );
}

function only(matches: Agent[], source: string): Agent {
  if (matches.length !== 1) return unbound(source + (matches.length ? " is ambiguous" : " does not match"));
  return matches[0]!;
}

const CODEX_INTERNAL_HELPER_RE = /^(?:app-server|sandbox|exec-server|mcp|--codex-run-as-[\w-]+)$/i;
const CODEX_APP_SERVER_PATH_RE = /(?:^|[\\/])app-server-daemon(?:[\\/]|$)/i;
const CODEX_VENDOR_BIN_PATH_RE = /@openai[\\/]codex[^\\/]*[\\/]vendor[\\/]/i;

/**
 * Returns true ONLY for verified internal Codex runtime helper subprocesses (such as
 * `codex app-server`, `codex sandbox`, `codex exec-server`, `codex mcp`, `codex --codex-run-as-*`,
 * or the direct vendor binary spawned by Codex's Node/Bun CLI wrapper) that execute tool shells
 * on behalf of an already-bound parent Codex TUI.
 * Never matches bare `codex`, `codex resume`, `codex exec`, `codex review`, or any other harness.
 */
export function isInternalHarnessHelper(
  row: ProcessInfo,
  parentAgentHarness?: string,
  parentRow?: ProcessInfo,
  parentPid?: number,
): boolean {
  if (row.name.replace(/\.exe$/i, "").toLowerCase() !== "codex") return false;
  if (parentAgentHarness && parentAgentHarness !== "codex") return false;
  if (row.helperToken && CODEX_INTERNAL_HELPER_RE.test(row.helperToken)) return true;
  if (row.commPath && CODEX_APP_SERVER_PATH_RE.test(row.commPath)) return true;
  if (
    parentRow &&
    parentPid !== undefined &&
    row.ppid === parentPid &&
    /^(?:node|bun)(?:\.exe)?$/i.test(parentRow.name) &&
    row.commPath &&
    CODEX_VENDOR_BIN_PATH_RE.test(row.commPath)
  ) {
    return true;
  }
  return false;
}

const sharedDaemon = Symbol("codex managed daemon");

function ancestor(agents: readonly Agent[], pid: number, rows: ReadonlyMap<number, ProcessInfo>): Agent | typeof sharedDaemon | undefined {
  const seen = new Set<number>();
  const crossedHarnesses: ProcessInfo[] = [];
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const row = rows.get(pid);
    if (!row) break;
    if (/^(?:ssh|sshd|sshd-session|mosh|mosh-server)(?:\.exe)?$/i.test(row.name)) return unbound("remote shell");
    // The first client that started this server is not necessarily the caller.
    // A code-mode host can be an intermediate process, never proof by itself.
    if (/^codex(?:\.exe)?$/i.test(row.name) && row.helperToken === "app-server" && row.managedDaemon) {
      if (crossedHarnesses.some(h => !h.helperToken || !isInternalHarnessHelper(h, "codex"))) {
        return unbound("nested agent below shared daemon");
      }
      return sharedDaemon;
    }
    if (/^codex(?:\.exe)?$/i.test(row.name) && !row.helperToken && row.commPath && CODEX_APP_SERVER_PATH_RE.test(row.commPath)) {
      return unbound("unverified app-server command");
    }
    const candidates = agents.filter(a => a.programPid === pid);
    if (candidates.length) {
      const matched = only(candidates, "process");
      if (crossedHarnesses.some(h => !isInternalHarnessHelper(h, matched.harness, row, pid))) {
        return unbound("nested agent is not bound");
      }
      return matched;
    }
    // A separate unindexed harness is a child session, not proof of its parent.
    if (isKnownAgentHarness(row.name.replace(/\.exe$/i, ""))) crossedHarnesses.push(row);
    pid = row.ppid;
  }
}

/** Both the probe and final lookup must use the same local terminal and thread. */
const hasDaemonMarkers = (hint: SelfHint) => !hint.remote && !!hint.terminal && hint.nativeSession?.startsWith("codex:");

function daemonCandidate(exact: Agent, terminals: Lookup["terminals"]): number | undefined {
  if (exact.harness !== "codex" || exact.source !== "hc") return;
  const term = terminals.get(exact.localId);
  if (!term?.pid || term.state === "finished" || !exact.programPid || term.foreground?.pid !== exact.programPid ||
      exact.dormant || exact.exitedToShell || exact.isShell) return;
  return exact.programPid;
}

/** A shared server proves provenance, never which one of its clients issued the command. */
function daemonClient(
  hint: SelfHint, exact: Agent | undefined, terminals: Lookup["terminals"], processes: ReadonlyMap<number, ProcessInfo>,
): Agent {
  if (!hasDaemonMarkers(hint) || !exact) {
    return unbound("shared daemon needs terminal and nativeSession for a local Codex agent");
  }
  const pid = daemonCandidate(exact, terminals);
  const client = pid && processes.get(pid);
  // hc can still carry the last foreground snapshot after a return to shell.
  // Accept the native executable or its Node/Bun CLI launcher, never a shell.
  if (!client || !/^(?:codex|node|bun)(?:\.exe)?$/i.test(client.name) || client.helperToken) {
    return unbound("shared daemon needs a live terminal foreground");
  }
  return exact;
}

interface AttachedLaunch {
  generation: string;
  owner?: number;
  created?: number;
  ref?: PeerAgentRef;
}

interface Lookup {
  hint: SelfHint;
  /** Legacy replies still require a matching instance-scoped inbox ticket downstream. */
  ticketed?: boolean;
  writing: boolean;
  deviceId: string;
  agents: readonly Agent[];
  terminals: ReadonlyMap<string, HcTerminal>;
  paneTerminals?: string[];
  processes?: ReadonlyMap<number, ProcessInfo>;
}

/**
 * One in-memory launch per local PTY. The opaque ID is allocated before hc
 * assigns an address; a receipt (or a retained PTY's verified wrapper) joins
 * it to the physical terminal. It cannot identify a different generation.
 */
export class SessionBindings {
  private readonly launches = new Map<string, AttachedLaunch>();
  private readonly capacity: number;
  private readonly onChange?: (entries: PersistedLaunchEntry[]) => void;

  constructor(capacity: number, opts?: { onChange?: (entries: PersistedLaunchEntry[]) => void }) {
    this.capacity = capacity;
    this.onChange = opts?.onChange;
  }

  exportLaunches(): PersistedLaunchEntry[] {
    const out: PersistedLaunchEntry[] = [];
    for (const [address, l] of this.launches.entries()) {
      out.push({
        address,
        generation: l.generation,
        ...(l.owner !== undefined ? { owner: l.owner } : {}),
        ...(l.created !== undefined ? { created: l.created } : {}),
        ...(l.ref ? { ref: { ...l.ref } } : {}),
      });
    }
    return out;
  }

  /** Restores persisted launch receipts after a hostd restart; `matches()` still enforces live PTY pid + created_ms. */
  hydrateLaunches(entries: readonly PersistedLaunchEntry[]): number {
    let loaded = 0;
    for (const e of entries) {
      if (!e.address || !isLaunchGeneration(e.generation) || this.launches.has(e.address)) continue;
      if (this.launches.size >= this.capacity) this.launches.delete(this.launches.keys().next().value!);
      this.launches.set(e.address, {
        generation: e.generation,
        ...(e.owner !== undefined ? { owner: e.owner } : {}),
        ...(e.created !== undefined ? { created: e.created } : {}),
        ...(e.ref ? { ref: { ...e.ref } } : {}),
      });
      loaded += 1;
    }
    return loaded;
  }

  private notifyChanged(): void {
    this.onChange?.(this.exportLaunches());
  }

  hasSubject(hint: SelfHint, agents: readonly Agent[]): boolean {
    return agents.some(a => (!hint.nativeSession || a.sessionKey === hint.nativeSession)
      && (!hint.generation || this.launches.get(a.localId)?.generation === hint.generation));
  }

  /** A query target only. locate() independently rechecks live state after the async probe. */
  daemonForegroundPid(hint: SelfHint, agents: readonly Agent[], deviceId: string, terminals: Lookup["terminals"]): number | undefined {
    if (!hasDaemonMarkers(hint)) return;
    const { terminal, session, nativeSession } = hint;
    try {
      const local = agents.filter(a => a.deviceId === deviceId);
      return daemonCandidate(identifySelf(local, { terminal, session, nativeSession }), terminals);
    } catch { return undefined; }
  }

  begin(enabled: boolean, argv: readonly string[]): string | undefined {
    return enabled && argv.length ? newLaunchGeneration() : undefined;
  }

  attach(address: string, generation?: string, term?: HcTerminal): void {
    const deleted = this.launches.delete(address);
    if (!generation) {
      if (deleted) this.notifyChanged();
      return;
    }
    if (this.launches.size >= this.capacity) this.launches.delete(this.launches.keys().next().value!);
    this.launches.set(address, { generation, owner: term?.pid, created: term?.created_ms });
    this.notifyChanged();
  }

  resume(address: string, command: string, enabled: boolean, shell: string, term?: HcTerminal): string {
    const generation = enabled ? newLaunchGeneration() : undefined;
    this.attach(address, generation, term);
    return generation ? inPlaceLaunch(command, generation, shell, term?.pid) : command;
  }

  /** Capture the first foreground before the first hrp invocation, including after daemon reattachment. */
  observe(agents: readonly Agent[], terminals: ReadonlyMap<string, HcTerminal>): void {
    for (const a of agents) {
      if (a.source !== "hc" || a.isShell || a.exitedToShell || a.dormant || !a.programPid) continue;
      const term = terminals.get(a.localId);
      if (!term || term.foreground?.pid !== a.programPid) continue;
      if (!this.launches.has(a.localId)) {
        const generation = ptyLaunchGeneration(term);
        if (generation) this.attach(a.localId, generation, term);
      }
      const launch = this.launches.get(a.localId);
      if (launch && this.matches(launch, term, a)) this.seal(launch, term, a);
    }
  }

  private matches(launch: AttachedLaunch, term: HcTerminal | undefined, a: Agent): boolean {
    if (launch.owner != null && term?.pid !== launch.owner) return false;
    if (launch.created != null && term?.created_ms !== launch.created) return false;
    const ref = launch.ref;
    if (!ref) return true;
    // A newly started program can gain its first indexed session later.
    return sameRef({ ...ref, sessionKey: ref.sessionKey ?? a.sessionKey }, peerRef(a));
  }

  private seal(launch: AttachedLaunch, term: HcTerminal | undefined, a: Agent): void {
    const prevOwner = launch.owner;
    const prevCreated = launch.created;
    const prevRef = launch.ref;
    launch.owner ??= term?.pid;
    launch.created ??= term?.created_ms;
    const sessionGained = Boolean(a.sessionKey && (!launch.ref || !launch.ref.sessionKey));
    const clearedRotated = Boolean(
      a.sessionKey &&
        launch.ref &&
        launch.ref.programPid === a.programPid &&
        a.sessionClearedAt &&
        a.sessionClearedAt > (launch.ref.sessionClearedAt ?? 0) &&
        a.sessionKey !== launch.ref.sessionKey,
    );
    if (a.programPid && (!launch.ref || sessionGained || clearedRotated)) launch.ref = peerRef(a);
    if (launch.owner !== prevOwner || launch.created !== prevCreated || launch.ref !== prevRef) {
      this.notifyChanged();
    }
  }

  locate({ hint, deviceId, writing, agents, terminals, paneTerminals, processes, ticketed }: Lookup): Agent {
    if (hint.remote) return unbound("remote shell");
    const local = agents.filter(a => a.deviceId === deviceId);
    let exact: Agent | undefined;
    const requireMatch = (a: Agent, source = "terminal/session") => {
      if (exact && exact.key !== a.key) return unbound("conflicting instance markers: " + source);
      exact = a;
    };
    const { terminal, session, nativeSession } = hint;
    if (terminal || session || nativeSession) {
      try {
        requireMatch(identifySelf(local, { terminal, session, nativeSession }));
      } catch (error) {
        const sources = [terminal && "terminal", session && "session", nativeSession && "nativeSession"].filter(Boolean);
        return unbound((error as Error).message + ": " + sources.join("/"));
      }
    }
    if (hint.pane) {
      if (paneTerminals?.length !== 1) return unbound("unknown or ambiguous pane");
      requireMatch(only(local.filter(a => a.localId === paneTerminals[0]), "pane"), "pane");
    }

    const origin = hint.pid && processes ? ancestor(local, hint.pid, processes) : undefined;
    const parent = origin === sharedDaemon ? daemonClient(hint, exact, terminals, processes!) : origin;
    if (parent) requireMatch(parent, "process ancestry");
    if (origin === sharedDaemon && parent && !hint.generation) {
      const sealed = this.launches.get(parent.localId);
      if (sealed && !this.matches(sealed, terminals.get(parent.localId), parent)) return unbound("launch instance changed");
    }
    if (!parent && terminal && nativeSession) return unbound("terminal/nativeSession need live process ancestry");
    if (hint.ptyOwner) {
      if (!hint.generation) return unbound("missing PTY generation");
      requireMatch(only(local.filter(a => a.source === "hc" && String(terminals.get(a.localId)?.pid ?? "") === hint.ptyOwner), "PTY owner"), "PTY owner");
    }
    if (hint.generation) {
      if (!isLaunchGeneration(hint.generation)) return unbound("invalid launch generation");
      const matches = local.filter(a => a.source === "hc" && this.launches.get(a.localId)?.generation === hint.generation);
      // An in-place wake has no wrapper in the retained PTY's original argv.
      // On a daemon restart, only discovery with independent live evidence (native thread
      // or matching PTY owner / explicit terminal marker alongside live foreground ancestry)
      // may reconstruct its lost receipt. Never recover a superseded marker.
      if (!matches.length && !writing && parent?.source === "hc" && !this.launches.has(parent.localId)) {
        const term = terminals.get(parent.localId);
        const hasIndependentAnchor = Boolean(
          hint.nativeSession ||
          (term?.pid && hint.ptyOwner && String(term.pid) === hint.ptyOwner) ||
          (hint.terminal && (hint.terminal === parent.localId || hint.terminal === parent.key)),
        );
        if (hasIndependentAnchor && term?.pid && term.foreground?.pid === parent.programPid && term.state !== "finished" &&
            !parent.isShell && !parent.exitedToShell && !parent.dormant && !ptyLaunchGeneration(term)) {
          this.attach(parent.localId, hint.generation, term);
          matches.push(parent);
        }
      }
      requireMatch(only(matches, "launch generation"), "launch generation");
    }
    if (!exact) return unbound("a directory is not an instance");
    const a: Agent = exact;
    const term = a.source === "hc" ? terminals.get(a.localId) : undefined;
    if (term?.state === "finished" || (term?.foreground?.pid && a.programPid && term.foreground.pid !== a.programPid)) {
      return unbound("terminal foreground changed");
    }
    if ((hint.generation || hint.nativeSession) && (a.isShell || a.exitedToShell || a.dormant)) return unbound("agent is inactive");
    // Native IDs and opaque launch variables can be inherited. Only the
    // host's process chain can upgrade them from discovery to a writer.
    const managed = a.source === "hc" && this.launches.has(a.localId) && !ticketed;
    if (writing && !parent && (hint.generation || hint.nativeSession || managed)) {
      return unbound("write needs live process ancestry");
    }
    if (hint.generation) {
      const launch = this.launches.get(a.localId)!;
      if (!this.matches(launch, term, a)) {
        // A reset, compaction, or session re-index can preserve the exact same PTY and foreground process.
        // Admit the new session ref only on discovery with verified live process ancestry (never on stale writes).
        const old = launch.ref;
        const sameLiveForeground = Boolean(
          !writing &&
          parent &&
          old &&
          old.programPid === a.programPid &&
          term?.pid &&
          term.pid === launch.owner &&
          term.created_ms === launch.created &&
          term.foreground?.pid === a.programPid &&
          !a.isShell &&
          !a.exitedToShell &&
          !a.dormant,
        );
        const clearedAfterSeal = Boolean(a.sessionClearedAt && a.sessionClearedAt > (old?.sessionClearedAt ?? 0));
        const sessionChanged = a.sessionKey !== old?.sessionKey;
        const canRebindCodex = Boolean(hint.nativeSession && clearedAfterSeal && sessionChanged);
        const hasNonCodexAnchor = Boolean(
          !hint.nativeSession &&
          ((term?.pid && hint.ptyOwner && String(term.pid) === hint.ptyOwner) ||
            (hint.terminal && (hint.terminal === a.localId || hint.terminal === a.key))),
        );
        const canRebindNonCodex = Boolean(hasNonCodexAnchor && (clearedAfterSeal || sessionChanged));
        if (!sameLiveForeground || (!canRebindCodex && !canRebindNonCodex)) {
          return unbound("launch instance changed");
        }
        launch.ref = peerRef(a);
        this.notifyChanged();
      }
      if (!parent && !hint.nativeSession) return unbound("launch requires independent process or thread evidence");
      this.seal(launch, term, a);
    }
    return a;
  }
}
