import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AdvanceResult } from "@/lib/drive/advance";

// The chained-link helpers the cron route and the Back up now action share (src/lib/drive/chain.ts).
// The route's own behavior stays pinned by tests/api/backup-to-drive-route.test.ts.

const m = vi.hoisted(() => ({ after: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: m.after }));

const { CRON_PATH, MAX_CHAIN, chainTarget, needsAnotherLink, requestNextLink, scheduleNextLink, wantsNextLink } = await import("@/lib/drive/chain");

const SECRET = "test-cron-secret-value-12345";
const ORIGIN = "https://app.example.com";

const result = (over: Partial<AdvanceResult> = {}): AdvanceResult => ({
  runId: "2026-12-03",
  status: "complete",
  encrypted: true,
  uploaded: 4,
  remaining: 0,
  skippedFiles: 0,
  retention: null,
  mirror: null,
  health: null,
  tidyDeferred: false,
  ...over,
});

const fetchMock = vi.fn();

beforeEach(() => {
  m.after.mockReset();
  fetchMock.mockReset().mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", fetchMock);
});

describe("needsAnotherLink", () => {
  it("is true for an unfinished backup, an unfinished second vault, or a put off tidy-up", () => {
    expect(needsAnotherLink(result({ status: "in-progress", remaining: 5 }))).toBe(true);
    expect(needsAnotherLink(result({ mirror: { status: "in-progress", copied: 1, remaining: 3 } }))).toBe(true);
    expect(needsAnotherLink(result({ tidyDeferred: true }))).toBe(true);
  });

  it("is false for a finished backup, whole or partial, with nothing left to do", () => {
    expect(needsAnotherLink(result())).toBe(false);
    expect(needsAnotherLink(result({ status: "partial", skippedFiles: 2 }))).toBe(false);
    expect(needsAnotherLink(result({ mirror: { status: "complete", copied: 9, remaining: 0 } }))).toBe(false);
  });
});

describe("wantsNextLink", () => {
  it("allows a next link up to the 20th and never past it", () => {
    const unfinished = result({ status: "in-progress" });
    expect(MAX_CHAIN).toBe(20);
    expect(wantsNextLink(unfinished, 0)).toBe(true);
    expect(wantsNextLink(unfinished, 19)).toBe(true);
    expect(wantsNextLink(unfinished, 20)).toBe(false);
    expect(wantsNextLink(result(), 0)).toBe(false);
  });
});

describe("requestNextLink", () => {
  it("calls this route with the bearer secret, the next chain number and the run, and gives up waiting after 5 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await requestNextLink({ origin: ORIGIN, secret: SECRET, chain: 3, runId: "2026-12-03", tidy: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}${CRON_PATH}?chain=3&run=2026-12-03`);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(5000);
    timeout.mockRestore();
  });

  it("adds tidy=1 for a tidy-up link", async () => {
    await requestNextLink({ origin: ORIGIN, secret: SECRET, chain: 2, runId: "2026-12-03", tidy: true });
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}${CRON_PATH}?chain=2&run=2026-12-03&tidy=1`);
  });

  it("swallows a call that fails or times out, and says nothing", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const failure of [new Error(`connect failed ${SECRET}`), Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" })]) {
      fetchMock.mockRejectedValue(failure);
      await expect(requestNextLink({ origin: ORIGIN, secret: SECRET, chain: 1, runId: "2026-12-03", tidy: false })).resolves.toBeUndefined();
    }
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("scheduleNextLink", () => {
  it("hands exactly one callback to after(), which makes the call when it runs", async () => {
    scheduleNextLink({ origin: ORIGIN, secret: SECRET, chain: 1, runId: "2026-12-03", tidy: false });
    expect(m.after).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await (m.after.mock.calls[0][0] as () => Promise<void>)();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("chainTarget", () => {
  it("gives the origin of NEXT_PUBLIC_APP_URL (no path) and the cron secret", () => {
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: "https://app.example.com/some/path/?x=1", CRON_SECRET: SECRET })).toEqual({ origin: ORIGIN, secret: SECRET });
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: "  http://localhost:3000  ", CRON_SECRET: SECRET })).toEqual({ origin: "http://localhost:3000", secret: SECRET });
  });

  it("gives nothing when either is missing, blank, or not usable", () => {
    expect(chainTarget({ CRON_SECRET: SECRET })).toBeNull();
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: ORIGIN })).toBeNull();
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: "   ", CRON_SECRET: SECRET })).toBeNull();
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: ORIGIN, CRON_SECRET: "  " })).toBeNull();
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: "not a url", CRON_SECRET: SECRET })).toBeNull();
    expect(chainTarget({ NEXT_PUBLIC_APP_URL: "ftp://app.example.com", CRON_SECRET: SECRET })).toBeNull();
  });
});
