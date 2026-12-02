import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The daily reconciliation pass for the Sales to HighLevel outbox. The drain and
// the settings read are faked; nothing reaches HighLevel or a database.

const drainMock = vi.hoisted(() => vi.fn());
const configMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ghl/drain", () => ({
  drainGhlOutboxBatch: (...args: unknown[]) => drainMock(...args),
  scheduleGhlDrain: vi.fn(),
}));
vi.mock("@/lib/ghl/config", () => ({ getSyncConfig: () => configMock() }));

const route = await import("@/app/api/cron/ghl-outbox-drain/route");

const SECRET = "test-cron-secret-value";
const empty = { picked: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 };

function request(authorization?: string): Request {
  return new Request("http://localhost/api/cron/ghl-outbox-drain", {
    headers: authorization ? { authorization } : {},
  });
}

describe("GET /api/cron/ghl-outbox-drain", () => {
  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.spyOn(console, "error").mockImplementation(() => {});
    configMock.mockResolvedValue({ enabled: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    drainMock.mockReset();
    configMock.mockReset();
  });

  it("refuses a request with no secret and a wrong one, and does not drain", async () => {
    expect((await route.GET(request())).status).toBe(401);
    expect((await route.GET(request("Bearer not-the-secret"))).status).toBe(401);
    expect(drainMock).not.toHaveBeenCalled();
  });

  it("does nothing while the sync is switched off", async () => {
    configMock.mockResolvedValue({ enabled: false });
    const res = await route.GET(request(`Bearer ${SECRET}`));
    expect(await res.json()).toEqual({ ok: true, skipped: true, reason: "sync-disabled" });
    expect(drainMock).not.toHaveBeenCalled();
  });

  it("drains until a batch comes back empty and totals the counts", async () => {
    drainMock
      .mockResolvedValueOnce({ picked: 50, succeeded: 45, failed: 2, retried: 3, skipped: 0 })
      .mockResolvedValueOnce({ picked: 10, succeeded: 10, failed: 0, retried: 0, skipped: 0 })
      .mockResolvedValueOnce(empty);
    const res = await route.GET(request(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, picked: 60, succeeded: 55, failed: 2, retried: 3, skipped: 0 });
    expect(drainMock).toHaveBeenCalledTimes(3);
    expect(drainMock).toHaveBeenCalledWith(50);
  });

  it("stops after ten batches", async () => {
    drainMock.mockResolvedValue({ picked: 50, succeeded: 50, failed: 0, retried: 0, skipped: 0 });
    const res = await route.GET(request(`Bearer ${SECRET}`));
    expect((await res.json()).picked).toBe(500);
    expect(drainMock).toHaveBeenCalledTimes(10);
  });

  it("answers 500 when the drain throws", async () => {
    drainMock.mockRejectedValue(new Error("boom"));
    const res = await route.GET(request(`Bearer ${SECRET}`));
    expect(res.status).toBe(500);
  });
});
