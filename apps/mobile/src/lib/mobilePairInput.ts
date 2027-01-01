import { parsePairInput, parseViewerInvite } from "@herdr-pocket/protocol";

type MobilePairInput = { server?: string; code: string; webInvite?: true };

/** A browser invitation may only be used to pair, never as an account login server.
 * Keep the existing bare-code, server + code and legacy-link paths unchanged. */
export function parseMobilePairInput(raw: string): MobilePairInput | null {
  const text = raw.trim();
  if (!/[?#&]pair=/i.test(text)) return parsePairInput(text);
  const invite = parseViewerInvite(text);
  return invite ? { ...invite, webInvite: true } : null;
}
