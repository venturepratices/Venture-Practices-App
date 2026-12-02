import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GhlApiError,
  LOCAL_RATE_LIMIT_MESSAGE,
  getGhlCreds,
  hlDelete,
  hlGet,
  hlPost,
  hlPut,
  isGhlSyncEnabled,
  resetGhlClientState,
} from "@/lib/ghl/client";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  process.env.GHL_PRIVATE_INTEGRATION_TOKEN = "tok";
  process.env.GHL_LOCATION_ID = "loc1";
  process.env.GHL_SYNC_ENABLED = "true";
  resetGhlClientState();
  fetchMock = vi.fn(async () => json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("getGhlCreds", () => {
  it("returns the token and location when both are set", () => {
    expect(getGhlCreds()).toEqual({ token: "tok", locationId: "loc1" });
  });

  it.each(["GHL_PRIVATE_INTEGRATION_TOKEN", "GHL_LOCATION_ID"])("is null without %s", (name) => {
    delete process.env[name];
    expect(getGhlCreds()).toBeNull();
  });

  it("does NOT check GHL_SYNC_ENABLED (admin backfill runs before the switch is flipped)", () => {
    process.env.GHL_SYNC_ENABLED = "false";
    expect(getGhlCreds()).toEqual({ token: "tok", locationId: "loc1" });
    delete process.env.GHL_SYNC_ENABLED;
    expect(getGhlCreds()).toEqual({ token: "tok", locationId: "loc1" });
  });
});

describe("isGhlSyncEnabled", () => {
  it("is true only when the env var is exactly 'true'", () => {
    process.env.GHL_SYNC_ENABLED = "true";
    expect(isGhlSyncEnabled()).toBe(true);
    process.env.GHL_SYNC_ENABLED = "false";
    expect(isGhlSyncEnabled()).toBe(false);
    delete process.env.GHL_SYNC_ENABLED;
    expect(isGhlSyncEnabled()).toBe(false);
  });
});

describe("requests", () => {
  it("smoke-tests the location once with the 2021-07-28 version, then sends the real call with the same headers", async () => {
    await hlPost("/contacts/upsert", { a: 1 });
    await hlGet("/x");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [probeUrl, probeInit] = fetchMock.mock.calls[0];
    expect(probeUrl).toBe("https://services.leadconnectorhq.com/locations/loc1");
    expect(probeInit.headers).toMatchObject({ Authorization: "Bearer tok", Version: "2021-07-28", Accept: "application/json" });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("https://services.leadconnectorhq.com/contacts/upsert");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ Version: "2021-07-28", "Content-Type": "application/json" });
    expect(JSON.parse(init.body)).toEqual({ a: 1 });
  });

  it("uses the right method for put and delete (delete may carry a body)", async () => {
    await hlPut("/p", { b: 2 });
    await hlDelete("/d", { tags: ["t"] });
    expect(fetchMock.mock.calls[1][1].method).toBe("PUT");
    expect(fetchMock.mock.calls[2][1].method).toBe("DELETE");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ tags: ["t"] });
  });

  it("falls back to Version v3 when the probe complains about the version, and keeps using it", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ message: "Invalid Version header" }, 400))
      .mockResolvedValueOnce(json({ id: "loc1" }))
      .mockImplementation(async () => json({ ok: true }));

    await hlGet("/a");
    await hlGet("/b");

    expect(fetchMock.mock.calls[0][1].headers.Version).toBe("2021-07-28");
    expect(fetchMock.mock.calls[1][1].headers.Version).toBe("v3");
    expect(fetchMock.mock.calls[2][1].headers.Version).toBe("v3");
    expect(fetchMock.mock.calls[3][1].headers.Version).toBe("v3");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("throws a non-retryable auth error when both versions fail", async () => {
    fetchMock.mockImplementation(async () => json({ message: "Unsupported version" }, 401));
    const error = await hlGet("/a").catch((e) => e);
    expect(error).toBeInstanceOf(GhlApiError);
    expect(error).toMatchObject({ retryable: false, status: 401 });
  });

  it("throws a non-retryable auth error for a bad token that never mentions the version", async () => {
    fetchMock.mockImplementation(async () => json({ message: "Invalid JWT" }, 401));
    await expect(hlGet("/a")).rejects.toMatchObject({ retryable: false, status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed probe, so the next call probes again", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "boom" }, 503)).mockImplementation(async () => json({ ok: true }));
    await expect(hlGet("/a")).rejects.toMatchObject({ retryable: true });
    await expect(hlGet("/a")).resolves.toEqual({ ok: true });
  });

  it("throws when creds are missing (no token)", async () => {
    delete process.env.GHL_PRIVATE_INTEGRATION_TOKEN;
    await expect(hlGet("/a")).rejects.toMatchObject({ retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still runs while GHL_SYNC_ENABLED is off — backfill admin routes rely on this", async () => {
    delete process.env.GHL_SYNC_ENABLED;
    await expect(hlGet("/a")).resolves.toEqual({ ok: true });
  });
});

describe("errors", () => {
  beforeEach(async () => {
    await hlGet("/warm-up");
    fetchMock.mockClear();
  });

  it("marks 429 and 5xx retryable and carries the body", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: "slow down" }, 429)).mockResolvedValueOnce(json({ message: "oops" }, 502));
    await expect(hlGet("/a")).rejects.toMatchObject({ status: 429, retryable: true, message: "slow down", body: { message: "slow down" } });
    await expect(hlGet("/a")).rejects.toMatchObject({ status: 502, retryable: true });
  });

  it("marks other 4xx as permanent", async () => {
    fetchMock.mockResolvedValueOnce(json({ message: ["name must be a string", "bad"] }, 422));
    const error = (await hlPost("/a", {}).catch((e) => e)) as GhlApiError;
    expect(error).toMatchObject({ status: 422, retryable: false, message: "name must be a string; bad" });
  });

  it("treats a network failure as retryable", async () => {
    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(hlGet("/a")).rejects.toMatchObject({ status: 0, retryable: true });
  });
});

describe("rate limit", () => {
  it("allows 100 requests in 10 seconds, then throws a retryable error instead of sleeping", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    resetGhlClientState();
    for (let i = 0; i < 99; i++) await hlGet("/a"); // 1 probe + 99 = 100
    const error = (await hlGet("/a").catch((e) => e)) as GhlApiError;
    expect(error.message).toBe(LOCAL_RATE_LIMIT_MESSAGE);
    expect(error).toMatchObject({ status: 429, retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(100);

    vi.advanceTimersByTime(1_000); // refills 10
    await expect(hlGet("/a")).resolves.toBeTruthy();
  });
});
