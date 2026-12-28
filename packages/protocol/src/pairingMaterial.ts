/** Shared by the relay issuer and the local first-chat guard, not an allowlist for user input. */
export const PAIR_CODE_WORDS = Object.freeze(["MEOW", "BAAA", "MOOO", "WOOF", "PEEP", "HONK", "QUAK", "PURR"]);

// The issuer uses four to eight digits. Do not treat unrelated issue IDs or
// HTTP status codes in a developer's text as bare invites.
const issued = new RegExp("(?:^|[^a-z0-9])(?:" + PAIR_CODE_WORDS.join("|") + ")-?\\d{4,8}(?!\\d)", "iu");

/** Scan the entire normalized paste, not just a detached URL or the last word. */
export function containsPairingMaterial(text: string): boolean {
  return issued.test(text) || /herdrpocket:\/\/(?:pair|join)\/?\?|\/p\/[a-z]{2,8}-?\d{2,8}(?!\d)|\/j\/[a-z0-9_-]{8,32}/iu.test(text);
}
