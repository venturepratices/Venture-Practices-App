// Save a live project (WorkflowInstance) back to the template library as a new
// WorkflowTemplate. The pure transform lives in src/lib/save-as-template.ts so
// the shape conversion is unit-testable without a database. This route is the
// thin wrapper: auth, validation, template-folder check, and the single
// nested-create prisma call.
//
// What the dialog sends:
//   { name: string; description?: string | null; folderId?: string | null }
//
// Note: we deliberately do NOT require the live project to be ACTIVE. Saving a
// completed or cancelled project as a template is a common ask ("I liked how
// we ran that one — turn it into our new standard"), and the template is a
// starting point so the instance's current state (done ticks, etc.) is
// ignored anyway.

import { NextResponse } from "next/server";
import { z } from "zod";

import { auth } from "@/lib/auth";
import { logActivity } from "@/lib/activity-log";
import { requireCapability, requireClientAccess, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { buildTemplatePayloadFromInstance, type InstanceForTemplate } from "@/lib/save-as-template";

const bodySchema = z.object({
  name: z.string().trim().min(1, "Template name is required").max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  // Null / missing means "All templates" (no folder).
  folderId: z.string().nullable().optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ instanceId: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { instanceId } = await params;

  const instance = await prisma.workflowInstance.findUnique({
    where: { id: instanceId },
    include: {
      tasks: {
        // A template is shared, so no private task (the saver's own included) goes in.
        where: { isPrivate: false },
        select: {
          title: true,
          description: true,
          statusId: true,
          workflowStageNumber: true,
          workflowTaskOrder: true,
          createdAt: true,
          assignees: { select: { teamMemberId: true } },
          links: { select: { url: true, label: true }, orderBy: { createdAt: "asc" } },
        },
      },
    },
  });
  if (!instance) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    await requireCapability("canManageWorkflows");
    if (instance.clientId) await requireClientAccess(instance.clientId);
  } catch (error) {
    return toErrorResponse(error);
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  }

  const name = parsed.data.name.trim();
  const description = parsed.data.description?.trim() || null;
  const folderId = parsed.data.folderId || null;

  // Template name is @@unique at the DB level, so a duplicate would blow up
  // the create below — we check first to return a friendly 409 the dialog can
  // surface, same as the create-template route.
  const nameTaken = await prisma.workflowTemplate.findUnique({ where: { name } });
  if (nameTaken) {
    return NextResponse.json({ error: "A template with that name already exists." }, { status: 409 });
  }

  if (folderId) {
    const folder = await prisma.workflowTemplateFolder.findUnique({ where: { id: folderId } });
    if (!folder) {
      return NextResponse.json({ error: "That folder no longer exists." }, { status: 400 });
    }
  }

  const data = buildTemplatePayloadFromInstance(instance as InstanceForTemplate, { name, description, folderId });

  const template = await prisma.workflowTemplate.create({
    data,
    select: { id: true, name: true },
  });

  // Audit trail — "DJ saved Smiles Family Dental — Direct Mail as the template Practice Mailers v4"
  await logActivity({
    actorId: session.user.id,
    actorName: session.user.name ?? null,
    entityType: "WorkflowTemplate",
    entityId: template.id,
    entityLabel: template.name,
    clientId: instance.clientId,
    action: "workflow_template_saved_from_instance",
    description: `${session.user.name ?? "Someone"} saved project "${instance.name}" as template "${template.name}"`,
    details: { sourceInstanceId: instance.id },
  });

  return NextResponse.json({ id: template.id, name: template.name }, { status: 201 });
}
