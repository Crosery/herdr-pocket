import { isKnownAgentHarness, type Agent, type PeerAgentRef } from "@herdr-pocket/protocol";
import { ptyLaunchGeneration } from "./agentPty.ts";
import type { HcTerminal } from "./hc.ts";
import { HRP_INSTANCE_ENV, HRP_OWNER_ENV, inPlaceLaunch, isLaunchGeneration, newLaunchGeneration } from "./hrpLaunch.ts";
import { identifySelf, peerRef, sameRef, type SelfHint } from "./peers.ts";
import type { ProcessInfo } from "./ports.ts";
import { SPATIAL_ERROR_CODES, SpatialControlError } from "./spatialLayout.ts";

export function selfHintFromEnv(env = process.env): SelfHint {
  const generation = env[HRP_INSTANCE_ENV] || undefined;
  const ptyOwner = env[HRP_OWNER_ENV] || undefined;
  // Discard the transport details (which can contain private network addresses).
  const remote = !!(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.MOSH_CONNECTION) || undefined;
  const explicitTerminal = env.HERDR_POCKET_AGENT_KEY || env.HERDR_POCKET_TERMINAL;
  const terminal = explicitTerminal || env.HERDR_AGENT_KEY || env.HC_TERMINAL_ID || env.HC_TERMINAL || env.HERDR_TERMINAL_ID || env.HERDR_TERMINAL;
  const session = env.HERDR_POCKET_SESSION_KEY || env.UNIFLO_SESSION_KEY;
  // Never promote a native thread to the legacy "session" field: older hosts
  // treat it as a full instance identity even for writes. A managed child
  // always checks its own thread, even if it inherited an explicit marker.
  const thread = env.CODEX_THREAD_ID?.trim();
  const nativeSession = thread && (generation || !(explicitTerminal || env.HERDR_POCKET_SESSION_KEY))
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

function ancestor(agents: readonly Agent[], pid: number, rows: ReadonlyMap<number, ProcessInfo>): Agent | undefined {
  const seen = new Set<number>();
  let crossedHarness = false;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const row = rows.get(pid);
    if (!row) break;
    if (/^(?:ssh|sshd|sshd-session|mosh|mosh-server)$/i.test(row.name)) return unbound("remote shell");
    const candidates = agents.filter(a => a.programPid === pid);
    if (candidates.length) {
      if (crossedHarness) return unbound("nested agent is not bound");
      return only(candidates, "process");
    }
    // A separate unindexed harness is a child session, not proof of its parent.
    crossedHarness ||= isKnownAgentHarness(row.name);
    pid = row.ppid;
  }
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

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  hasSubject(hint: SelfHint, agents: readonly Agent[]): boolean {
    return agents.some(a => (!hint.nativeSession || a.sessionKey === hint.nativeSession)
      && (!hint.generation || this.launches.get(a.localId)?.generation === hint.generation));
  }

  begin(enabled: boolean, argv: readonly string[]): string | undefined {
    return enabled && argv.length ? newLaunchGeneration() : undefined;
  }

  attach(address: string, generation?: string, term?: HcTerminal): void {
    this.launches.delete(address);
    if (!generation) return;
    if (this.launches.size >= this.capacity) this.launches.delete(this.launches.keys().next().value!);
    this.launches.set(address, { generation, owner: term?.pid, created: term?.created_ms });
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
    launch.owner ??= term?.pid;
    launch.created ??= term?.created_ms;
    if (a.programPid && (!launch.ref || !launch.ref.sessionKey)) launch.ref = peerRef(a);
  }

  locate({ hint, deviceId, writing, agents, terminals, paneTerminals, processes, ticketed }: Lookup): Agent {
    if (hint.remote) return unbound("remote shell");
    const local = agents.filter(a => a.deviceId === deviceId);
    let exact: Agent | undefined;
    const requireMatch = (a: Agent) => {
      if (exact && exact.key !== a.key) return unbound("conflicting instance markers");
      exact = a;
    };
    const { terminal, session, nativeSession } = hint;
    if (terminal || session || nativeSession) {
      try {
        requireMatch(identifySelf(local, { terminal, session, nativeSession }));
      } catch (error) {
        return unbound((error as Error).message);
      }
    }
    if (hint.pane) {
      if (paneTerminals?.length !== 1) return unbound("unknown or ambiguous pane");
      requireMatch(only(local.filter(a => a.localId === paneTerminals[0]), "pane"));
    }

    const parent = hint.pid && processes ? ancestor(local, hint.pid, processes) : undefined;
    if (parent) requireMatch(parent);
    if (hint.ptyOwner) {
      if (!hint.generation) return unbound("missing PTY generation");
      requireMatch(only(local.filter(a => a.source === "hc" && String(terminals.get(a.localId)?.pid ?? "") === hint.ptyOwner), "PTY owner"));
    }
    if (hint.generation) {
      if (!isLaunchGeneration(hint.generation)) return unbound("invalid launch generation");
      const matches = local.filter(a => a.source === "hc" && this.launches.get(a.localId)?.generation === hint.generation);
      // An in-place wake has no wrapper in the retained PTY's original argv.
      // On a daemon restart, only discovery with independent live evidence may
      // reconstruct its lost receipt. Never recover a superseded marker.
      if (!matches.length && !writing && parent?.source === "hc" && hint.nativeSession && !this.launches.has(parent.localId)) {
        const term = terminals.get(parent.localId);
        if (term?.pid && term.foreground?.pid === parent.programPid && term.state !== "finished" &&
            !parent.isShell && !parent.exitedToShell && !parent.dormant && !ptyLaunchGeneration(term)) {
          this.attach(parent.localId, hint.generation, term);
          matches.push(parent);
        }
      }
      requireMatch(only(matches, "launch generation"));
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
        // A reset can preserve the PTY and process. Admit the *new* thread
        // only when the host also observed the reset, and only on discovery.
        const old = launch.ref;
        if (writing || !parent || !hint.nativeSession || !old || old.programPid !== a.programPid ||
            !a.sessionClearedAt || a.sessionClearedAt <= (old.sessionClearedAt ?? 0) ||
            a.sessionKey === old.sessionKey || !term?.pid || term.pid !== launch.owner ||
            term.created_ms !== launch.created || term.foreground?.pid !== a.programPid) {
          return unbound("launch instance changed");
        }
        launch.ref = peerRef(a);
      }
      if (!parent && !hint.nativeSession) return unbound("launch requires independent process or thread evidence");
      this.seal(launch, term, a);
    }
    return a;
  }
}
