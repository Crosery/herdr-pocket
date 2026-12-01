/** What `useRelayLink` keys the relay socket on: it reopens the link only when one of these changes. */
export interface LinkKey {
  server: string | null;
  deviceId: string | null;
}

/**
 * Whether a finished pairing must reopen the relay link itself. Pairing closes the old socket, and
 * the relay keeps a re-paired phone's device id (it reuses the anchored identity), so scanning the
 * same desktop again changes neither key and `useRelayLink` would leave the phone offline.
 */
export function pairingMustRestartLink(before: LinkKey, after: { server: string; deviceId: string }): boolean {
  return before.server === after.server && before.deviceId === after.deviceId;
}
