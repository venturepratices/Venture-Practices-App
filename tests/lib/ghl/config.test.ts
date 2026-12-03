import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  ghlSyncConfig: { findUnique: vi.fn() },
  teamMember: { findUnique: vi.fn() },
  salesDeal: { findUnique: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

const { getSyncConfig, getGhlUserId, getGhlContactIdForDeal } = await import("@/lib/ghl/config");

beforeEach(() => {
  vi.resetAllMocks();
  process.env.GHL_PRIVATE_INTEGRATION_TOKEN = "tok";
  process.env.GHL_LOCATION_ID = "env-loc";
  process.env.GHL_SYNC_ENABLED = "true";
  db.ghlSyncConfig.findUnique.mockResolvedValue(null);
});

describe("getSyncConfig", () => {
  it("falls back to defaults when no settings row exists", async () => {
    const config = await getSyncConfig();
    expect(config).toEqual({
      enabled: true,
      locationId: "env-loc",
      pipelineMap: {},
      stageMap: {},
      lostReasonMap: {},
      customFieldMap: {},
      tagForArchived: "sales-archived",
      pausedAt: null,
    });
  });

  it("merges the settings row with the env vars", async () => {
    db.ghlSyncConfig.findUnique.mockResolvedValue({
      locationId: "row-loc",
      pipelineMap: { "direct-mail": { ghlPipelineId: "gp1" } },
      stageMap: { "direct-mail:proposal": { ghlStageId: "gs1" } },
      lostReasonMap: { Price: { ghlLostReasonId: "lr1" } },
      customFieldMap: { zip: { ghlCustomFieldId: "cf1" } },
      tagForArchived: "gone",
      pausedAt: null,
    });
    const config = await getSyncConfig();
    expect(config.pipelineMap["direct-mail"].ghlPipelineId).toBe("gp1");
    expect(config.stageMap["direct-mail:proposal"].ghlStageId).toBe("gs1");
    expect(config.lostReasonMap.Price.ghlLostReasonId).toBe("lr1");
    expect(config.customFieldMap.zip.ghlCustomFieldId).toBe("cf1");
    expect(config.tagForArchived).toBe("gone");
    expect(config.locationId).toBe("env-loc");
  });

  it("uses the row's location when the env var is missing", async () => {
    delete process.env.GHL_LOCATION_ID;
    db.ghlSyncConfig.findUnique.mockResolvedValue({ locationId: "row-loc" });
    expect((await getSyncConfig()).locationId).toBe("row-loc");
  });

  it("ignores malformed map values", async () => {
    db.ghlSyncConfig.findUnique.mockResolvedValue({ pipelineMap: ["nope"], stageMap: null });
    const config = await getSyncConfig();
    expect(config.pipelineMap).toEqual({});
    expect(config.stageMap).toEqual({});
  });

  it.each([
    ["the flag is not true", () => (process.env.GHL_SYNC_ENABLED = "false")],
    ["the flag is unset", () => delete process.env.GHL_SYNC_ENABLED],
    ["the token is missing", () => delete process.env.GHL_PRIVATE_INTEGRATION_TOKEN],
  ])("is disabled when %s", async (_name, change) => {
    change();
    expect((await getSyncConfig()).enabled).toBe(false);
  });

  it("is disabled while paused, and reports when", async () => {
    const pausedAt = new Date("2026-12-02T00:00:00Z");
    db.ghlSyncConfig.findUnique.mockResolvedValue({ pausedAt });
    const config = await getSyncConfig();
    expect(config.enabled).toBe(false);
    expect(config.pausedAt).toEqual(pausedAt);
  });
});

describe("getGhlUserId", () => {
  it("returns the mapped user id, or null", async () => {
    db.teamMember.findUnique.mockResolvedValueOnce({ ghlUserId: "u1" }).mockResolvedValueOnce({ ghlUserId: null });
    expect(await getGhlUserId("tm1")).toBe("u1");
    expect(await getGhlUserId("tm2")).toBeNull();
    expect(db.teamMember.findUnique).toHaveBeenCalledWith({ where: { id: "tm1" }, select: { ghlUserId: true } });
  });

  it("returns null for an unknown member", async () => {
    db.teamMember.findUnique.mockResolvedValue(null);
    expect(await getGhlUserId("nobody")).toBeNull();
  });
});

describe("getGhlContactIdForDeal", () => {
  it("prefers the deal's own contact, then the person's, then the converted lead's", async () => {
    db.salesDeal.findUnique
      .mockResolvedValueOnce({ ghlContactId: "d", person: { ghlContactId: "p" }, convertedFromLead: { ghlContactId: "l" } })
      .mockResolvedValueOnce({ ghlContactId: null, person: { ghlContactId: "p" }, convertedFromLead: { ghlContactId: "l" } })
      .mockResolvedValueOnce({ ghlContactId: null, person: null, convertedFromLead: { ghlContactId: "l" } })
      .mockResolvedValueOnce({ ghlContactId: null, person: null, convertedFromLead: null })
      .mockResolvedValueOnce(null);
    expect(await getGhlContactIdForDeal("x")).toBe("d");
    expect(await getGhlContactIdForDeal("x")).toBe("p");
    expect(await getGhlContactIdForDeal("x")).toBe("l");
    expect(await getGhlContactIdForDeal("x")).toBeNull();
    expect(await getGhlContactIdForDeal("x")).toBeNull();
  });
});
