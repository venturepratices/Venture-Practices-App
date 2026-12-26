import { NextResponse } from "next/server";

import { notify, notifyChannel } from "@/lib/notify";
import { prisma } from "@/lib/prisma";
import type { NotificationType } from "@/generated/prisma/client";
import { checkBearer } from "@/lib/secret-compare";
import { mentionOrName } from "@/lib/slack";
import { getCompleteStatusId } from "@/lib/task-status";
import { formatDate } from "@/lib/utils";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const REMINDER_WINDOW_HOURS = 24;
// Dedupe guard for the due-soon pass: don't remind again if one already went
// out for this task within the last 20 hours — covers the once-daily cron
// cadence with room for a retry, without needing a new column on Task.
// Mirrors src/app/api/cron/asset-due-soon/route.ts.
const DEDUPE_WINDOW_HOURS = 20;

// Which of these tasks already have a notification of this type (since
// `since`, or ever): one query for the whole pass instead of one per task.
async function alreadyNotified(type: NotificationType, taskIds: string[], since?: Date): Promise<Set<string>> {
  const rows = await prisma.notification.findMany({
    where: { type, entityId: { in: taskIds }, ...(since ? { createdAt: { gte: since } } : {}) },
    select: { entityId: true },
    distinct: ["entityId"],
  });
  return new Set(rows.map((r) => r.entityId));
}

function linkPathFor(task: { id: string; clientId: string | null; workflowInstanceId: string | null }) {
  return task.workflowInstanceId
    ? task.clientId
      ? `/clients/${task.clientId}/workflows/${task.workflowInstanceId}?taskId=${task.id}`
      : `/workflows/${task.workflowInstanceId}?taskId=${task.id}`
    : task.clientId
      ? `/clients/${task.clientId}/tasks?taskId=${task.id}`
      : `/tasks?taskId=${task.id}`;
}

/**
 * Daily due-date reminder for every task app-wide (not just workflow or
 * asset tasks) — triggered by the Vercel Cron job in vercel.json,
 * authenticated by CRON_SECRET like the other cron routes. Posts to Slack
 * (unlike asset-due-soon) per the plan: every notification should reach
 * Slack since there's no other "ping" surface in the app yet.
 *
 * Two independent passes:
 *  - Due-soon: deadline within the next 24h, re-pinged at most once per
 *    ~20h (the daily-cadence dedupe window above).
 *  - Overdue: deadline already passed. One-time ping ever per task — no
 *    daily re-nag, since that would need a per-user frequency preference
 *    to not become noise, and preferences are parked for a future round.
 *    If every assignee muted Tasks, no Notification row records the ping, so
 *    the channel post only goes out during the first day past the deadline.
 */
export async function GET(request: Request) {
  if (!checkBearer(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_HOURS * 60 * 60 * 1000);

  const taskInclude = {
    assignees: { select: { teamMemberId: true, teamMember: { select: { name: true, email: true, slackUserId: true } } } },
  } as const;

  const completeId = await getCompleteStatusId();
  const dueSoonTasks = await prisma.task.findMany({
    where: { deadline: { gte: now, lte: windowEnd }, statusId: { not: completeId } },
    include: taskInclude,
  });

  const dueSoonNotified = await alreadyNotified(
    "TASK_DUE_SOON",
    dueSoonTasks.map((t) => t.id),
    new Date(now.getTime() - DEDUPE_WINDOW_HOURS * 60 * 60 * 1000),
  );
  let dueSoonReminded = 0;
  for (const task of dueSoonTasks) {
    if (task.assignees.length === 0) continue;
    if (dueSoonNotified.has(task.id)) continue;

    const linkPath = linkPathFor(task);
    await Promise.all(
      task.assignees.map((a) =>
        notify({
          recipientId: a.teamMemberId,
          type: "TASK_DUE_SOON",
          entityType: "Task",
          entityId: task.id,
          entityLabel: task.title,
          title: `Due soon: "${task.title}"`,
          lines: [`Due ${formatDate(task.deadline!)} — not marked complete yet`],
          linkPath,
        })
      )
    );
    if (!task.isPrivate) {
      const assignedMentions = await Promise.all(
        task.assignees.map((a) => mentionOrName({ id: a.teamMemberId, email: a.teamMember.email, slackUserId: a.teamMember.slackUserId }, a.teamMember.name))
      );
      await notifyChannel({
        clientId: task.clientId,
        title: `Due soon: "${task.title}"`,
        lines: [`Assigned to: ${assignedMentions.join(", ")}`, `Due ${formatDate(task.deadline!)}`],
        linkPath,
      });
    }
    dueSoonReminded++;
  }

  const overdueTasks = await prisma.task.findMany({
    where: { deadline: { lt: now }, statusId: { not: completeId } },
    include: taskInclude,
  });

  const overdueNotified = await alreadyNotified("TASK_OVERDUE", overdueTasks.map((t) => t.id));
  let overdueReminded = 0;
  for (const task of overdueTasks) {
    if (task.assignees.length === 0) continue;
    if (overdueNotified.has(task.id)) continue;

    const linkPath = linkPathFor(task);
    const rows = await Promise.all(
      task.assignees.map((a) =>
        notify({
          recipientId: a.teamMemberId,
          type: "TASK_OVERDUE",
          entityType: "Task",
          entityId: task.id,
          entityLabel: task.title,
          title: `Overdue: "${task.title}"`,
          lines: [`Was due ${formatDate(task.deadline!)}`],
          linkPath,
        })
      )
    );
    // notify() writes no row for someone who muted Tasks. With no row at all
    // there is nothing to dedupe on tomorrow, so only a task that went overdue
    // since the last daily run gets its channel post.
    const newlyOverdue = now.getTime() - task.deadline!.getTime() < REMINDER_WINDOW_HOURS * 60 * 60 * 1000;
    if (!newlyOverdue && rows.every((row) => !row)) continue;
    // Private tasks are visible only to their creator — a team-wide Slack
    // channel post would leak their existence/title to everyone else with
    // access to that channel, so this headline broadcast skips them
    // entirely. The per-assignee DM above still fires (already 1:1, not a
    // leak) since it only reaches people already an assignee.
    if (!task.isPrivate) {
      const assignedMentions = await Promise.all(
        task.assignees.map((a) => mentionOrName({ id: a.teamMemberId, email: a.teamMember.email, slackUserId: a.teamMember.slackUserId }, a.teamMember.name))
      );
      await notifyChannel({
        clientId: task.clientId,
        title: `Task overdue: "${task.title}"`,
        lines: [`Assigned to: ${assignedMentions.join(", ")}`, `Was due: ${formatDate(task.deadline!)}`],
        linkPath,
      });
    }
    overdueReminded++;
  }

  return NextResponse.json({
    ok: true,
    dueSoon: { checked: dueSoonTasks.length, reminded: dueSoonReminded },
    overdue: { checked: overdueTasks.length, reminded: overdueReminded },
  });
}
