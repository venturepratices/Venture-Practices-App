import { describe, expect, it, vi } from "vitest";

import { GhlApiError } from "@/lib/ghl/client";
import { sendDeal } from "@/lib/ghl/senders/deal";

import { makeCtx, makeRow } from "../helpers";

function deal(overrides: Record<string, unknown> = {}) {
  return {
    id: "d1",
    title: "Smile Dental",
    valueCents: 125_050,
    status: "OPEN",
    lostReason: null,
    expectedCloseDate: null,
    ghlOpportunityId: "opp1",
    ghlContactId: "c1",
    archivedAt: null,
    personId: "p1",
    person: { ghlContactId: "c1" },
    convertedFromLead: null,
    pipeline: { key: "direct-mail" },
    stage: { key: "proposal" },
    owner: { ghlUserId: "u1" },
    customValues: [],
    ...overrides,
  };
}

function setup(dealRow: Record<string, unknown> = deal(), config = {}) {
  const salesDeal = { findUnique: vi.fn(async () => dealRow), update: vi.fn(async () => ({})) };
  return { ...makeCtx({ salesDeal, salesPerson: { findUnique: vi.fn(async () => ({ ghlContactId: null, email: "a@b.co", phone: null })) } }, config), salesDeal };
}

describe("deal.created", () => {
  it("creates the opportunity and stores its id and contact on the deal", async () => {
    const { ctx, client, salesDeal } = setup(deal({ ghlOpportunityId: null, status: "OPEN", expectedCloseDate: new Date("2026-12-31T00:00:00Z") }));
    client.post.mockResolvedValue({ opportunity: { id: "opp9" } });

    const result = await sendDeal(makeRow("deal.created", "d1"), ctx);

    expect(result).toEqual({ ok: true, response: { opportunity: { id: "opp9" } } });
    expect(client.post).toHaveBeenCalledWith("/opportunities/", {
      name: "Smile Dental",
      pipelineId: "gp1",
      pipelineStageId: "gs1",
      contactId: "c1",
      status: "open",
      monetaryValue: 1250.5,
      assignedTo: "u1",
      forecastExpectedCloseDate: "2026-12-31T00:00:00.000Z",
      locationId: "loc1",
    });
    expect(salesDeal.update).toHaveBeenCalledWith({ where: { id: "d1" }, data: { ghlOpportunityId: "opp9", ghlContactId: "c1" } });
  });

  it("sends mapped custom fields and the lost reason when creating a lost deal", async () => {
    const { ctx, client } = setup(
      deal({ ghlOpportunityId: null, status: "LOST", lostReason: "Price", customValues: [{ value: "90210", field: { key: "zip" } }, { value: "x", field: { key: "unmapped" } }] }),
    );
    client.post.mockResolvedValue({ opportunity: { id: "opp9" } });
    await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(client.post.mock.calls[0][1]).toMatchObject({
      status: "lost",
      lostReasonId: "lr1",
      customFields: [{ id: "cf1", fieldValue: "90210" }],
    });
  });

  it("PUTs instead of creating when the deal already has an opportunity id", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put.mock.calls[0][0]).toBe("/opportunities/opp1");
  });

  it("PUTs when an earlier attempt of this row already got an opportunity id back", async () => {
    const { ctx, client, salesDeal } = setup(deal({ ghlOpportunityId: null }));
    await sendDeal(makeRow("deal.created", "d1", {}, { ghlResponse: { opportunity: { id: "earlier" } } }), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(salesDeal.update).toHaveBeenCalledWith({ where: { id: "d1" }, data: { ghlOpportunityId: "earlier", ghlContactId: "c1" } });
    expect(client.put.mock.calls[0][0]).toBe("/opportunities/earlier");
  });

  it("adopts the existing opportunity when HighLevel reports a duplicate", async () => {
    const { ctx, client, salesDeal } = setup(deal({ ghlOpportunityId: null }));
    client.post.mockRejectedValue(new GhlApiError(400, "dup", false, { meta: { existingId: "opp-existing" } }));
    const result = await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(result.ok).toBe(true);
    expect(salesDeal.update).toHaveBeenCalledWith({ where: { id: "d1" }, data: { ghlOpportunityId: "opp-existing", ghlContactId: "c1" } });
    expect(client.put.mock.calls[0][0]).toBe("/opportunities/opp-existing");
  });

  it("fails permanently when the pipeline or stage is not mapped", async () => {
    const { ctx, client } = setup(deal({ ghlOpportunityId: null, pipeline: { key: "new-pipe" } }));
    const result = await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(result).toMatchObject({ ok: false, retryable: false, error: 'pipeline "new-pipe" is not mapped to HighLevel' });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("waits for the person's contact, queueing person.created", async () => {
    const { ctx, outbox, client } = setup(deal({ ghlOpportunityId: null, ghlContactId: null, person: { ghlContactId: null } }));
    const result = await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(result).toEqual({ ok: false, retryable: true, error: "awaiting contact create" });
    expect(outbox.create.mock.calls[0][0]).toMatchObject({ data: { kind: "person.created", entityId: "p1" } });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("skips a deal with no person and no lead contact", async () => {
    const { ctx } = setup(deal({ ghlOpportunityId: null, ghlContactId: null, personId: null, person: null }));
    const result = await sendDeal(makeRow("deal.created", "d1"), ctx);
    expect(result).toMatchObject({ ok: true, response: { skipped: expect.stringContaining("no HighLevel contact") } });
  });
});

describe("delivery pipelines", () => {
  it("skips every kind of row for a deal in a Delivery pipeline, without an error and without calling HighLevel", async () => {
    const { ctx, client, outbox } = setup(deal({ ghlOpportunityId: null, pipeline: { key: "client-delivery", kind: "DELIVERY" } }));
    for (const kind of ["deal.created", "deal.stage_changed", "deal.pipeline_changed", "deal.won", "deal.note_added"]) {
      const result = await sendDeal(makeRow(kind, "d1"), ctx);
      expect(result).toMatchObject({ ok: true, response: { skipped: expect.stringContaining("Delivery") } });
    }
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).not.toHaveBeenCalled();
    expect(outbox.create).not.toHaveBeenCalled();
  });

  it("still syncs a Sales pipeline deal", async () => {
    const { ctx, client } = setup(deal({ pipeline: { key: "direct-mail", kind: "SALES" } }));
    await sendDeal(makeRow("deal.stage_changed", "d1"), ctx);
    expect(client.put).toHaveBeenCalledTimes(1);
  });
});

describe("opportunity updates", () => {
  it("moves stage and pipeline in one PUT", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.stage_changed", "d1"), ctx);
    await sendDeal(makeRow("deal.pipeline_changed", "d1"), ctx);
    expect(client.put).toHaveBeenCalledTimes(2);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1", { pipelineId: "gp1", pipelineStageId: "gs1" });
  });

  it("converts cents to dollars on a value change", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.value_changed", "d1"), ctx);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1", { monetaryValue: 1250.5 });
  });

  it("sends title and value on deal.updated", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.updated", "d1"), ctx);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1", { name: "Smile Dental", monetaryValue: 1250.5 });
  });

  it("maps the owner to a HighLevel user, or skips when there is none", async () => {
    const mapped = setup();
    await sendDeal(makeRow("deal.owner_changed", "d1"), mapped.ctx);
    expect(mapped.client.put).toHaveBeenCalledWith("/opportunities/opp1", { assignedTo: "u1" });

    const unmapped = setup(deal({ owner: { ghlUserId: null } }));
    const result = await sendDeal(makeRow("deal.owner_changed", "d1"), unmapped.ctx);
    expect(result).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
    expect(unmapped.client.put).not.toHaveBeenCalled();
  });

  it("relinks the contact from the person, ignoring the stale stored one", async () => {
    const { ctx, client, salesDeal } = setup(deal({ ghlContactId: "stale", person: { ghlContactId: "c2" } }));
    await sendDeal(makeRow("deal.contact_changed", "d1"), ctx);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1", { contactId: "c2" });
    expect(salesDeal.update).toHaveBeenCalledWith({ where: { id: "d1" }, data: { ghlContactId: "c2" } });
  });

  it("writes a mapped custom field, clears with an empty string, and skips an unmapped one", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.field_changed", "d1", { after: { fieldKey: "zip", value: "90210" } }), ctx);
    expect(client.put).toHaveBeenLastCalledWith("/opportunities/opp1", { customFields: [{ id: "cf1", fieldValue: "90210" }] });
    await sendDeal(makeRow("deal.field_changed", "d1", { after: { fieldKey: "zip", value: null } }), ctx);
    expect(client.put).toHaveBeenLastCalledWith("/opportunities/opp1", { customFields: [{ id: "cf1", fieldValue: "" }] });

    const result = await sendDeal(makeRow("deal.field_changed", "d1", { after: { fieldKey: "other", value: "x" } }), ctx);
    expect(result).toMatchObject({ ok: true, response: { skipped: expect.stringContaining('"other"') } });
    expect(client.put).toHaveBeenCalledTimes(2);
  });
});

