import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Sessions and passwords, end to end: the real Auth.js sign-in, session and
// update handlers, the real proxy, the real change-password action and the
// real permission checks, run over a small in-memory database and a cookie
// jar that stands in for a browser. What is pinned here: changing or
// resetting a password ends the sessions made with the old one, nobody is
// signed out by the release itself, and no path traps a person where they
// can neither use the app nor sign in again.

// Each new password is hashed at the real cost, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: <T,>(fn: T) => fn };
});

type Account = Record<string, unknown> & { id: string; email: string; passwordHash: string; mustChangePassword: boolean };

const h = vi.hoisted(() => {
  process.env.AUTH_SECRET = "auth-secret-for-tests-0123456789abcdef";
  process.env.AUTH_TRUST_HOST = "true";
  return {
    // The browser whose request is being handled.
    jar: new Map<string, string>(),
    staff: [] as Record<string, unknown>[],
    clients: [] as Record<string, unknown>[],
    attempts: [] as Record<string, unknown>[],
  };
});

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      host: "app.example.com",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "203.0.113.1",
      cookie: [...h.jar].map(([name, value]) => `${name}=${value}`).join("; "),
    }),
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name) } : undefined),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (value === "" || options?.maxAge === 0) h.jar.delete(name);
      else h.jar.set(name, value);
    },
  }),
}));

vi.mock("@/lib/prisma", () => {
  const table = (rows: Record<string, unknown>[]) => ({
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const [[key, value]] = Object.entries(where);
      const row = rows.find((r) => r[key] === value);
      return row ? { ...row } : null;
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
      Object.assign(rows.find((r) => r.id === where.id)!, data),
  });
  type Bucket = { email: string; ip: string; attempts: number; lockedUntil: Date | null; updatedAt: Date };
  const buckets = h.attempts as Bucket[];
  return {
    prisma: {
      teamMember: table(h.staff),
      clientUser: table(h.clients),
      activityLog: { create: async () => ({}) },
      loginAttempt: {
        findMany: async ({ where }: { where: { email: string; ip: { in: string[] } } }) =>
          buckets.filter((b) => b.email === where.email && where.ip.in.includes(b.ip)),
        upsert: async ({ where }: { where: { email_ip: { email: string; ip: string } } }) => {
          const { email, ip } = where.email_ip;
          let row = buckets.find((b) => b.email === email && b.ip === ip);
          if (!row) buckets.push((row = { email, ip, attempts: 0, lockedUntil: null, updatedAt: new Date() }));
          if (!ip.startsWith("ok:")) row.attempts += 1;
          return { ...row };
        },
        updateMany: async ({ where, data }: { where: { email: string; attempts: { gte: number } }; data: Partial<Bucket> }) => {
          for (const b of buckets) if (b.email === where.email && b.attempts >= where.attempts.gte) Object.assign(b, data);
        },
        deleteMany: async ({ where }: { where: { email: string; ip: { in: string[] } } }) => {
          for (let i = buckets.length - 1; i >= 0; i--) {
            if (buckets[i].email === where.email && where.ip.in.includes(buckets[i].ip)) buckets.splice(i, 1);
          }
        },
      },
    },
  };
});

const { auth, handlers } = await import("@/lib/auth");
const { encode } = await import("next-auth/jwt");
const { changePasswordAction } = await import("@/lib/actions/change-password");
const { getClientUserSession, loadPermissions, requireUser, resolveAssetActor } = await import("@/lib/permissions");
const { default: proxy } = await import("@/proxy");

const ORIGIN = "https://app.example.com";
const SESSION_COOKIE = "__Secure-authjs.session-token";
const OLD = "old password 1";
const NEW = "new password 2";
const TEMP = "temporary password 3";
const hash = (password: string) => bcrypt.hashSync(password, 4);

const staff = h.staff as Account[];
const clients = h.clients as Account[];

