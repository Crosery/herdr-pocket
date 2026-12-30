/**
 * Opt-in, unicast only. An ordinary portal frame/event subscriber never receives audio.
 * A new user gesture starts a new nonce; reconnects must not replay an old subscription.
 * Mono, 24 kHz signed LE PCM16, 1024 samples per packet (~43 ms).
 */
export const PORTAL_AUDIO_RATE = 24_000;
export const PORTAL_AUDIO_FRAMES = 1024;
export const PORTAL_AUDIO_ENCODING = "element-pcm-v1" as const;
export const PORTAL_AUDIO_BYTES = PORTAL_AUDIO_FRAMES * Int16Array.BYTES_PER_ELEMENT;
export const PORTAL_AUDIO_BASE64_SIZE = Math.ceil(PORTAL_AUDIO_BYTES / 3) * 4;

export type PortalAudioRequest = {
  audioOnly: true;
  audioNonce: string;
  portalId: string;
  agent?: string;
};

const audioStates = [
  "waiting", "paused", "seeking",
  "ended", "denied", "unsupported", "changed", "busy", "interrupted",
] as const;
export type PortalAudioStatus = (typeof audioStates)[number];

export type PortalAudioEvent = {
  kind: "portal_audio";
  portalId: string;
  audioNonce: string;
  seq: number;
} & ({ state: "pcm"; pcm: string } | { state: PortalAudioStatus });

export function isPortalAudioNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

export function isPortalAudioEvent(value: unknown): value is PortalAudioEvent {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind !== "portal_audio" || typeof v.portalId !== "string" || !v.portalId ||
      !isPortalAudioNonce(v.audioNonce) || typeof v.seq !== "number" ||
      !Number.isSafeInteger(v.seq) || v.seq < 1) return false;
  if (v.state !== "pcm") return audioStates.some(s => s === v.state) && !("pcm" in v);
  // The fixed two-byte remainder gives one padding byte and two unused low bits.
  return typeof v.pcm === "string" && v.pcm.length === PORTAL_AUDIO_BASE64_SIZE &&
    /^[A-Za-z0-9+/]+[AEIMQUYcgkosw048]=$/.test(v.pcm);
}
