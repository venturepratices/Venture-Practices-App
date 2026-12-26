import { createHmac } from "node:crypto";

import { safeEqualSecret } from "@/lib/secret-compare";

/**
 * Ties a login session to the password it was made with, so changing or
 * resetting a password ends the sessions made with the old one. The stamp is
 * put in the login token at sign-in (src/lib/auth.ts) and checked against the
 * account's row on every request (src/lib/permissions.ts).
 *
 * It is a keyed, shortened hash of the stored password hash: it changes when
 * the password does, and says nothing about either without AUTH_SECRET.
 */
const PURPOSE = "login-session-password-stamp-v1";

/** Undefined when AUTH_SECRET is not set: the session then simply carries no stamp. */
export function passwordStamp(passwordHash: string): string | undefined {
  const key = process.env.AUTH_SECRET;
  if (!key) return undefined;
  return createHmac("sha256", key).update(`${PURPOSE}:${passwordHash}`).digest("base64url").slice(0, 22);
}

/**
 * True when a session's stamp still fits the account's password. A session
 * with no stamp was made before stamps existed and keeps working until its
 * own time limit (at most 30 days).
 */
export function passwordStampFits(stamp: string | undefined, passwordHash: string): boolean {
  return stamp === undefined || safeEqualSecret(stamp, passwordStamp(passwordHash));
}
