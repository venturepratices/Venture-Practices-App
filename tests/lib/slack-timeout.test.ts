import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Slack is called while someone's save is waiting, so every call has a time
// limit. A post that timed out may still have arrived: it must never be
// reported as "not sent", or the digest job would send it a second time.

vi.mock("@/lib/prisma", () => ({ prisma: { teamMember: { update: vi.fn() } } }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

const { isSlackAccountForEmail, postSlackCard, postSlackDM, resolveSlackUserId } = await import("@/lib/slack");

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubEnv("SLACK_BOT_TOKEN", "test-token");
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

describe("Slack time limits", () => {
  it("every request carries one", async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: true, user: { id: "U1" } }));
    await postSlackDM("U1", "hi");
    await resolveSlackUserId({ id: "m1", email: "a@example.com", slackUserId: null });
    await isSlackAccountForEmail("U1", "a@example.com");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("a timeout never throws and is tried once", async () => {
    fetchMock.mockRejectedValue(timeout());
    await expect(postSlackCard("C1", { attachments: [] })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a DM that timed out counts as sent, so nobody sends it again", async () => {
    fetchMock.mockRejectedValue(timeout());
    expect(await postSlackDM("U1", "digest")).toBe(true);
  });

  it("a DM Slack refused, or that never reached Slack, counts as not sent", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ ok: false, error: "channel_not_found" }));
    expect(await postSlackDM("U1", "digest")).toBe(false);
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await postSlackDM("U1", "digest")).toBe(false);
  });
});
