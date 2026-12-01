import { describe, expect, it } from "vitest";

import { buildTemplatePayloadFromInstance, type InstanceForTemplate } from "@/lib/save-as-template";

// A small factory so each test can tweak just the fields it cares about.
function makeInstance(overrides: Partial<InstanceForTemplate> = {}): InstanceForTemplate {
  return {
    stagesSnapshot: [
      { name: "Intake", description: null, sequenceNumber: 1 },
      { name: "Design", description: "Build the assets", sequenceNumber: 2 },
    ],
    tasks: [],
    ...overrides,
  };
}

function makeTask(overrides: Partial<InstanceForTemplate["tasks"][number]> = {}): InstanceForTemplate["tasks"][number] {
  return {
    title: "Task",
    description: null,
    statusId: "NEXT_UP",
    workflowStageNumber: 1,
    workflowTaskOrder: 1,
    createdAt: new Date("2026-11-01T00:00:00Z"),
    assignees: [],
    links: [],
    ...overrides,
  };
}

describe("buildTemplatePayloadFromInstance", () => {
  it("copies the template-level fields the dialog collects", () => {
    const payload = buildTemplatePayloadFromInstance(makeInstance(), {
      name: "Practice Mailers v4",
      description: "Full direct mail run",
      folderId: null,
    });

    expect(payload.name).toBe("Practice Mailers v4");
    expect(payload.description).toBe("Full direct mail run");
    // No folder key present — the template lands in "All templates".
    expect(payload.folder).toBeUndefined();
  });

  it("connects the folder when one was picked", () => {
    const payload = buildTemplatePayloadFromInstance(makeInstance(), {
      name: "T",
      description: null,
      folderId: "folder-direct-mail",
    });

    expect(payload.folder).toEqual({ connect: { id: "folder-direct-mail" } });
  });

  it("preserves the snapshot's stages, their names and their order", () => {
    const payload = buildTemplatePayloadFromInstance(makeInstance(), { name: "T", description: null, folderId: null });

    const stages = payload.stageTemplates?.create as Array<{ name: string; description: string | null; sequenceNumber: number }>;
    expect(Array.isArray(stages)).toBe(true);
    expect(stages).toHaveLength(2);
    expect(stages[0]).toMatchObject({ name: "Intake", description: null, sequenceNumber: 1 });
    expect(stages[1]).toMatchObject({ name: "Design", description: "Build the assets", sequenceNumber: 2 });
  });

  it("renumbers stages starting at 1, even if the snapshot left gaps", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        stagesSnapshot: [
          { name: "Second", description: null, sequenceNumber: 5 },
          { name: "First", description: null, sequenceNumber: 2 },
        ],
      }),
      { name: "T", description: null, folderId: null },
    );

    const stages = payload.stageTemplates?.create as Array<{ name: string; sequenceNumber: number }>;
    expect(stages[0]).toMatchObject({ name: "First", sequenceNumber: 1 });
    expect(stages[1]).toMatchObject({ name: "Second", sequenceNumber: 2 });
  });

  it("groups tasks under the right stage and renumbers them 1..N inside the stage", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [
          makeTask({ title: "Second in Intake", workflowStageNumber: 1, workflowTaskOrder: 2 }),
          makeTask({ title: "Only in Design", workflowStageNumber: 2, workflowTaskOrder: 1 }),
          makeTask({ title: "First in Intake", workflowStageNumber: 1, workflowTaskOrder: 1 }),
        ],
      }),
      { name: "T", description: null, folderId: null },
    );

    const stages = payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ title: string; sequenceNumber: number }> } }>;
    expect(stages[0].taskTemplates.create).toEqual([
      expect.objectContaining({ title: "First in Intake", sequenceNumber: 1 }),
      expect.objectContaining({ title: "Second in Intake", sequenceNumber: 2 }),
    ]);
    expect(stages[1].taskTemplates.create).toEqual([expect.objectContaining({ title: "Only in Design", sequenceNumber: 1 })]);
  });

  it("falls back to createdAt when workflowTaskOrder is null, newest-created last", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [
          makeTask({ title: "Older", workflowTaskOrder: null, createdAt: new Date("2026-11-10T00:00:00Z") }),
          makeTask({ title: "Newer", workflowTaskOrder: null, createdAt: new Date("2026-11-20T00:00:00Z") }),
        ],
      }),
      { name: "T", description: null, folderId: null },
    );
    const titles = (payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ title: string }> } }>)[0]
      .taskTemplates.create.map((t) => t.title);
    expect(titles).toEqual(["Older", "Newer"]);
  });

  it("puts ordered tasks before unordered ones in the same stage", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [
          makeTask({ title: "Ad hoc", workflowTaskOrder: null, createdAt: new Date("2026-11-05T00:00:00Z") }),
          makeTask({ title: "Ordered", workflowTaskOrder: 1 }),
        ],
      }),
      { name: "T", description: null, folderId: null },
    );
    const titles = (payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ title: string }> } }>)[0]
      .taskTemplates.create.map((t) => t.title);
    expect(titles).toEqual(["Ordered", "Ad hoc"]);
  });

  it("copies task title, description and statusId as the template default", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [makeTask({ title: "Review proofs", description: "Second eyes on the artwork", statusId: "IN_PROGRESS" })],
      }),
      { name: "T", description: null, folderId: null },
    );

    expect((payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<Record<string, unknown>> } }>)[0].taskTemplates.create[0]).toMatchObject({
      title: "Review proofs",
      description: "Second eyes on the artwork",
      defaultStatusId: "IN_PROGRESS",
    });
  });

  it("carries over current assignees as the template's default assignees", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [makeTask({ assignees: [{ teamMemberId: "ben" }, { teamMemberId: "robert" }] })],
      }),
      { name: "T", description: null, folderId: null },
    );

    const assignees = (payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ defaultAssignees: { create: Array<{ teamMemberId: string }> } }> } }>)[0]
      .taskTemplates.create[0].defaultAssignees.create;
    expect(assignees).toEqual([{ teamMemberId: "ben" }, { teamMemberId: "robert" }]);
  });

  it("deduplicates assignee ids so the template never asks the DB to make a duplicate pair", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [makeTask({ assignees: [{ teamMemberId: "ben" }, { teamMemberId: "ben" }] })],
      }),
      { name: "T", description: null, folderId: null },
    );

    const assignees = (payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ defaultAssignees: { create: Array<{ teamMemberId: string }> } }> } }>)[0]
      .taskTemplates.create[0].defaultAssignees.create;
    expect(assignees).toEqual([{ teamMemberId: "ben" }]);
  });

  it("carries over reference links as-is (url and label)", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [makeTask({ links: [{ url: "https://brief.example", label: "Brief" }, { url: "https://loom.example", label: "Loom" }] })],
      }),
      { name: "T", description: null, folderId: null },
    );

    const links = (payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ links: { create: Array<{ url: string; label: string }> } }> } }>)[0]
      .taskTemplates.create[0].links.create;
    expect(links).toEqual([
      { url: "https://brief.example", label: "Brief" },
      { url: "https://loom.example", label: "Loom" },
    ]);
  });

  it("drops tasks that have no stage (ad-hoc, unattached)", () => {
    const payload = buildTemplatePayloadFromInstance(
      makeInstance({
        tasks: [
          makeTask({ title: "In a stage", workflowStageNumber: 1 }),
          makeTask({ title: "Ad-hoc, no stage", workflowStageNumber: null }),
        ],
      }),
      { name: "T", description: null, folderId: null },
    );

    const stages = payload.stageTemplates?.create as Array<{ taskTemplates: { create: Array<{ title: string }> } }>;
    expect(stages[0].taskTemplates.create).toEqual([expect.objectContaining({ title: "In a stage" })]);
    expect(stages[1].taskTemplates.create).toEqual([]);
  });

  it("keeps an empty stage when no live task landed in it", () => {
    const payload = buildTemplatePayloadFromInstance(makeInstance(), { name: "T", description: null, folderId: null });
    const stages = payload.stageTemplates?.create as Array<{ name: string; taskTemplates: { create: unknown[] } }>;
    expect(stages[0].name).toBe("Intake");
    expect(stages[0].taskTemplates.create).toEqual([]);
    expect(stages[1].name).toBe("Design");
    expect(stages[1].taskTemplates.create).toEqual([]);
  });

  it("builds an empty template when the live project had no stages yet", () => {
    const payload = buildTemplatePayloadFromInstance(makeInstance({ stagesSnapshot: [] }), { name: "Blank", description: null, folderId: null });
    expect(payload.stageTemplates?.create).toEqual([]);
  });
});
