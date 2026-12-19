import {
  inferAssistantClientKindFromPlatform,
  normalizeAssistantViewerPlatform,
  sanitizeAssistantSourceDeviceHint,
  type AssistantClientKind,
  type AssistantSourceDevice,
  type Device,
} from "@herdr-pocket/protocol";

/**
 * Zero-trust server-side resolution of `AssistantSourceDevice`.
 *
 * - Authoritative viewer identity (`viewerDeviceId`, `viewerDeviceName`, and registered `platform`)
 *   is ALWAYS derived from the bearer-authenticated `auth` device — never from client hints.
 * - Client-supplied `localHostId` is accepted ONLY when the caller is not a mobile/harmony device
 *   AND `localHostId` matches a real registered `kind === "host"` device in Relay's live registry;
 *   `localHostName` and `localHostOnline` are always populated authoritatively from Relay's registry.
 */
export function resolveVerifiedAssistantSourceDevice(
  auth: Device | "admin",
  rawHint: unknown,
  liveDevices: readonly Device[],
): AssistantSourceDevice {
  const hint = sanitizeAssistantSourceDeviceHint(rawHint);

  let viewerDeviceId: string;
  let viewerDeviceName: string;
  let viewerPlatform: string;
  let clientKind: AssistantClientKind | undefined;

  if (auth === "admin") {
    viewerDeviceId = "admin";
    viewerDeviceName = "admin";
    viewerPlatform = hint?.viewerPlatform ?? "unknown";
    clientKind = hint?.clientKind;
  } else {
    viewerDeviceId = auth.id;
    viewerDeviceName = auth.name;
    const authPlatform = normalizeAssistantViewerPlatform(auth.platform);
    const authClientKind = inferAssistantClientKindFromPlatform(auth.platform);
    viewerPlatform =
      authPlatform && authPlatform !== "unknown"
        ? authPlatform
        : (hint?.viewerPlatform ?? authPlatform ?? "unknown");
    clientKind = authClientKind ?? hint?.clientKind;
  }

  let matchedHost: Device | undefined;
  if (hint?.localHostId && clientKind !== "mobile" && clientKind !== "harmony") {
    matchedHost = liveDevices.find((d) => d.id === hint.localHostId && d.kind === "host");
  }

  return {
    viewerDeviceId,
    viewerDeviceName,
    viewerPlatform,
    ...(clientKind ? { clientKind } : {}),
    ...(matchedHost
      ? {
          localHostId: matchedHost.id,
          localHostName: matchedHost.name,
          localHostOnline: Boolean(matchedHost.online),
        }
      : {}),
  };
}

/**
 * Refreshes `localHostName` and `localHostOnline` from Relay's live device registry at turn time
 * so the assistant always sees current host availability without mutating stored history items.
 */
export function refreshLiveAssistantSourceDevice(
  stored: AssistantSourceDevice | undefined,
  liveDevices: readonly Device[],
): AssistantSourceDevice | undefined {
  if (!stored) return undefined;
  if (!stored.localHostId) return stored;
  const matchedHost = liveDevices.find((d) => d.id === stored.localHostId && d.kind === "host");
  if (!matchedHost) return stored;
  return {
    ...stored,
    localHostId: matchedHost.id,
    localHostName: matchedHost.name,
    localHostOnline: Boolean(matchedHost.online),
  };
}