describe("status", () => {
  it("sends lowercase won and open to the status endpoint", async () => {
    const won = setup(deal({ status: "WON" }));
    await sendDeal(makeRow("deal.won", "d1"), won.ctx);
    expect(won.client.put).toHaveBeenCalledWith("/opportunities/opp1/status", { status: "won" });

    const open = setup();
    await sendDeal(makeRow("deal.reopened", "d1"), open.ctx);
    expect(open.client.put).toHaveBeenCalledWith("/opportunities/opp1/status", { status: "open" });
  });

  it("a late retry sends the status the deal has now, not the one the row is named after", async () => {
    const reopened = setup(deal({ status: "OPEN" }));
    await sendDeal(makeRow("deal.won", "d1", {}, { attempts: 1 }), reopened.ctx);
    await sendDeal(makeRow("deal.lost", "d1", {}, { attempts: 1 }), reopened.ctx);
    expect(reopened.client.put.mock.calls.map((call) => call[1])).toEqual([{ status: "open" }, { status: "open" }]);

    const lost = setup(deal({ status: "LOST", lostReason: "Price" }));
    await sendDeal(makeRow("deal.reopened", "d1", {}, { attempts: 1 }), lost.ctx);
    expect(lost.client.put).toHaveBeenCalledWith("/opportunities/opp1/status", { status: "lost", lostReasonId: "lr1" });
  });

  it("sends the mapped lost reason", async () => {
    const { ctx, client } = setup(deal({ status: "LOST", lostReason: "Price" }));
    await sendDeal(makeRow("deal.lost", "d1"), ctx);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1/status", { status: "lost", lostReasonId: "lr1" });
  });

  it("sends lost with no reason, and warns, when the reason is unmapped; the row still succeeds", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ctx, client } = setup(deal({ status: "LOST", lostReason: "Competitor" }));
    const result = await sendDeal(makeRow("deal.lost", "d1"), ctx);
    expect(result.ok).toBe(true);
    expect(client.put).toHaveBeenCalledWith("/opportunities/opp1/status", { status: "lost" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Competitor"));
    warn.mockRestore();
  });
});

