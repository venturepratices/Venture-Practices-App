import {
  GHL_PATHS,
  contactForDeal,
  contactForLead,
  contactForPerson,
  fail,
  guard,
  idOf,
  ok,
  priorId,
  rememberCreate,
  skip,
  snapshotString,
  type ContactRef,
  type Sender,
} from "./shared";

/**
 * Covers `activity.*` and, via the deal and lead senders, `*.activity_added`.
 * An activity is a HighLevel task on the contact. A task with no stored id is created in whatever state the
 * activity is in now, so no kind has to wait for a separate create.
 */
export const sendActivity: Sender = (row, ctx) =>
  guard(async () => {
    const activityId = snapshotString(row, "activityId");
    if (!activityId) return fail("outbox row has no activity id");

    const activity = await ctx.prisma.salesActivity.findUnique({
      where: { id: activityId },
      select: {
        subject: true,
        note: true,
        dueAt: true,
        doneAt: true,
        ghlTaskId: true,
        dealId: true,
        leadId: true,
        personId: true,
        owner: { select: { ghlUserId: true } },
      },
    });
    if (!activity) return skip("activity no longer exists");

    const removal = row.kind === "activity.cancelled" || row.kind === "activity.removed";
    if (removal && !activity.ghlTaskId) return skip("no task in HighLevel");

    let contact: ContactRef;
    if (activity.dealId) contact = await contactForDeal(ctx, row, activity.dealId);
    else if (activity.leadId) contact = await contactForLead(ctx, row, activity.leadId);
    else if (activity.personId) contact = await contactForPerson(ctx, row, activity.personId);
    else return skip("activity has no contact");
    if ("early" in contact) return contact.early;
    const { contactId } = contact;

    if (removal) {
      const response = await ctx.client.delete(GHL_PATHS.contactTask(contactId, activity.ghlTaskId!));
      await ctx.prisma.salesActivity.update({ where: { id: activityId }, data: { ghlTaskId: null } });
      return ok(response);
    }

    // HighLevel tasks have no missed state, so a missed one is flagged in the title (re-scheduling clears the flag).
    const title = row.kind === "activity.missed" ? `[Missed] ${activity.subject}` : activity.subject;
    const dueDate = activity.dueAt.toISOString();
    const completed = activity.doneAt !== null;

    if (activity.ghlTaskId) {
      const taskPath = GHL_PATHS.contactTask(contactId, activity.ghlTaskId);
      if (row.kind === "activity.completed" || row.kind === "activity.reopened") {
        return ok(await ctx.client.put(`${taskPath}/completed`, { completed }));
      }
      return ok(await ctx.client.put(taskPath, { title, dueDate, completed }));
    }

    const earlier = priorId(row, "task");
    if (earlier) {
      await ctx.prisma.salesActivity.update({ where: { id: activityId }, data: { ghlTaskId: earlier } });
      return ok(row.ghlResponse);
    }

    const response = await ctx.client.post(GHL_PATHS.contactTasks(contactId), {
      title,
      dueDate,
      completed,
      ...(activity.note ? { body: activity.note } : {}),
      ...(activity.owner.ghlUserId ? { assignedTo: activity.owner.ghlUserId } : {}),
    });
    await rememberCreate(ctx, row, response);
    const created = idOf(response, "task");
    if (created) await ctx.prisma.salesActivity.update({ where: { id: activityId }, data: { ghlTaskId: created } });
    return ok(response);
  });
