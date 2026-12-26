import { describe, expect, it, vi } from "vitest";

import { sendActivity } from "@/lib/ghl/senders/activity";

import { makeCtx, makeRow } from "../helpers";

const DUE = new Date("2026-12-10T15:00:00Z");

function setup(activity: Record<string, unknown> = {}) {
  const row = {
    subject: "Call about proposal",
    note: null,
    dueAt: DUE,
    doneAt: null,
    ghlTaskId: "t1",
    dealId: "d1",
    leadId: null,
    personId: null,
    deal: { pipeline: { kind: "SALES" } },
    owner: { ghlUserId: "u1" },
    ...activity,
  };
  const salesActivity = {
    findUnique: vi.fn(async () => row),
    findMany: vi.fn(async (_args: unknown) => [] as { ghlTaskId: string }[]),
    update: vi.fn(async () => ({})),
  };
  const salesDeal = {
    findUnique: vi.fn(async () => ({ ghlContactId: "c1", personId: "p1", person: { ghlContactId: "c1" }, convertedFromLead: null })),
  };
  return { ...makeCtx({ salesActivity, salesDeal }), salesActivity };
}

const payload = { after: { activityId: "a1" } };

describe("sendActivity", () => {
  it("creates a task on the contact when an activity is added, then stores its id", async () => {
    const { ctx, client, salesActivity } = setup({ ghlTaskId: null, note: "bring pricing" });
    client.post.mockResolvedValue({ task: { id: "t9" } });
    await sendActivity(makeRow("deal.activity_added", "d1", payload), ctx);

    expect(client.post).toHaveBeenCalledWith("/contacts/c1/tasks", {
      title: "Call about proposal",
      dueDate: "2026-12-10T15:00:00.000Z",
      completed: false,
      body: "bring pricing",
      assignedTo: "u1",
    });
    expect(salesActivity.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { ghlTaskId: "t9" } });
  });

  it("ticks the task done and back", async () => {
    const done = setup({ doneAt: new Date() });
    await sendActivity(makeRow("activity.completed", "d1", payload), done.ctx);
    expect(done.client.put).toHaveBeenCalledWith("/contacts/c1/tasks/t1/completed", { completed: true });

    const open = setup();
    await sendActivity(makeRow("activity.reopened", "d1", payload), open.ctx);
    expect(open.client.put).toHaveBeenCalledWith("/contacts/c1/tasks/t1/completed", { completed: false });
  });

  it("prefixes a missed task's title with [Missed] and leaves it open", async () => {
    const { ctx, client } = setup();
    await sendActivity(makeRow("activity.missed", "d1", payload), ctx);
    expect(client.put).toHaveBeenCalledWith("/contacts/c1/tasks/t1", {
      title: "[Missed] Call about proposal",
      dueDate: "2026-12-10T15:00:00.000Z",
      completed: false,
    });
  });

  it("moves the due date on a reschedule, clearing any missed prefix", async () => {
    const { ctx, client } = setup();
    await sendActivity(makeRow("activity.rescheduled", "d1", payload), ctx);
    expect(client.put).toHaveBeenCalledWith("/contacts/c1/tasks/t1", { title: "Call about proposal", dueDate: "2026-12-10T15:00:00.000Z", completed: false });
  });

  it("creates the task in its current state when a later kind arrives before any create", async () => {
    const { ctx, client } = setup({ ghlTaskId: null, doneAt: new Date() });
    client.get.mockResolvedValue({ tasks: [] });
    client.post.mockResolvedValue({ id: "t7" });
    await sendActivity(makeRow("activity.completed", "d1", payload), ctx);
    expect(client.post.mock.calls[0][1]).toMatchObject({ completed: true });
    expect(client.put).not.toHaveBeenCalled();
  });

  it("deletes the task on cancel or remove and forgets its id", async () => {
    const { ctx, client, salesActivity } = setup();
    await sendActivity(makeRow("activity.cancelled", "d1", payload), ctx);
    await sendActivity(makeRow("activity.removed", "d1", { before: { activityId: "a1" } }), ctx);
    expect(client.delete).toHaveBeenCalledTimes(2);
    expect(client.delete).toHaveBeenCalledWith("/contacts/c1/tasks/t1");
    expect(salesActivity.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { ghlTaskId: null } });
  });

  it("skips a removal when HighLevel never had the task", async () => {
    const { ctx, client } = setup({ ghlTaskId: null });
    expect(await sendActivity(makeRow("activity.removed", "d1", { before: { activityId: "a1" } }), ctx)).toMatchObject({
      ok: true,
      response: { skipped: expect.any(String) },
    });
    expect(client.delete).not.toHaveBeenCalled();
  });

  it("does not create a second task when an earlier attempt already got an id", async () => {
    const { ctx, client, salesActivity } = setup({ ghlTaskId: null });
    await sendActivity(makeRow("deal.activity_added", "d1", payload, { ghlResponse: { task: { id: "earlier" } } }), ctx);
    expect(client.post).not.toHaveBeenCalled();
    expect(salesActivity.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { ghlTaskId: "earlier" } });
  });

  describe("when HighLevel may already have the task", () => {
    const retried = { attempts: 1, lastAttemptAt: new Date() };
    const saved = { id: "saved", title: "Call about proposal", dueDate: "2026-12-10T15:00:00.000Z" };

    it("a retry links the task a timed-out call did save, and brings it up to date", async () => {
      const { ctx, client, salesActivity } = setup({ ghlTaskId: null });
      client.get.mockResolvedValue({ tasks: [{ ...saved, id: "later", dueDate: "2026-12-11T15:00:00.000Z" }, saved] });
      await sendActivity(makeRow("deal.activity_added", "d1", payload, retried), ctx);
      expect(client.get).toHaveBeenCalledWith("/contacts/c1/tasks");
      expect(client.post).not.toHaveBeenCalled();
      expect(salesActivity.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { ghlTaskId: "saved" } });
      expect(client.put).toHaveBeenCalledWith("/contacts/c1/tasks/saved", {
        title: "Call about proposal",
        dueDate: "2026-12-10T15:00:00.000Z",
        completed: false,
      });
    });

    it("ticking it done while the create waits for its retry finds that same task", async () => {
      const { ctx, client } = setup({ ghlTaskId: null, doneAt: new Date() });
      client.get.mockResolvedValue({ tasks: [saved] });
      await sendActivity(makeRow("activity.completed", "d1", payload), ctx);
      expect(client.post).not.toHaveBeenCalled();
      expect(client.put).toHaveBeenCalledWith("/contacts/c1/tasks/saved/completed", { completed: true });
    });

    it("a retry posts when the match belongs to another activity in the app", async () => {
      const { ctx, client, salesActivity } = setup({ ghlTaskId: null });
      client.get.mockResolvedValue({ tasks: [saved] });
      salesActivity.findMany.mockResolvedValue([{ ghlTaskId: "saved" }]);
      await sendActivity(makeRow("deal.activity_added", "d1", payload, retried), ctx);
      expect(client.post).toHaveBeenCalledOnce();
    });

    it("sends nothing, and tries later, when HighLevel cannot say what is there", async () => {
      const { ctx, client } = setup({ ghlTaskId: null });
      expect(await sendActivity(makeRow("deal.activity_added", "d1", payload, retried), ctx)).toMatchObject({ ok: false, retryable: true });
      expect(client.post).not.toHaveBeenCalled();
    });

    it("a first try posts straight away, with no extra read", async () => {
      const { ctx, client } = setup({ ghlTaskId: null });
      await sendActivity(makeRow("deal.activity_added", "d1", payload), ctx);
      expect(client.get).not.toHaveBeenCalled();
      expect(client.post).toHaveBeenCalledOnce();
    });
  });

  it("never makes a task for a delivery card, and still updates one HighLevel already holds", async () => {
    const deal = { pipeline: { kind: "DELIVERY" } };
    for (const kind of ["activity.completed", "activity.reopened", "activity.rescheduled", "activity.missed"]) {
      const { ctx, client, outbox } = setup({ ghlTaskId: null, deal });
      expect(await sendActivity(makeRow(kind, "d1", payload), ctx)).toMatchObject({
        ok: true,
        response: { skipped: expect.stringContaining("Delivery") },
      });
      expect(client.get).not.toHaveBeenCalled();
      expect(client.post).not.toHaveBeenCalled();
      expect(outbox.create).not.toHaveBeenCalled();
    }

    const known = setup({ deal, doneAt: new Date() });
    await sendActivity(makeRow("activity.completed", "d1", payload), known.ctx);
    expect(known.client.put).toHaveBeenCalledWith("/contacts/c1/tasks/t1/completed", { completed: true });
  });

  it("skips an activity with no deal, lead or person", async () => {
    const { ctx } = setup({ dealId: null });
    expect(await sendActivity(makeRow("deal.activity_added", "d1", payload), ctx)).toMatchObject({ response: { skipped: "activity has no contact" } });
  });
});