describe("contact-level kinds", () => {
  it("tags the contact on archive and leaves the opportunity alone", async () => {
    const { ctx, client } = setup(deal({ archivedAt: new Date() }));
    await sendDeal(makeRow("deal.archived", "d1"), ctx);
    expect(client.post).toHaveBeenCalledWith("/contacts/c1/tags", { tags: ["sales-archived"] });
    expect(client.put).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("sends a short note when a file is added", async () => {
    const { ctx, client } = setup();
    await sendDeal(makeRow("deal.file_added", "d1", { after: { fileId: "f1", name: "proposal.pdf" } }), ctx);
    expect(client.post).toHaveBeenCalledWith("/contacts/c1/notes", { body: "File added: proposal.pdf" });
  });

  it("on a retry, posts the file note only when HighLevel does not have it yet", async () => {
    const payload = { after: { fileId: "f1", name: "proposal.pdf" } };
    const retried = { attempts: 1, lastAttemptAt: new Date() };

    const saved = setup();
    saved.client.get.mockResolvedValue({ notes: [{ id: "gn1", body: "File added: proposal.pdf" }] });
    expect(await sendDeal(makeRow("deal.file_added", "d1", payload, retried), saved.ctx)).toMatchObject({ ok: true });
    expect(saved.client.get).toHaveBeenCalledWith("/contacts/c1/notes");
    expect(saved.client.post).not.toHaveBeenCalled();

    const missing = setup();
    missing.client.get.mockResolvedValue({ notes: [{ id: "gn1", body: "File added: other.pdf" }] });
    await sendDeal(makeRow("deal.file_added", "d1", payload, retried), missing.ctx);
    expect(missing.client.post).toHaveBeenCalledOnce();
  });

  it("does not mirror a removed file", async () => {
    const { ctx, client } = setup();
    const result = await sendDeal(makeRow("deal.file_removed", "d1", { before: { name: "x.pdf" } }), ctx);
    expect(result).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("works without an opportunity (notes and files hang under the contact)", async () => {
    const { ctx, client, outbox } = setup(deal({ ghlOpportunityId: null }));
    await sendDeal(makeRow("deal.file_added", "d1", { after: { name: "a.pdf" } }), ctx);
    expect(client.post).toHaveBeenCalledOnce();
    expect(outbox.create).not.toHaveBeenCalled();
  });
});

describe("dependencies and errors", () => {
  it("queues deal.created and retries when there is no opportunity yet", async () => {
    const { ctx, client, outbox } = setup(deal({ ghlOpportunityId: null }));
    const result = await sendDeal(makeRow("deal.stage_changed", "d1"), ctx);
    expect(result).toEqual({ ok: false, retryable: true, error: "awaiting opportunity create" });
    expect(outbox.create.mock.calls[0][0]).toMatchObject({ data: { kind: "deal.created", entityType: "SalesDeal", entityId: "d1" } });
    expect(client.put).not.toHaveBeenCalled();
  });

  it("does not queue a second deal.created while one is already waiting", async () => {
    const { ctx, outbox } = setup(deal({ ghlOpportunityId: null }));
    outbox.findFirst.mockResolvedValue({ id: "waiting" } as never);
    await sendDeal(makeRow("deal.stage_changed", "d1"), ctx);
    expect(outbox.create).not.toHaveBeenCalled();
  });

  it("skips when the deal is gone", async () => {
    const { ctx, salesDeal } = setup();
    salesDeal.findUnique.mockResolvedValue(null as never);
    expect(await sendDeal(makeRow("deal.won", "d1"), ctx)).toMatchObject({ ok: true, response: { skipped: "deal no longer exists" } });
  });

  it("turns a HighLevel error into a SendResult carrying its retryability", async () => {
    const { ctx, client } = setup();
    client.put.mockRejectedValueOnce(new GhlApiError(429, "slow", true)).mockRejectedValueOnce(new GhlApiError(422, "bad body", false));
    expect(await sendDeal(makeRow("deal.value_changed", "d1"), ctx)).toEqual({ ok: false, retryable: true, error: "slow", status: 429 });
    expect(await sendDeal(makeRow("deal.value_changed", "d1"), ctx)).toEqual({ ok: false, retryable: false, error: "bad body", status: 422 });
  });

  it("lets a non-HighLevel error propagate to the drain", async () => {
    const { ctx, salesDeal } = setup();
    salesDeal.findUnique.mockRejectedValue(new Error("db down") as never);
    await expect(sendDeal(makeRow("deal.won", "d1"), ctx)).rejects.toThrow("db down");
  });
});
