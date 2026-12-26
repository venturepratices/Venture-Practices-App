import * as Sentry from "@sentry/nextjs";
import { put } from "@vercel/blob";

import { Prisma } from "@/generated/prisma/client";
import {
  archivedTaskAssigneeList,
  archivedTaskPrivacy,
  archivedTaskSettings,
  type ArchivedTaskPeople,
  type ArchivedTaskSettings,
} from "@/lib/archived-task-snapshot";
import { prisma } from "@/lib/prisma";
import { sanitizeRichText } from "@/lib/rich-text-sanitize";
import type { ArchivedAssigneeSnapshot, ArchivedCommentSnapshot, ArchivedLinkSnapshot, ArchivedSubtaskSnapshot } from "@/types/task";

/** Replaces the text of a private task's activity log rows with neutral wording. */
function wipePrivateTaskLog(tx: Prisma.TransactionClient, taskId: string) {
  return tx.activityLog.updateMany({
    where: { entityType: "Task", entityId: taskId },
    data: { entityLabel: "Private task", description: "Activity on a private task", details: Prisma.DbNull },
  });
}

/**
 * Deletes a live Task and writes a full denormalized snapshot to ArchivedTask
 * in the same transaction, so a task is never just hard-deleted. Immediately
 * after, the same snapshot is mirrored to Vercel Blob as a standalone JSON
 * object — a second, independent failure domain from Postgres, so the archive
 * is still recoverable (downloadable from the Vercel dashboard, plain JSON,
 * no CLI or technical step needed) even if the main database is broken.
 *
 * The task's privacy and creator are kept with its assignees in the
 * `assignees` JSON column (see src/lib/archived-task-snapshot.ts), so a
 * private task stays private in the archive and after a restore. The settings
 * ArchivedTask has no columns for (custom repeat, priority, type, project and
 * campaign links) are kept in that same object.
 *
 * A private task's activity log rows lose their text here, so its title does
 * not stay in the log after the task is gone.
 */
export async function archiveTask(taskId: string, deletedById: string | null) {
  const archived = await prisma.$transaction(async (tx) => {
    const task = await tx.task.findUniqueOrThrow({
      where: { id: taskId },
      include: {
        assignees: { include: { teamMember: { select: { id: true, name: true } } } },
        client: true,
        comments: { include: { author: { select: { name: true } } }, orderBy: { createdAt: "asc" } },
        links: { orderBy: { createdAt: "asc" } },
        subtasks: { orderBy: { sequenceNumber: "asc" } },
        statusOption: { select: { label: true } },
      },
    });

    const assigneeSnapshots: ArchivedAssigneeSnapshot[] = task.assignees.map((a) => ({
      id: a.teamMemberId,
      name: a.teamMember.name,
    }));
    const people: ArchivedTaskPeople & ArchivedTaskSettings = {
      list: assigneeSnapshots,
      isPrivate: task.isPrivate,
      createdById: task.createdById,
      statusId: task.statusId,
      customRecurrenceInterval: task.customRecurrenceInterval,
      customRecurrenceUnit: task.customRecurrenceUnit,
      priorityLevelId: task.priorityLevelId,
      kind: task.kind,
      privateProjectId: task.privateProjectId,
      campaignId: task.campaignId,
      campaignStage: task.campaignStage,
      workflowInstanceId: task.workflowInstanceId,
      workflowStageNumber: task.workflowStageNumber,
      workflowTaskOrder: task.workflowTaskOrder,
    };

    const archivedTask = await tx.archivedTask.create({
      data: {
        originalTaskId: task.id,
        title: task.title,
        description: task.description,
        assigneeId: assigneeSnapshots[0]?.id ?? null,
        assigneeName: assigneeSnapshots[0]?.name ?? null,
        assignees: people,
        clientId: task.clientId,
        clientName: task.client?.name ?? null,
        occurrence: task.occurrence,
        status: task.status,
        statusLabel: task.statusOption.label,
        deadline: task.deadline,
        taskCreatedAt: task.createdAt,
        taskUpdatedAt: task.updatedAt,
        ...(deletedById ? { deletedBy: { connect: { id: deletedById } } } : {}),
        comments: task.comments.map((comment) => ({
          authorName: comment.author?.name ?? "Former team member",
          body: comment.body,
          createdAt: comment.createdAt.toISOString(),
        })),
        links: task.links.map((link) => ({
          label: link.label,
          url: link.url,
          createdAt: link.createdAt.toISOString(),
        })),
        subtasks: task.subtasks.map((subtask) => ({
          title: subtask.title,
          completed: subtask.completed,
          sequenceNumber: subtask.sequenceNumber,
        })),
      },
    });

    if (task.isPrivate) await wipePrivateTaskLog(tx, task.id);

    await tx.task.delete({ where: { id: taskId } });

    return archivedTask;
  });

  // Blob credentials are either a classic BLOB_READ_WRITE_TOKEN or, for stores
  // connected via Vercel's OIDC integration, a BLOB_STORE_ID (the SDK resolves
  // the short-lived OIDC token itself from the Vercel runtime at call time).
  if (process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID) {
    // The task is already safely archived in Postgres by now, so a storage
    // error must not look like a failed delete (or stop archiveWorkflowInstance
    // halfway through a project's tasks).
    try {
      await put(`archive/${archived.id}.json`, JSON.stringify(archived, null, 2), {
        access: "private",
        addRandomSuffix: false,
        contentType: "application/json",
      });
    } catch (error) {
      Sentry.captureException(error, { extra: { archivedTaskId: archived.id } });
    }
  } else {
    console.warn("No Blob credentials configured — archive durability mirror skipped for", archived.id);
  }

  return archived;
}

