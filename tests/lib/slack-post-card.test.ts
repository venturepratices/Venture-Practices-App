import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// postSlackCard never throws, and says whether Slack really took the card. Callers that must know
// (the backup alerts) read the answer; callers that ignore it (notify.ts) are unaffected.

vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const { postSlackCard } = await import("@/lib/slack");

const card = { attachments: [{ color: "#000000", blocks: [], fallback: "x" }] };
const fetchMock = vi.fn();
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test-token-not-real");
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  warn.mockRestore();
});

const answer = (body: unknown) => new Response(JSON.stringify(body));

describe("postSlackCard", () => {
  it("answers true when Slack says ok", async () => {
    fetchMock.mockResolvedValue(answer({ ok: true }));
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://slack.com/api/chat.postMessage");
    expect(JSON.parse(init.body as string)).toMatchObject({ channel: "U0ANN", attachments: card.attachments });
  });

  it("answers false, without throwing, when Slack refuses the card", async () => {
    fetchMock.mockResolvedValue(answer({ ok: false, error: "channel_not_found" }));
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(false);
  });

  it("answers false, without throwing, when the call fails", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(false);
  });

  it("answers false, without throwing, when the reply is not JSON", async () => {
    fetchMock.mockResolvedValue(new Response("<html>bad gateway</html>"));
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(false);
  });

  it("answers false when there is no bot token, and makes no call", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "");
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers false when Slack's reply lacks ok", async () => {
    fetchMock.mockResolvedValue(answer({}));
    await expect(postSlackCard("U0ANN", card)).resolves.toBe(false);
  });
});
