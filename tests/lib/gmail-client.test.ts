import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const getTokenMock = vi.hoisted(() => vi.fn());

// Keep the real OAuth2 client (so getAuthUrl builds a real consent URL, no
// network) but swap the one network call, getToken, for a stub.
vi.mock("googleapis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("googleapis")>();
  class FakeOAuth2 extends actual.google.auth.OAuth2 {
    getToken = getTokenMock as unknown as InstanceType<
      typeof actual.google.auth.OAuth2
    >["getToken"];
  }
  return {
    ...actual,
    google: {
      ...actual.google,
      auth: { ...actual.google.auth, OAuth2: FakeOAuth2 },
    },
  };
});

import {
  buildRfc2822,
  emailFromIdToken,
  exchangeCodeForTokens,
  getAuthUrl,
  GMAIL_SCOPE_READ,
  GMAIL_SCOPE_SEND,
  sanitizeEmailForQuery,
} from "@/lib/gmail/client";

/** Builds an unsigned fake JWT (header.payload.signature) carrying `payload`. */
function fakeIdToken(payload: unknown): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.fake-signature`;
}

afterEach(() => {
  vi.unstubAllEnvs();
  getTokenMock.mockReset();
});

describe("getAuthUrl", () => {
  it("asks Google for the openid and email scopes alongside the Gmail scopes", () => {
    vi.stubEnv("GOOGLE_GMAIL_CLIENT_ID", "fake-client-id");
    vi.stubEnv("GOOGLE_GMAIL_CLIENT_SECRET", "fake-client-secret");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://pm.example.com");

    const scopes = new URL(getAuthUrl("state-nonce")).searchParams.get("scope")?.split(" ");

    expect(scopes).toContain("openid");
    expect(scopes).toContain("email");
    expect(scopes).toContain(GMAIL_SCOPE_READ);
    expect(scopes).toContain(GMAIL_SCOPE_SEND);
    expect(scopes).not.toContain("profile");
  });
});

describe("emailFromIdToken", () => {
  it("returns the email lowercased", () => {
    expect(emailFromIdToken(fakeIdToken({ email: "Ben@VenturePractices.com" }))).toBe(
      "ben@venturepractices.com"
    );
  });

  it("returns null when the payload has no email", () => {
    expect(emailFromIdToken(fakeIdToken({ sub: "123" }))).toBeNull();
  });

  it("returns null when the email is not a string", () => {
    expect(emailFromIdToken(fakeIdToken({ email: 42 }))).toBeNull();
  });

  it("returns null for a token that is not a JWT", () => {
    expect(emailFromIdToken("garbage")).toBeNull();
    expect(emailFromIdToken("a.!!!.c")).toBeNull();
  });

  it("returns null for null or undefined input", () => {
    expect(emailFromIdToken(null)).toBeNull();
    expect(emailFromIdToken(undefined)).toBeNull();
  });
});

describe("exchangeCodeForTokens", () => {
  it("captures the lowercased email from the id_token", async () => {
    vi.stubEnv("GOOGLE_GMAIL_CLIENT_ID", "fake-client-id");
    vi.stubEnv("GOOGLE_GMAIL_CLIENT_SECRET", "fake-client-secret");
    getTokenMock.mockResolvedValue({
      tokens: {
        access_token: "fake-access",
        refresh_token: "fake-refresh",
        expiry_date: Date.now() + 3600_000,
        scope: `openid email ${GMAIL_SCOPE_READ} ${GMAIL_SCOPE_SEND}`,
        id_token: fakeIdToken({ email: "Ben@VenturePractices.com" }),
      },
    });

    const result = await exchangeCodeForTokens("auth-code");

    expect(getTokenMock).toHaveBeenCalledWith("auth-code");
    expect(result.googleEmail).toBe("ben@venturepractices.com");
  });
});

describe("sanitizeEmailForQuery", () => {
  it("strips disallowed characters", () => {
    expect(sanitizeEmailForQuery("a!b#c$d%@x.com")).toBe("abcd@x.com");
  });

  it("lowercases", () => {
    expect(sanitizeEmailForQuery("Foo@BAR.com")).toBe("foo@bar.com");
  });

  it("blocks search operator injection", () => {
    const out = sanitizeEmailForQuery("foo@bar.com subject:hack");
    expect(out).toBe("foo@bar.comsubjecthack");
    expect(out).not.toMatch(/[\s:]/);
  });

  it("keeps valid email characters", () => {
    expect(sanitizeEmailForQuery("first.last-name_x+tag@sub.example.com")).toBe(
      "first.last-name_x+tag@sub.example.com"
    );
  });
});

const base = {
  from: "me@vp.com",
  to: "lead@x.com",
  subject: "Hello",
  bodyText: "Body here",
  inReplyTo: null,
  references: null,
};

describe("buildRfc2822", () => {
  it("includes the core headers and body", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("From: me@vp.com");
    expect(out).toContain("To: lead@x.com");
    expect(out).toContain("Subject: Hello");
    expect(out).toContain("MIME-Version: 1.0");
    expect(out).toContain("Content-Type: text/plain");
    expect(out).toContain("Body here");
  });

  it("separates headers from body with a blank line", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("\r\n\r\nBody here");
  });

  it("keeps a line break in any header value from adding a header", () => {
    const out = buildRfc2822({
      ...base,
      to: "lead@x.com\r\nCc: a@evil.com",
      subject: "Hi\r\nBcc: b@evil.com",
      inReplyTo: "<a@m>\nBcc: c@evil.com",
      references: "<r@m>\r\n\t<s@m>",
    });
    const headers = out.split("\r\n\r\n")[0].split(/[\r\n]+/);
    expect(headers.filter((h) => /^(bcc|cc):/i.test(h))).toEqual([]);
    expect(headers).toContain("Subject: Hi Bcc: b@evil.com");
    // A folded References header stays valid, on one line.
    expect(headers.find((h) => h.startsWith("References:"))).toMatch(/^References: <r@m> <s@m> /);
  });

  it("includes In-Reply-To when provided", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<abc@mail>" });
    expect(out).toContain("In-Reply-To: <abc@mail>");
  });

  it("builds References from prior references plus inReplyTo", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<b@m>", references: "<a@m>" });
    expect(out).toContain("References: <a@m> <b@m>");
  });

  it("falls back to References: inReplyTo when no prior references", () => {
    const out = buildRfc2822({ ...base, inReplyTo: "<b@m>" });
    expect(out).toContain("References: <b@m>");
  });

  it("encodes non-ASCII subjects with RFC 2047 base64", () => {
    const out = buildRfc2822({ ...base, subject: "Café" });
    const b64 = Buffer.from("Café", "utf8").toString("base64");
    expect(out).toContain(`Subject: =?UTF-8?B?${b64}?=`);
  });

  it("keeps ASCII subjects as-is", () => {
    expect(buildRfc2822(base)).toContain("Subject: Hello\r\n");
  });

  it("uses CRLF line endings", () => {
    const out = buildRfc2822(base);
    expect(out).toContain("\r\n");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
  });
});
