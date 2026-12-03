import { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";
import { DEAL_NOT_FOUND, visibleDealWhere } from "@/lib/sales/deal-access";
import { fail, type SalesFail } from "@/lib/sales/http";
import { LEAD_NOT_FOUND, visibleLeadWhere } from "@/lib/sales/lead-access";
import { TIMELINE_EVENT_KINDS, type TimelineEventKind } from "@/lib/sales/timeline-sources";

export type PinInput = {
  target: { kind: "lead" | "deal"; id: string };
  key: { eventKind: TimelineEventKind; eventId: string };
};

/** Checks the four fields a pin request carries; a refusal says what is wrong in plain English. */
export function parsePinInput(raw: { targetKind?: unknown; targetId?: unknown; eventKind?: unknown; eventId?: unknown }): PinInput | SalesFail {
  const { targetKind, targetId, eventKind, eventId } = raw;
  if (targetKind !== "lead" && targetKind !== "deal") return fail(400, "Target kind must be lead or deal.");
  if (typeof targetId !== "string" || !targetId || targetId.length > 64) return fail(400, "Target id is missing or too long.");
  if (!TIMELINE_EVENT_KINDS.includes(eventKind as TimelineEventKind)) return fail(400, "That event kind is not recognised.");
  if (typeof eventId !== "string" || !eventId || eventId.length > 128) return fail(400, "Event id is missing or too long.");
  return { target: { kind: targetKind, id: targetId }, key: { eventKind: eventKind as TimelineEventKind, eventId } };
}

/** A 404 refusal when this person cannot see the lead or deal, otherwise null. */
export async function refuseUnlessVisible(actor: SalesActor, target: PinInput["target"]): Promise<SalesFail | null> {
  const found =
    target.kind === "lead"
      ? await prisma.salesLead.findFirst({ where: visibleLeadWhere(actor, target.id), select: { id: true } })
      : await prisma.salesDeal.findFirst({ where: visibleDealWhere(actor, target.id), select: { id: true } });
  return found ? null : fail(404, target.kind === "lead" ? LEAD_NOT_FOUND : DEAL_NOT_FOUND);
}