/**
 * Reverses archiveTask: recreates a live Task from an ArchivedTask snapshot,
 * along with its comments/links, then removes the archive record so the task
 * isn't shown as both active and archived. Comments are restored with
 * authorId left null (only the plain authorName string survived the original
 * archive, not a linkable id) — the task detail panel already renders that
 * as "Former team member", the same fallback used when a real author account
 * is later deleted, so this isn't a new UI case.
 *
 * Any original assignee or the client that no longer exists is dropped
 * (assignees individually, client falls back to internal) rather than
 * reusing a dangling id.
 *
 * Privacy and creator come back as stored. A creator who no longer exists is
 * dropped too, except on a private task, which then stays private to the
 * person restoring it. A snapshot taken before privacy was stored comes back
 * public with no creator, as it did before (see archivedTaskPrivacy).
 *
 * Its repeat settings, priority and type come back too, and it rejoins its
 * project, campaign or private project if that still exists. A project
 * restored first counts: it keeps its original id (see
 * restoreArchivedWorkflowInstance). Snapshots taken before these were stored
 * come back without them.
 */
export async function restoreArchivedTask(archivedTaskId: string, restoredById: string) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedTask.findUniqueOrThrow({ where: { id: archivedTaskId } });

    const snapshotAssignees = archivedTaskAssigneeList(archived);
    const people = archivedTaskPrivacy(archived);
    const memberIdsToCheck = [...snapshotAssignees.map((a) => a.id), ...(people.createdById ? [people.createdById] : [])];

    const [existingMembers, client] = await Promise.all([
      memberIdsToCheck.length > 0
        ? tx.teamMember.findMany({ where: { id: { in: memberIdsToCheck } }, select: { id: true } })
        : [],
      archived.clientId ? tx.client.findUnique({ where: { id: archived.clientId }, select: { id: true } }) : null,
    ]);
    const existingIds = new Set(existingMembers.map((a) => a.id));

    const isPrivate = people.isPrivate;
    const creatorId = people.createdById && existingIds.has(people.createdById) ? people.createdById : null;
    const createdById = creatorId ?? (isPrivate ? restoredById : null);

    // Each linked row is re-attached only if it is still there. A private
    // project also has to belong to whoever the task now belongs to.
    const settings = archivedTaskSettings(archived);
    const [priorityLevel, privateProject, campaign, workflowInstance] = await Promise.all([
      settings.priorityLevelId
        ? tx.priorityLevelOption.findUnique({ where: { id: settings.priorityLevelId }, select: { id: true } })
        : null,
      settings.privateProjectId && isPrivate
        ? tx.privateProject.findUnique({ where: { id: settings.privateProjectId }, select: { id: true, ownerId: true } })
        : null,
      settings.campaignId ? tx.campaign.findUnique({ where: { id: settings.campaignId }, select: { id: true } }) : null,
      settings.workflowInstanceId
        ? tx.workflowInstance.findUnique({ where: { id: settings.workflowInstanceId }, select: { id: true } })
        : null,
    ]);

    // Resolve a live statusId for the restored task: prefer matching the
    // frozen label text (robust even if the original status option was
    // later renamed to something else with a different id), fall back to
    // the stored status id, or on older snapshots the enum key string (valid
    // unless that exact option was deleted), and
    // fall back again to whatever status sorts first if neither matches —
    // better than a hard crash on a rare, already-unusual restore path.
    const labelMatch = archived.statusLabel
      ? await tx.taskStatusOption.findFirst({ where: { label: archived.statusLabel }, select: { id: true } })
      : null;
    const keyMatch = labelMatch
      ? null
      : await tx.taskStatusOption.findUnique({ where: { id: settings.statusId ?? archived.status }, select: { id: true } });
    const fallback = labelMatch ?? keyMatch ? null : await tx.taskStatusOption.findFirst({ orderBy: { sequenceNumber: "asc" }, select: { id: true } });
    const resolvedStatusId = labelMatch?.id ?? keyMatch?.id ?? fallback?.id ?? archived.status;

    const task = await tx.task.create({
      data: {
        title: archived.title,
        description: archived.description,
        clientId: client ? archived.clientId : null,
        occurrence: archived.occurrence,
        status: archived.status,
        statusId: resolvedStatusId,
        deadline: archived.deadline,
        isPrivate,
        createdById,
        customRecurrenceInterval: settings.customRecurrenceInterval,
        customRecurrenceUnit: settings.customRecurrenceUnit,
        priorityLevelId: priorityLevel?.id ?? null,
        ...(settings.kind ? { kind: settings.kind } : {}),
        privateProjectId: privateProject && privateProject.ownerId === createdById ? privateProject.id : null,
        ...(campaign ? { campaignId: campaign.id, campaignStage: settings.campaignStage } : {}),
        ...(workflowInstance
          ? {
              workflowInstanceId: workflowInstance.id,
              workflowStageNumber: settings.workflowStageNumber,
              workflowTaskOrder: settings.workflowTaskOrder,
            }
          : {}),
        assignees: { create: snapshotAssignees.filter((a) => existingIds.has(a.id)).map((a) => ({ teamMemberId: a.id })) },
      },
    });

    const comments = (archived.comments as ArchivedCommentSnapshot[] | null) ?? [];
    const links = (archived.links as ArchivedLinkSnapshot[] | null) ?? [];
    const subtasks = (archived.subtasks as ArchivedSubtaskSnapshot[] | null) ?? [];

    if (comments.length > 0) {
      await tx.comment.createMany({
        data: comments.map((comment) => ({
          taskId: task.id,
          authorId: null,
          // Snapshots taken before the sanitizer existed may hold raw HTML.
          body: sanitizeRichText(comment.body),
          createdAt: new Date(comment.createdAt),
        })),
      });
    }

    if (links.length > 0) {
      await tx.taskLink.createMany({
        data: links.map((link) => ({
          taskId: task.id,
          label: link.label,
          url: link.url,
          createdAt: new Date(link.createdAt),
        })),
      });
    }

    if (subtasks.length > 0) {
      await tx.taskSubtask.createMany({
        data: subtasks.map((subtask) => ({
          taskId: task.id,
          title: subtask.title,
          completed: subtask.completed,
          sequenceNumber: subtask.sequenceNumber,
        })),
      });
    }

    // The old rows are hidden from others by this archive record (see
    // hiddenPrivateTaskIds), and the restored task has a new id. Some can still
    // hold the title: older archives, and rows logged after the archiving.
    if (isPrivate) await wipePrivateTaskLog(tx, archived.originalTaskId);

    await tx.archivedTask.delete({ where: { id: archivedTaskId } });

    return task;
  });
}

