import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Google answers `invalid_grant` once a person changes their password or
// removes the app. That used to surface as the raw code, with no Connect Gmail
// button and nothing on the Settings page.

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  refresh: vi.fn(),
  list: vi.fn(),
  get: vi.fn(),
  send: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { teamMemberGmailConnection: { findUnique: h.findUnique, update: h.update } },
}));
vi.mock("@/lib/credential-crypto", () => ({
  decryptSecret: (value: string) => value,
  encryptSecret: (value: string) => value,
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "tm-1", name: "Sam" } }) }));
vi.mock("@/lib/permissions", () => ({ requireUser: async () => ({ userId: "tm-1" }), toErrorResponse: vi.fn() }));
vi.mock("@/lib/gmail/audit", () => ({ logGmailView: h.log, logGmailAction: h.log }));
vi.mock("googleapis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("googleapis")>();
  class FakeOAuth2 extends actual.google.auth.OAuth2 {
    refreshAccessToken = h.refresh as unknown as InstanceType<
      typeof actual.google.auth.OAuth2
    >["refreshAccessToken"];
  }
  return {
    ...actual,
    google: {
      auth: { OAuth2: FakeOAuth2 },
      gmail: () => ({ users: { threads: { list: h.list, get: h.get }, messages: { send: h.send } } }),
    },
  };
});

const { GMAIL_SCOPE_READ, GMAIL_SCOPE_SEND } = await import("@/lib/gmail/client");
const listRoute = await import("@/app/api/gmail/threads/route");
const threadRoute = await import("@/app/api/gmail/threads/[threadId]/route");
const replyRoute = await import("@/app/api/gmail/threads/[threadId]/reply/route");

const ctx = { params: Promise.resolve({ threadId: "t1" }) };
const list = () => listRoute.GET(new Request("http://localhost/api/gmail/threads?email=lead@example.com"));
const open = () => threadRoute.GET(new Request("http://localhost/x"), ctx);
const reply = () =>
  replyRoute.POST(
    new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ to: "lead@example.com", subject: "Re: Hi", bodyText: "Hello" }),
    }),
    ctx,
  );

function connection(expiresInMs: number) {
  h.findUnique.mockResolvedValue({
    teamMemberId: "tm-1",
    googleEmail: "sam@example.com",
    encryptedAccessToken: "access",
    encryptedRefreshToken: "refresh",
    accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
    scopes: `${GMAIL_SCOPE_READ} ${GMAIL_SCOPE_SEND}`,
  });
}

beforeEach(() => {
  vi.stubEnv("GOOGLE_GMAIL_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_GMAIL_CLIENT_SECRET", "secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

const savedError = () => h.update.mock.calls.at(-1)?.[0].data.lastReadError;

describe.each([
  ["list", list],
  ["open", open],
  ["reply", reply],
])("a dead Gmail connection: %s", (_name, call) => {
  it("asks the person to connect again and saves the reason for Settings", async () => {
    connection(0);
    h.refresh.mockRejectedValue(new Error("invalid_grant"));

    const res = await call();

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.needsConnect).toBe(true);
    expect(body.error).not.toContain("invalid_grant");
    expect(savedError()).toMatch(/connection expired/);
  });

  it("says the same when Google refuses mid-request, before the old token ran out", async () => {
    connection(60 * 60 * 1000);
    for (const api of [h.list, h.get, h.send]) api.mockRejectedValue(new Error("invalid_grant"));

    const res = await call();

    expect(res.status).toBe(409);
    expect((await res.json()).needsConnect).toBe(true);
  });
});

it("any other refresh failure is saved too, but does not ask for a new connection", async () => {
  connection(0);
  h.refresh.mockRejectedValue(new Error("socket hang up"));
  const res = await list();
  expect(res.status).toBe(502);
  expect(savedError()).toBe("socket hang up");
});
