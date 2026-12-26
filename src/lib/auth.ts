import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";

import { prisma } from "@/lib/prisma";
import {
  claimLoginAttempt,
  lockoutEmail,
  LoginLockedError,
  recordFailedLogin,
  recordSuccessfulLogin,
  requestIp,
} from "@/lib/login-lockout";
import { passwordStamp } from "@/lib/password-stamp";
import { safeEqualSecret } from "@/lib/secret-compare";

const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_SECONDS = THIRTY_DAYS_MS / 1000;

// A real cost-12 bcrypt hash (the cost every stored password uses) of a
// random value that was thrown away. Checking against it when an email has
// no account makes that answer take as long as a real wrong password, so
// response times don't reveal which emails exist.
const UNKNOWN_EMAIL_HASH = "$2b$12$05YdAbiqb8CfXsqYopbVf.Ff5M3Gv9EnOxxAa5NHiIYz6HIpi1E6e";

// Checks TeamMember (agency staff) first, then ClientUser (a real
// client-login account, Slice 4b) — one login page serves both, since
// email uniqueness is enforced across both tables independently and a
// real account only ever exists in one of them.
async function checkPassword(email: string, password: string, remember: boolean) {
  const member = await prisma.teamMember.findUnique({ where: { email } });
  if (member) {
    const passwordMatches = await bcrypt.compare(password, member.passwordHash);
    if (!passwordMatches) return null;
    return {
      id: member.id,
      name: member.name,
      email: member.email,
      role: member.role,
      isAdmin: member.isAdmin,
      mustChangePassword: member.mustChangePassword,
      passwordStamp: passwordStamp(member.passwordHash),
      isClientUser: false,
      remember,
    };
  }

  const clientUser = await prisma.clientUser.findUnique({ where: { email } });
  if (clientUser) {
    const passwordMatches = await bcrypt.compare(password, clientUser.passwordHash);
    if (!passwordMatches) return null;
    return {
      id: clientUser.id,
      name: clientUser.name,
      email: clientUser.email,
      mustChangePassword: clientUser.mustChangePassword,
      passwordStamp: passwordStamp(clientUser.passwordHash),
      isClientUser: true,
      clientId: clientUser.clientId,
      remember,
    };
  }

  await bcrypt.compare(password, UNKNOWN_EMAIL_HASH);
  return null;
}

/** The two fields a live session is refreshed from, read from the account the token belongs to. */
async function currentPasswordState(accountId: string, isClientUser: boolean) {
  const query = { where: { id: accountId }, select: { passwordHash: true, mustChangePassword: true } };
  return isClientUser ? prisma.clientUser.findUnique(query) : prisma.teamMember.findUnique(query);
}

export const { handlers, auth, signIn, signOut, unstable_update: updateSession } = NextAuth({
  session: {
    // Credentials provider only supports JWT sessions (Auth.js throws
    // UnsupportedStrategy for "database" here). 30 days is the outer ceiling;
    // the real "remember me" logic lives in the jwt callback below.
    strategy: "jwt",
    maxAge: THIRTY_DAYS_SECONDS,
  },
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        remember: { label: "Remember me", type: "text" },
      },
      // The login lockout lives here (not in the login form's server action)
      // so a POST straight to /api/auth/callback/credentials can't skip it.
      // See src/lib/login-lockout.ts.
      authorize: async (credentials, request) => {
        const email = credentials?.email;
        const password = credentials?.password;
        if (typeof email !== "string" || typeof password !== "string") {
          return null;
        }
        const remember = credentials?.remember === "true";

        const attemptKey = lockoutEmail(email);
        const ip = requestIp(request.headers);

        const lockedUntil = await claimLoginAttempt(attemptKey, ip);
        if (lockedUntil) throw new LoginLockedError(lockedUntil);

        const user = await checkPassword(email, password, remember);
        if (!user) {
          await recordFailedLogin(attemptKey, ip);
          return null;
        }
        await recordSuccessfulLogin(attemptKey, ip).catch(() => {});
        return user;
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, trigger, session }) {
      if (user) {
        // Fresh sign-in: stamp the effective session lifetime based on "remember me".
        const remember = Boolean((user as { remember?: boolean }).remember);
        token.role = (user as { role?: string }).role;
        token.isAdmin = (user as { isAdmin?: boolean }).isAdmin;
        token.mustChangePassword = (user as { mustChangePassword?: boolean }).mustChangePassword;
        token.isClientUser = Boolean((user as { isClientUser?: boolean }).isClientUser);
        token.clientId = (user as { clientId?: string }).clientId;
        token.passwordStamp = (user as { passwordStamp?: string }).passwordStamp;
        token.absoluteExpires = Date.now() + (remember ? THIRTY_DAYS_MS : EIGHT_HOURS_MS);
        return token;
      }

      // Every subsequent request: if we're past the remembered/non-remembered
      // window, invalidate the session even though the outer cookie (set to a
      // flat 30-day maxAge) hasn't expired yet. Returning null here is Auth.js's
      // documented way to invalidate a JWT session.
      const absoluteExpires = token.absoluteExpires as number | undefined;
      if (typeof absoluteExpires === "number" && Date.now() > absoluteExpires) {
        return null;
      }

      // Triggered by updateSession() (right after a successful password
      // change) — patches the live token in place so the "must change
      // password" gate clears immediately, instead of lingering until the
      // next full sign-in the way isAdmin/role/etc. otherwise would.
      //
      // Any signed-in browser can also trigger this, by posting whatever it
      // likes to /api/auth/session. So the flag is read from the database,
      // and the password stamp is renewed only for a caller that already
      // knows the new one, which only our server can work out. Otherwise a
      // session ended by a password reset could simply renew itself.
      if (trigger === "update") {
        const account = token.sub ? await currentPasswordState(token.sub, Boolean(token.isClientUser)) : null;
        if (!account) return null;
        token.mustChangePassword = account.mustChangePassword;
        const newStamp = passwordStamp(account.passwordHash);
        const sentStamp = (session as { user?: { passwordStamp?: unknown } } | undefined)?.user?.passwordStamp;
        if (typeof sentStamp === "string" && safeEqualSecret(sentStamp, newStamp)) token.passwordStamp = newStamp;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.sub as string;
        (session.user as { role?: string }).role = token.role as string | undefined;
        (session.user as { isAdmin?: boolean }).isAdmin = token.isAdmin as boolean | undefined;
        session.user.mustChangePassword = token.mustChangePassword as boolean | undefined;
        session.user.isClientUser = token.isClientUser as boolean | undefined;
        session.user.clientId = token.clientId as string | undefined;
        session.user.passwordStamp = token.passwordStamp as string | undefined;
      }
      return session;
    },
  },
  pages: {
    signIn: "/login",
  },
});