/**
 * Deletes a live Campaign and writes a full denormalized snapshot to
 * ArchivedCampaign in the same transaction — mirrors archiveTask's
 * philosophy exactly. Campaign's tasks are NOT archived here (they already
 * survive detached, unattached but live — that's the existing, documented
 * behavior for Campaign delete); this only makes the Campaign row itself
 * recoverable instead of a permanent hard delete.
 */
export async function archiveCampaign(campaignId: string, deletedById: string | null) {
  return prisma.$transaction(async (tx) => {
    const campaign = await tx.campaign.findUniqueOrThrow({
      where: { id: campaignId },
      include: { client: { select: { name: true } } },
    });

    await tx.task.updateMany({ where: { campaignId }, data: { campaignId: null, campaignStage: null } });

    const archived = await tx.archivedCampaign.create({
      data: {
        originalCampaignId: campaign.id,
        clientId: campaign.clientId,
        clientName: campaign.client.name,
        name: campaign.name,
        sequenceNumber: campaign.sequenceNumber,
        mailDate: campaign.mailDate,
        creativeDueDate: campaign.creativeDueDate,
        approvalDueDate: campaign.approvalDueDate,
        printDueDate: campaign.printDueDate,
        currentStage: campaign.currentStage,
        quantity: campaign.quantity,
        geography: campaign.geography,
        budgetCents: campaign.budgetCents,
        offer: campaign.offer,
        cta: campaign.cta,
        stagesSnapshot: campaign.stagesSnapshot ?? undefined,
        campaignCreatedAt: campaign.createdAt,
        campaignUpdatedAt: campaign.updatedAt,
        ...(deletedById ? { deletedBy: { connect: { id: deletedById } } } : {}),
      },
    });

    await tx.campaign.delete({ where: { id: campaignId } });

    return archived;
  });
}

