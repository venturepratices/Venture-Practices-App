import bcrypt from "bcryptjs";

import {
  claimLoginAttempt,
  lockedOutMessage,
  recordFailedLogin,
  recordSuccessfulLogin,
  requestIp,
} from "@/lib/login-lockout";

export type PasswordRecheck = { ok: true } | { ok: false; lockedMessage: string | null };

/**
 * Checks a signed-in person's own password again (revealing a credential,
 * changing their password) under the same limit as signing in: 5 wrong tries
 * lock it for 15 minutes. One count per person covers every place that asks,
 * so a guesser can't switch between them. `lockedMessage` is set when the try
 * was refused without looking at the password.
 *
 * The count's key has a capital letter on purpose: lockoutEmail() lowercases
 * what is typed on the login page, so nobody can reach it from there.
 */
export async function recheckPassword(
  accountId: string,
  password: string,
  passwordHash: string,
  requestHeaders: Headers
): Promise<PasswordRecheck> {
  const key = `Recheck:${accountId}`;
  const ip = requestIp(requestHeaders);

  const lockedUntil = await claimLoginAttempt(key, ip);
  if (lockedUntil) return { ok: false, lockedMessage: lockedOutMessage(lockedUntil) };

  if (!(await bcrypt.compare(password, passwordHash))) {
    await recordFailedLogin(key, ip);
    return { ok: false, lockedMessage: null };
  }
  await recordSuccessfulLogin(key, ip).catch(() => {});
  return { ok: true };
}
