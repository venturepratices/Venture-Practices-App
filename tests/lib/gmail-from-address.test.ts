import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(),
  getProfile: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    teamMemberGmailConnection: { findUnique: h.findUnique, update: h.update },
  },
}));

// decryptSecret / encryptSecret hand back whatever they are given, so the
// fake "encrypted" values in the rows below are used as-is.
vi.mock("@/lib/credential-crypto", () => ({
  decryptSecret: (value: string) => value,
  encryptSecret: (value: string) => value,
}));

// Keep the real OAuth2 client (no network when the token is fresh) and swap
// only google.gmail for a stub that exposes the two calls Reply uses.
vi.mock("googleapis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("googleapis")>();
  return {
    ...actual,
    google: {
      ...actual.google,
      gmail: () => ({
        users: {
          getProfile: h.getProfile,
          messages: { send: h.send },
        },
      }),
    },
  };
});

import { GMAIL_SCOPE_READ, GMAIL_SCOPE_SEND, sendReply } from "@/lib/gmail/client";

const CANT_DETERMINE = /Can't determine which Gmail address/;

function connectionRow(overrides: Record<string, unknown> = {}) {
  return {
    teamMemberId: "tm-1",
    googleEmail: "stored@venturepractices.com",
    encryptedAccessToken: "fake-access",
    encryptedRefreshToken: "fake-refresh",
    // Far in the future so getAuthenticatedClient never tries to refresh.
    accessTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    scopes: `${GMAIL_SCOPE_READ} ${GMAIL_SCOPE_SEND}`,
    ...overrides,
  };
}

const input = {
  teamMemberId: "tm-1",
  threadId: "thread-1",
  to: "lead@example.com",
  subject: "Re: Hello",
  bodyText: "Thanks for reaching out.",
  inReplyTo: null,
  references: null,
};

/** Decodes the base64url `raw` that was handed to messages.send. */
function sentMessage(): string {
  const raw = h.send.mock.calls[0][0].requestBody.raw as string;
  return Buffer.from(raw, "base64url").toString("utf8");
}

beforeEach(() => {
  vi.stubEnv("GOOGLE_GMAIL_CLIENT_ID", "fake-client-id");
  vi.stubEnv("GOOGLE_GMAIL_CLIENT_SECRET", "fake-client-secret");
  h.send.mockResolvedValue({ data: { id: "msg-1", threadId: "thread-1" } });
  h.update.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  h.findUnique.mockReset();
  h.update.mockReset();
  h.getProfile.mockReset();
  h.send.mockReset();
});

describe("sendReply From address", () => {
  it("uses the stored address and never asks Gmail for the profile", async () => {
    h.findUnique.mockResolvedValue(connectionRow());

    await sendReply(input);

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(sentMessage()).toContain("From: stored@venturepractices.com");
    expect(h.getProfile).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("fetches the address once from the Gmail profile when none is stored, then saves it", async () => {
    h.findUnique.mockResolvedValue(connectionRow({ googleEmail: null }));
    h.getProfile.mockResolvedValue({ data: { emailAddress: "Ben@VenturePractices.com" } });

    await sendReply(input);

    expect(h.getProfile).toHaveBeenCalledTimes(1);
    expect(h.getProfile).toHaveBeenCalledWith({ userId: "me" });
    expect(sentMessage()).toContain("From: ben@venturepractices.com");
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith({
      where: { teamMemberId: "tm-1" },
      data: { googleEmail: "ben@venturepractices.com" },
    });
  });

  it("treats an empty stored address like a missing one", async () => {
    h.findUnique.mockResolvedValue(connectionRow({ googleEmail: "" }));
    h.getProfile.mockResolvedValue({ data: { emailAddress: "ben@venturepractices.com" } });

    await sendReply(input);

    expect(h.getProfile).toHaveBeenCalledTimes(1);
    expect(sentMessage()).toContain("From: ben@venturepractices.com");
  });

  it("still sends when saving the fetched address fails", async () => {
    h.findUnique.mockResolvedValue(connectionRow({ googleEmail: null }));
    h.getProfile.mockResolvedValue({ data: { emailAddress: "ben@venturepractices.com" } });
    h.update.mockRejectedValue(new Error("db down"));

    await sendReply(input);

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(sentMessage()).toContain("From: ben@venturepractices.com");
  });

  it("refuses to send when the Gmail profile lookup fails", async () => {
    h.findUnique.mockResolvedValue(connectionRow({ googleEmail: null }));
    h.getProfile.mockRejectedValue(new Error("profile lookup failed"));

    await expect(sendReply(input)).rejects.toThrow(CANT_DETERMINE);

    expect(h.send).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("refuses to send when the Gmail profile has no email address", async () => {
    h.findUnique.mockResolvedValue(connectionRow({ googleEmail: null }));
    h.getProfile.mockResolvedValue({ data: {} });

    await expect(sendReply(input)).rejects.toThrow(CANT_DETERMINE);

    expect(h.send).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("still rejects a connection without the send scope before looking up any address", async () => {
    h.findUnique.mockResolvedValue(
      connectionRow({ googleEmail: null, scopes: GMAIL_SCOPE_READ })
    );

    await expect(sendReply(input)).rejects.toThrow(/send permission was not granted/);

    expect(h.getProfile).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
});
