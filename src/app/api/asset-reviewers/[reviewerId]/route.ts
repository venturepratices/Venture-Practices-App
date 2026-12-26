import { NextResponse } from "next/server";

import { auth } from "@/lib/auth";
import { logActivity } from "@/lib/activity-log";
import { recomputeAssetStatus } from "@/lib/asset-status";
import { requireCapability, requireClientAccess, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

export async function DELETE(request: Request, { params }: { params: Promise<{ reviewerId: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { reviewerId } = await params;
  const reviewer = await prisma.assetReviewer.findUnique({
    where: { id: reviewerId },
    include: {
      asset: { select: { id: true, clientId: true, title: true } },
      teamMember: { select: { name: true } },
    },
  });
  if (!reviewer) return NextResponse.json({ error: "Reviewer not found" }, { status: 404 });

  try {
    await requireClientAccess(reviewer.asset.clientId);
    await requireCapability("canManageAssetReviewers");
  } catch (error) {
    return toErrorResponse(error);
  }

  // Deleting a reviewer also deletes their comments (with everyone's replies)
  // and decisions, for good. So one who has left anything is removed only when
  // the person was told that and said yes (?deleteFeedback=yes). Checked in the
  // delete itself so a comment made just now counts too.
  const deleteFeedback = new URL(request.url).searchParams.get("deleteFeedback") === "yes";
  const { count } = await prisma.assetReviewer.deleteMany({
    where: deleteFeedback ? { id: reviewerId } : { id: reviewerId, comments: { none: {} }, decisions: { none: {} } },
  });
  if (count === 0) {
    return NextResponse.json(
      { error: "This reviewer has already commented or made a decision. Removing them deletes that feedback, and any replies to it, for good.", hasFeedback: true },
      { status: 409 }
    );
  }
  await recomputeAssetStatus(reviewer.asset.id);

  const reviewerName = reviewer.teamMember?.name ?? reviewer.guestName ?? "a reviewer";
  await logActivity({
    actorId: session.user.id,
    actorName: session.user.name ?? null,
    entityType: "Asset",
    entityId: reviewer.asset.id,
    entityLabel: reviewer.asset.title,
    clientId: reviewer.asset.clientId,
    action: "reviewer_removed",
    description: `${session.user.name ?? "Someone"} removed ${reviewerName} from "${reviewer.asset.title}"${deleteFeedback ? ", with their comments and decisions" : ""}`,
  });

  return NextResponse.json({ ok: true });
}