/**
 * Reverses archiveCampaign: recreates a live Campaign from an
 * ArchivedCampaign snapshot, then removes the archive record. If the
 * original client no longer exists, restoring is refused (a campaign with no
 * client isn't a meaningful record — unlike Task, which can be internal by
 * design). sequenceNumber is recomputed rather than reused, since another
 * campaign may have since taken that slot for this client.
 */
export async function restoreArchivedCampaign(archivedCampaignId: string) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedCampaign.findUniqueOrThrow({ where: { id: archivedCampaignId } });

    if (!archived.clientId) {
      throw new Error("This campaign's client no longer exists — it can't be restored.");
    }
    const client = await tx.client.findUnique({ where: { id: archived.clientId }, select: { id: true } });
    if (!client) {
      throw new Error("This campaign's client no longer exists — it can't be restored.");
    }

    const lastSequence = await tx.campaign.findFirst({
      where: { clientId: archived.clientId },
      orderBy: { sequenceNumber: "desc" },
      select: { sequenceNumber: true },
    });

    const campaign = await tx.campaign.create({
      data: {
        clientId: archived.clientId,
        sequenceNumber: (lastSequence?.sequenceNumber ?? 0) + 1,
        name: archived.name,
        mailDate: archived.mailDate,
        creativeDueDate: archived.creativeDueDate,
        approvalDueDate: archived.approvalDueDate,
        printDueDate: archived.printDueDate,
        currentStage: archived.currentStage,
        quantity: archived.quantity,
        geography: archived.geography,
        budgetCents: archived.budgetCents,
        offer: archived.offer,
        cta: archived.cta,
        stagesSnapshot: archived.stagesSnapshot ?? undefined,
      },
    });

    await tx.archivedCampaign.delete({ where: { id: archivedCampaignId } });

    return campaign;
  });
}

