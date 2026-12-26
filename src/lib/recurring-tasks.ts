import { prisma } from "@/lib/prisma";
import { addDaysToDateString, addMonthsToDateString, dateInputValue, deadlineFromDateInput } from "@/lib/utils";
import type { RecurrenceUnit, Task, TaskOccurrence } from "@/generated/prisma/client";

const RECURRING_OCCURRENCES: TaskOccurrence[] = [
  "RECURRING_WEEKLY",
  "RECURRING_MONTHLY",
  "RECURRING_BIMONTHLY",
  "RECURRING_QUARTERLY",
  "RECURRING_CUSTOM",
];

/**
 * Advances a deadline by one cadence, as CALENDAR math in the app's timezone:
 * the current deadline's date is stepped forward, then stored back as the end
 * of that day (see the deadline convention in src/lib/utils.ts).
 *
 * It deliberately does not use setDate/setMonth on the deadline itself —
 * those read the SERVER's local timezone, so the same task advanced to a
 * different day on a developer's machine than on the UTC production box.
 */
export function computeNextDeadline(
  current: Date | null,
  occurrence: TaskOccurrence,
  customRecurrenceInterval: number | null,
  customRecurrenceUnit: RecurrenceUnit | null
): Date | null {
  if (!RECURRING_OCCURRENCES.includes(occurrence)) return null;
  const currentDate = dateInputValue(current ?? new Date());

  let nextDate = currentDate;
  if (occurrence === "RECURRING_WEEKLY") nextDate = addDaysToDateString(currentDate, 7);
  if (occurrence === "RECURRING_MONTHLY") nextDate = addMonthsToDateString(currentDate, 1);
  // Every 2 weeks, not every 2 months: the team reads "bi-monthly" as twice a
  // month, and the option is labeled "Every 2 Weeks" so it can't be misread.
  // The enum keeps its old name to avoid a migration.
  if (occurrence === "RECURRING_BIMONTHLY") nextDate = addDaysToDateString(currentDate, 14);
  if (occurrence === "RECURRING_QUARTERLY") nextDate = addMonthsToDateString(currentDate, 3);
  if (occurrence === "RECURRING_CUSTOM") {
    const interval = customRecurrenceInterval ?? 1;
    const unit = customRecurrenceUnit ?? "WEEK";
    if (unit === "DAY") nextDate = addDaysToDateString(currentDate, interval);
    if (unit === "WEEK") nextDate = addDaysToDateString(currentDate, interval * 7);
    if (unit === "MONTH") nextDate = addMonthsToDateString(currentDate, interval);
  }
  return deadlineFromDateInput(nextDate);
}

/**
 * When a recurring task (weekly/monthly/quarterly) is completed, create its
 * next occurrence so retainer-style work doesn't need manual recreation.
 * The new deadline is computed from the completed task's own deadline (not
 * today), keeping a fixed cadence — e.g. "every Monday" stays every Monday
 * even if this instance was completed late.
 *
 * The copy keeps the original's privacy and creator, or a private task would
 * come back visible to everyone. It starts with an unticked checklist. Priority
 * is deliberately not copied: the priority-auto-escalate cron raises it as a
 * due date nears, and a copy would start every round already escalated.
 *
 * Returns null when this task's next occurrence already exists, so reopening a
 * task and completing it again doesn't start a second series.
 */
export async function maybeCreateNextOccurrence(task: Task) {
  if (!RECURRING_OCCURRENCES.includes(task.occurrence)) return null;

  const deadline = computeNextDeadline(task.deadline, task.occurrence, task.customRecurrenceInterval, task.customRecurrenceUnit);

  const [currentAssignees, links, subtasks] = await Promise.all([
    prisma.taskAssignee.findMany({ where: { taskId: task.id } }),
    prisma.taskLink.findMany({ where: { taskId: task.id }, orderBy: { createdAt: "asc" } }),
    prisma.taskSubtask.findMany({ where: { taskId: task.id }, orderBy: { sequenceNumber: "asc" } }),
  ]);
  const assigneeIds = currentAssignees.map((a) => a.teamMemberId);

  // Nothing on Task records which copy came from which task, so match on what
  // a copy is made of. Privacy, creator and assignees are part of it: one
  // person's task must never stop someone else's same-named one from repeating.
  const existing = await prisma.task.findFirst({
    where: {
      title: task.title,
      clientId: task.clientId,
      occurrence: task.occurrence,
      deadline,
      isPrivate: task.isPrivate,
      createdById: task.createdById,
      privateProjectId: task.privateProjectId,
      assignees: { every: { teamMemberId: { in: assigneeIds } } },
      AND: assigneeIds.map((teamMemberId) => ({ assignees: { some: { teamMemberId } } })),
    },
    select: { id: true },
  });
  if (existing) return null;

  return prisma.task.create({
    data: {
      title: task.title,
      description: task.description,
      clientId: task.clientId,
      occurrence: task.occurrence,
      customRecurrenceInterval: task.customRecurrenceInterval,
      customRecurrenceUnit: task.customRecurrenceUnit,
      statusId: "NEXT_UP",
      deadline,
      kind: task.kind,
      isPrivate: task.isPrivate,
      createdById: task.createdById,
      privateProjectId: task.privateProjectId,
      assignees: { create: assigneeIds.map((teamMemberId) => ({ teamMemberId })) },
      links: { create: links.map((l) => ({ label: l.label, url: l.url })) },
      subtasks: { create: subtasks.map((s) => ({ title: s.title, sequenceNumber: s.sequenceNumber, completed: false })) },
    },
    include: { assignees: { include: { teamMember: { select: { id: true, name: true } } } } },
  });
}