function cookieHeader() {
  return [...h.jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function keepCookies(response: Response) {
  for (const line of response.headers.getSetCookie()) {
    const [pair, ...attributes] = line.split("; ");
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (value === "" || attributes.some((a) => a.toLowerCase() === "max-age=0")) h.jar.delete(name);
    else h.jar.set(name, value);
  }
}

async function authRequest(path: string, body?: URLSearchParams | string) {
  const request = new NextRequest(`${ORIGIN}/api/auth/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie: cookieHeader(),
      "x-forwarded-for": "203.0.113.1",
      "content-type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
    },
    body: body === undefined ? undefined : body.toString(),
  });
  const response = await (body === undefined ? handlers.GET(request) : handlers.POST(request));
  keepCookies(response);
  return response;
}

const csrfToken = async () => ((await (await authRequest("csrf")).json()) as { csrfToken: string }).csrfToken;

/** Signs in as the login page does; true when the browser ends up with a session. */
async function signIn(email: string, password: string, remember = false) {
  const form = new URLSearchParams({ email, password, remember: String(remember), csrfToken: await csrfToken() });
  await authRequest("callback/credentials", form);
  return h.jar.has(SESSION_COOKIE);
}

/** What a person with the browser console can do: post any "update" to their own session. */
async function postSessionUpdate(data: unknown) {
  return authRequest("session", JSON.stringify({ csrfToken: await csrfToken(), data }));
}

/** Opens a page: follows the proxy's redirects and returns where it lets the person through. */
async function open(path: string) {
  let at = path;
  for (let hops = 0; hops < 6; hops++) {
    const request = new NextRequest(`${ORIGIN}${at}`, { headers: { cookie: cookieHeader() } });
    const response = (await (proxy as (r: NextRequest, e: unknown) => Promise<Response>)(request, {})) as Response;
    keepCookies(response);
    const location = response.headers.get("location");
    if (!location) return at;
    at = new URL(location).pathname;
  }
  throw new Error(`redirect loop from ${path}`);
}

/** Submits the change-password form; the address it lands on, or the error it shows. */
async function changePassword(currentPassword: string, newPassword: string) {
  const form = new FormData();
  form.set("currentPassword", currentPassword);
  form.set("newPassword", newPassword);
  try {
    return (await changePasswordAction({ error: null }, form)).error;
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? "";
    if (!digest.startsWith("NEXT_REDIRECT")) throw error;
    return digest.split(";")[2];
  }
}

/** Runs `work` as another browser, then comes back to this one. */
async function inAnotherBrowser<T>(cookies: Map<string, string>, work: () => Promise<T>): Promise<T> {
  const mine = new Map(h.jar);
  h.jar.clear();
  for (const [k, v] of cookies) h.jar.set(k, v);
  try {
    return await work();
  } finally {
    cookies.clear();
    for (const [k, v] of h.jar) cookies.set(k, v);
    h.jar.clear();
    for (const [k, v] of mine) h.jar.set(k, v);
  }
}

/** The admin's "set a new password" on the Team page or a client's Info tab. */
function adminReset(account: Account, password: string) {
  Object.assign(account, { passwordHash: hash(password), mustChangePassword: true });
}

/** Swaps in a session cookie as made before this release: the same token with no password stamp. */
async function useSessionFromBeforeTheRelease(account: Account, isClientUser: boolean) {
  const token = await encode({
    token: {
      sub: account.id,
      name: account.name as string,
      email: account.email,
      isClientUser,
      clientId: account.clientId as string | undefined,
      mustChangePassword: false,
      absoluteExpires: Date.now() + 60 * 60 * 1000,
    },
    secret: process.env.AUTH_SECRET!,
    salt: SESSION_COOKIE,
  });
  h.jar.clear();
  h.jar.set(SESSION_COOKIE, token);
}

beforeEach(() => {
  h.jar.clear();
  h.attempts.length = 0;
  staff.length = 0;
  clients.length = 0;
  staff.push({
    id: "member-1",
    name: "Staff Person",
    email: "staff@example.com",
    passwordHash: hash(OLD),
    mustChangePassword: false,
    isAdmin: false,
    allClientsAccess: true,
    clientAccess: [],
    canCommentOnAssets: true,
  });
  clients.push({
    id: "portal-1",
    name: "Client Person",
    email: "client@example.com",
    passwordHash: hash(OLD),
    mustChangePassword: false,
    clientId: "client-a",
  });
});

describe("signing in", () => {
  it.each([false, true])("lets staff in to the dashboard (remember me: %s)", async (remember) => {
    expect(await signIn("staff@example.com", OLD, remember)).toBe(true);
    expect(await open("/login")).toBe("/dashboard");
    expect(await loadPermissions()).toMatchObject({ userId: "member-1" });
  });

  it.each([false, true])("lets a client in to the portal (remember me: %s)", async (remember) => {
    expect(await signIn("client@example.com", OLD, remember)).toBe(true);
    expect(await open("/login")).toBe("/portal");
    expect(await getClientUserSession()).toEqual({ id: "portal-1", clientId: "client-a", name: "Client Person" });
  });

  it("keeps a wrong password and a signed-out visitor at the login page", async () => {
    expect(await signIn("staff@example.com", "nope")).toBe(false);
    expect(await open("/dashboard")).toBe("/login");
    expect(await loadPermissions()).toBeNull();
    expect(await getClientUserSession()).toBeNull();
  });

  it("never hands the password hash to the browser or to callers", async () => {
    await signIn("staff@example.com", OLD);
    expect(await (await authRequest("session")).text()).not.toContain(staff[0].passwordHash);
    expect(JSON.stringify(await loadPermissions())).not.toContain(staff[0].passwordHash);

    h.jar.clear();
    await signIn("client@example.com", OLD);
    expect(await (await authRequest("session")).text()).not.toContain(clients[0].passwordHash);
    expect(JSON.stringify(await getClientUserSession())).not.toContain(clients[0].passwordHash);
  });

  it("still ends an unremembered session after 8 hours, and a remembered one after 30 days", async () => {
    const HOUR = 60 * 60 * 1000;
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now);
      await signIn("staff@example.com", OLD);
      vi.setSystemTime(now + 9 * HOUR);
      expect(await open("/dashboard")).toBe("/login");

      await signIn("staff@example.com", OLD, true);
      vi.setSystemTime(now + 9 * HOUR + 29 * 24 * HOUR);
      expect(await open("/dashboard")).toBe("/dashboard");
      vi.setSystemTime(now + 9 * HOUR + 31 * 24 * HOUR);
      expect(await open("/dashboard")).toBe("/login");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("changing your own password", () => {
  it("keeps this browser signed in and ends the other ones (staff)", async () => {
    await signIn("staff@example.com", OLD, true);
    const laptop = new Map(h.jar);

    expect(await changePassword(OLD, NEW)).toBe("/dashboard");
    expect(await open("/dashboard")).toBe("/dashboard");
    expect(await loadPermissions()).toMatchObject({ userId: "member-1" });

    await inAnotherBrowser(laptop, async () => {
      expect(await loadPermissions()).toBeNull();
      await expect(requireUser()).rejects.toMatchObject({ status: 401 });
    });
  });

  it("keeps this browser signed in and ends the other ones (client)", async () => {
    await signIn("client@example.com", OLD, true);
    const laptop = new Map(h.jar);

    expect(await changePassword(OLD, NEW)).toBe("/portal");
    expect(await open("/portal")).toBe("/portal");
    expect(await getClientUserSession()).toMatchObject({ id: "portal-1" });

    await inAnotherBrowser(laptop, async () => {
      expect(await getClientUserSession()).toBeNull();
      await expect(resolveAssetActor({ clientId: "client-a", status: "IN_REVIEW" }, "canCommentOnAssets")).rejects.toMatchObject({
        status: 401,
      });
    });
  });

  it("changes nothing when the current password is wrong", async () => {
    await signIn("staff@example.com", OLD);
    expect(await changePassword("nope", NEW)).toBe("Your current password isn't right.");
    expect(bcrypt.compareSync(OLD, staff[0].passwordHash)).toBe(true);
    expect(await loadPermissions()).not.toBeNull();
  });

  it.each([
    ["staff@example.com", () => staff[0]],
    ["client@example.com", () => clients[0]],
  ])("locks after 5 wrong current passwords, even for the right one (%s)", async (email, account) => {
    await signIn(email, OLD);
    for (let i = 0; i < 5; i++) expect(await changePassword(`guess ${i}`, NEW)).toBe("Your current password isn't right.");
    expect(await changePassword(OLD, NEW)).toBe("Too many failed attempts. Try again in 15 minutes.");
    expect(bcrypt.compareSync(OLD, account().passwordHash)).toBe(true);
  });

  it("does not lock the person out of signing in", async () => {
    await signIn("staff@example.com", OLD);
    for (let i = 0; i < 6; i++) await changePassword(`guess ${i}`, NEW);
    h.jar.clear();
    expect(await signIn("staff@example.com", OLD)).toBe(true);
  });
});

describe("an admin resetting someone's password", () => {
  it.each([
    ["staff", "staff@example.com", () => staff[0], loadPermissions, "/dashboard"],
    ["client", "client@example.com", () => clients[0], getClientUserSession, "/portal"],
  ] as const)("ends the %s's old sessions, then the temporary password leads to a fresh one", async (_who, email, account, load, home) => {
    await signIn(email, OLD, true);
    adminReset(account(), TEMP);
    expect(await load()).toBeNull();
    // The old cookie still opens the shell, which shows a sign-out button. No loop.
    expect(await open("/login")).toBe(home);

    h.jar.clear(); // that button
    expect(await open(home)).toBe("/login");
    expect(await signIn(email, OLD)).toBe(false);
    expect(await signIn(email, TEMP)).toBe(true);
    expect(await open(home)).toBe("/change-password");

    expect(await changePassword(TEMP, NEW)).toBe(home);
    expect(await open(home)).toBe(home);
    expect(await load()).not.toBeNull();
    expect(account().mustChangePassword).toBe(false);
  });

  it("refuses API calls until the temporary password is changed", async () => {
    adminReset(staff[0], TEMP);
    await signIn("staff@example.com", TEMP);
    await expect(requireUser()).rejects.toMatchObject({ status: 403, message: expect.stringContaining("temporary password") });

    await changePassword(TEMP, NEW);
    await expect(requireUser()).resolves.toMatchObject({ userId: "member-1" });
  });

  it("can't be undone by the old session refreshing itself", async () => {
    await signIn("staff@example.com", OLD, true);
    adminReset(staff[0], TEMP);

    await postSessionUpdate({});
    expect(await loadPermissions()).toBeNull();
    await postSessionUpdate({ user: { mustChangePassword: false, passwordStamp: "guess" } });
    expect(await loadPermissions()).toBeNull();
  });
});

describe("the temporary-password gate", () => {
  it("can't be switched off by posting to the session address", async () => {
    adminReset(staff[0], TEMP);
    await signIn("staff@example.com", TEMP);

    await postSessionUpdate({ user: { mustChangePassword: false } });
    expect(await open("/dashboard")).toBe("/change-password");
  });
});

describe("a session made before this release", () => {
  it("keeps working for staff and clients, with nobody signed out", async () => {
    await useSessionFromBeforeTheRelease(staff[0], false);
    expect(await open("/dashboard")).toBe("/dashboard");
    expect(await loadPermissions()).toMatchObject({ userId: "member-1" });
    await expect(requireUser()).resolves.toBeDefined();

    await useSessionFromBeforeTheRelease(clients[0], true);
    expect(await open("/portal")).toBe("/portal");
    expect(await getClientUserSession()).toMatchObject({ clientId: "client-a" });
  });

  it("gets its stamp when the person changes their password", async () => {
    await useSessionFromBeforeTheRelease(staff[0], false);
    expect((await auth())?.user.passwordStamp).toBeUndefined();
    expect(await changePassword(OLD, NEW)).toBe("/dashboard");
    expect((await auth())?.user.passwordStamp).toBeTypeOf("string");
    expect(await loadPermissions()).not.toBeNull();
  });
});

describe("a removed account", () => {
  it("ends the client's session at once, without a redirect loop", async () => {
    await signIn("client@example.com", OLD, true);
    clients.length = 0;

    expect(await getClientUserSession()).toBeNull();
    await expect(resolveAssetActor({ clientId: "client-a", status: "IN_REVIEW" }, "canCommentOnAssets")).rejects.toMatchObject({
      status: 401,
    });
    expect(await open("/portal")).toBe("/portal"); // where the layout shows the sign-in-again screen
    expect(await open("/login")).toBe("/portal");
  });

  it("ends the staff member's session at once", async () => {
    await signIn("staff@example.com", OLD, true);
    staff.length = 0;
    expect(await loadPermissions()).toBeNull();
    expect(await changePassword(OLD, NEW)).toBe("Account not found.");
  });
});

describe("resolveAssetActor for a client login", () => {
  it("goes by the client the login belongs to now, not the one in the cookie", async () => {
    await signIn("client@example.com", OLD);
    clients[0].clientId = "client-b";

    await expect(resolveAssetActor({ clientId: "client-a", status: "IN_REVIEW" }, "canCommentOnAssets")).rejects.toMatchObject({
      status: 403,
    });
    await expect(resolveAssetActor({ clientId: "client-b", status: "IN_REVIEW" }, "canCommentOnAssets")).resolves.toEqual({
      reviewerWhere: { clientUserId: "portal-1" },
      actorId: null,
      actorName: "Client Person",
    });
  });
});
