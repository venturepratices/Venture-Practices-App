import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The monthly storage note counts every page of files, in both Blob stores.

const h = vi.hoisted(() => ({ list: vi.fn(), notifyChannel: vi.fn() }));

vi.mock("@vercel/blob", () => ({ list: h.list }));
vi.mock("@/lib/backup", () => ({ BACKUP_PREFIX: "backups/" }));
vi.mock("@/lib/notify", () => ({ notifyChannel: h.notifyChannel }));
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: vi.fn().mockResolvedValue([{ size: 0 }]) } }));
vi.mock("@/lib/cron-failure", () => ({ reportCronFailure: vi.fn() }));

const route = await import("@/app/api/cron/storage-check/route");

const SECRET = "test-cron-secret-value";
const MB = 1024 * 1024;
const blob = (size: number) => ({ size, uploadedAt: new Date("2026-12-01T00:00:00.000Z") });

async function run() {
  const res = await route.GET(
    new Request("http://localhost/api/cron/storage-check", { headers: { authorization: `Bearer ${SECRET}` } })
  );
  return res.json();
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("ASSETS_READ_WRITE_TOKEN", "");
  h.list.mockImplementation(async ({ token, prefix, cursor }: { token?: string; prefix?: string; cursor?: string }) => {
    if (token) return { blobs: [blob(5 * MB)], hasMore: false };
    if (prefix) return { blobs: [blob(MB)], hasMore: false };
    return cursor ? { blobs: [blob(2 * MB)], hasMore: false } : { blobs: [blob(MB)], hasMore: true, cursor: "p2" };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("GET /api/cron/storage-check", () => {
  it("follows the cursor and says the assets store is not configured", async () => {
    const body = await run();
    expect(body).toMatchObject({ totalBlobMb: "3.0", assetStorageMb: null, backupStorageMb: "1.0" });
    expect(h.notifyChannel.mock.calls[0][0].lines).toContain("Uploaded assets store: not configured");
  });

  it("adds the separate assets store when its token is set", async () => {
    vi.stubEnv("ASSETS_READ_WRITE_TOKEN", "assets-token");
    const body = await run();
    expect(body).toMatchObject({ totalBlobMb: "8.0", assetStorageMb: "5.0" });
  });
});
