import { NextResponse } from "next/server";

import { toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { requireSalesActor } from "@/lib/sales/actor";
import { recordSalesAudit, requestMeta } from "@/lib/sales/audit";
import { isBoardPipeline } from "@/lib/sales/board";
import { BOARD_PIPELINE_KINDS } from "@/lib/sales/constants";
import { findDealForEdit, visibleDealWhere } from "@/lib/sales/deal-access";
import { fail, failResponse, readJson, respondOk } from "@/lib/sales/http";
import { checkStageMove } from "@/lib/sales/rules";
import { deliveryGateViolation, isMoveTargetStage, movePipelineSchema, pipelineChangedAudit } from "@/lib/sales/stage-moves";

type Context = { params: Promise<{ dealId: string }> };

const PEOPLE_ONLY = "Only people can move a deal to another pipeline.";
const CROSS_FAMILY = "Use Create delivery card to send a deal to delivery.";

/**
 * Sales and Consulting deals move among themselves, delivery cards among the
 * delivery pipelines. A deal reaches delivery only through Create delivery
 * card (which copies its fields and keeps the Sales deal), and a card never
 * goes back to Sales (F4).
 */
function sameFamily(from: string, to: string): boolean {
  return (from === "DELIVERY") === (to === "DELIVERY");
}

/** The other pipelines a deal can move to, each with the open stages it could enter. */
export async function GET(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    if (actor.via === "bot") return failResponse(fail(403, PEOPLE_ONLY));
    const { dealId } = await params;

    const deal = await prisma.salesDeal.findFirst({
      where: visibleDealWhere(actor, dealId),
      select: { pipelineId: true, pipeline: { select: { kind: true } } },
    });
    if (!deal) return failResponse(fail(404, "Deal not found."));

    const rows = await prisma.salesPipeline.findMany({
      where: { archivedAt: null, kind: { in: [...BOARD_PIPELINE_KINDS] }, id: { not: deal.pipelineId } },
      orderBy: { position: "asc" },
      select: {
        id: true,
        key: true,
        name: true,
        kind: true,
        stages: {
          where: { archivedAt: null, isWon: false, isLost: false },
          orderBy: { position: "asc" },
          select: { id: true, name: true },
        },
      },
    });
    // Only the pipelines POST would accept (same family as the deal's own).
    const pipelines = rows
      .filter(isBoardPipeline)
      .filter((pipeline) => sameFamily(deal.pipeline.kind, pipeline.kind))
      .map(({ id, name, stages }) => ({ id, name, stages }));
    return NextResponse.json({ pipelines });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * Moves an open deal to a stage of another pipeline (`{ pipelineId, stageId }`).
 * The deal enters that stage now, and the move is written to its history.
 */
export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await requireSalesActor(request, null);
    if (actor.via === "bot") return failResponse(fail(403, PEOPLE_ONLY));
    const { dealId } = await params;

    const body = await readJson(request, movePipelineSchema);
    if (!body.ok) return failResponse(body);
    const { pipelineId, stageId } = body.data;

    const result = await prisma.$transaction(async (tx) => {
      const found = await findDealForEdit(tx, actor, dealId, {
        id: true,
        ownerId: true,
        status: true,
        pipelineId: true,
        stageId: true,
        valueCents: true,
        mrrCents: true,
        pipeline: { select: { name: true, kind: true } },
        stage: { select: { name: true } },
      });
      if (!found.ok) return found;
      const deal = found.deal;
      if (deal.status !== "OPEN") return fail(409, "This deal is closed. Reopen it first.");
      if (pipelineId === deal.pipelineId) return fail(400, "The deal is already in that pipeline.");

      const target = await tx.salesStage.findFirst({
        where: { id: stageId, pipelineId, archivedAt: null, pipeline: { archivedAt: null, kind: { in: [...BOARD_PIPELINE_KINDS] } } },
        select: {
          id: true,
          key: true,
          name: true,
          isWon: true,
          isLost: true,
          requiresValue: true,
          pipeline: { select: { id: true, key: true, name: true, kind: true } },
        },
      });
      if (!target) return fail(400, "That stage is not part of that pipeline.");
      if (!sameFamily(deal.pipeline.kind, target.pipeline.kind)) return fail(400, CROSS_FAMILY);
      if (!isMoveTargetStage(target)) return fail(400, "Pick an open stage. Use Won or Lost to close a deal.");
      const violation = checkStageMove(deal, target);
      if (violation) return fail(422, violation.message, violation.code);
      // Moving into Client Delivery at or after Production meets the same gate as a drag inside it.
      const gate = await deliveryGateViolation(tx, deal.id, target.pipeline, target);
      if (gate) return fail(422, gate.message, gate.code);

      const { count } = await tx.salesDeal.updateMany({
        where: { id: deal.id, archivedAt: null, ownerId: deal.ownerId, status: "OPEN", pipelineId: deal.pipelineId, stageId: deal.stageId },
        data: { pipelineId: target.pipeline.id, stageId: target.id, stageEnteredAt: new Date() },
      });
      if (count === 0) return fail(409, "This deal just changed. Refresh and try again.");

      const event = pipelineChangedAudit(
        { pipelineId: deal.pipelineId, pipelineName: deal.pipeline.name, stageId: deal.stageId, stageName: deal.stage.name },
        { pipelineId: target.pipeline.id, pipelineName: target.pipeline.name, stageId: target.id, stageName: target.name },
      );
      await recordSalesAudit(
        tx,
        actor,
        { entityType: "SalesDeal", entityId: deal.id, action: event.action, before: event.before, after: event.after },
        requestMeta(request),
      );
      return { ok: true as const };
    });

    if (!result.ok) return failResponse(result);
    return respondOk({ ok: true });
  } catch (error) {
    return toErrorResponse(error);
  }
}
