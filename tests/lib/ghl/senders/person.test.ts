import { describe, expect, it, vi } from "vitest";

import { sendPerson } from "@/lib/ghl/senders/person";

import { makeCtx, makeRow } from "../helpers";

function setup(person: Record<string, unknown> = {}, others: Record<string, unknown> = {}) {
  const row = {
    name: "Jane Q Doe",
    email: "jane@example.com",
    phone: "5551234567",
    ghlContactId: "c1",
    organization: { name: "Smile Dental" },
    owner: { ghlUserId: "u1" },
    ...person,
  };
  const salesPerson = {
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (others[where.id] !== undefined ? others[where.id] : row)),
    update: vi.fn(async () => ({})),
  };
  return { ...makeCtx({ salesPerson }), salesPerson };
}

describe("person.created", () => {
  it("upserts the contact, then stores its id", async () => {
    const { ctx, client, salesPerson, outbox } = setup({ ghlContactId: null });
    client.post.mockResolvedValue({ contact: { id: "c9" }, new: true });
    const result = await sendPerson(makeRow("person.created", "p1"), ctx);

    expect(result.ok).toBe(true);
    expect(client.post).toHaveBeenCalledWith("/contacts/upsert", {
      locationId: "loc1",
      firstName: "Jane",
      lastName: "Q Doe",
      email: "jane@example.com",
      phone: "5551234567",
      companyName: "Smile Dental",
      assignedTo: "u1",
    });
    expect(salesPerson.update).toHaveBeenCalledWith({ where: { id: "p1" }, data: { ghlContactId: "c9" } });
    expect(outbox.update).toHaveBeenCalled();
  });

  it("omits empty fields rather than sending nulls", async () => {
    const { ctx, client } = setup({ ghlContactId: null, phone: null, organization: null, owner: { ghlUserId: null } });
    client.post.mockResolvedValue({ contact: { id: "c9" } });
    await sendPerson(makeRow("person.created", "p1"), ctx);
    expect(client.post.mock.calls[0][1]).toEqual({ locationId: "loc1", firstName: "Jane", lastName: "Q Doe", email: "jane@example.com" });
  });

  it("skips a person with neither email nor phone", async () => {
    const { ctx, client } = setup({ ghlContactId: null, email: null, phone: null });
    expect(await sendPerson(makeRow("person.created", "p1"), ctx)).toMatchObject({ ok: true, response: { skipped: expect.any(String) } });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("PUTs instead of creating when the person already has a contact", async () => {
    const { ctx, client } = setup();
    await sendPerson(makeRow("person.created", "p1"), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put.mock.calls[0][0]).toBe("/contacts/c1");
  });

  it("fails permanently when HighLevel matched a contact another person already owns", async () => {
    const { ctx, client, salesPerson } = setup({ ghlContactId: null });
    client.post.mockResolvedValue({ contact: { id: "c9" } });
    salesPerson.update.mockRejectedValue(Object.assign(new Error("unique"), { code: "P2002" }) as never);
    expect(await sendPerson(makeRow("person.created", "p1"), ctx)).toMatchObject({ ok: false, retryable: false });
  });
});

describe("other person kinds", () => {
  it("updates the contact's fields and never sends tags", async () => {
    const { ctx, client } = setup();
    await sendPerson(makeRow("person.updated", "p1"), ctx);
    const [path, body] = client.put.mock.calls[0];
    expect(path).toBe("/contacts/c1");
    expect(body).toMatchObject({ firstName: "Jane", email: "jane@example.com", companyName: "Smile Dental" });
    expect(body).not.toHaveProperty("tags");
  });

  it("sends the new company on an organization change, and clears it when there is none", async () => {
    const { ctx, client } = setup();
    await sendPerson(makeRow("person.organization_changed", "p1"), ctx);
    expect(client.put).toHaveBeenLastCalledWith("/contacts/c1", { companyName: "Smile Dental" });

    const none = setup({ organization: null });
    await sendPerson(makeRow("person.organization_changed", "p1"), none.ctx);
    expect(none.client.put).toHaveBeenLastCalledWith("/contacts/c1", { companyName: "" });
  });

  it("tags the dropped contact and updates the kept one on a merge", async () => {
    const { ctx, client } = setup({}, { gone: { ghlContactId: "c-gone" } });
    await sendPerson(makeRow("person.merged", "p1", { after: { droppedId: "gone" } }), ctx);
    expect(client.post).toHaveBeenCalledWith("/contacts/c-gone/tags", { tags: ["sales-merged-into-jane-q-doe"] });
    expect(client.put.mock.calls[0][0]).toBe("/contacts/c1");
  });

  it("only updates the kept contact when the dropped person was never in HighLevel", async () => {
    const { ctx, client } = setup({}, { gone: { ghlContactId: null } });
    await sendPerson(makeRow("person.merged", "p1", { after: { droppedId: "gone" } }), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).toHaveBeenCalledOnce();
  });

  it("queues person.created and retries when the person has no contact yet", async () => {
    const { ctx, outbox, client } = setup({ ghlContactId: null });
    const result = await sendPerson(makeRow("person.updated", "p1"), ctx);
    expect(result).toEqual({ ok: false, retryable: true, error: "awaiting contact create" });
    expect(outbox.create.mock.calls[0][0]).toMatchObject({ data: { kind: "person.created", entityId: "p1" } });
    expect(client.put).not.toHaveBeenCalled();
  });
});
