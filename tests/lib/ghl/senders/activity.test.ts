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
    owner: { ghlUserId: "u1" },
    ...activity,
  };
  const salesActivity = { findUnique: vi.fn(async () => row), update: vi.fn(async () => ({})) };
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

  it("skips an activity with no deal, lead or person", async () => {
    const { ctx } = setup({ dealId: null });
    expect(await sendActivity(makeRow("deal.activity_added", "d1", payload), ctx)).toMatchObject({ response: { skipped: "activity has no contact" } });
  });
});
