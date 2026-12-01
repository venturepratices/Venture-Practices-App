// Turning a live project (WorkflowInstance) back into a reusable template
// (WorkflowTemplate). The forward direction (template → instance) lives in
// src/lib/workflow-instance.ts (spawnWorkflowTasks) and the create-template
// route. This file is the reverse: an instance's live stages and tasks become
// the starting shape of a brand new template.
//
// What carries over:
// - stages (name, description, order) — from the instance's stagesSnapshot
// - tasks (title, description, order inside a stage) — from the live Task rows
// - default assignees — from each task's current TaskAssignee rows
// - reference links — from each task's current TaskLink rows
// - each task's statusId — so a template built from a mid-flight project keeps
//   its "default status" as the live task's status at the moment of saving
//
// What does NOT carry over (templates are a blank-slate starting point):
// - comments, uploaded files, actual due dates, actual priorityLevelId, kind,
//   privacy flags, assignee completion state, or who created what
// - the client or folder the live instance belonged to
// - old campaign attachment, workflow id back-references, or any id fields
//
// The pure function below takes the already-fetched instance (with tasks,
// assignees and links included) and returns the prisma.workflowTemplate.create
// `data` object. Its purity is what makes the logic unit-testable without a
// database.

import type { Prisma } from "@/generated/prisma/client";

import type { StagesSnapshot } from "@/lib/workflow-instance";

/** The shape the pure function needs — matches what the route handler fetches. */
export type InstanceForTemplate = {
  stagesSnapshot: Prisma.JsonValue;
  tasks: Array<{
    title: string;
    description: string | null;
    statusId: string;
    workflowStageNumber: number | null;
    workflowTaskOrder: number | null;
    createdAt: Date;
    assignees: Array<{ teamMemberId: string }>;
    links: Array<{ url: string; label: string }>;
  }>;
};

export type SaveAsTemplateOptions = {
  name: string;
  description: string | null;
  folderId: string | null;
};

/**
 * Builds the `data` object for a `prisma.workflowTemplate.create` call that
 * mirrors the given live instance. Pure — no database access, no side effects.
 *
 * - Tasks are grouped by `workflowStageNumber`. A task with no stage number
 *   is skipped (it is an ad-hoc task not tied to a pipeline stage).
 * - Within a stage, tasks are ordered by `workflowTaskOrder` (nulls last, by
 *   `createdAt`), and then renumbered 1..N so the template has clean
 *   sequence numbers regardless of any gaps the live project collected.
 * - Stages whose number has no tasks still come through (an empty stage).
 * - Default assignees drop duplicates (the schema's @@unique is also there,
 *   but we dedupe here so the single transaction does not fail loudly).
 */
export function buildTemplatePayloadFromInstance(
  instance: InstanceForTemplate,
  options: SaveAsTemplateOptions,
): Prisma.WorkflowTemplateCreateInput {
  const snapshot = (instance.stagesSnapshot ?? []) as StagesSnapshot;

  // Group tasks by stage number. Tasks with no stage number (ad-hoc,
  // unattached) are dropped — a template has no place to put them.
  const tasksByStage = new Map<number, InstanceForTemplate["tasks"]>();
  for (const task of instance.tasks) {
    if (task.workflowStageNumber == null) continue;
    const list = tasksByStage.get(task.workflowStageNumber) ?? [];
    list.push(task);
    tasksByStage.set(task.workflowStageNumber, list);
  }

  const stageTemplates = snapshot
    .slice()
    .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
    .map((stage, stageIndex) => {
      const stageTasks = (tasksByStage.get(stage.sequenceNumber) ?? [])
        .slice()
        // nulls-last by task order, then stable-ish by creation time.
        .sort((a, b) => {
          const ao = a.workflowTaskOrder;
          const bo = b.workflowTaskOrder;
          if (ao == null && bo == null) return a.createdAt.getTime() - b.createdAt.getTime();
          if (ao == null) return 1;
          if (bo == null) return -1;
          if (ao !== bo) return ao - bo;
          return a.createdAt.getTime() - b.createdAt.getTime();
        });

      const taskTemplates = stageTasks.map((task, taskIndex) => {
        const assigneeIds = Array.from(new Set(task.assignees.map((a) => a.teamMemberId)));
        return {
          title: task.title,
          description: task.description,
          defaultStatusId: task.statusId,
          sequenceNumber: taskIndex + 1,
          defaultAssignees: {
            create: assigneeIds.map((teamMemberId) => ({ teamMemberId })),
          },
          links: {
            create: task.links.map((link) => ({ url: link.url, label: link.label })),
          },
        };
      });

      return {
        name: stage.name,
        description: stage.description,
        sequenceNumber: stageIndex + 1,
        taskTemplates: { create: taskTemplates },
      };
    });

  const data: Prisma.WorkflowTemplateCreateInput = {
    name: options.name,
    description: options.description,
    stageTemplates: { create: stageTemplates },
  };

  // Only attach the folder when one was picked — unset means "All templates".
  if (options.folderId) {
    data.folder = { connect: { id: options.folderId } };
  }

  return data;
}
