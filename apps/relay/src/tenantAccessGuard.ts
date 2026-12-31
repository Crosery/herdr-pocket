/**
 * Multi-Tenant Access & Broadcast Isolation Guard (Shift Left Layer 1).
 *
 * Single source of truth enforcing strict tenant boundaries across Relay WebSocket
 * snapshots, live broadcasts (`device` / `device_removed` / `agents`), HTTP device
 * inventory & revocation, RPC routing, stream subscriptions, and Portal file streams.
 *
 * Modes:
 * - Single-tenant self-hosted relay (OAuth disabled AND zero rows in `tenant_device_bindings`):
 *   passes through globally with zero behavioral change.
 * - Multi-tenant / Official Server (OAuth enabled OR at least one tenant binding exists):
 *   - `admin` Bearer callers retain full global administrative access.
 *   - Every tenant-bound device can ONLY view, revoke, RPC, subscribe to streams of,
 *     open Portal sessions for, or receive broadcasts about devices bound to the exact
 *     same `tenantId`.
 *   - Unbound devices can NEVER view or access tenant-bound devices.
 */
import type { Agent, Device, ServerFrame } from "@herdr-pocket/protocol";
import type { OAuthAccountsService } from "./oauthAccounts.ts";
import { OPAQUE_TENANT_DENIAL_MESSAGE, type TenantId, type TenantOwnershipStore } from "./tenantIsolation.ts";

export { OPAQUE_TENANT_DENIAL_MESSAGE };

export interface TenantAccessGuardDeps {
  readonly tenants: TenantOwnershipStore;
  readonly oauth: Pick<OAuthAccountsService, "providersSummary">;
}

export class TenantAccessGuard {
  private readonly tenants: TenantOwnershipStore;
  private readonly oauth: Pick<OAuthAccountsService, "providersSummary">;

  constructor(deps: TenantAccessGuardDeps) {
    this.tenants = deps.tenants;
    this.oauth = deps.oauth;
  }

  /** Returns true when multi-tenant isolation must be enforced on device/agent operations. */
  isEnforced(): boolean {
    return this.oauth.providersSummary().enabled || this.tenants.hasAnyBinding();
  }

  /**
   * Returns a deterministic isolation scope key for caller-scoped single-flight / coalescing maps
   * so concurrent requests from distinct tenants (or admin vs. tenant) never share in-flight results.
   */
  callerScopeKey(caller: Device | "admin"): string {
    if (!this.isEnforced()) return "global";
    if (caller === "admin") return "admin";
    const tenant = this.tenants.getDeviceTenant(caller.id);
    return tenant !== null ? `tenant:${tenant}` : `unbound:${caller.id}`;
  }

  /**
   * Returns true iff `caller` is permitted to see, control, or receive events for `targetDeviceId`.
   * Pass `knownTargetTenant` when the target device's binding was already removed (e.g. `device_removed`).
   */
  canAccessDevice(
    caller: Device | "admin",
    targetDeviceId: string,
    knownTargetTenant?: TenantId | null,
  ): boolean {
    if (caller === "admin") return true;
    if (!this.isEnforced()) return true;
    if (caller.id === targetDeviceId) return true;
    const callerTenant = this.tenants.getDeviceTenant(caller.id);
    const targetTenant =
      knownTargetTenant !== undefined ? knownTargetTenant : this.tenants.getDeviceTenant(targetDeviceId);
    if (callerTenant !== null) {
      return targetTenant === callerTenant;
    }
    // An unbound caller must never access or observe a tenant-bound device.
    return targetTenant === null;
  }

  /** Filters a device inventory list to only those visible to `caller`. */
  filterDevices(caller: Device | "admin", devices: Device[]): Device[] {
    if (caller === "admin" || !this.isEnforced()) return devices;
    const callerTenant = this.tenants.getDeviceTenant(caller.id);
    if (callerTenant !== null) {
      const allowedIds = new Set(this.tenants.listTenantDeviceIds(callerTenant));
      allowedIds.add(caller.id);
      return devices.filter((d) => allowedIds.has(d.id));
    }
    return devices.filter((d) => d.id === caller.id || this.tenants.getDeviceTenant(d.id) === null);
  }

  /** Filters host-keyed agent lists to only hosts accessible by `caller`. */
  filterAgentLists(caller: Device | "admin", agentsByHost: ReadonlyMap<string, Agent[]>): Agent[][] {
    const out: Agent[][] = [];
    if (caller === "admin" || !this.isEnforced()) {
      for (const list of agentsByHost.values()) {
        if (list.length > 0) out.push(list);
      }
      return out;
    }
    const callerTenant = this.tenants.getDeviceTenant(caller.id);
    const allowedIds = callerTenant !== null ? new Set(this.tenants.listTenantDeviceIds(callerTenant)) : null;
    if (allowedIds) allowedIds.add(caller.id);
    for (const [hostId, list] of agentsByHost) {
      if (list.length === 0) continue;
      if (allowedIds) {
        if (allowedIds.has(hostId)) out.push(list);
      } else if (hostId === caller.id || this.tenants.getDeviceTenant(hostId) === null) {
        out.push(list);
      }
    }
    return out;
  }

  /**
   * Determines whether `recipient` may receive a broadcast `ServerFrame`.
   * Device-scoped frames (`device`, `device_removed`, `agents`) are isolated per tenant;
   * non-device-scoped global frames (e.g. `release_update`) remain deliverable.
   */
  canReceiveBroadcast(
    recipient: Device,
    frame: ServerFrame,
    knownTargetTenant?: TenantId | null,
  ): boolean {
    if (!this.isEnforced()) return true;
    if (frame.type === "device") {
      return this.canAccessDevice(recipient, frame.device.id, knownTargetTenant);
    }
    if (frame.type === "device_removed") {
      return this.canAccessDevice(recipient, frame.id, knownTargetTenant);
    }
    if (frame.type === "agents") {
      return this.canAccessDevice(recipient, frame.deviceId, knownTargetTenant);
    }
    return true;
  }
}