/**
 * Deletes a live WorkflowInstance and writes a full denormalized snapshot to
 * ArchivedWorkflowInstance, on top of the existing task-archiving behavior
 * (unchanged — every task in the instance is still archived individually via
 * archiveTask). Closes the gap where the instance row itself was previously
 * a plain hard delete with no recovery path.
 */
export async function archiveWorkflowInstance(instanceId: string, deletedById: string | null) {
  const instance = await prisma.workflowInstance.findUniqueOrThrow({
    where: { id: instanceId },
    include: { client: { select: { name: true } }, tasks: { select: { id: true, title: true, clientId: true } } },
  });

  for (const task of instance.tasks) {
    await archiveTask(task.id, deletedById);
  }

  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedWorkflowInstance.create({
      data: {
        originalInstanceId: instance.id,
        name: instance.name,
        clientId: instance.clientId,
        clientName: instance.client?.name ?? null,
        status: instance.status,
        stagesSnapshot: instance.stagesSnapshot as Prisma.InputJsonValue,
        currentStageNumber: instance.currentStageNumber,
        archivedTaskCount: instance.tasks.length,
        instanceCreatedAt: instance.createdAt,
        instanceUpdatedAt: instance.updatedAt,
        instanceCompletedAt: instance.completedAt,
        ...(deletedById ? { deletedBy: { connect: { id: deletedById } } } : {}),
      },
    });

    await tx.workflowInstance.delete({ where: { id: instanceId } });

    return archived;
  });
}

/**
 * Reverses archiveWorkflowInstance: recreates a live WorkflowInstance from an
 * ArchivedWorkflowInstance snapshot, then removes the archive record. This
 * only restores the instance's own metadata (name/status/stage progress) —
 * its tasks were archived separately as ArchivedTask rows and are restored
 * independently from the Tasks archive tab, same as any other archived task.
 * If the original client no longer exists, the instance is restored as
 * internal (clientId null) rather than refused, matching Task's own fallback.
 *
 * It comes back under its original id, so tasks restored after it find their
 * project again. Tasks restored before it stay loose.
 */
export async function restoreArchivedWorkflowInstance(archivedInstanceId: string) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedWorkflowInstance.findUniqueOrThrow({ where: { id: archivedInstanceId } });

    const client = archived.clientId ? await tx.client.findUnique({ where: { id: archived.clientId }, select: { id: true } }) : null;

    const instance = await tx.workflowInstance.create({
      data: {
        id: archived.originalInstanceId,
        name: archived.name,
        clientId: client ? archived.clientId : null,
        status: archived.status,
        stagesSnapshot: archived.stagesSnapshot as Prisma.InputJsonValue,
        currentStageNumber: archived.currentStageNumber,
        completedAt: archived.instanceCompletedAt,
      },
    });

    await tx.archivedWorkflowInstance.delete({ where: { id: archivedInstanceId } });

    return instance;
  });
}

/**
 * Deletes a live ClientNote and writes a full denormalized snapshot to
 * ArchivedClientNote in the same transaction — same philosophy as
 * archiveTask/archiveCampaign, closing the gap where notes were previously a
 * plain irrecoverable hard delete.
 */
export async function archiveClientNote(noteId: string, deletedById: string | null) {
  return prisma.$transaction(async (tx) => {
    const note = await tx.clientNote.findUniqueOrThrow({
      where: { id: noteId },
      include: { client: { select: { name: true } }, author: { select: { name: true } } },
    });

    const archived = await tx.archivedClientNote.create({
      data: {
        originalNoteId: note.id,
        clientId: note.clientId,
        clientName: note.client.name,
        authorName: note.author?.name ?? null,
        body: note.body,
        noteCreatedAt: note.createdAt,
        noteUpdatedAt: note.updatedAt,
        ...(deletedById ? { deletedBy: { connect: { id: deletedById } } } : {}),
      },
    });

    await tx.clientNote.delete({ where: { id: noteId } });

    return archived;
  });
}

