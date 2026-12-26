import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Revealing a stored client password asks for your own password again. Wrong
// tries are limited the way sign-ins are (src/lib/password-recheck.ts).

const h = vi.hoisted(() => ({
  claim: vi.fn(),
  failed: vi.fn(),
  succeeded: vi.fn(),
  logActivity: vi.fn(),
}));

const PASSWORD = "my own password";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

vi.mock("@/lib/login-lockout", () => ({
  claimLoginAttempt: h.claim,
  recordFailedLogin: h.failed,
  recordSuccessfulLogin: h.succeeded,
  requestIp: () => "203.0.113.1",
  lockedOutMessage: () => "Too many failed attempts. Try again in 15 minutes.",
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "member-1", name: "Staff Member" } }) }));
vi.mock("@/lib/activity-log", () => ({ logActivity: h.logActivity }));
vi.mock("@/lib/credential-crypto", () => ({ decryptSecret: () => "the client's password" }));
vi.mock("@/lib/permissions", () => ({ requireClientAccess: vi.fn(), requireCapability: vi.fn(), toErrorResponse: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    teamMember: { findUnique: async () => ({ id: "member-1", passwordHash: PASSWORD_HASH }) },
    clientCredential: {
      findUnique: async () => ({ id: "cred-1", clientId: "client-a", label: "Website", encryptedPassword: "x", client: { name: "Smile Dental" } }),
    },
  },
}));

const { POST } = await import("@/app/api/client-credentials/[credentialId]/reveal/route");

const reveal = (password: string) =>
  POST(new Request("https://app.example.com/x", { method: "POST", body: JSON.stringify({ password }) }), {
    params: Promise.resolve({ credentialId: "cred-1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.claim.mockResolvedValue(null);
  h.succeeded.mockResolvedValue(undefined);
});

describe("POST /api/client-credentials/[credentialId]/reveal", () => {
  it("shows the password for the right one and clears the count", async () => {
    const response = await reveal(PASSWORD);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ password: "the client's password" });
    expect(h.succeeded).toHaveBeenCalledWith("Recheck:member-1", "203.0.113.1");
  });

  it("counts and logs a wrong one", async () => {
    expect((await reveal("nope")).status).toBe(401);
    expect(h.failed).toHaveBeenCalledWith("Recheck:member-1", "203.0.113.1");
    expect(h.logActivity).toHaveBeenCalledWith(expect.objectContaining({ action: "credential_reveal_denied" }));
  });

  it("refuses with 429 while locked, even the right one, without checking it", async () => {
    h.claim.mockResolvedValue(new Date(Date.now() + 15 * 60 * 1000));
    const compare = vi.spyOn(bcrypt, "compare");
    const response = await reveal(PASSWORD);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "Too many failed attempts. Try again in 15 minutes." });
    expect(compare).not.toHaveBeenCalled();
    compare.mockRestore();
  });
});
