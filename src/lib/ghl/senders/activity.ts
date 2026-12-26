import {
  DELIVERY_NOT_MIRRORED,
  GHL_PATHS,
  contactForDeal,
  contactForLead,
  contactForPerson,
  fail,
  guard,
  idOf,
  listOnContact,
  mayAlreadyExist,
  ok,
  priorId,
  rememberCreate,
  sameText,
  skip,
  snapshotString,
  type ContactRef,
  type Sender,
  type SyncContext,
} from "./shared";

const MISSED = "[Missed] ";

/** A task on the contact with this subject and due time that no other activity in the app is linked to, or null. */
async function findUnlinkedTask(ctx: SyncContext, contactId: string, subject: string, dueAt: Date): Promise<string | null> {
  const tasks = await listOnContact(ctx, GHL_PATHS.contactTasks(contactId), "tasks");
  const ids = tasks
    .filter(
      (task) =>
        (sameText(task.title, subject) || sameText(task.title, MISSED + subject)) &&
        typeof task.dueDate === "string" &&
        new Date(task.dueDate).getTime() === dueAt.getTime(),
    )
    .flatMap((task) => idOf(task, "task") ?? []);
  if (ids.length === 0) return null;
  const linked = await ctx.prisma.salesActivity.findMany({ where: { ghlTaskId: { in: ids } }, select: { ghlTaskId: true } });
  return ids.find((id) => !linked.some((other) => other.ghlTaskId === id)) ?? null;
}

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
        deal: { select: { pipeline: { select: { kind: true } } } },
        owner: { select: { ghlUserId: true } },
      },
    });
    if (!activity) return skip("activity no longer exists");

    const removal = row.kind === "activity.cancelled" || row.kind === "activity.removed";
    if (removal && !activity.ghlTaskId) return skip("no task in HighLevel");
    const earlier = activity.ghlTaskId ? null : priorId(row, "task");
    // Nothing new goes over from a delivery card. A task HighLevel already holds, from when the deal was in Sales, stays in step.
    if (activity.deal?.pipeline.kind === "DELIVERY" && !activity.ghlTaskId && !earlier) return skip(DELIVERY_NOT_MIRRORED);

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
    const title = row.kind === "activity.missed" ? MISSED + activity.subject : activity.subject;
    const dueDate = activity.dueAt.toISOString();
    const completed = activity.doneAt !== null;

    if (earlier) {
      await ctx.prisma.salesActivity.update({ where: { id: activityId }, data: { ghlTaskId: earlier } });
      return ok(row.ghlResponse);
    }

    let ghlTaskId = activity.ghlTaskId;
    if (!ghlTaskId && mayAlreadyExist(row)) {
      ghlTaskId = await findUnlinkedTask(ctx, contactId, activity.subject, activity.dueAt);
      if (ghlTaskId) await ctx.prisma.salesActivity.update({ where: { id: activityId }, data: { ghlTaskId } });
    }

    if (ghlTaskId) {
      const taskPath = GHL_PATHS.contactTask(contactId, ghlTaskId);
      if (row.kind === "activity.completed" || row.kind === "activity.reopened") {
        return ok(await ctx.client.put(`${taskPath}/completed`, { completed }));
      }
      return ok(await ctx.client.put(taskPath, { title, dueDate, completed }));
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