/**
 * Reverses archiveClientNote: recreates a live ClientNote from an
 * ArchivedClientNote snapshot, then removes the archive record. Refused if
 * the original client no longer exists (a note with no client isn't a
 * meaningful record, matching Campaign's restore behavior).
 */
export async function restoreArchivedClientNote(archivedNoteId: string) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedClientNote.findUniqueOrThrow({ where: { id: archivedNoteId } });

    if (!archived.clientId) {
      throw new Error("This note's client no longer exists — it can't be restored.");
    }
    const client = await tx.client.findUnique({ where: { id: archived.clientId }, select: { id: true } });
    if (!client) {
      throw new Error("This note's client no longer exists — it can't be restored.");
    }

    const note = await tx.clientNote.create({
      data: {
        clientId: archived.clientId,
        authorId: null,
        body: sanitizeRichText(archived.body),
        createdAt: archived.noteCreatedAt,
        updatedAt: archived.noteUpdatedAt,
      },
    });

    await tx.archivedClientNote.delete({ where: { id: archivedNoteId } });

    return note;
  });
}

/**
 * Deletes a live MeetingNote and writes a full denormalized snapshot to
 * ArchivedMeetingNote in the same transaction, mirroring archiveClientNote.
 */
export async function archiveMeetingNote(meetingNoteId: string, deletedById: string | null) {
  return prisma.$transaction(async (tx) => {
    const note = await tx.meetingNote.findUniqueOrThrow({
      where: { id: meetingNoteId },
      include: { client: { select: { name: true } }, author: { select: { name: true } } },
    });

    const archived = await tx.archivedMeetingNote.create({
      data: {
        originalNoteId: note.id,
        clientId: note.clientId,
        clientName: note.client.name,
        authorName: note.author?.name ?? null,
        title: note.title,
        meetingDate: note.meetingDate,
        transcript: note.transcript,
        summary: note.summary,
        source: note.source,
        noteCreatedAt: note.createdAt,
        noteUpdatedAt: note.updatedAt,
        ...(deletedById ? { deletedBy: { connect: { id: deletedById } } } : {}),
      },
    });

    await tx.meetingNote.delete({ where: { id: meetingNoteId } });

    return archived;
  });
}

/**
 * Reverses archiveMeetingNote: recreates a live MeetingNote from an
 * ArchivedMeetingNote snapshot, then removes the archive record. Refused if
 * the original client no longer exists, same as restoreArchivedClientNote.
 */
export async function restoreArchivedMeetingNote(archivedMeetingNoteId: string) {
  return prisma.$transaction(async (tx) => {
    const archived = await tx.archivedMeetingNote.findUniqueOrThrow({ where: { id: archivedMeetingNoteId } });

    if (!archived.clientId) {
      throw new Error("This meeting note's client no longer exists — it can't be restored.");
    }
    const client = await tx.client.findUnique({ where: { id: archived.clientId }, select: { id: true } });
    if (!client) {
      throw new Error("This meeting note's client no longer exists — it can't be restored.");
    }

    const note = await tx.meetingNote.create({
      data: {
        clientId: archived.clientId,
        authorId: null,
        title: archived.title,
        meetingDate: archived.meetingDate,
        transcript: sanitizeRichText(archived.transcript),
        summary: archived.summary,
        source: archived.source,
        createdAt: archived.noteCreatedAt,
        updatedAt: archived.noteUpdatedAt,
      },
    });

    await tx.archivedMeetingNote.delete({ where: { id: archivedMeetingNoteId } });

    return note;
  });
}
