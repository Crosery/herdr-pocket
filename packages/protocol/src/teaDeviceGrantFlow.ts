/**
 * Client-side asymmetric X25519 + Ed25519 device key grant orchestration helpers
 * used by `TeaHouseEngine` (kept modular so `teaEngine.ts` stays strictly under ratchet).
 */
import {
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  signTeaDeviceBindProof,
  type TeaIdentityKeys,
} from "./teaCrypto.ts";
import type {
  TeaDeviceVaultRecord,
  TeaIdentityResetResponse,
  TeaPublicIdentity,
} from "./teaProtocol.ts";
import {
  TEA_DEVICE_GRANT_FAST_WAIT_MS,
  TEA_DEVICE_GRANT_POLL_INTERVAL_MS,
  generateTeaDeviceGrantKeypair,
  openTeaDeviceKeyGrant,
  sealTeaDeviceKeyGrant,
  type TeaDeviceGrantPayload,
  type TeaDeviceGrantPendingResponse,
  type TeaDeviceGrantRequestRecord,
  type TeaDeviceGrantRequestResponse,
  type TeaDeviceGrantStatusResponse,
  type TeaDeviceKeyGrantEnvelope,
  type TeaPendingDeviceGrantState,
} from "./teaDeviceGrant.ts";
import type { TeaKeyStorage, TeaTransport } from "./teaEngine.ts";

export interface ActivePendingGrantSession {
  requestId: string;
  expiresAt: number;
  dhPublicKey: string;
  dhPrivateKey: string;
  expectedIdentityId: string;
  expectedSignPublicKey: string;
  onlineBoundDeviceCount: number;
  onlineBoundDeviceNames: string[];
  resolveWsWaiter?: (envelope: TeaDeviceKeyGrantEnvelope) => void;
}

export function toPendingGrantSnapshot(
  session: ActivePendingGrantSession | null,
): TeaPendingDeviceGrantState | null {
  if (!session) return null;
  return {
    requestId: session.requestId,
    expiresAt: session.expiresAt,
    onlineBoundDeviceCount: session.onlineBoundDeviceCount,
    onlineBoundDeviceNames: [...session.onlineBoundDeviceNames],
  };
}

export async function requestTeaDeviceGrantSession(params: {
  transport: TeaTransport;
  accountId: string;
  expectedIdentityId: string;
  expectedSignPublicKey: string;
}): Promise<ActivePendingGrantSession | null> {
  if (!params.expectedIdentityId || !params.expectedSignPublicKey) return null;
  const kp = generateTeaDeviceGrantKeypair();
  try {
    const resp = await params.transport.request<Partial<TeaDeviceGrantRequestResponse>>(
      "/v1/tea/device-grants/request",
      {
        method: "POST",
        body: { accountId: params.accountId, requesterDhPublicKey: kp.dhPublicKey },
      },
    );
    if (
      !resp ||
      typeof resp.requestId !== "string" ||
      !resp.requestId ||
      typeof resp.expiresAt !== "number" ||
      !Number.isFinite(resp.expiresAt)
    ) {
      return null;
    }
    const onlineBoundDeviceCount =
      typeof resp.onlineBoundDeviceCount === "number" && Number.isFinite(resp.onlineBoundDeviceCount)
        ? Math.max(0, Math.floor(resp.onlineBoundDeviceCount))
        : 0;
    const onlineBoundDeviceNames = Array.isArray(resp.onlineBoundDeviceNames)
      ? resp.onlineBoundDeviceNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : [];
    return {
      requestId: resp.requestId,
      expiresAt: resp.expiresAt,
      dhPublicKey: kp.dhPublicKey,
      dhPrivateKey: kp.dhPrivateKey,
      expectedIdentityId: params.expectedIdentityId,
      expectedSignPublicKey: params.expectedSignPublicKey,
      onlineBoundDeviceCount,
      onlineBoundDeviceNames,
    };
  } catch {
    return null;
  }
}

