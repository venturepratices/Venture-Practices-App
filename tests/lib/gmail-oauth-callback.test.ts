import { describe, expect, it, vi } from "vitest";

// A security guard, not an integration test: every path through the callback
// is exercised with the Gmail client lib fully stubbed. If any branch other
// than "valid code + matching cookie state" ends up calling
// `exchangeCodeForTokens`, the OAuth CSRF guard is broken and this test
// catches it.
//
// Why mock "server-only": the callback route imports lib/gmail/client.ts,
// which imports "server-only" at module scope; vitest refuses that unless we
// stub it. See tests/lib/marketing/nitro-client.test.ts for the same trick.
vi.mock("server-only", () => ({}));

const exchangeCodeForTokensMock = vi.fn();
const saveConnectionMock = vi.fn();
const logGmailActionMock = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", name: "Ben" } })),
}));
vi.mock("@/lib/permissions", () => ({ loadPermissions: async () => ({ userId: "u1" }) }));
vi.mock("@/lib/gmail/client", () => ({
  exchangeCodeForTokens: exchangeCodeForTokensMock,
  saveConnection: saveConnectionMock,
}));
vi.mock("@/lib/gmail/audit", () => ({
  logGmailAction: logGmailActionMock,
}));

const { GET } = await import("@/app/api/gmail/google/callback/route");

const BASE = "https://pm.example.com";

/** Minimal Request stand-in: carries a cookie header and a URL. */
function requestWith({ url, cookie }: { url: string; cookie?: string }): Request {
  return new Request(new URL(url, BASE), {
    headers: cookie ? { cookie } : {},
  });
}

function asRedirect(response: Response): URL {
  expect([301, 302, 307, 308]).toContain(response.status);
  const location = response.headers.get("location");
  if (!location) throw new Error("no redirect location");
  return new URL(location, BASE);
}

describe("gmail OAuth callback CSRF guard", () => {
  it("rejects when the cookie state is missing", async () => {
    exchangeCodeForTokensMock.mockReset();
    saveConnectionMock.mockReset();

    const res = await GET(
      requestWith({ url: "/api/gmail/google/callback?code=c&state=abc" })
    );
    const url = asRedirect(res);
    expect(url.pathname).toBe("/settings/gmail");
    expect(url.searchParams.get("error")).toContain("could not be verified");
    expect(exchangeCodeForTokensMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it("rejects when the state does not match the cookie", async () => {
    exchangeCodeForTokensMock.mockReset();
    saveConnectionMock.mockReset();

    const res = await GET(
      requestWith({
        url: "/api/gmail/google/callback?code=c&state=abc",
        cookie: "gmail_oauth_state=xyz",
      })
    );
    const url = asRedirect(res);
    expect(url.searchParams.get("error")).toContain("could not be verified");
    expect(exchangeCodeForTokensMock).not.toHaveBeenCalled();
    expect(saveConnectionMock).not.toHaveBeenCalled();
  });

  it("rejects when the code is missing", async () => {
    exchangeCodeForTokensMock.mockReset();
    saveConnectionMock.mockReset();

    const res = await GET(
      requestWith({
        url: "/api/gmail/google/callback?state=abc",
        cookie: "gmail_oauth_state=abc",
      })
    );
    const url = asRedirect(res);
    expect(url.searchParams.get("error")).toContain("could not be verified");
    expect(exchangeCodeForTokensMock).not.toHaveBeenCalled();
  });

  it("surfaces Google's own cancel or deny without touching the token exchange", async () => {
    exchangeCodeForTokensMock.mockReset();
    saveConnectionMock.mockReset();

    const res = await GET(
      requestWith({
        url: "/api/gmail/google/callback?error=access_denied&state=abc",
        cookie: "gmail_oauth_state=abc",
      })
    );
    const url = asRedirect(res);
    expect(url.searchParams.get("error")).toContain("cancelled or denied");
    expect(exchangeCodeForTokensMock).not.toHaveBeenCalled();
  });

  it("completes when the state matches the cookie", async () => {
    exchangeCodeForTokensMock.mockReset().mockResolvedValue({
      accessToken: "a",
      refreshToken: "r",
      expiryDate: new Date(Date.now() + 3600_000),
      scopes:
        "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
      googleEmail: "ben@venturepractices.com",
    });
    saveConnectionMock.mockReset().mockResolvedValue(undefined);
    logGmailActionMock.mockReset();

    const res = await GET(
      requestWith({
        url: "/api/gmail/google/callback?code=code123&state=abc",
        cookie: "gmail_oauth_state=abc",
      })
    );
    const url = asRedirect(res);
    expect(url.pathname).toBe("/settings/gmail");
    expect(url.searchParams.get("connected")).toBe("1");
    expect(exchangeCodeForTokensMock).toHaveBeenCalledTimes(1);
    expect(saveConnectionMock).toHaveBeenCalledTimes(1);
    // The Google email must reach storage, since Reply uses it as the From address.
    expect(saveConnectionMock).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ googleEmail: "ben@venturepractices.com" })
    );
    expect(logGmailActionMock).toHaveBeenCalledTimes(1);
    // Audit metadata carries the identifiers only, never raw tokens.
    const auditArgs = logGmailActionMock.mock.calls[0];
    const metadata = auditArgs[3];
    expect(metadata).toEqual({
      googleEmail: "ben@venturepractices.com",
      scopes:
        "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
    });
  });
});
