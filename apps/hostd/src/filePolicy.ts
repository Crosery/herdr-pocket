import { isAbsolute, relative, sep } from "node:path";
import { detectFileEncoding } from "@herdr-pocket/protocol";

export type FilesErrorCode = "bad_request" | "forbidden" | "not_found" | "conflict";

export class FilesError extends Error {
  code: FilesErrorCode;
  constructor(code: FilesErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Names of files and folders that hold keys or credentials: listed, never read or opened. */
const PRIVATE_NAME =
  /^(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.netrc|\.pgpass|\.git-credentials|\.npmrc|\.pypirc|keychains|\.env(\.(?!example$|sample$|template$|dist$).+)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.+\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;

export const SNIFF_BYTES = 8192;

export function inside(root: string, p: string): boolean {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
}

export function isPrivateName(name: string): boolean {
  return PRIVATE_NAME.test(name);
}

/** True when `head` is not recognized as valid text in any supported encoding (UTF-8/16/CJK/Latin-1). */
export function looksBinary(head: Uint8Array): boolean {
  return detectFileEncoding(head, { isTruncatedSniff: head.length >= SNIFF_BYTES }).binary;
}