export async function awaitTeaDeviceGrantFulfillment(params: {
  transport: TeaTransport;
  session: ActivePendingGrantSession;
  fastWaitMs?: number;
}): Promise<{ envelope: TeaDeviceKeyGrantEnvelope; fromWs: boolean } | null> {
  const waitMs = Math.max(0, params.fastWaitMs ?? TEA_DEVICE_GRANT_FAST_WAIT_MS);
  if (params.session.onlineBoundDeviceCount <= 0 || waitMs <= 0) return null;

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolveOuter!: (v: { envelope: TeaDeviceKeyGrantEnvelope; fromWs: boolean } | null) => void;
  const resultPromise = new Promise<{ envelope: TeaDeviceKeyGrantEnvelope; fromWs: boolean } | null>((res) => {
    resolveOuter = res;
  });

  const finish = (value: { envelope: TeaDeviceKeyGrantEnvelope; fromWs: boolean } | null) => {
    if (settled) return;
    settled = true;
    params.session.resolveWsWaiter = undefined;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    resolveOuter(value);
  };

  params.session.resolveWsWaiter = (envelope) => finish({ envelope, fromWs: true });
  timer = setTimeout(() => finish(null), waitMs);
  (timer as { unref?: () => void }).unref?.();

  // Short-poll alongside live WS push so fulfillment succeeds even if WS lags or reconnects.
  const deadline = Date.now() + waitMs;
  const pollLoop = (async () => {
    while (!settled && Date.now() < deadline) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.min(TEA_DEVICE_GRANT_POLL_INTERVAL_MS, Math.max(20, deadline - Date.now())));
        (t as { unref?: () => void }).unref?.();
      });
      if (settled) return;
      try {
        const st = await params.transport.request<Partial<TeaDeviceGrantStatusResponse>>(
          `/v1/tea/device-grants/${encodeURIComponent(params.session.requestId)}`,
        );
        if (st?.status === "fulfilled" && st.envelope) {
          finish({ envelope: st.envelope, fromWs: false });
          return;
        }
        if (st?.status === "consumed" || st?.status === "expired") {
          finish(null);
          return;
        }
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 404 || status === 410 || status === 403) {
          finish(null);
          return;
        }
      }
    }
  })();

  const result = await resultPromise;
  await pollLoop.catch(() => {});
  return result;
}

export async function openAndConsumeDeviceGrant(params: {
  transport: TeaTransport;
  accountId: string;
  deviceId: string;
  session: ActivePendingGrantSession;
  envelope: TeaDeviceKeyGrantEnvelope;
  consumeOnRelay: boolean;
}): Promise<TeaDeviceGrantPayload | null> {
  const opened = await openTeaDeviceKeyGrant({
    requestId: params.session.requestId,
    accountId: params.accountId,
    requesterDeviceId: params.deviceId,
    requesterDhPrivateKey: params.session.dhPrivateKey,
    requesterDhPublicKey: params.session.dhPublicKey,
    expectedGranterIdentityId: params.session.expectedIdentityId,
    expectedGranterSignPublicKey: params.session.expectedSignPublicKey,
    envelope: params.envelope,
  });
  if (!opened) return null;
  if (params.consumeOnRelay) {
    // Best-effort single-use consume on Relay so ciphertext is wiped immediately from SQLite.
    void params.transport
      .request(`/v1/tea/device-grants/${encodeURIComponent(params.session.requestId)}`)
      .catch(() => {});
  }
  return opened;
}

