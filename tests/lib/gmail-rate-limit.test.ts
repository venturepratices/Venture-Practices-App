import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  __resetGmailRateLimits,
  allowGmailRead,
  allowGmailSend,
  humanizeRetry,
} from "@/lib/gmail/rate-limit";

describe("gmail rate limit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    __resetGmailRateLimits();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows 60 reads in a burst and denies the 61st", () => {
    for (let i = 0; i < 60; i++) {
      expect(allowGmailRead("u1").allowed).toBe(true);
    }
    const denied = allowGmailRead("u1");
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });

  it("refills reads after time passes", () => {
    for (let i = 0; i < 60; i++) allowGmailRead("u1");
    expect(allowGmailRead("u1").allowed).toBe(false);
    vi.setSystemTime(new Date("2026-01-01T00:00:02Z"));
    expect(allowGmailRead("u1").allowed).toBe(true);
  });

  it("allows 10 sends in a burst and denies the 11th", () => {
    for (let i = 0; i < 10; i++) {
      expect(allowGmailSend("u1").allowed).toBe(true);
    }
    expect(allowGmailSend("u1").allowed).toBe(false);
  });

  it("keeps separate buckets per user", () => {
    for (let i = 0; i < 10; i++) allowGmailSend("u1");
    expect(allowGmailSend("u1").allowed).toBe(false);
    expect(allowGmailSend("u2").allowed).toBe(true);
  });

  it("humanizes retry delays", () => {
    expect(humanizeRetry(1000)).toBe("a couple of seconds");
    expect(humanizeRetry(10000)).toBe("about 15 seconds");
    expect(humanizeRetry(30000)).toBe("about 30 seconds");
    expect(humanizeRetry(60000)).toBe("about a minute");
  });
});
