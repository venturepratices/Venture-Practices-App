import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The admin route behind "Pull Pipedrive emails and calls": admin only, same-origin only, and a
// token that never leaves the server. The pullers are faked; nothing reaches Pipedrive or a database.

const requireAdminMock = vi.fn();
vi.mock("@/lib/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/permissions")>();
  return { ...actual, requireAdmin: () => requireAdminMock() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const countMock = vi.fn();
const pullMock = vi.fn();
vi.mock("@/lib/sales/pipedrive/history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/pipedrive/history")>();
  return {
    ...actual,
    countPipedriveHistory: (...args: unknown[]) => countMock(...args),
    pullPipedriveHistory: (...args: unknown[]) => pullMock(...args),
  };
});

const route = await import("@/app/api/sales/import/history/route");
const { PermissionError } = await import("@/lib/permissions");
const { PipedriveError } = await import("@/lib/sales/pipedrive/client");

const FAKE_TOKEN = "pdtok-SECRETVALUE-0123456789abcdefZQ9x";
const req = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/sales/import/history", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });

beforeEach(() => {
  vi.stubEnv("PIPEDRIVE_API_TOKEN", FAKE_TOKEN);
  requireAdminMock.mockResolvedValue({ userId: "admin-1", isAdmin: true });
  countMock.mockReset();
  pullMock.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/sales/import/history", () => {
  it("is admin only", async () => {
    requireAdminMock.mockRejectedValue(new PermissionError(403, "This action is for admins only."));
    const response = await route.POST(req({ mode: "count" }));
    expect(response.status).toBe(403);
    expect(countMock).not.toHaveBeenCalled();
  });

  it("refuses a request from another site", async () => {
    const response = await route.POST(req({ mode: "count" }, { origin: "https://evil.example", host: "localhost" }));
    expect(response.status).toBe(403);
    expect(countMock).not.toHaveBeenCalled();
  });

  it("refuses an unknown mode and a resume it does not recognize", async () => {
    expect((await route.POST(req({ mode: "drop" }))).status).toBe(400);
    expect((await route.POST(req({ mode: "pull", resume: { phase: "calls", start: -5 } }))).status).toBe(400);
    expect(pullMock).not.toHaveBeenCalled();
  });

  it("says so when the token is not set", async () => {
    vi.stubEnv("PIPEDRIVE_API_TOKEN", "");
    const response = await route.POST(req({ mode: "count" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/token/i);
  });

  it("count mode answers with what was found and does not pull", async () => {
    countMock.mockResolvedValue({ emailThreads: 4, calls: 0, emailsMore: false, callsMore: false });
    const response = await route.POST(req({ mode: "count" }));
    expect(await response.json()).toEqual({ mode: "count", found: { emailThreads: 4, calls: 0, emailsMore: false, callsMore: false } });
    expect(pullMock).not.toHaveBeenCalled();
  });

  it("pull mode passes the resume on and answers with the chunk", async () => {
    pullMock.mockResolvedValue({ counts: { stored: 3, alreadyHad: 1, unmatched: 0, skipped: 0 }, resume: { phase: "calls", start: 50 }, paused: false });
    const response = await route.POST(req({ mode: "pull", resume: { phase: "emails", folder: 1, start: 0 } }));
    expect(response.status).toBe(200);
    expect(pullMock.mock.calls[0][0].resume).toEqual({ phase: "emails", folder: 1, start: 0 });
    expect(await response.json()).toMatchObject({ mode: "pull", resume: { phase: "calls", start: 50 }, paused: false });
  });

  it("never lets the token reach the answer, even if an error carried it", async () => {
    pullMock.mockRejectedValue(new PipedriveError(500, `Pipedrive request failed using ${FAKE_TOKEN}`));
    const response = await route.POST(req({ mode: "pull", resume: null }));
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(text).not.toContain(FAKE_TOKEN);
  });
});