export async function fulfillSingleDeviceGrant(params: {
  transport: TeaTransport;
  accountId: string;
  deviceId: string;
  granterKeys: TeaIdentityKeys;
  vaultSyncKey: string;
  grant: TeaDeviceGrantRequestRecord;
  inFlight: Set<string>;
}): Promise<boolean> {
  const { grant, inFlight } = params;
  if (
    !grant ||
    !grant.requestId ||
    grant.accountId !== params.accountId ||
    grant.identityId !== params.granterKeys.identityId ||
    grant.requesterDeviceId === params.deviceId ||
    grant.expiresAt <= Date.now() ||
    params.vaultSyncKey.trim().length < 8 ||
    inFlight.has(grant.requestId)
  ) {
    return false;
  }
  inFlight.add(grant.requestId);
  try {
    const envelope = await sealTeaDeviceKeyGrant({
      requestId: grant.requestId,
      accountId: params.accountId,
      requesterDeviceId: grant.requesterDeviceId,
      requesterDhPublicKey: grant.requesterDhPublicKey,
      granterKeys: params.granterKeys,
      vaultSyncKey: params.vaultSyncKey,
    });
    await params.transport.request(
      `/v1/tea/device-grants/${encodeURIComponent(grant.requestId)}/fulfill`,
      { method: "POST", body: { envelope } },
    );
    return true;
  } catch {
    return false;
  } finally {
    inFlight.delete(grant.requestId);
  }
}

export async function runSilentEmptyShellReset(params: {
  transport: TeaTransport;
  accountId: string;
  storage?: TeaKeyStorage;
  storageKey: string;
  onVaultSyncKeyReceived?: (key: string) => Promise<void> | void;
}): Promise<{ keys: TeaIdentityKeys; freshSecret: string }> {
  const freshSecret = generateTeaVaultSyncKey();
  await params.transport.request<TeaIdentityResetResponse>("/v1/tea/identity/reset", {
    method: "POST",
    body: { accountId: params.accountId, confirmReset: true },
  });
  await params.onVaultSyncKeyReceived?.(freshSecret);
  if (params.storage) await params.storage.removeItem(params.storageKey);
  return { keys: generateTeaIdentityKeys(), freshSecret };
}

export async function finalizeDeviceGrantBind(params: {
  transport: TeaTransport;
  accountId: string;
  deviceId: string;
  storage?: TeaKeyStorage;
  storageKey: string;
  session: ActivePendingGrantSession;
  envelope: TeaDeviceKeyGrantEnvelope;
  consumeOnRelay: boolean;
  onVaultSyncKeyReceived?: (key: string) => Promise<void> | void;
}): Promise<{
  keys: TeaIdentityKeys;
  vaultSyncKey: string;
  identity: TeaPublicIdentity;
  vaultVersion?: number;
} | null> {
  const opened = await openAndConsumeDeviceGrant({
    transport: params.transport,
    accountId: params.accountId,
    deviceId: params.deviceId,
    session: params.session,
    envelope: params.envelope,
    consumeOnRelay: params.consumeOnRelay,
  });
  if (!opened) return null;
  await params.onVaultSyncKeyReceived?.(opened.vaultSyncKey);
  if (params.storage) await params.storage.setItem(params.storageKey, JSON.stringify(opened.identityKeys));
  const proofSignature = signTeaDeviceBindProof(opened.identityKeys, params.deviceId);
  const regResp = await params.transport.request<{
    identity: TeaPublicIdentity;
    vault: TeaDeviceVaultRecord | null;
  }>("/v1/tea/identity", {
    method: "POST",
    body: {
      accountId: params.accountId,
      signPublicKey: opened.identityKeys.signPublicKey,
      dhPublicKey: opened.identityKeys.dhPublicKey,
      proofSignature,
    },
  });
  return {
    keys: opened.identityKeys,
    vaultSyncKey: opened.vaultSyncKey,
    identity: regResp.identity,
    ...(regResp.vault ? { vaultVersion: regResp.vault.version } : {}),
  };
}

export async function processAllPendingDeviceGrants(params: {
  transport: TeaTransport;
  accountId: string;
  deviceId: string;
  granterKeys: TeaIdentityKeys;
  vaultSyncKey: string;
  inFlight: Set<string>;
}): Promise<number> {
  try {
    const resp = await params.transport.request<Partial<TeaDeviceGrantPendingResponse>>(
      "/v1/tea/device-grants/pending",
    );
    const grants = Array.isArray(resp?.grants) ? resp.grants : [];
    let count = 0;
    for (const grant of grants) {
      if (await fulfillSingleDeviceGrant({ ...params, grant })) count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}
